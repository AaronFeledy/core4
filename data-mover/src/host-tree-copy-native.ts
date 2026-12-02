import { type Stats, lstatSync } from "node:fs";
import { chmod, lstat, readdir, rm, utimes } from "node:fs/promises";
import { join } from "node:path";
import { errnoCode } from "@lando/sdk/errors";
import type { DataTransferResult } from "@lando/sdk/schema";
import { Effect } from "effect";
import type { HostTreeCopyEntry } from "./host-tree-copy-guard.ts";
import { hostReadError } from "./transfer-errors.ts";

export type HostTreeFilter = {
  readonly filter?: ((entry: HostTreeCopyEntry) => boolean) | undefined;
  readonly excludeByName?: ((relativePath: string) => boolean) | undefined;
};

type CopyRoot = {
  readonly source: string;
  readonly destination: string;
};

export type ArchiveCopyFailure = {
  readonly exitCode?: number;
  readonly detail?: string;
};

const captureStderr = async (stream: ReadableStream<Uint8Array>): Promise<string | undefined> => {
  const bytes = new Uint8Array(4096);
  let size = 0;
  for await (const chunk of stream) {
    if (size + chunk.length <= bytes.length) bytes.set(chunk, size);
    size = Math.min(bytes.length + 1, size + chunk.length);
  }
  // Do not emit partial text: truncation can leave a fragment of a registered secret.
  return size > bytes.length ? undefined : new TextDecoder().decode(bytes.subarray(0, size)).trim();
};

export const runLinuxArchiveCopy = async (
  sources: readonly string[],
  destination: string,
): Promise<ArchiveCopyFailure | undefined> => {
  try {
    const proc = Bun.spawn(["cp", "-a", "--reflink=auto", "--", ...sources, destination], {
      stdout: "ignore",
      stderr: "pipe",
    });
    const [exited, stderr] = await Promise.allSettled([proc.exited, captureStderr(proc.stderr)]);
    if (exited.status === "fulfilled" && exited.value === 0) return undefined;
    return {
      ...(exited.status === "fulfilled" ? { exitCode: exited.value } : {}),
      ...(stderr.status === "fulfilled" && stderr.value ? { detail: stderr.value } : {}),
    };
  } catch (cause) {
    return { detail: errnoCode(cause) ?? "Unable to launch cp." };
  }
};

export type NativeCopyControl = {
  readonly signal: AbortSignal;
  readonly onFailure: (failure: ArchiveCopyFailure) => void;
};

export const withArchiveCopyDebug = <A, E>(
  redactText: (text: string) => string,
  copy: (onFailure: NativeCopyControl["onFailure"]) => Effect.Effect<A, E>,
): Effect.Effect<A, E> =>
  Effect.suspend(() => {
    let failure: ArchiveCopyFailure | undefined;
    return copy((value) => {
      failure = value;
    }).pipe(
      Effect.ensuring(
        Effect.suspend(() =>
          failure === undefined
            ? Effect.void
            : Effect.logDebug("Native host-tree copy failed.", {
                exitCode: failure.exitCode,
                ...(failure.detail === undefined ? {} : { stderr: redactText(failure.detail) }),
              }),
        ),
      ),
    );
  });

const verifyDirectory = async (path: string, initial: Stats) => {
  const current = await lstat(path);
  if (!current.isDirectory() || current.dev !== initial.dev || current.ino !== initial.ino)
    throw hostReadError(path, undefined, "copy-host-tree");
  return current;
};

const resetDestination = async (destination: string, initial: Stats, signal: AbortSignal) => {
  const clear = async (path: string, info: Stats): Promise<void> => {
    signal.throwIfAborted();
    // cp -a can leave read-only directories in its partial output.
    if ((info.mode & 0o700) !== 0o700) await chmod(path, info.mode | 0o700);
    for (const name of await readdir(path)) {
      signal.throwIfAborted();
      const child = join(path, name);
      const childInfo = await lstat(child);
      if (childInfo.isDirectory()) await clear(child, childInfo);
      await rm(child, { force: true, recursive: true });
    }
  };
  const current = await verifyDirectory(destination, initial);
  await clear(destination, current);
  if ((current.mode & 0o7777) !== (initial.mode & 0o7777) || (current.mode & 0o700) !== 0o700)
    await chmod(destination, initial.mode & 0o7777);
};

const MAX_COPY_ARG_BYTES = 48 * 1024;

const supportsLinuxArchiveCopy = async () => {
  if (process.platform !== "linux" || Bun.which("cp") === null) return false;
  try {
    const proc = Bun.spawn(["cp", "--version"], { stdout: "pipe", stderr: "ignore" });
    const [version, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return exitCode === 0 && version.startsWith("cp (GNU coreutils)");
  } catch {
    return false;
  }
};

const batches = function* (paths: readonly string[]) {
  let group: string[] = [];
  let size = 0;
  for (const path of paths) {
    const bytes = Buffer.byteLength(path, "utf8") + 1;
    if (size + bytes > MAX_COPY_ARG_BYTES && group.length > 0) {
      yield group;
      group = [];
      size = 0;
    }
    group.push(path);
    size += bytes;
  }
  if (group.length > 0) yield group;
};

/** Native recursion is only eligible for whole retained subtrees of regular data. */
export const copyCleanLinuxSubtrees = async (
  { source, destination }: CopyRoot,
  { excludeByName, filter }: HostTreeFilter,
  root: Stats,
  { signal, onFailure }: NativeCopyControl,
): Promise<DataTransferResult | undefined> => {
  if (!(await supportsLinuxArchiveCopy())) return undefined;
  // Only an empty destination can be reset without removing existing input.
  const initial = await lstat(destination);
  if (!initial.isDirectory()) throw hostReadError(destination, undefined, "copy-host-tree");
  if ((await readdir(destination)).length > 0) return undefined;
  const directories = new Map([[source, root]]);
  const files: string[] = [];
  const roots: string[] = [];
  let rootWasFiltered = false;
  let entries = 0;
  const scan = async (directory: string, parent: string): Promise<boolean> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (++entries % 512 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
      signal.throwIfAborted();
      const relativePath = parent === "" ? entry.name : `${parent}/${entry.name}`;
      const kind = entry.isDirectory() ? "directory" : entry.isFile() ? "file" : undefined;
      const excluded =
        excludeByName?.(relativePath) === true ||
        (kind !== undefined && filter?.({ relativePath, physicalRelativePath: undefined, kind }) === false);
      if (excluded) {
        if (parent !== "") return false;
        rootWasFiltered = true;
        continue;
      }
      if (kind === undefined) return false;
      const path = join(directory, entry.name);
      if (kind === "directory") {
        const info = lstatSync(path);
        if (!info.isDirectory()) return false;
        directories.set(path, info);
        if (!(await scan(path, relativePath))) return false;
      } else {
        files.push(relativePath);
      }
      if (parent === "") roots.push(path);
    }
    return true;
  };
  if (!(await scan(source, ""))) return undefined;
  const groups = rootWasFiltered ? [...batches(roots)] : [[`${source}/.`]];
  // GNU cp preserves hardlinks in one invocation, but cannot see aliases in another batch.
  if (groups.length > 1) {
    for (const [index, file] of files.entries()) {
      if (index % 512 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
      signal.throwIfAborted();
      const info = lstatSync(join(source, file));
      if (!info.isFile() || info.nlink > 1) return undefined;
    }
  }
  await verifyDirectory(destination, initial);
  if ((await readdir(destination)).length > 0) return undefined;
  for (const group of groups) {
    signal.throwIfAborted();
    const failure = await runLinuxArchiveCopy(group, destination);
    signal.throwIfAborted();
    if (failure !== undefined) {
      onFailure(failure);
      await resetDestination(destination, initial, signal);
      signal.throwIfAborted();
      await verifyDirectory(source, root);
      return undefined;
    }
  }
  // Refuse a changed directory entry set rather than publishing a copy from a stale filter pass.
  for (const [path, before] of directories) {
    signal.throwIfAborted();
    const after = await lstat(path);
    if (after.ino !== before.ino || after.dev !== before.dev || after.ctimeMs !== before.ctimeMs) {
      throw hostReadError(path, undefined, "copy-host-tree");
    }
  }
  if (rootWasFiltered) {
    await utimes(destination, root.atimeMs / 1000, root.mtimeMs / 1000);
    await chmod(destination, root.mode & 0o7777);
  }
  let sizeBytes = 0;
  for (const [index, file] of files.entries()) {
    if (index % 512 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    signal.throwIfAborted();
    const path = join(destination, file);
    const info = lstatSync(path);
    if (!info.isFile()) throw hostReadError(path, undefined, "copy-host-tree");
    sizeBytes += info.size;
  }
  // GNU cp can fall back to copying bytes; --reflink=auto does not tell us if it cloned.
  return { accelerated: false, sizeBytes };
};
