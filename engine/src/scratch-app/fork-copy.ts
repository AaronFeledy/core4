import { basename, join, relative } from "node:path";
import { type HostTreeCopyEntry, HostTreeCopyGuard } from "@lando/data-mover/host-tree-copy-guard";
import { isLocalOverrideLayer, landofileLayerPaths } from "@lando/landofile/layers";
import { OperationDiscovery, withDiscoveryCwd } from "@lando/landofile/operation-discovery";
import type { LandofileRuntimeInputs } from "@lando/landofile/ports";
import type { selectLandofileRoot } from "@lando/landofile/service";
import { makeExclusionMatcher } from "@lando/paths/exclusion-matcher";
import { causeRemediation, mapFailures } from "@lando/sdk/command-result";
import { DataTransferError, ScratchAppError } from "@lando/sdk/errors";
import { AbsolutePath, type DataTransferSpec } from "@lando/sdk/schema";
import type { DataMover, ProcessRunner } from "@lando/sdk/services";
import { Effect } from "effect";
import type { prepareForkAuthorDependencies } from "./fork-author-dependencies.ts";
import { DEFAULT_SCRATCH_EXCLUDES } from "./fork-author-layout.ts";
import type { AdmittedFork } from "./fork-source.ts";
import { compileScratchForkRoot, selectCopiedScratchRoot } from "./landofile.ts";

const copyScratchFork = Effect.fnUntraced(function* (
  source: Effect.Success<ReturnType<typeof selectLandofileRoot>>,
  target: {
    readonly root: AbsolutePath;
    readonly excludes: readonly string[];
    readonly omitLocalOverrides: boolean;
    readonly admitted: AdmittedFork | undefined;
    readonly verify: Effect.Effect<void, ScratchAppError>;
  },
  services: {
    readonly mover: typeof DataMover.Service;
    readonly runner: typeof ProcessRunner.Service | undefined;
  },
) {
  const { appRoot, lockfile, layers } = source;
  const { root, admitted } = target;
  const omitted = new Set(
    target.omitLocalOverrides
      ? landofileLayerPaths(root)
          .filter(isLocalOverrideLayer)
          .flatMap(({ yamlPath, typescriptPath }) => [basename(yamlPath), basename(typescriptPath)])
      : [],
  );
  const selectedFiles = layers.map(({ filePath }) => basename(filePath));
  const protectedFiles = new Set([basename(lockfile), ...selectedFiles]);
  const match = makeExclusionMatcher([...DEFAULT_SCRATCH_EXCLUDES, ...target.excludes]);
  const excludes = (path: string, directory: boolean) => match(path, directory) !== undefined;
  const tsLayers = layers.flatMap(({ filePath }) => (filePath.endsWith(".ts") ? [filePath] : []));
  const projectedPaths = new Set<string>();
  let prepared: Effect.Success<ReturnType<typeof prepareForkAuthorDependencies>> | undefined;
  const prepareProjection =
    tsLayers.length === 0
      ? undefined
      : Effect.gen(function* () {
          if (services.runner === undefined)
            return yield* new DataTransferError({
              operation: "prepare-fork-author-dependencies",
              message: "TypeScript fork dependency discovery needs a host process runner.",
              remediation: "Use a Lando runtime with ProcessRunner configured.",
            });
          const author = yield* Effect.promise(() => import("./fork-author-dependencies.ts"));
          prepared = yield* author.prepareForkAuthorDependencies(
            {
              tsLayers,
              appRoot,
              destinationRoot: root,
              explicitExcludes: target.excludes,
              omittedLayers: [...omitted],
              selectedFiles,
            },
            services.runner,
          );
          for (const entry of prepared.projection.entries) projectedPaths.add(entry.destination);
          return prepared.projection;
        });
  const excludeByName = (path: string) =>
    !protectedFiles.has(path) && (omitted.has(path) || excludes(path, false));
  const filter = ({ relativePath, physicalRelativePath, kind }: HostTreeCopyEntry): boolean => {
    if (projectedPaths.has(relativePath)) return false;
    if (physicalRelativePath !== undefined && omitted.has(physicalRelativePath)) return false;
    if (protectedFiles.has(relativePath)) return true;
    const directory = kind === "directory" || kind === "directory-link";
    return (
      !omitted.has(relativePath) &&
      !excludes(relativePath, directory) &&
      (physicalRelativePath === undefined || !excludes(physicalRelativePath, directory))
    );
  };
  const transfer: DataTransferSpec = {
    from: { _tag: "hostPath", path: AbsolutePath.make(appRoot) },
    to: { _tag: "hostPath", path: root },
    overwrite: true,
  };
  const copy = Effect.scoped(services.mover.transfer(transfer)).pipe(
    Effect.provideService(HostTreeCopyGuard, {
      transfer,
      ...(prepareProjection === undefined ? {} : { prepareProjection }),
      excludeByName,
      filter,
      verify: target.verify.pipe(
        mapFailures(
          (cause) =>
            new DataTransferError({
              operation: "verify-host-tree-source",
              message: cause.message,
              remediation: cause.remediation,
              cause,
            }),
        ),
      ),
    }),
  );
  const guarded =
    admitted === undefined
      ? withDiscoveryCwd(appRoot, copy)
      : copy.pipe(Effect.provideService(OperationDiscovery, admitted.discovery));
  yield* target.verify.pipe(
    Effect.andThen(guarded),
    Effect.andThen(target.verify),
    Effect.andThen(Effect.suspend(() => prepared?.projection.verify ?? Effect.void)),
    mapFailures((cause) => {
      if (cause instanceof ScratchAppError) return cause;
      if (
        cause instanceof DataTransferError &&
        cause.operation === "verify-host-tree-source" &&
        cause.cause instanceof ScratchAppError
      )
        return cause.cause;
      return new ScratchAppError({
        operation: "materialize",
        message: `Unable to copy the source app root into the scratch app at ${root}: ${cause.message}`,
        cause:
          cause instanceof DataTransferError && cause.operation === "prepare-fork-author-dependencies"
            ? (cause.cause ?? cause)
            : cause,
        remediation: causeRemediation(cause) ?? "Check that the source app is readable, then retry.",
      });
    }),
  );
  return prepared?.edges;
});

export const materializeScratchFork = Effect.fnUntraced(function* (
  request: {
    readonly source: Parameters<typeof copyScratchFork>[0];
    readonly copy: Parameters<typeof copyScratchFork>[1];
    readonly inputs: LandofileRuntimeInputs;
  },
  services: Parameters<typeof copyScratchFork>[2],
) {
  const { source, copy, inputs } = request;
  const edges = yield* copyScratchFork(source, copy, services);
  const copied = yield* selectCopiedScratchRoot({
    source,
    appRoot: copy.root,
    inputs,
    omitLocalOverrides: copy.omitLocalOverrides,
  });
  const compile = compileScratchForkRoot(copied, inputs, "publish");
  if (edges === undefined) return yield* compile;
  const { withVerifiedAuthorEdges } = yield* Effect.promise(
    () => import("@lando/landofile/author-dependency-closure"),
  );
  const inCopy = (path: string) => join(copied.appRoot, relative(copy.root, path));
  const managedEdges = edges.map((edge) => ({
    ...edge,
    importer: inCopy(edge.importer),
    target: inCopy(edge.target),
  }));
  return yield* withVerifiedAuthorEdges(
    {
      root: copied.appRoot,
      edges: managedEdges,
      tsLayers: copied.layers.flatMap(({ filePath }) => (filePath.endsWith(".ts") ? [filePath] : [])),
    },
    compile,
  ).pipe(
    mapFailures((cause) =>
      cause instanceof ScratchAppError
        ? cause
        : new ScratchAppError({
            operation: "materialize",
            message: cause.message,
            remediation: cause.remediation,
            cause,
          }),
    ),
  );
});
