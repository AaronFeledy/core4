import { basename } from "node:path";
import { type HostTreeCopyEntry, HostTreeCopyGuard } from "@lando/data-mover/host-tree-copy-guard";
import { isLocalOverrideLayer, landofileLayerPaths } from "@lando/landofile/layers";
import { OperationDiscovery, withDiscoveryCwd } from "@lando/landofile/operation-discovery";
import type { selectLandofileRoot } from "@lando/landofile/service";
import { causeRemediation, mapFailures } from "@lando/sdk/command-result";
import { DataTransferError, ScratchAppError } from "@lando/sdk/errors";
import { AbsolutePath, type DataTransferSpec } from "@lando/sdk/schema";
import type { DataMover } from "@lando/sdk/services";
import { Effect } from "effect";
import type { AdmittedFork } from "./fork-source.ts";

const DEFAULT_SCRATCH_EXCLUDES = [".git/", "node_modules/", "vendor/", ".lando/cache/", ".DS_Store"] as const;

const excludeMatcher = (patterns: readonly string[]) => {
  const rules = patterns.map((pattern) => {
    const normalized = pattern.replace(/^\.?\//u, "");
    const directoryOnly = normalized.endsWith("/");
    const key = directoryOnly ? normalized.slice(0, -1) : normalized;
    // Like .gitignore: a pattern with a leading or inner slash is anchored at the app
    // root; one without matches an entry name at any depth.
    const anchored = normalized !== pattern || key.includes("/");
    const glob = anchored || /[*?[{]/u.test(key) ? new Bun.Glob(key) : undefined;
    return { key, glob, anchored, directoryOnly };
  });
  return (path: string, directory: boolean): boolean => {
    const parts = path.split("/");
    let ancestor = "";
    return parts.some((name, index) => {
      ancestor = ancestor === "" ? name : `${ancestor}/${name}`;
      const isDirectory = directory || index < parts.length - 1;
      return rules.some(({ key, glob, anchored, directoryOnly }) => {
        if (directoryOnly && key === ".git") return name === ".git";
        const matched = glob === undefined ? name === key : glob.match(anchored ? ancestor : name);
        return (!directoryOnly || isDirectory) && matched;
      });
    });
  };
};

export const copyScratchFork = (
  source: Effect.Success<ReturnType<typeof selectLandofileRoot>>,
  target: {
    readonly root: AbsolutePath;
    readonly excludes: readonly string[];
    readonly omitLocalOverrides: boolean;
    readonly admitted: AdmittedFork | undefined;
    readonly verify: Effect.Effect<void, ScratchAppError>;
  },
  mover: typeof DataMover.Service,
) => {
  const { appRoot, lockfile, layers } = source;
  const { root, admitted } = target;
  const omitted = new Set(
    target.omitLocalOverrides
      ? landofileLayerPaths(root)
          .filter(isLocalOverrideLayer)
          .flatMap(({ yamlPath, typescriptPath }) => [basename(yamlPath), basename(typescriptPath)])
      : [],
  );
  const protectedFiles = new Set([basename(lockfile), ...layers.map(({ filePath }) => basename(filePath))]);
  const excludes = excludeMatcher([...DEFAULT_SCRATCH_EXCLUDES, ...target.excludes]);
  const excludeByName = (path: string) =>
    !protectedFiles.has(path) && (omitted.has(path) || excludes(path, false));
  const filter = ({ relativePath, physicalRelativePath, kind }: HostTreeCopyEntry): boolean => {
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
  const copy = Effect.scoped(mover.transfer(transfer)).pipe(
    Effect.provideService(HostTreeCopyGuard, {
      transfer,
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
  return target.verify.pipe(
    Effect.andThen(guarded),
    Effect.andThen(target.verify),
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
        message: `Unable to copy the source app root into the scratch app at ${root}.`,
        cause,
        remediation: causeRemediation(cause) ?? "Check that the source app is readable, then retry.",
      });
    }),
  );
};
