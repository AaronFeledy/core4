import type { HostChangeApplier } from "@lando/sdk/services";
import { Effect, Result } from "effect";
import { TRAEFIK_DIAGNOSTICS_ID, renderTraefikFallbackConfig } from "./diagnostics.ts";
import {
  type ForwarderHost,
  type ForwarderSnapshot,
  inspectForwarder,
  withForwarderLock,
} from "./loopback-forwarder-host.ts";
import { LOOPBACK_FORWARDER_CHANGE, usesDefaultForwarderPorts } from "./loopback-forwarder-plan.ts";
import { FORWARDER_PORTS } from "./loopback-forwarder-plist.ts";
import {
  checkForwarderResponse,
  ownsForwarderHops,
  waitForForwarderResponse,
} from "./loopback-forwarder-readiness.ts";
import { removeForwarderScript, unloadForwarderScript } from "./loopback-forwarder-script.ts";
import { type AcquisitionDecision, describePortSelection, probeBind } from "./port-acquisition.ts";
import { pinDiffers, resolveTryLists } from "./port-acquisition-helpers.ts";
import type { HelperNotice } from "./port-acquisition-notices.ts";
import { ownedRouterPorts } from "./port-acquisition-ownership.ts";
import { readAcquisitionState, writeAcquisitionState } from "./port-acquisition-record.ts";
import { acquisitionStateFile, fallbackConfigFile } from "./proxy-paths.ts";
import type { TraefikProxyDependencies } from "./proxy-types.ts";
import { invalidateStaleRoutingMarker } from "./status.ts";

const SETUP_NEEDED: HelperNotice = {
  kind: "helper",
  reason: "setup-needed",
  message:
    "Ports 80 and 443 need Lando's port forwarder on macOS. Lando keeps its fallback ports until then.",
  remediation:
    "Only `lando setup` or `lando doctor --fix` installs it, after asking. It needs no administrator access.",
};
const FORWARD_FAILED: HelperNotice = {
  ...SETUP_NEEDED,
  reason: "forward-failed",
  message:
    "Lando's macOS port forwarder did not reach Traefik on both ports, so Lando keeps its fallback ports.",
};

const stopLoaded = Effect.fnUntraced(function* (host: ForwarderHost, snapshot: ForwarderSnapshot) {
  const entries = snapshot.entries.filter(
    ({ job, plist }) => job === "loaded" && plist?.root === snapshot.root,
  );
  return (
    entries.length === 0 ||
    (yield* host.shell(unloadForwarderScript(host, { ...snapshot, entries }))).exitCode === 0
  );
});

export const stopLoopbackForwarder = (host: ForwarderHost, root: string) =>
  withForwarderLock(
    host,
    Effect.gen(function* () {
      const snapshot = yield* inspectForwarder(host, root);
      return yield* stopLoaded(host, snapshot);
    }),
  );

const fallbackWithNotice = (fallback: AcquisitionDecision | undefined, notice: HelperNotice) =>
  fallback === undefined
    ? undefined
    : { ...fallback, notices: [notice, ...fallback.notices.filter(({ kind }) => kind !== "info")] };

const notifyMissingForwarder = (fallback: AcquisitionDecision | undefined) =>
  fallback?.mode === "fallback" &&
  [fallback.fallbackReasons.http, fallback.fallbackReasons.https].some(
    (reason) => reason === "permission-denied",
  ) &&
  fallback.notices.every(({ kind }) => kind !== "occupied")
    ? fallbackWithNotice(fallback, SETUP_NEEDED)
    : fallback;

type ForwarderSetup = {
  readonly dependencies: TraefikProxyDependencies;
  readonly host: ForwarderHost;
  readonly root: string;
  readonly fallback?: AcquisitionDecision;
  readonly approval?: HostChangeApplier;
};

export const forwarderPreparationNotice = Effect.fnUntraced(function* ({
  dependencies,
  host,
  root,
  fallback,
}: ForwarderSetup & { readonly fallback: AcquisitionDecision }) {
  if (!usesDefaultForwarderPorts(resolveTryLists(dependencies))) return fallback;
  const snapshot = yield* inspectForwarder(host, root).pipe(Effect.option);
  return snapshot._tag === "Some" && snapshot.value.ownership === "owned" && snapshot.value.hops !== undefined
    ? fallback
    : (notifyMissingForwarder(fallback) ?? fallback);
});

export const configureLoopbackForwarder = Effect.fn("LoopbackForwarder.configure")(function* ({
  dependencies,
  host,
  root,
  fallback,
  approval,
}: ForwarderSetup): Effect.fn.Return<AcquisitionDecision | undefined, unknown> {
  const lists = resolveTryLists(dependencies);
  if (fallback?.mode === "direct" || !usesDefaultForwarderPorts(lists)) return fallback;
  const original = yield* readAcquisitionState(dependencies.fileSystem, dependencies.paths);
  const restoreAcquisition =
    original === undefined
      ? dependencies.fileSystem.remove(acquisitionStateFile(dependencies.paths))
      : writeAcquisitionState(dependencies.fileSystem, dependencies.paths, original);
  const install =
    approval?.approved(LOOPBACK_FORWARDER_CHANGE) === undefined
      ? undefined
      : yield* approval.apply(LOOPBACK_FORWARDER_CHANGE).pipe(Effect.result);
  const installedNow =
    install !== undefined && Result.isSuccess(install) && install.success.outcome === "applied";
  const observed = yield* inspectForwarder(host, root).pipe(Effect.option);
  if (observed._tag === "Some" && observed.value.ownership === "absent") {
    return notifyMissingForwarder(fallback);
  }
  const attempt = yield* withForwarderLock(
    host,
    Effect.gen(function* () {
      const snapshot = yield* inspectForwarder(host, root);
      const { hops } = snapshot;
      if (snapshot.ownership !== "owned" || hops === undefined) {
        return notifyMissingForwarder(fallback);
      }
      const bootstrapAttempts = new Set<string>();
      let cleanupComplete = true;
      const restore = Effect.gen(function* () {
        const current = yield* inspectForwarder(host, root);
        if (installedNow) {
          const entries = current.entries.filter(
            ({ agent, plist }) => plist?.root === current.root && plist.hop === hops[agent.scheme],
          );
          cleanupComplete =
            (yield* host.shell(removeForwarderScript(host, { ...current, entries }))).exitCode === 0;
        } else {
          cleanupComplete = yield* stopLoaded(host, {
            ...current,
            entries: current.entries.filter(({ agent }) => bootstrapAttempts.has(agent.label)),
          });
        }
      }).pipe(
        Effect.catch(() =>
          Effect.sync(() => {
            cleanupComplete = false;
          }),
        ),
        Effect.andThen(restoreAcquisition),
      );
      const serve = Effect.gen(function* () {
        const bind = dependencies.probeBind ?? probeBind;
        const occupied: number[] = [];
        for (const port of [hops.http, hops.https]) {
          const result = yield* bind("127.0.0.1", port);
          if (result.kind === "EADDRINUSE") occupied.push(port);
          else if (result.kind !== "success") return undefined;
        }
        const owned = yield* ownedRouterPorts(dependencies, occupied);
        if (occupied.some((port) => !owned.has(port))) return undefined;
        for (const { agent, job } of snapshot.entries) {
          if (job === "absent") {
            bootstrapAttempts.add(agent.label);
            const started = yield* host.run(["bootstrap", host.domain, agent.path]);
            if (started.exitCode !== 0) return undefined;
          }
        }
        const selection = {
          httpPort: FORWARDER_PORTS.http,
          httpsPort: FORWARDER_PORTS.https,
          fingerprint: lists.fingerprint,
        };
        const refused = { bind: { kind: "EACCES", code: "EACCES" }, forward: { kind: "failure" } } as const;
        const stage = describePortSelection(
          { httpPort: hops.http, httpsPort: hops.https },
          lists.fingerprint,
          { http: refused, https: refused },
        );
        yield* invalidateStaleRoutingMarker(dependencies, stage);
        yield* writeAcquisitionState(dependencies.fileSystem, dependencies.paths, stage);
        yield* dependencies.fileSystem.writeAtomic(
          fallbackConfigFile(dependencies.paths),
          renderTraefikFallbackConfig(),
        );
        yield* dependencies.globalApp.ensureRunning(["traefik", TRAEFIK_DIAGNOSTICS_ID]);
        const live = yield* inspectForwarder(host, root);
        if (
          live.ownership !== "owned" ||
          !live.loaded ||
          !(yield* ownsForwarderHops(dependencies, hops)) ||
          !(yield* waitForForwarderResponse(dependencies.probeForward))
        )
          return undefined;
        yield* writeAcquisitionState(dependencies.fileSystem, dependencies.paths, {
          ...selection,
          mode: "socket-helper",
          helperInstalled: true,
          socketsActive: true,
          bindHttpPort: hops.http,
          bindHttpsPort: hops.https,
        });
        return { ...selection, mode: "socket-helper" as const, notices: [] };
      }).pipe(
        Effect.catch(() => Effect.succeed(undefined)),
        Effect.onExit((exit) =>
          exit._tag === "Success" && exit.value !== undefined ? Effect.void : restore,
        ),
      );
      const serving = yield* serve;
      return (
        serving ??
        fallbackWithNotice(
          fallback,
          cleanupComplete
            ? FORWARD_FAILED
            : {
                ...FORWARD_FAILED,
                reason: "cleanup-incomplete",
                message: `${FORWARD_FAILED.message} Lando could not unload all jobs from this attempt.`,
                remediation: "Run `lando doctor` to inspect the forwarder, then `lando setup` to repair it.",
              },
        )
      );
    }),
  ).pipe(Effect.result);
  if (Result.isSuccess(attempt)) return attempt.success;
  yield* restoreAcquisition;
  return fallbackWithNotice(fallback, FORWARD_FAILED);
});

export const reuseLoopbackForwarder = Effect.fnUntraced(function* (
  dependencies: TraefikProxyDependencies,
  host: ForwarderHost,
  root: string,
): Effect.fn.Return<AcquisitionDecision | undefined> {
  if (!usesDefaultForwarderPorts(resolveTryLists(dependencies))) return undefined;
  const state = yield* readAcquisitionState(dependencies.fileSystem, dependencies.paths).pipe(
    Effect.catch(() => Effect.succeed(undefined)),
  );
  if (state?.mode !== "socket-helper") return undefined;
  if (dependencies.routerPin !== undefined && pinDiffers(state, dependencies.routerPin)) return undefined;
  return yield* inspectForwarder(host, root).pipe(
    Effect.flatMap((snapshot) =>
      snapshot.ownership === "owned" &&
      snapshot.loaded &&
      snapshot.hops?.http === state.bindHttpPort &&
      snapshot.hops.https === state.bindHttpsPort
        ? ownsForwarderHops(dependencies, snapshot.hops).pipe(
            Effect.flatMap((owned) =>
              owned ? checkForwarderResponse(dependencies.probeForward) : Effect.succeed(false),
            ),
          )
        : Effect.succeed(false),
    ),
    Effect.map((serving) => (serving ? { ...state, notices: [] } : undefined)),
    Effect.catch(() => Effect.succeed(undefined)),
  );
});
