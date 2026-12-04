import type { ExecutableCommandSpec } from "@lando/sdk/plugins";
import { commandStdioRequest } from "./command-stdio";
import type { OclifFlagDefinition } from "./compiled-argv";
import type { CommandTokens } from "./invocation";
import { bindCommandPositionals, parseCommandTokens } from "./parsed-command-tokens";

/** Decide CLI diagnostic routing without granting a stream or invoking a command parser. */
export const commandRequestsPayloadStdout = (
  spec: Pick<ExecutableCommandSpec, "args" | "strict">,
  tokens: CommandTokens,
  flags: Readonly<Record<string, OclifFlagDefinition>>,
): boolean => {
  if (!Object.values(spec.args ?? {}).some((arg) => arg.stdio === "stdout")) return false;
  const { positionals } = parseCommandTokens(tokens, flags, { strict: spec.strict !== false });
  return commandStdioRequest(spec, bindCommandPositionals(positionals, spec.args).args).stdout === true;
};
