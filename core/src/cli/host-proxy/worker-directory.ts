import { type Stats, statSync, unwatchFile, watchFile } from "node:fs";
import { Effect } from "effect";

export const watchWorkerDirectory = (directory: string, onLoss: () => void) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const original = statSync(directory);
      if (!original.isDirectory()) throw new TypeError("Host-proxy worker path is not a directory.");
      const check = (current: Stats) => {
        if (!current.isDirectory() || current.dev !== original.dev || current.ino !== original.ino) onLoss();
      };
      // Watch the path rather than the inode: moving an ancestor also removes the app from this path.
      watchFile(directory, { interval: 1_000, persistent: false }, check);
      return check;
    }),
    (check) => Effect.sync(() => unwatchFile(directory, check)),
  );
