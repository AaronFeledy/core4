import { Cause, Effect, Layer } from "effect";
import type { CliInvocationContext } from "../runtime/invocation-context";
import { runCompiledCommand, setActiveRendererMode, setActiveResultFormat } from "./compiled-runtime";
import { type InvocationHead, resolveInvocationHead } from "./invocation";
import { resolveLogLevel } from "./log-level-selection";
import { setActiveLogLevel } from "./renderer-mode-state";
import { preCommandOutputMode } from "./spec/command-boundary";

export const inferFailurePayloadStdout = async (
  argv: ReadonlyArray<string>,
  head: InvocationHead = resolveInvocationHead(argv),
): Promise<boolean> => (await import("./failure-payload-stdout")).failurePayloadStdout(argv, head);

export interface InvocationFailureOutput {
  readonly globals: ReadonlyArray<string>;
  /** On a refusal, after-name tokens can affect only the output mode. */
  readonly outputArgv?: ReadonlyArray<string>;
  readonly configRenderer: string | undefined;
  /** When a resolved spec can already prove stdout intent (or its absence). */
  readonly payloadStdout?: boolean;
}

export const renderInvocationFailure = async (input: {
  readonly error: unknown;
  readonly context: CliInvocationContext;
  readonly argv: ReadonlyArray<string>;
  readonly signal: AbortSignal | undefined;
  readonly selections: InvocationFailureOutput | undefined;
}): Promise<void> => {
  const { error, context, argv, signal, selections } = input;
  const cause = Cause.isCause(error) ? error : Cause.die(error);
  if (signal?.aborted && Cause.hasInterruptsOnly(cause)) return;
  // Before argv is split, the raw tokens are the only evidence of the requested output mode.
  const landoArgv = selections?.globals ?? argv;
  const logLevel = Effect.runSync(
    Effect.result(
      Effect.try({
        try: () => resolveLogLevel({ argv: landoArgv, env: context.env }),
        catch: (selectionError) => selectionError,
      }),
    ),
  );
  if (logLevel._tag === "Success" && logLevel.success.source !== "default") {
    setActiveLogLevel(logLevel.success.level);
  }
  const output = preCommandOutputMode({
    argv: selections?.outputArgv ?? landoArgv,
    env: context.env,
    configRenderer: selections?.configRenderer,
  });
  setActiveRendererMode(output.rendererMode);
  setActiveResultFormat(output.resultFormat);
  await runCompiledCommand(Effect.failCause(cause), Layer.empty, () => undefined, {
    context,
    preCommand: true,
    payloadStdout:
      output.rendererMode === "json" &&
      (selections?.payloadStdout ?? (await inferFailurePayloadStdout(argv))),
  });
};
