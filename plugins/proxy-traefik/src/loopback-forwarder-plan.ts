import { mapFailures } from "@lando/sdk/command-result";
import { HostChangeFailedError, HostChangeStaleError } from "@lando/sdk/errors";
import { HostChangeId } from "@lando/sdk/schema";
import type { HostChangeProposal } from "@lando/sdk/services";
import { Effect, Result } from "effect";
import { type ForwarderHost, inspectForwarder, withForwarderLock } from "./loopback-forwarder-host.ts";
import { FORWARDER_PORTS, FORWARDER_SCHEMES } from "./loopback-forwarder-plist.ts";
import { forwarderStep, installForwarderScript, undoForwarderInstall } from "./loopback-forwarder-script.ts";
import { chooseHelperBindPorts, probeBind } from "./port-acquisition.ts";
import { probeCurrent, resolveTryLists } from "./port-acquisition-helpers.ts";
import { ownedRouterPorts } from "./port-acquisition-ownership.ts";
import type { TraefikProxyDependencies } from "./proxy-types.ts";

export const LOOPBACK_FORWARDER_CHANGE = HostChangeId.make("proxy-traefik:install-loopback-forwarder");

export const usesDefaultForwarderPorts = (lists: ReturnType<typeof resolveTryLists>) =>
  lists.bindAddress === "127.0.0.1" &&
  lists.httpTryList[0] === FORWARDER_PORTS.http &&
  lists.httpsTryList[0] === FORWARDER_PORTS.https;

type PlanningInput = {
  readonly dependencies: TraefikProxyDependencies;
  readonly host: ForwarderHost;
  readonly root: string;
};

const planForwarder = Effect.fnUntraced(function* ({ dependencies, host, root }: PlanningInput) {
  const lists = resolveTryLists(dependencies);
  if (!usesDefaultForwarderPorts(lists)) return undefined;
  const snapshot = yield* inspectForwarder(host, root);
  if (
    snapshot.ownership === "unmarked" ||
    snapshot.ownership === "malformed" ||
    snapshot.ownership === "other-root"
  )
    return undefined;
  const probed = yield* probeCurrent(dependencies, lists);
  const bind = dependencies.probeBind ?? probeBind;
  for (const scheme of FORWARDER_SCHEMES) {
    if (snapshot.entries.some(({ agent, job }) => agent.scheme === scheme && job === "loaded")) continue;
    const preferred = probed[scheme].bind;
    if (preferred.kind !== "EACCES") return undefined;
    if ((yield* bind("0.0.0.0", FORWARDER_PORTS[scheme])).kind !== "success") return undefined;
  }
  const occupied = [...Object.entries(probed.httpBinds), ...Object.entries(probed.httpsBinds)]
    .filter(([, outcome]) => outcome.kind === "EADDRINUSE")
    .map(([port]) => Number(port));
  const ownedPorts = yield* ownedRouterPorts(dependencies, occupied);
  const candidate = Result.try(() =>
    chooseHelperBindPorts({ httpBinds: probed.httpBinds, httpsBinds: probed.httpsBinds, ownedPorts }),
  );
  if (Result.isFailure(candidate)) return undefined;
  const hops = { http: candidate.success.bindHttpPort, https: candidate.success.bindHttpsPort };
  if (
    snapshot.ownership === "owned" &&
    snapshot.hops?.http === hops.http &&
    snapshot.hops.https === hops.https
  )
    return undefined;
  return {
    hops,
    script: installForwarderScript(host, snapshot, hops),
    undo: undoForwarderInstall(host, snapshot, hops),
    takeover: snapshot.ownership === "missing-root",
  };
});

const stale = () =>
  new HostChangeStaleError({
    changeId: LOOPBACK_FORWARDER_CHANGE,
    reason: "The agent files, jobs, or port availability changed.",
    message: "The macOS loopback forwarder changed after setup planned it, so Lando kept its fallback ports.",
    remediation: "Run `lando setup` again to plan the change.",
  });

export const planLoopbackForwarder = Effect.fn("LoopbackForwarder.plan")(function* (
  input: PlanningInput,
): Effect.fn.Return<HostChangeProposal | undefined, unknown> {
  const plan = yield* planForwarder(input);
  if (plan === undefined) return undefined;
  return {
    change: {
      id: LOOPBACK_FORWARDER_CHANGE,
      owner: "@lando/proxy-traefik",
      stage: "proxy",
      summary: plan.takeover
        ? "Take over the macOS loopback forwarder"
        : "Install the macOS loopback forwarder",
      reason:
        "Serve ports 80 and 443 on this Mac without administrator access. The forwarder listens only on 127.0.0.1.",
      consent: "standard",
      persistent: true,
      requirement: "recommended",
      details: { httpTarget: String(plan.hops.http), httpsTarget: String(plan.hops.https) },
      steps: [forwarderStep("install", plan.script)],
      undo: {
        _tag: "steps",
        consent: "standard",
        summary: "Unload the owned jobs and remove the two LaunchAgents",
        steps: [forwarderStep("remove", plan.undo)],
      },
    },
    apply: (steps) =>
      withForwarderLock(
        input.host,
        Effect.gen(function* () {
          const fresh = yield* planForwarder(input).pipe(Effect.catch(() => Effect.succeed(undefined)));
          if (fresh?.script !== plan.script) return yield* stale();
          const result = yield* steps.run("install");
          if (result.exitCode === 73) return yield* stale();
          if (result.exitCode !== 0)
            return yield* new HostChangeFailedError({
              changeId: LOOPBACK_FORWARDER_CHANGE,
              stepId: "install",
              message: "Could not write the macOS loopback forwarder's LaunchAgents.",
              exitCode: result.exitCode,
              remediation: "Check your LaunchAgents directory and rerun `lando setup`.",
            });
          return { changed: true };
        }),
      ).pipe(mapFailures((cause) => (cause._tag === "StateStoreError" ? stale() : cause))),
  };
});
