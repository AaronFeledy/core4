import { causePublishRefusal } from "@lando/sdk/command-result";
import { runProbe } from "@lando/sdk/probe";
import type { HostChangeApplier } from "@lando/sdk/services";
import { Cause, Duration, Effect, Exit } from "effect";
import { TRAEFIK_DIAGNOSTICS_ID } from "./diagnostics.ts";
import {
  configureLoopbackForwarder,
  forwarderPreparationNotice,
  reuseLoopbackForwarder,
} from "./loopback-forwarder-setup.ts";
import {
  DEFAULT_BACKEND_HTTPS_TRY_LIST,
  DEFAULT_BACKEND_HTTP_TRY_LIST,
  type EngineVerdict,
} from "./port-acquisition.ts";
import { probeTcpOpen } from "./port-acquisition-bind.ts";
import { persistPortAcquisition } from "./port-acquisition-state.ts";
import type { PublishEngine, TraefikProxyDependencies } from "./proxy-types.ts";
import { routerProbeHost } from "./router-bind-address.ts";

export const serveRouterPorts = Effect.fn("TraefikRouter.servePorts")(function* (
  dependencies: TraefikProxyDependencies,
  options: {
    readonly rescan: boolean;
    readonly engine: PublishEngine | undefined;
    readonly prepareConfig: Effect.Effect<void, unknown>;
    readonly forwarderApproval?: HostChangeApplier;
  },
) {
  const { engine, rescan } = options;
  const { loopbackForwarder: host, paths } = dependencies;
  const mac =
    paths.platform === "darwin" && paths.userDataRoot !== undefined && host !== undefined
      ? { dependencies, host, root: paths.userDataRoot }
      : undefined;
  if (mac !== undefined) {
    const serving = yield* reuseLoopbackForwarder(dependencies, mac.host, mac.root);
    if (serving !== undefined) {
      yield* options.prepareConfig;
      return serving;
    }
    yield* options.prepareConfig;
  }
  // Every failed attempt excludes at least one publication for this run only.
  const verdicts = new Map<number, EngineVerdict>();
  while (true) {
    const decision = yield* persistPortAcquisition(dependencies, {
      ...(engine === undefined ? {} : { engine }),
      rescan: rescan || verdicts.size > 0,
      verdicts,
      ...(options.forwarderApproval === undefined ? {} : { forwarderApproval: options.forwarderApproval }),
    });
    if (mac === undefined && verdicts.size === 0) yield* options.prepareConfig;
    const fallback =
      mac === undefined || decision.mode !== "fallback"
        ? decision
        : ((yield* configureLoopbackForwarder({
            ...mac,
            fallback: decision,
            ...(engine === undefined ? {} : { engine }),
            ...(options.forwarderApproval === undefined ? {} : { approval: options.forwarderApproval }),
          })) ?? (yield* forwarderPreparationNotice({ ...mac, fallback: decision })));
    if (fallback.mode === "socket-helper" && mac !== undefined) return fallback;
    if (decision.routerServing) return decision;
    const started = yield* Effect.exit(
      dependencies.globalApp.ensureRunning(["traefik", TRAEFIK_DIAGNOSTICS_ID]),
    );
    if (Exit.isSuccess(started)) {
      const probe = dependencies.probeTcpOpen ?? probeTcpOpen;
      const unanswered = yield* Effect.filter(decision.speculative, (port) =>
        runProbe(
          {
            id: "proxy-traefik-engine-publication",
            policy: { maxAttempts: 20, delay: Duration.millis(50), timeout: Duration.seconds(5) },
            classify: { success: (open) => (open === true ? "green" : "yellow"), failure: () => "red" },
          },
          probe(routerProbeHost(decision.fingerprint.bindAddress), port),
        ).pipe(Effect.map((result) => result.outcome !== "green")),
      );
      if (unanswered.length === 0) return fallback;
      for (const port of unanswered) verdicts.set(port, "unknown");
      continue;
    }

    const [failure, extra] = started.cause.reasons;
    if (failure === undefined || !Cause.isFailReason(failure) || extra !== undefined) {
      return yield* Effect.failCause(started.cause);
    }
    const refusal = causePublishRefusal(failure.error, "traefik");
    const refused = refusal?.hostPorts.filter((port) => decision.publishPorts.includes(port)) ?? [];
    if (refusal !== undefined && refused.length > 0) {
      for (const port of refused) verdicts.set(port, refusal.reason);
      const threshold = refusal.unprivilegedPortStart;
      if (threshold !== undefined) {
        for (const port of [
          ...decision.fingerprint.http,
          ...decision.fingerprint.https,
          ...DEFAULT_BACKEND_HTTP_TRY_LIST,
          ...DEFAULT_BACKEND_HTTPS_TRY_LIST,
        ]) {
          if (port < threshold) verdicts.set(port, "permission-denied");
        }
      }
    } else if (refusal === undefined && decision.speculative.length > 0) {
      for (const port of decision.speculative) verdicts.set(port, "unknown");
    } else {
      return yield* Effect.failCause(started.cause);
    }
  }
});
