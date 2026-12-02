import type { Stats } from "node:fs";
import {
  chmod,
  constants,
  cp,
  link,
  lstat,
  mkdir,
  readdir,
  readlink,
  realpath,
  stat,
  symlink,
  unlink,
  utimes,
} from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { isPathWithin } from "@lando/paths";
import { tryPromiseSettled } from "@lando/sdk/abortable-promise";
import { DataTransferError, errnoCode } from "@lando/sdk/errors";
import type { DataTransferResult } from "@lando/sdk/schema";
import { Effect } from "effect";
import type { HostTreeCopyEntry } from "./host-tree-copy-guard.ts";
import {
  type HostTreeFilter,
  type NativeCopyControl,
  copyCleanLinuxSubtrees,
  runLinuxArchiveCopy,
  withArchiveCopyDebug,
} from "./host-tree-copy-native.ts";
import { hostReadError } from "./transfer-errors.ts";

export const hostSourceIsDirectory = (path: string): Effect.Effect<boolean, DataTransferError> =>
  Effect.tryPromise({
    try: () => stat(path),
    catch: (cause) => hostReadError(path, cause, "stat-host"),
  }).pipe(Effect.map((info) => info.isDirectory()));

const directorySizeBytes = async (root: string, signal: AbortSignal): Promise<number> => {
  let total = 0;
  const walk = async (dir: string): Promise<void> => {
    signal.throwIfAborted();
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      signal.throwIfAborted();
      const entryPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(entryPath);
      } else if (entry.isFile()) {
        total += (await stat(entryPath)).size;
      }
    }
  };
  await walk(root);
  return total;
};

type HostTreeCopy = HostTreeFilter & {
  readonly source: string;
  readonly destination: string;
};

const FILTERED_COPY_CONCURRENCY = 16;
const FILE_COPY_OPTIONS = { verbatimSymlinks: true, force: true, preserveTimestamps: true } as const;

const unlinkIfPresent = (path: string) =>
  unlink(path).catch((cause: unknown) => {
    if (errnoCode(cause) !== "ENOENT") throw cause;
  });

const kindOf = (entry: Stats, directoryLink: boolean): HostTreeCopyEntry["kind"] => {
  if (entry.isDirectory()) return "directory";
  if (entry.isFile()) return "file";
  if (entry.isSymbolicLink()) return directoryLink ? "directory-link" : "link";
  return "special";
};

const copyFilteredTree = async (
  { source, destination, filter, excludeByName }: HostTreeCopy,
  control: NativeCopyControl,
): Promise<DataTransferResult> => {
  const { signal } = control;
  const root = await lstat(source);
  if (!root.isDirectory()) throw hostReadError(source, undefined, "copy-host-tree");
  const canonicalRoot = await realpath(source);
  signal.throwIfAborted();
  await mkdir(destination, { recursive: true });
  if (!(await lstat(destination)).isDirectory() || isPathWithin(canonicalRoot, await realpath(destination))) {
    throw hostReadError(destination, undefined, "copy-host-tree");
  }
  const native = await copyCleanLinuxSubtrees(
    { source, destination },
    { filter, excludeByName },
    root,
    control,
  );
  if (native !== undefined) return native;
  const hardlinks = new Map<string, Promise<string>>();
  const unclonableDevices = new Set<string>();
  let cloned = false;
  let copied = false;
  const visit = async (relativePath: string, directoryInfo: Stats): Promise<number> => {
    const sourceDir = join(source, relativePath);
    const destinationDir = join(destination, relativePath);
    signal.throwIfAborted();
    await mkdir(destinationDir, { recursive: true });
    const destinationInfo = await lstat(destinationDir);
    if (!destinationInfo.isDirectory()) {
      throw hostReadError(destinationDir, undefined, "copy-host-tree");
    }
    signal.throwIfAborted();
    let sizeBytes = 0;
    const subdirectories: { path: string; info: Stats }[] = [];
    const names = await readdir(sourceDir);
    const copyFile = async (from: string, to: string, sourceDevice: number): Promise<string> => {
      const devices = `${sourceDevice}:${destinationInfo.dev}`;
      signal.throwIfAborted();
      if (!unclonableDevices.has(devices)) {
        try {
          await cp(from, to, { ...FILE_COPY_OPTIONS, mode: constants.COPYFILE_FICLONE_FORCE });
          cloned = true;
          return to;
        } catch (cause) {
          const code = errnoCode(cause);
          if (code !== "ENOTSUP" && code !== "EOPNOTSUPP" && code !== "EXDEV" && code !== "ENOSYS")
            throw cause;
          unclonableDevices.add(devices);
        }
      }
      signal.throwIfAborted();
      await cp(from, to, FILE_COPY_OPTIONS);
      copied = true;
      return to;
    };
    const copyEntry = async (name: string): Promise<number> => {
      signal.throwIfAborted();
      const child = relativePath === "" ? name : `${relativePath}/${name}`;
      if (excludeByName?.(child) === true) return 0;
      const from = join(sourceDir, name);
      const to = join(destinationDir, name);
      const info = await lstat(from);
      const target = info.isSymbolicLink()
        ? await realpath(from)
            .then(async (path) => ({ path, directory: (await stat(path)).isDirectory() }))
            .catch((cause: unknown) => {
              const code = errnoCode(cause);
              if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") return undefined;
              throw cause;
            })
        : undefined;
      const physicalRelativePath =
        target !== undefined && isPathWithin(canonicalRoot, target.path)
          ? relative(canonicalRoot, target.path).split(sep).join("/")
          : undefined;
      const kind = kindOf(info, target?.directory === true);
      if (filter?.({ relativePath: child, physicalRelativePath, kind }) === false) return 0;
      switch (kind) {
        case "link":
        case "directory-link": {
          const linkText = await readlink(from);
          signal.throwIfAborted();
          await unlinkIfPresent(to);
          signal.throwIfAborted();
          const linkType = kind === "directory-link" ? "dir" : "file";
          await symlink(linkText, to, linkType).catch((cause: unknown) => {
            // A junction can preserve an absolute directory target without symlink privilege.
            if (
              process.platform === "win32" &&
              linkType === "dir" &&
              isAbsolute(linkText) &&
              errnoCode(cause) === "EPERM"
            ) {
              signal.throwIfAborted();
              return symlink(linkText, to, "junction");
            }
            throw cause;
          });
          return 0;
        }
        case "directory":
          subdirectories.push({ path: child, info });
          return 0;
        case "special":
          return 0;
        case "file": {
          const inode = info.nlink > 1 ? await lstat(from, { bigint: true }) : undefined;
          const key = inode === undefined ? undefined : `${inode.dev}:${inode.ino}`;
          const prior = key === undefined ? undefined : hardlinks.get(key);
          if (prior !== undefined) {
            const path = await prior;
            signal.throwIfAborted();
            await unlinkIfPresent(to);
            signal.throwIfAborted();
            await link(path, to);
            return info.size;
          }
          const copy = copyFile(from, to, info.dev);
          if (key !== undefined) hardlinks.set(key, copy);
          await copy;
          return info.size;
        }
      }
    };
    for (let offset = 0; offset < names.length; offset += FILTERED_COPY_CONCURRENCY) {
      const results = await Promise.allSettled(
        names.slice(offset, offset + FILTERED_COPY_CONCURRENCY).map(copyEntry),
      );
      for (const result of results) {
        if (result.status === "rejected") throw result.reason;
        sizeBytes += result.value;
      }
    }
    for (const { path, info } of subdirectories) sizeBytes += await visit(path, info);
    // Restrictive source modes must not prevent copying a directory's children.
    signal.throwIfAborted();
    await utimes(destinationDir, directoryInfo.atimeMs / 1000, directoryInfo.mtimeMs / 1000);
    await chmod(destinationDir, directoryInfo.mode & 0o7777);
    return sizeBytes;
  };
  const sizeBytes = await visit("", root);
  return { accelerated: cloned && !copied, sizeBytes };
};

export const copyHostTree = (
  input: HostTreeCopy,
  redactText: (text: string) => string,
): Effect.Effect<DataTransferResult, DataTransferError> =>
  withArchiveCopyDebug(redactText, (onFailure) => {
    const { source, destination, filter, excludeByName } = input;
    // An interrupted caller can remove the destination once pending filesystem writes have settled.
    return tryPromiseSettled({
      try: async (signal) => {
        if (filter !== undefined || excludeByName !== undefined) {
          return copyFilteredTree(input, { signal, onFailure });
        }
        await mkdir(destination, { recursive: true });
        signal.throwIfAborted();
        const failure =
          process.platform === "linux" ? await runLinuxArchiveCopy([`${source}/.`], destination) : undefined;
        if (failure !== undefined) onFailure(failure);
        const accelerated = process.platform === "linux" && failure === undefined;
        if (!accelerated) {
          signal.throwIfAborted();
          await cp(source, destination, { recursive: true, verbatimSymlinks: true, force: true });
        }
        return { accelerated, sizeBytes: await directorySizeBytes(destination, signal) };
      },
      catch: (cause) =>
        new DataTransferError({
          message: "Failed to copy host directory tree.",
          fromEndpoint: `hostPath:${source}`,
          toEndpoint: `hostPath:${destination}`,
          operation: "copy-host-tree",
          cause,
          remediation: "Verify the source path is readable and the destination is writable, then retry.",
        }),
    });
  });
