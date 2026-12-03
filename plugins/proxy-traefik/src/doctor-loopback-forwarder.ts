import type { PluginDoctorCheckContribution, PluginDoctorReport } from "@lando/sdk/plugins";
import { Effect } from "effect";
import { inspectForwarder, userForwarderHost } from "./loopback-forwarder-host.ts";
import { FORWARDER_PROGRAM } from "./loopback-forwarder-plist.ts";
import { checkForwarderResponse } from "./loopback-forwarder-readiness.ts";

const NAME = "loopback-forwarder";
const report = (runtimeStatus: string, ownership: string, serving: boolean): PluginDoctorReport => ({
  name: NAME,
  status: serving ? "pass" : "warn",
  severity: serving ? "info" : "warn",
  runtimeStatus,
  context: { ownership },
  solutions: serving
    ? []
    : [
        {
          kind: "manual",
          description:
            "Run `lando setup` in a terminal to check whether Lando can install or repair the loopback forwarder.",
          command: "lando setup",
        },
      ],
});

export const makeLoopbackForwarderDoctor = (
  host = userForwarderHost,
  probe = checkForwarderResponse,
): PluginDoctorCheckContribution => ({
  id: NAME,
  run: Effect.fn("LoopbackForwarder.doctor")(function* (input): Effect.fn.Return<
    readonly PluginDoctorReport[]
  > {
    if (input.platform !== "darwin" || input.userDataRoot === undefined) return [];
    const localHost = host();
    const program = yield* localHost.exists(FORWARDER_PROGRAM).pipe(Effect.option);
    if (program._tag === "Some" && !program.value)
      return [report(`The macOS forwarder program ${FORWARDER_PROGRAM} is missing`, "unavailable", false)];
    const snapshot = yield* inspectForwarder(localHost, input.userDataRoot).pipe(Effect.option);
    if (snapshot._tag === "None") return [report("Could not inspect the LaunchAgents", "unknown", false)];
    const { ownership, loaded } = snapshot.value;
    switch (ownership) {
      case "owned":
      case "other-root": {
        const serving = loaded && (yield* probe(undefined));
        const finding = report(
          serving
            ? ownership === "owned"
              ? "Loaded and forwarding"
              : "Another Lando data root is forwarding"
            : loaded
              ? "Loaded but not forwarding to Traefik"
              : "Both LaunchAgents are not loaded",
          ownership,
          serving,
        );
        return [
          {
            ...finding,
            context: {
              ...finding.context,
              ...Object.fromEntries(
                snapshot.value.entries.flatMap(({ agent, lastExitCode }) =>
                  serving || lastExitCode === undefined
                    ? []
                    : [[`${agent.scheme}LastExitCode`, String(lastExitCode)]],
                ),
              ),
            },
          },
        ];
      }
      case "absent":
        return [report("The loopback forwarder is not installed", ownership, false)];
      case "missing-root":
        return [
          report("The previous Lando data root is gone; setup can offer to take over", ownership, false),
        ];
      case "unmarked":
        return [
          report("The LaunchAgents have unknown ownership; Lando leaves them unchanged", ownership, false),
        ];
    }
  }),
});
