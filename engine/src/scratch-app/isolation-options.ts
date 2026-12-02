import { ScratchAppError, ScratchIsolationConflictError } from "@lando/sdk/errors";
import {
  type IsolateMode,
  type PortablePath,
  containerDestinationRefusalMessage,
  parseContainerDestination,
} from "@lando/sdk/schema";
import type { ScratchAcquireInput } from "@lando/sdk/services";
import { Result } from "effect";

export interface ScratchIsolation {
  readonly mode: IsolateMode;
  readonly cwdTarget: PortablePath | undefined;
  readonly overridesForkDefault: boolean;
}

export const resolveScratchIsolation = (
  source: ScratchAcquireInput["source"],
  options: Pick<ScratchAcquireInput, "isolate" | "mountCwd">,
): Result.Result<ScratchIsolation, ScratchIsolationConflictError | ScratchAppError> => {
  const explicit = options.isolate === "none" ? "cwd" : options.isolate;
  const requestedTarget = options.mountCwd?.target;
  const bare = options.mountCwd !== undefined && requestedTarget === undefined;
  if (bare && (explicit === "full" || explicit === "baked")) {
    return Result.fail(
      new ScratchIsolationConflictError({
        message: `Bare --mount-cwd and --isolate=${explicit} cannot be combined.`,
        flags: ["--mount-cwd", `--isolate=${explicit}`],
        remediation:
          "Use --isolate=cwd to rebind app-relative mounts, or --mount-cwd=<path> to add one bind without changing isolation.",
      }),
    );
  }
  let cwdTarget: PortablePath | undefined;
  if (requestedTarget !== undefined) {
    const destination = parseContainerDestination(requestedTarget);
    if (!destination.ok) {
      return Result.fail(
        new ScratchAppError({
          operation: "acquire",
          message: `Invalid --mount-cwd destination. ${containerDestinationRefusalMessage(destination.reason, requestedTarget)}`,
          remediation: "Pass an absolute container path other than /, for example --mount-cwd=/app.",
        }),
      );
    }
    cwdTarget = destination.value;
  }
  const defaultMode = source.kind === "fork" ? "full" : "baked";
  return Result.succeed({
    mode: explicit ?? (bare ? "cwd" : defaultMode),
    cwdTarget,
    overridesForkDefault: defaultMode === "full" && bare && explicit === undefined,
  });
};
