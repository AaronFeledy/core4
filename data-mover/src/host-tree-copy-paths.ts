import {
  type BigIntStats,
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { isPathWithin } from "@lando/paths";
import { DataTransferError, errnoCode, safeFileIoError } from "@lando/sdk/errors";

export type CopyPaths = {
  readonly source: string;
  readonly destination: string;
};

export type CopyDirectory = CopyPaths & {
  readonly sourceInfo: BigIntStats;
  readonly destinationInfo: BigIntStats;
};

const pathContext = (paths: CopyPaths) => ({
  fromEndpoint: `hostPath:${paths.source}`,
  toEndpoint: `hostPath:${paths.destination}`,
  operation: "copy-host-tree",
});

export const copyPathError = (
  paths: CopyPaths,
  message: string,
  remediation = "Choose readable source and writable destination paths without conflicting entries, then retry.",
) =>
  new DataTransferError({
    ...pathContext(paths),
    message,
    remediation,
  });

export const locateCopyError = (
  paths: CopyPaths,
  cause: unknown,
  operation: "read" | "persist" = "persist",
): DataTransferError => {
  if (cause instanceof DataTransferError) return cause;
  const failure = safeFileIoError(operation, operation === "read" ? paths.source : paths.destination, cause);
  return new DataTransferError({
    ...pathContext(paths),
    message: "Failed to copy host directory entry.",
    remediation: failure.remediation,
    cause: failure,
  });
};

export const sameInode = (left: BigIntStats, right: BigIntStats) =>
  left.dev === right.dev && left.ino === right.ino;

export const readSource = <A>(paths: CopyPaths, lookup: () => A): A => {
  try {
    return lookup();
  } catch (cause) {
    throw locateCopyError(paths, cause, "read");
  }
};

export const verifySourceDirectory = (paths: CopyPaths, sourceInfo: BigIntStats) => {
  const from = readSource(paths, () => lstatSync(paths.source, { bigint: true, throwIfNoEntry: false }));
  if (!from?.isDirectory() || !sameInode(from, sourceInfo) || from.ctimeNs !== sourceInfo.ctimeNs) {
    throw copyPathError(paths, "The source directory changed during the copy.");
  }
};

export const observeSourceEntries = (paths: CopyPaths) => {
  const entries = readSource(paths, () => readdirSync(paths.source, { withFileTypes: true }));
  const names = entries.map((entry) => entry.name);
  const members = entries
    .map((entry) => JSON.stringify([entry.name, entry.isFile(), entry.isDirectory(), entry.isSymbolicLink()]))
    .sort();
  return { names, signature: Bun.SHA256.hash(members.join("\n"), "hex") };
};

export const verifySourceEntries = (paths: CopyPaths, expected: string) => {
  const current = observeSourceEntries(paths);
  if (current.signature !== expected) {
    throw copyPathError(paths, "The source directory changed during the copy.");
  }
  return current;
};

const verifyDestinationDirectory = (paths: CopyPaths, destinationInfo: BigIntStats) => {
  const to = lstatSync(paths.destination, { bigint: true, throwIfNoEntry: false });
  if (!to?.isDirectory() || !sameInode(to, destinationInfo)) {
    throw copyPathError(paths, "The destination directory changed during the copy.");
  }
};

export const verifyDirectory = (directory: CopyDirectory) => {
  verifySourceDirectory(directory, directory.sourceInfo);
  verifyDestinationDirectory(directory, directory.destinationInfo);
};

export const createDirectory = (path: string) => {
  mkdirSync(path, { mode: 0o700 });
  // mkdir applies the process umask even to the owner's working permissions.
  if ((process.umask() & 0o700) !== 0) chmodSync(path, 0o700);
  return lstatSync(path, { bigint: true });
};

const hasPhysicalAncestor = (path: string, ancestor: BigIntStats) => {
  let candidate = path;
  while (true) {
    if (sameInode(statSync(candidate, { bigint: true }), ancestor)) return true;
    const parent = dirname(candidate);
    if (parent === candidate) return false;
    candidate = parent;
  }
};

export const admitCopyRoots = (paths: CopyPaths, overwrite: boolean, signal: AbortSignal) => {
  const source = readSource(paths, () => realpathSync.native(paths.source));
  const sourceInfo = readSource(paths, () => lstatSync(source, { bigint: true }));
  if (!sourceInfo.isDirectory()) throw copyPathError(paths, "The copy source must be a directory.");
  const existing = lstatSync(paths.destination, { bigint: true, throwIfNoEntry: false });
  if (existing !== undefined && !existing.isDirectory()) {
    throw copyPathError(paths, "The copy destination must be a directory, not a link or file.");
  }
  const missing: string[] = [];
  let lookup = paths.destination;
  let ancestor: string;
  while (true) {
    try {
      ancestor = realpathSync.native(lookup);
      break;
    } catch (cause) {
      const parent = dirname(lookup);
      if (errnoCode(cause) !== "ENOENT" || parent === lookup) throw cause;
      missing.unshift(relative(parent, lookup));
      lookup = parent;
    }
  }
  const ancestorInfo = statSync(lookup, { bigint: true });
  if (
    !ancestorInfo.isDirectory() ||
    (existing === undefined
      ? missing.length === 0
      : missing.length !== 0 || !sameInode(ancestorInfo, existing))
  ) {
    throw copyPathError(paths, "The destination directory changed during admission.");
  }
  if (
    hasPhysicalAncestor(ancestor, sourceInfo) ||
    (existing !== undefined && hasPhysicalAncestor(source, existing))
  ) {
    throw copyPathError(paths, "The source and destination directory trees overlap.");
  }
  if (existing !== undefined && !overwrite) {
    throw copyPathError(
      paths,
      "The copy destination already exists.",
      "Choose a fresh destination or explicitly authorize merging with overwrite:true.",
    );
  }
  let destination = ancestor;
  let destinationInfo = ancestorInfo;
  for (const part of missing) {
    signal.throwIfAborted();
    verifyDirectory({ source, destination, sourceInfo, destinationInfo });
    destination = join(destination, part);
    destinationInfo = createDirectory(destination);
  }
  return {
    source,
    destination,
    sourceInfo,
    destinationInfo,
    merge: existing !== undefined,
  };
};

export const physicalLinkTarget = (source: string, root: string) => {
  try {
    const target = realpathSync.native(source);
    const rel = relative(root, target);
    // Canonical spelling must agree even on a host whose path.relative folds case.
    const inside = isPathWithin(root, target) && join(root, rel) === target;
    return {
      physicalRelativePath: inside ? rel.split(sep).join("/") : undefined,
      directory: statSync(target).isDirectory(),
    };
  } catch (cause) {
    // Target metadata only informs filtering; copying reads the link itself.
    if (errnoCode(cause) !== undefined) return undefined;
    throw cause;
  }
};
