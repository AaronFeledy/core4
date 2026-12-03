import { type BigIntStats, type Stats, lstatSync, readlinkSync, unlinkSync } from "node:fs";
import { readdir, stat, symlink } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { tryPromiseSettled } from "@lando/sdk/abortable-promise";
import { type DataTransferError, errnoCode } from "@lando/sdk/errors";
import type { DataTransferResult } from "@lando/sdk/schema";
import { Effect } from "effect";
import { makeFileCopier, restoreMetadata } from "./host-tree-copy-files.ts";
import type { HostTreeCopyEntry } from "./host-tree-copy-guard.ts";
import {
  type CopyDirectory,
  type CopyPaths,
  admitCopyRoots,
  copyPathError,
  createDirectory,
  locateCopyError,
  observeSourceEntries,
  physicalLinkTarget,
  readSource,
  verifyDirectory,
  verifySourceDirectory,
  verifySourceEntries,
} from "./host-tree-copy-paths.ts";
import { hostReadError } from "./transfer-errors.ts";

export const hostSourceIsDirectory = (path: string): Effect.Effect<boolean, DataTransferError> =>
  Effect.tryPromise({
    try: () => stat(path),
    catch: (cause) => hostReadError(path, cause, "stat-host"),
  }).pipe(Effect.map((info) => info.isDirectory()));

type HostTreeCopy = CopyPaths & {
  readonly overwrite: boolean;
  readonly filter?: ((entry: HostTreeCopyEntry) => boolean) | undefined;
  readonly excludeByName?: ((path: string) => boolean) | undefined;
};

type Subdirectory = CopyPaths & {
  readonly relativePath: string;
  readonly info: BigIntStats;
  readonly name: string;
  readonly entrySignature: string | undefined;
};

const COPY_BATCH = 32;

const entryKind = (info: Stats, directoryLink: boolean): HostTreeCopyEntry["kind"] => {
  if (info.isFile()) return "file";
  if (info.isDirectory()) return "directory";
  if (info.isSymbolicLink()) return directoryLink ? "directory-link" : "link";
  return "special";
};

const copyLink = async (paths: CopyPaths, type: "dir" | "file", check: () => void) => {
  const text = readSource(paths, () => readlinkSync(paths.source));
  try {
    await symlink(text, paths.destination, type);
  } catch (cause) {
    // Windows junctions preserve absolute directory targets without symlink privilege.
    if (process.platform !== "win32" || type !== "dir" || !isAbsolute(text) || errnoCode(cause) !== "EPERM") {
      throw cause;
    }
    check();
    await symlink(text, paths.destination, "junction");
  }
};

const matchingEntry = (paths: CopyPaths, names: ReadonlySet<string>, name: string) => {
  if (names.has(name)) return lstatSync(paths.destination, { bigint: true });
  if (names.size !== 0 && lstatSync(paths.destination, { throwIfNoEntry: false }) !== undefined) {
    throw copyPathError(paths, "The destination name collides with another spelling or a new entry.");
  }
  return undefined;
};

const copyTree = async (input: HostTreeCopy, signal: AbortSignal): Promise<DataTransferResult> => {
  signal.throwIfAborted();
  const root = admitCopyRoots(input, input.overwrite, signal);
  const files = makeFileCopier();
  // Windows directory timestamps can stay unchanged when its children change.
  const compareEntries = process.platform === "win32";

  const visit = async (
    directory: CopyDirectory,
    relativePath: string,
    merge: boolean,
    observed?: ReturnType<typeof observeSourceEntries>,
  ): Promise<number> => {
    // The walk is non-atomic. Check observed identity/entry-set changes, not arbitrary concurrent edits.
    const check = () => {
      signal.throwIfAborted();
      try {
        verifyDirectory(directory);
      } catch (cause) {
        throw locateCopyError(directory, cause);
      }
    };
    try {
      check();
      const observation = observed ?? (compareEntries ? observeSourceEntries(directory) : undefined);
      const names =
        observation?.names ??
        (await readdir(directory.source).catch((cause: unknown) => {
          throw locateCopyError(directory, cause, "read");
        }));
      check();
      const checkEntries = () => {
        if (observation !== undefined) verifySourceEntries(directory, observation.signature);
      };
      let firstLeaf = true;
      const existing = new Set(merge ? await readdir(directory.destination) : []);
      const subdirectories: Subdirectory[] = [];
      const copyEntry = async (name: string): Promise<number> => {
        signal.throwIfAborted();
        const child = relativePath === "" ? name : `${relativePath}/${name}`;
        const paths = {
          source: join(directory.source, name),
          destination: join(directory.destination, name),
        };
        try {
          if (input.excludeByName?.(child) === true) return 0;
          const info = readSource(paths, () => lstatSync(paths.source));
          const target = info.isSymbolicLink()
            ? readSource(paths, () => physicalLinkTarget(paths.source, root.source))
            : undefined;
          const physicalRelativePath = target?.physicalRelativePath;
          const kind = entryKind(info, target?.directory === true);
          if (physicalRelativePath !== undefined && input.excludeByName?.(physicalRelativePath) === true) {
            return 0;
          }
          const sourceDirectory =
            kind === "directory" ? lstatSync(paths.source, { bigint: true }) : undefined;
          if (input.filter?.({ relativePath: child, physicalRelativePath, kind }) === false) return 0;

          const prepare = () => {
            check();
            // Recheck at write boundaries, not once per leaf in a wide directory.
            if (firstLeaf) {
              checkEntries();
              firstLeaf = false;
            }
            const previous = matchingEntry(paths, existing, name);
            if (previous === undefined) return;
            const compatible = kind === "file" ? previous.isFile() : previous.isSymbolicLink();
            if (!compatible) throw copyPathError(paths, "The destination entry has a conflicting type.");
            // Exclusive creation after unlinking cannot write through a pre-existing inode.
            unlinkSync(paths.destination);
          };
          switch (kind) {
            case "directory":
              if (sourceDirectory !== undefined) {
                let entrySignature: string | undefined;
                if (compareEntries) {
                  verifySourceDirectory(paths, sourceDirectory);
                  entrySignature = observeSourceEntries(paths).signature;
                }
                subdirectories.push({
                  ...paths,
                  relativePath: child,
                  name,
                  info: sourceDirectory,
                  entrySignature,
                });
              }
              return 0;
            case "special":
              return 0;
            case "file":
              return await files.copy({
                ...paths,
                sourceInfo: info,
                destinationDevice: directory.destinationInfo.dev,
                check,
                prepare,
              });
            case "link":
            case "directory-link":
              prepare();
              await copyLink(paths, kind === "directory-link" ? "dir" : "file", check);
              return 0;
            default:
              return kind satisfies never;
          }
        } catch (cause) {
          throw locateCopyError(paths, cause);
        }
      };

      let sizeBytes = 0;
      for (let offset = 0; offset < names.length; offset += COPY_BATCH) {
        check();
        const results = await Promise.allSettled(names.slice(offset, offset + COPY_BATCH).map(copyEntry));
        for (const result of results) {
          if (result.status === "rejected") throw result.reason;
          sizeBytes += result.value;
        }
        if (offset + COPY_BATCH < names.length) {
          // A batch with only excluded entries or directories has no asynchronous I/O.
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
      if (observation !== undefined && subdirectories.length > 0) {
        check();
        checkEntries();
      }
      for (const child of subdirectories) {
        check();
        try {
          verifySourceDirectory(child, child.info);
          const observation =
            child.entrySignature === undefined ? undefined : verifySourceEntries(child, child.entrySignature);
          const old = matchingEntry(child, existing, child.name);
          if (old !== undefined && !old.isDirectory()) {
            throw copyPathError(child, "The destination entry has a conflicting type.");
          }
          sizeBytes += await visit(
            {
              ...child,
              sourceInfo: child.info,
              destinationInfo: old ?? createDirectory(child.destination),
            },
            child.relativePath,
            old !== undefined,
            observation,
          );
        } catch (cause) {
          throw locateCopyError(child, cause);
        }
      }
      check();
      checkEntries();
      restoreMetadata(directory.destination, directory.sourceInfo, directory.destinationInfo.mode);
      return sizeBytes;
    } catch (cause) {
      throw locateCopyError(directory, cause);
    }
  };

  const sizeBytes = await visit(root, "", root.merge);
  return { accelerated: files.accelerated, sizeBytes };
};

export const copyHostTree = (input: HostTreeCopy): Effect.Effect<DataTransferResult, DataTransferError> =>
  tryPromiseSettled({
    try: (signal) => copyTree(input, signal),
    catch: (cause) => locateCopyError(input, cause),
  });
