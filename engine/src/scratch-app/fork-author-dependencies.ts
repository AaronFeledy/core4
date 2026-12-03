import type { HostTreeProjection } from "@lando/data-mover/host-tree-copy-guard";
import { discoverAuthorClosure, verifyAuthorClosure } from "@lando/landofile/author-dependency-closure";
import { causeRemediation, mapFailures } from "@lando/sdk/command-result";
import { DataTransferError, causeMessage } from "@lando/sdk/errors";
import type { ProcessRunner } from "@lando/sdk/services";
import { Effect } from "effect";
import { ScratchAuthorLayoutError, planForkAuthorProjection } from "./fork-author-layout.ts";

const limits = { entries: 8192, bytes: 128 * 1024 * 1024, depth: 64 };

export const prepareForkAuthorDependencies = Effect.fnUntraced(function* (
  options: Parameters<typeof planForkAuthorProjection>[0] & { readonly tsLayers: readonly string[] },
  runner: typeof ProcessRunner.Service,
) {
  const transferError = (cause: unknown) =>
    new DataTransferError({
      operation: "prepare-fork-author-dependencies",
      message: causeMessage(cause),
      remediation:
        causeRemediation(cause) ??
        "Check the Landofile imports and linked packages, then retry the full fork.",
      cause,
    });
  const { appRoot, tsLayers, explicitExcludes, omittedLayers } = options;
  const closure = yield* discoverAuthorClosure(
    { appRoot, tsLayers, explicitExcludes, omittedLayers },
    runner,
  ).pipe(mapFailures(transferError));
  const { entries, edges } = yield* Effect.try({
    try: () => planForkAuthorProjection(options, closure),
    catch: (cause) => {
      if (cause instanceof ScratchAuthorLayoutError) return transferError(cause);
      throw cause;
    },
  });
  const projection: HostTreeProjection = {
    entries,
    verify: verifyAuthorClosure(closure).pipe(mapFailures(transferError)),
    limits,
  };
  return { projection, edges };
});
