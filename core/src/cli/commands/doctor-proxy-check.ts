import { unavailableRouterReason } from "@lando/engine/subsystems/proxy/api";
import type { RouterFallbackReason, RouterPortSelection, RouterSchemeSelection } from "@lando/sdk/schema";
import { InteractionService, PathsService, PrivilegeService, type RouterService } from "@lando/sdk/services";
import { Effect, Option, Result, Schema } from "effect";
import { approveHostChanges, askingInteraction } from "../host-changes/approve";
import type { DoctorFinding } from "./doctor-contract";
import { type DoctorDeferredFix, deferDoctorHostFix } from "./doctor-host-fix";
import {
  fallbackNeedsAttention,
  planDoctorLoopbackForwarder,
  resolveProxyRepairConfig,
} from "./doctor-proxy-host-plan";
import {
  PROXY_SPEC,
  type SubsystemSpec,
  buildDegradedCheck,
  isReadySubsystemId,
  passCheck,
} from "./doctor-subsystem-checks";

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
} satisfies Record<RouterFallbackReason, (protocol: string) => string>;

const explainFallback = ({ fallbackReason, refusedBy }: RouterSchemeSelection, protocol: string) =>
  fallbackReason === undefined
    ? undefined
    : fallbackReason === "permission-denied" && refusedBy === "engine"
      ? `The container engine refused to publish the preferred ${protocol} port.`
      : fallbackExplanation[fallbackReason](protocol);

const acquisitionContext = (selection: RouterPortSelection | undefined): Record<string, string> => {
  if (selection === undefined) return {};
  if (selection.mode !== "fallback") return { acquisitionMode: selection.mode };
  const { http, https } = selection;
  return {
    acquisitionMode: selection.mode,
    httpPort: String(http.port),
    httpsPort: String(https.port),
    ...(http.fallbackReason === undefined ? {} : { httpFallbackReason: http.fallbackReason }),
    ...(https.fallbackReason === undefined ? {} : { httpsFallbackReason: https.fallbackReason }),
    ...(http.refusedBy === "engine" ? { httpRefusedBy: http.refusedBy } : {}),
    ...(https.refusedBy === "engine" ? { httpsRefusedBy: https.refusedBy } : {}),
  };
};

const specForMode = (
  selection: RouterPortSelection | undefined,
  running: boolean,
  mac = false,
): SubsystemSpec => {
  if (selection === undefined) return PROXY_SPEC;
  const { mode, http, https } = selection;
  switch (mode) {
    case "needs-helper":
      return {
        ...PROXY_SPEC,
        manualRemediation: RESTORE_PORTS_REMEDIATION,
        automaticRemediation: `URLs carry :${http.port}/:${https.port}; run lando doctor --fix to enable 80/443 (${mac ? "Lando asks first" : "admin access may be requested"})`,
      };
    case "fallback": {
      if (!fallbackNeedsAttention(selection)) return PROXY_SPEC;
      const reasons = [http.fallbackReason, https.fallbackReason];
      const steps = [
        ...(reasons.includes("occupied") ? ["free any occupied preferred ports"] : []),
        ...(reasons.includes("unknown") ? ["check whether the unverified preferred ports can be bound"] : []),
      ];
      return {
        ...PROXY_SPEC,
        recovery: "manual",
        manualRemediation: [
          explainFallback(http, "HTTP"),
          explainFallback(https, "HTTPS"),
          `Lando ${running ? "is serving on" : "last selected"} HTTP :${http.port} and HTTPS :${https.port}.`,
          URL_HINT,
          `To switch back to the preferred ports, ${steps.length === 0 ? "" : `${steps.join(" and ")}, then `}run lando setup.`,
        ]
          .filter((sentence) => sentence !== undefined)
          .join(" "),
      };
    }
    case "direct":
    case "helper":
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
  const readSelection =
    proxy.portSelection?.pipe(Effect.catch(() => Effect.succeed(undefined))) ?? Effect.succeed(undefined);
  const selection = yield* readSelection;
  const paths = Option.getOrUndefined(yield* Effect.serviceOption(PathsService));
  const mac = paths?.platform === "darwin";
  const pendingForwarder = fix && mac ? yield* planDoctorLoopbackForwarder(proxy, selection) : undefined;
  const running = isReadySubsystemId(proxy.id) && state === "running";
  const context = {
    subsystem: "router",
    subsystemId: proxy.id,
    ready: String(running),
    ...(state === undefined ? {} : { state }),
  };
  const spec =
    pendingForwarder === undefined
      ? specForMode(selection, running, mac)
      : {
          ...PROXY_SPEC,
          automaticRemediation:
            "Run lando doctor --fix to install the macOS loopback forwarder (Lando asks first).",
        };
  if (
    running &&
    spec.recovery === "automatic" &&
    selection?.mode !== "needs-helper" &&
    pendingForwarder === undefined
  ) {
    return {
      finding: passCheck(spec, {
        ...context,
        ...acquisitionContext(selection),
        ...(selection?.mode === "fallback" ? { urlHint: URL_HINT } : {}),
      }),
    };
  }
  const finding = yield* buildDegradedCheck(
    spec,
    { ...context, ...acquisitionContext(selection) },
    fix && spec.recovery === "manual",
    undefined,
    spec.recovery === "automatic" && Result.isFailure(status) ? status.failure : undefined,
  );
  if (!fix || spec.recovery !== "automatic") return { finding };

  const repair = Effect.fnUntraced(function* () {
    let after: RouterPortSelection | undefined;
    let liveState: string | undefined;
    const finding = yield* buildDegradedCheck(spec, context, true, () =>
      Effect.gen(function* () {
        const config = pendingForwarder?.config ?? (yield* resolveProxyRepairConfig);
        yield* Effect.scoped(
          Effect.gen(function* () {
            // Doctor has no `--yes`: the helper is installed only after a terminal answer.
            const run = yield* approveHostChanges({
              command: "doctor",
              proposals:
                pendingForwarder?.proposals ?? (yield* proxy.planHostChanges?.(config) ?? Effect.succeed([])),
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
        after = yield* readSelection;
        const live = yield* Effect.result(proxy.status);
        liveState = Result.isSuccess(live) ? live.success.state : undefined;
        const fallbackStopped = after?.mode === "fallback" && liveState !== "running";
        if (
          fallbackStopped ||
          after?.mode === "needs-helper" ||
          (after?.mode === "fallback" &&
            (pendingForwarder !== undefined ||
              selection?.mode === "needs-helper" ||
              fallbackNeedsAttention(after)))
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
      ...acquisitionContext(after ?? selection),
      ...(liveState === undefined ? {} : { state: liveState }),
    };
    if (after?.mode !== "fallback") return { ...finding, context: settledContext };
    const ready = isReadySubsystemId(proxy.id) && liveState === "running";
    const liveContext = { ...settledContext, state: liveState ?? "unknown", ready: String(ready) };
    const fallbackSpec = specForMode(after, ready, mac);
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
