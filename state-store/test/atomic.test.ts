import { expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { AtomicCommitAborted, writeFileAtomicScoped } from "../src/atomic.ts";

test("a beforeCommit abort leaves the target and removes the staged file", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-atomic-abort-"));
  try {
    const target = join(root, "app.env");
    await writeFile(target, "original\n");
    // Given a precondition that aborts after staging.
    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        writeFileAtomicScoped(target, "replacement\n", {
          beforeCommit: async () => {
            throw new AtomicCommitAborted();
          },
        }),
      ),
    );
    // Then the target keeps its bytes and no staged file is left behind.
    expect(exit._tag).toBe("Failure");
    expect(await readFile(target, "utf8")).toBe("original\n");
    expect((await readdir(root)).filter((name) => name.includes(".tmp-"))).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a beforeCommit hook runs before the rename and can inspect the staged bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-atomic-order-"));
  try {
    const target = join(root, "app.env");
    await writeFile(target, "original\n");
    let staged: string | undefined;
    await Effect.runPromise(
      Effect.scoped(
        writeFileAtomicScoped(target, "replacement\n", {
          beforeCommit: async () => {
            // The target is still the old content while the new bytes are staged.
            staged = await readFile(target, "utf8");
          },
        }),
      ),
    );
    expect(staged).toBe("original\n");
    expect(await readFile(target, "utf8")).toBe("replacement\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
