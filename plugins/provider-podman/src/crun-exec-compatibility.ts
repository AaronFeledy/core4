import {
  CRUN_EXEC_OOM_SCORE_ADJ_ISSUE,
  CRUN_EXEC_OOM_SCORE_ADJ_REMEDIATION,
  type CrunExecIncompatibility,
  crunExecIncompatibility,
} from "@lando/container-runtime/podman/crun-exec-oom-score-adj";
import { MessageWarnEvent } from "@lando/sdk/events";
import type {
  PluginDoctorCheckContribution,
  PluginDoctorCheckInput,
  PluginDoctorReport,
} from "@lando/sdk/plugins";
import type { EventService } from "@lando/sdk/services";
import { type Context, DateTime, Effect } from "effect";

export const CRUN_ROOTLESS_EXEC_CHECK_ID = "crun-rootless-exec";

const warningReport = (incompatibility: CrunExecIncompatibility): PluginDoctorReport => ({
  name: CRUN_ROOTLESS_EXEC_CHECK_ID,
  status: "warn",
  severity: "warn",
  runtimeStatus: incompatibility.message,
  runtime: { running: true, version: incompatibility.podmanVersion },
  context: {
    providerId: "podman",
    providerKind: "user-installed",
    podmanVersion: incompatibility.podmanVersion,
    crunVersion: incompatibility.crunVersion,
    issue: CRUN_EXEC_OOM_SCORE_ADJ_ISSUE,
  },
  solutions: [
    {
      kind: "manual",
      description: CRUN_EXEC_OOM_SCORE_ADJ_REMEDIATION,
      command: "lando setup --provider=lando",
    },
  ],
});

export const makeCrunRootlessExecCheck = (
  readInfo: (input: PluginDoctorCheckInput) => Effect.Effect<unknown, unknown>,
): PluginDoctorCheckContribution => ({
  id: CRUN_ROOTLESS_EXEC_CHECK_ID,
  run: (input) => {
    if (input.providerId !== "podman") return Effect.succeed([]);
    return readInfo(input).pipe(
      Effect.map((info) => {
        const incompatibility = crunExecIncompatibility(info);
        return incompatibility === undefined ? [] : [warningReport(incompatibility)];
      }),
      Effect.catch(() => Effect.succeed([])),
    );
  },
});

export const crunExecIncompatibilityWarning = (
  incompatibility: CrunExecIncompatibility | undefined,
  events: Pick<Context.Service.Shape<typeof EventService>, "publish"> | undefined,
): Effect.Effect<void> =>
  incompatibility === undefined || events === undefined
    ? Effect.void
    : DateTime.now.pipe(
        Effect.flatMap((timestamp) =>
          events.publish(
            MessageWarnEvent.make({
              body: `${incompatibility.message} ${CRUN_EXEC_OOM_SCORE_ADJ_REMEDIATION}`,
              timestamp,
            }),
          ),
        ),
        Effect.catch(() => Effect.void),
      );
