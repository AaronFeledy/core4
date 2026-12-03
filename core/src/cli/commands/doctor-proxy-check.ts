import { join } from "node:path";
import { resolveProxyDefaultDomain } from "@lando/engine/config/proxy-default-domain";
import { resolveRouterConfigForApp } from "@lando/engine/config/router-config";
import { unavailableRouterReason } from "@lando/engine/subsystems/proxy/api";
import { PortNumber, ROUTER_LAST_RESORT_HTTPS_PORT, ROUTER_LAST_RESORT_HTTP_PORT } from "@lando/sdk/schema";
import {
  FileSystem,
  InteractionService,
  PathsService,
  PrivilegeService,
  type RouterService,
} from "@lando/sdk/services";
import { Effect, Option, Result, Schema } from "effect";
import { approveHostChanges, askingInteraction } from "../host-changes/approve";
import type { DoctorFinding } from "./doctor-contract";
import { type DoctorDeferredFix, deferDoctorHostFix } from "./doctor-host-fix";
import {
  PROXY_SPEC,
  type SubsystemSpec,
  buildDegradedCheck,
  isReadySubsystemId,
  passCheck,
} from "./doctor-subsystem-checks";

const FallbackReason = Schema.Literals(["occupied", "permission-denied", "unknown", "retained"]);
const FallbackSnapshot = Schema.Struct({
  mode: Schema.Literal("fallback"),
  httpPort: PortNumber,
  httpsPort: PortNumber,
  fallbackReasons: Schema.Union([
    Schema.Struct({ http: FallbackReason, https: Schema.optionalKey(FallbackReason) }),
    Schema.Struct({ http: Schema.optionalKey(FallbackReason), https: FallbackReason }),
  ]),
});
const AcquisitionSnapshot = Schema.Union([
  FallbackSnapshot,
  Schema.Struct({
    mode: Schema.Literal("needs-helper"),
    httpPort: Schema.optionalKey(PortNumber),
    httpsPort: Schema.optionalKey(PortNumber),
  }),
  Schema.Struct({ mode: Schema.Literals(["direct", "socket-helper"]) }),
]);
type AcquisitionSnapshot = typeof AcquisitionSnapshot.Type;
const decodeAcquisition = Schema.decodeUnknownOption(Schema.fromJsonString(AcquisitionSnapshot));

class RouterPortsNotRestored extends Schema.TaggedError<RouterPortsNotRestored>()("RouterPortsNotRestored", {
  message: Schema.String,
  remediation: Schema.NonEmptyString,
}) {}

const RESTORE_PORTS_REMEDIATION =
  "Run `lando setup` in a terminal, then run `lando doctor` to check the router.";
const URL_HINT = "Run lando info in the app to see its URL.";
const fallbackExplanation = {
  occupied: (protocol: string) => `The preferred ${protocol} port is in use by another program.`,
  "permission-denied": (protocol: string) => `Binding the preferred ${protocol} port was denied.`,
  unknown: (protocol: string) =>
    `Lando could not determine why the preferred ${protocol} port was unavailable.`,
  retained: (protocol: string) =>
    `The preferred ${protocol} port was free when Lando last checked, but Lando kept its previous selection.`,
} satisfies Record<typeof FallbackReason.Type, (protocol: string) => string>;

const fallbackNeedsAttention = ({ fallbackReasons }: typeof FallbackSnapshot.Type): boolean =>
  Object.values(fallbackReasons).some((reason) => reason !== "permission-denied");

const readAcquisitionSnapshot = Effect.fnUntraced(function* (): Effect.fn.Return<
  AcquisitionSnapshot | undefined
> {
  const paths = yield* Effect.serviceOption(PathsService);
  const fileSystem = yield* Effect.serviceOption(FileSystem);
  if (paths._tag === "None" || fileSystem._tag === "None") return undefined;
  const stateFile = join(
    paths.value.globalAppRoot,
    "proxy-traefik",
    "dynamic",
    ".lando-port-acquisition.json",
  );
  const text = yield* fileSystem.value
    .readText(stateFile)
    .pipe(Effect.catch(() => Effect.succeed(undefined)));
  if (text === undefined) return undefined;
  return Option.getOrUndefined(decodeAcquisition(text));
});

const acquisitionContext = (snapshot: AcquisitionSnapshot | undefined): Record<string, string> => {
  if (snapshot === undefined) return {};
  if (snapshot.mode !== "fallback") return { acquisitionMode: snapshot.mode };
  const { http, https } = snapshot.fallbackReasons;
  return {
    acquisitionMode: snapshot.mode,
    httpPort: String(snapshot.httpPort),
    httpsPort: String(snapshot.httpsPort),
    ...(http === undefined ? {} : { httpFallbackReason: http }),
    ...(https === undefined ? {} : { httpsFallbackReason: https }),
  };
};

const specForMode = (snapshot: AcquisitionSnapshot | undefined, running: boolean): SubsystemSpec => {
  if (snapshot === undefined) return PROXY_SPEC;
  const { mode } = snapshot;
  switch (mode) {
    case "needs-helper":
      return {
        ...PROXY_SPEC,
        manualRemediation: RESTORE_PORTS_REMEDIATION,
        automaticRemediation: `URLs carry :${snapshot.httpPort ?? ROUTER_LAST_RESORT_HTTP_PORT}/:${snapshot.httpsPort ?? ROUTER_LAST_RESORT_HTTPS_PORT}; run lando doctor --fix to enable 80/443 (admin access may be requested)`,
      };
    case "fallback": {
      if (!fallbackNeedsAttention(snapshot)) return PROXY_SPEC;
      const { http, https } = snapshot.fallbackReasons;
      const reasons = [http, https];
      const steps = [
        ...(reasons.includes("occupied") ? ["free any occupied preferred ports"] : []),
        ...(reasons.includes("unknown") ? ["check whether the unverified preferred ports can be bound"] : []),
      ];
      return {
        ...PROXY_SPEC,
        recovery: "manual",
        manualRemediation: [
          http === undefined ? undefined : fallbackExplanation[http]("HTTP"),
          https === undefined ? undefined : fallbackExplanation[https]("HTTPS"),
          `Lando ${running ? "is serving on" : "last selected"} HTTP :${snapshot.httpPort} and HTTPS :${snapshot.httpsPort}.`,
          URL_HINT,
          `To switch back to the preferred ports, ${steps.length === 0 ? "" : `${steps.join(" and ")}, then `}run lando setup.`,
        ]
          .filter((sentence) => sentence !== undefined)
          .join(" "),
      };
    }
    case "direct":
    case "socket-helper":
      return PROXY_SPEC;
    default: {
      const exhaustive: never = mode;
      return exhaustive;
    }
  }
};

/** The router's finding, and under `--fix` the fix doctor runs once its section progress is done. */
export interface ProxyCheck {
  readonly finding: DoctorFinding;
  readonly fix?: DoctorDeferredFix;
}

export const buildProxyCheck = Effect.fnUntraced(function* (
  proxy: typeof RouterService.Service,
  fix: boolean,
): Effect.fn.Return<ProxyCheck, never> {
  const unavailable = unavailableRouterReason(proxy);
  if (unavailable !== undefined)
    // Setup cannot select a router either, so the selection failure is the only actionable fix.
    return {
      finding: yield* buildDegradedCheck(
        {
          ...PROXY_SPEC,
          recovery: "manual",
          manualRemediation: `${unavailable.message} ${unavailable.remediation}`,
          manualCommand: null,
        },
        { subsystem: "router", subsystemId: proxy.id, ready: "false", routerId: unavailable.proxyId },
        fix,
      ),
    };
  const status = yield* Effect.result(proxy.status);
  const state = Result.isSuccess(status) ? status.success.state : undefined;
  const snapshot = yield* readAcquisitionSnapshot();
  const running = isReadySubsystemId(proxy.id) && state === "running";
  const context = {
    subsystem: "router",
    subsystemId: proxy.id,
    ready: String(running),
    ...(state === undefined ? {} : { state }),
  };
  const spec = specForMode(snapshot, running);
  if (running && spec.recovery === "automatic" && snapshot?.mode !== "needs-helper") {
    return {
      finding: passCheck(spec, {
        ...context,
        ...acquisitionContext(snapshot),
        ...(snapshot?.mode === "fallback" ? { urlHint: URL_HINT } : {}),
      }),
    };
  }
  const finding = yield* buildDegradedCheck(
    spec,
    { ...context, ...acquisitionContext(snapshot) },
    fix && spec.recovery === "manual",
    undefined,
    spec.recovery === "automatic" && Result.isFailure(status) ? status.failure : undefined,
  );
  if (!fix || spec.recovery !== "automatic") return { finding };

  const repair = Effect.fnUntraced(function* () {
    let after: AcquisitionSnapshot | undefined;
    let liveState: string | undefined;
    const finding = yield* buildDegradedCheck(spec, context, true, () =>
      Effect.gen(function* () {
        const defaultDomain = yield* resolveProxyDefaultDomain;
        const { router, routerPin } = yield* resolveRouterConfigForApp();
        const config = { defaultDomain, router, routerPin };
        yield* Effect.scoped(
          Effect.gen(function* () {
            // Doctor has no `--yes`: the helper is installed only after a terminal answer.
            const run = yield* approveHostChanges({
              command: "doctor",
              proposals: yield* proxy.planHostChanges?.(config) ?? Effect.succeed([]),
              yes: false,
              optInFlags: new Set(),
              interaction: yield* askingInteraction(
                Option.getOrUndefined(yield* Effect.serviceOption(InteractionService)),
                false,
              ),
              privilege: Option.getOrUndefined(yield* Effect.serviceOption(PrivilegeService)),
            });
            yield* proxy.setup(config, { intent: "configure", hostChanges: run.applier });
          }),
        );
        after = yield* readAcquisitionSnapshot();
        const live = yield* Effect.result(proxy.status);
        liveState = Result.isSuccess(live) ? live.success.state : undefined;
        const fallbackStopped = after?.mode === "fallback" && liveState !== "running";
        if (
          fallbackStopped ||
          after?.mode === "needs-helper" ||
          (after?.mode === "fallback" && (snapshot?.mode === "needs-helper" || fallbackNeedsAttention(after)))
        ) {
          return yield* new RouterPortsNotRestored({
            message: fallbackStopped
              ? "Router is not running after setup."
              : "Router is still serving on high ports after setup.",
            remediation: RESTORE_PORTS_REMEDIATION,
          });
        }
      }),
    );
    const settledContext = {
      ...finding.context,
      ...acquisitionContext(after ?? snapshot),
      ...(liveState === undefined ? {} : { state: liveState }),
    };
    if (after?.mode !== "fallback") return { ...finding, context: settledContext };
    const ready = isReadySubsystemId(proxy.id) && liveState === "running";
    const liveContext = { ...settledContext, state: liveState ?? "unknown", ready: String(ready) };
    const fallbackSpec = specForMode(after, ready);
    if (fallbackSpec.recovery === "manual") {
      const { solutions } = yield* buildDegradedCheck(fallbackSpec, liveContext, false);
      return { ...finding, context: liveContext, solutions };
    }
    // A running permission-only fallback needs no remedy, but cannot turn a failed repair into a pass.
    if (ready) return { ...finding, context: { ...liveContext, urlHint: URL_HINT }, solutions: [] };
    return { ...finding, context: liveContext };
  });
  // Installing the helper asks first and may need sudo, so doctor runs it after its progress tree.
  return {
    finding,
    fix: yield* deferDoctorHostFix(
      spec.name,
      Effect.map(repair(), (settled) => [settled]),
    ),
  };
});
