import { type BigIntStats, type Stats, chmodSync, constants, lstatSync, utimesSync } from "node:fs";
import { copyFile, link } from "node:fs/promises";
import { errnoCode } from "@lando/sdk/errors";
import { type CopyPaths, copyPathError, sameInode } from "./host-tree-copy-paths.ts";

type CopyFileJob = CopyPaths & {
  readonly sourceInfo: Stats;
  readonly destinationDevice: bigint;
  /** Recheck directory identity and cancellation immediately before an I/O operation. */
  readonly check: () => void;
  /** Admission and removal of an authorized replacement, before the first write only. */
  readonly prepare: () => void;
};

type CopiedInode = {
  readonly path: string;
  readonly info: BigIntStats;
};

export const restoreMetadata = (path: string, info: BigIntStats | Stats, currentMode: bigint | number) => {
  const mode = Number(info.mode) & 0o7777;
  const atime = "atimeNs" in info ? Number(info.atimeNs) / 1e9 : info.atimeMs / 1000;
  const mtime = "mtimeNs" in info ? Number(info.mtimeNs) / 1e9 : info.mtimeMs / 1000;
  utimesSync(path, atime, mtime);
  if ((Number(currentMode) & 0o7777) !== mode) chmodSync(path, mode);
};

const tryClone = async (job: CopyFileJob) => {
  try {
    await copyFile(job.source, job.destination, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE_FORCE);
    return true;
  } catch (cause) {
    const code = errnoCode(cause);
    if (
      code === "ENOTSUP" ||
      code === "EOPNOTSUPP" ||
      code === "EXDEV" ||
      code === "ENOSYS" ||
      code === "ENOTTY"
    )
      return false;
    throw cause;
  }
};

export const makeFileCopier = () => {
  const hardlinks = new Map<string, Promise<CopiedInode>>();
  const cloneSupport = new Map<string, Promise<boolean>>();
  // Bun's Windows CopyFileW path ignores COPYFILE_FICLONE_FORCE, so success cannot prove a clone.
  const canProbeClone = process.platform !== "win32";
  let clonedBytes = false;
  let ordinaryCopy = false;

  const copyNew = async (job: CopyFileJob): Promise<CopiedInode> => {
    const pair = `${job.sourceInfo.dev}:${job.destinationDevice}`;
    const prior = cloneSupport.get(pair);
    // Do not remove a merge leaf while waiting on another file's capability probe.
    const supported = canProbeClone && (prior === undefined ? undefined : await prior);
    job.prepare();
    let cloned = false;
    if (supported === undefined) {
      const probe = tryClone(job);
      cloneSupport.set(pair, probe);
      cloned = await probe;
    } else if (supported) {
      cloned = await tryClone(job);
      if (!cloned) cloneSupport.set(pair, Promise.resolve(false));
    }
    if (!cloned) {
      if (supported !== false) job.check();
      await copyFile(job.source, job.destination, constants.COPYFILE_EXCL);
      ordinaryCopy = true;
    }
    job.check();
    const info = lstatSync(job.destination, { bigint: true });
    if (!info.isFile()) throw copyPathError(job, "The copied file was replaced during the copy.");
    restoreMetadata(job.destination, job.sourceInfo, info.mode);
    if (cloned && info.size > 0n) clonedBytes = true;
    return { path: job.destination, info };
  };

  return {
    get accelerated() {
      return clonedBytes && !ordinaryCopy;
    },
    async copy(job: CopyFileJob): Promise<number> {
      if (job.sourceInfo.nlink <= 1) return Number((await copyNew(job)).info.size);
      const inode = lstatSync(job.source, { bigint: true });
      const key = `${inode.dev}:${inode.ino}`;
      const prior = hardlinks.get(key);
      if (prior === undefined) {
        const pending = copyNew(job);
        hardlinks.set(key, pending);
        return Number((await pending).info.size);
      }
      const { path, info } = await prior;
      job.check();
      if (info.dev !== job.destinationDevice) {
        throw copyPathError(
          job,
          "Cannot preserve a hardlink across destination devices.",
          "Copy to a destination on one filesystem.",
        );
      }
      const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (!current?.isFile() || !sameInode(current, info)) {
        throw copyPathError(job, "The copied hardlink source changed during the copy.");
      }
      job.prepare();
      await link(path, job.destination);
      return Number(current.size);
    },
  };
};
