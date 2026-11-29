import {
  COMMAND_SUPERVISION_EXTENSION_KEY,
  COMMAND_SUPERVISION_MODE,
  type ServiceSupervisionMode,
  commandSupervisionStopIssue,
  sameServiceCommand,
} from "@lando/container-runtime/command-supervision";
import { LandofileValidationError } from "@lando/sdk/errors";
import { type ServiceName, type ServicePlan, validationIssue } from "@lando/sdk/schema";

interface StampCommandSupervisionInput {
  readonly base: "l337" | "lando";
  readonly init: boolean | undefined;
  /** The author's Landofile `command:`, after type normalization and launcher lowering. */
  readonly authoredCommand: ServicePlan["command"] | undefined;
  /** The command the composed service will actually run. */
  readonly command: ServicePlan["command"] | undefined;
  readonly appRoot: string;
  readonly name: ServiceName;
  readonly extensions: ServicePlan["extensions"];
}

const commandSupervisionMode = (input: StampCommandSupervisionInput): ServiceSupervisionMode | undefined => {
  if (input.base !== "lando" || input.init !== true) return undefined;
  if (!input.authoredCommand?.length || !input.command?.length) return undefined;
  return sameServiceCommand(input.authoredCommand, input.command) ? COMMAND_SUPERVISION_MODE : undefined;
};

// Reject invalid stop settings during planning, before a restart can stop the service.
export const stampCommandSupervision = (
  input: StampCommandSupervisionInput,
): ServicePlan["extensions"] | LandofileValidationError => {
  const mode = commandSupervisionMode(input);
  if (mode !== undefined) {
    const issue = commandSupervisionStopIssue({ name: input.name, extensions: input.extensions });
    if (issue !== undefined) {
      const path = ["services", String(input.name), issue.field];
      return new LandofileValidationError({
        file: input.appRoot,
        message: issue.message,
        remediation: issue.remediation,
        issues: [{ ...validationIssue(path, issue.message), suggestion: issue.remediation }],
      });
    }
  }
  return mode === undefined
    ? input.extensions
    : { ...input.extensions, [COMMAND_SUPERVISION_EXTENSION_KEY]: mode };
};
