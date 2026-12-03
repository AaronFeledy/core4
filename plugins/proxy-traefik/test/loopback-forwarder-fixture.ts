import { hostChangeStepRunner, makeHostChangeApplier } from "@lando/engine/host-changes/apply";
import type { ProxyConfig } from "@lando/sdk/schema";
import type { ProcessRunner } from "@lando/sdk/services";
import { Effect, Stream } from "effect";
import type { ForwarderHost } from "../src/loopback-forwarder-host.ts";
import { makeLoopbackForwarderHostMaintainer } from "../src/loopback-forwarder-host-maintainer.ts";
import { readAcquisitionState } from "../src/port-acquisition-record.ts";
import { makeTraefikRouterService } from "../src/proxy.ts";
import type { TraefikProxyDependencies } from "../src/proxy-types.ts";
import { makeHarness } from "./proxy-tls-harness.ts";

export const forwarderFixture = (
  host: ForwarderHost,
  root: string,
  options: Pick<TraefikProxyDependencies, "probeBind" | "probeForward"> & {
    readonly config?: ProxyConfig;
    readonly onPublish?: (ports: readonly [number, number]) => Effect.Effect<void, unknown>;
  } = {},
) => {
  const fixture = makeHarness();
  const config = options.config ?? { defaultDomain: "lndo.site" };
  const paths = { platform: "darwin" as const, globalAppRoot: `${root}/global`, userDataRoot: root };
  const { probeForward: _, ...base } = fixture.dependencies;
  const published: Array<readonly [number, number]> = [];
  const dependencies: TraefikProxyDependencies = {
    ...base,
    paths,
    loopbackForwarder: host,
    probeBind:
      options.probeBind ??
      ((address, port) =>
        Effect.succeed(
          address === "127.0.0.1" && (port === 80 || port === 443)
            ? { kind: "EACCES", code: "EACCES" }
            : { kind: "success" },
        )),
    ...(options.probeForward === undefined ? {} : { probeForward: options.probeForward }),
    globalApp: {
      ownedPublishPorts: (_service, ports) =>
        Effect.sync(() => ports.filter((port) => published.at(-1)?.includes(port) === true)),
      ensureRunning: Effect.fnUntraced(function* () {
        const state = yield* readAcquisitionState(base.fileSystem, paths);
        if (state === undefined) return yield* Effect.die("Expected staged port publication.");
        const pair = [state.bindHttpPort ?? state.httpPort, state.bindHttpsPort ?? state.httpsPort] as const;
        published.push(pair);
        yield* options.onPublish?.(pair) ?? Effect.void;
        return [];
      }),
    },
  };
  const router = makeTraefikRouterService(dependencies);
  const runner = {
    run: ({ args }) => host.shell(args[1] ?? "").pipe(Effect.orDie),
    stream: () => Stream.empty,
    streamWithExit: () => Stream.empty,
  } satisfies typeof ProcessRunner.Service;
  const plan = router.planHostChanges?.(config) ?? Effect.succeed([]);
  const approve = Effect.map(plan, (proposals) =>
    makeHostChangeApplier({
      proposals,
      approved: new Set(proposals.map(({ change }) => change.id)),
      runner,
      redact: (text) => text,
    }),
  );
  const maintainer = makeLoopbackForwarderHostMaintainer(() => host);
  const uninstallInput = { platform: "darwin" as const, userDataRoot: root, receipts: [] };
  const uninstall = Effect.gen(function* () {
    const [step] = yield* maintainer.uninstall.plan(uninstallInput);
    if (step?.change === undefined) return { outcome: step?.status };
    return yield* maintainer.uninstall.execute({
      ...uninstallInput,
      step,
      run: hostChangeStepRunner(step.change, { runner, redact: (text) => text }),
    });
  });
  return { router, approve, config, plan, uninstall, published, dependencies };
};
