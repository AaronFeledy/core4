import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit, Fiber } from "effect";
import { copyHostTree } from "../src/host-tree-copy.ts";

const fakeCp = `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf '%s\\n' 'cp (GNU coreutils) 9.0'
  exit 0
fi
for destination do :; done
printf '%s\\n' partial > "$destination/partial" || exit 2
if [ "$COPY_CASE" = fallback ]; then
  mkdir "$destination/read-only" &&
    printf '%s\\n' partial > "$destination/read-only/file" &&
    chmod 0555 "$destination/read-only" &&
    ln -s "$COPY_FIXTURE/outside" "$destination/outside-link" || exit 2
fi
printf '%s\\n' "$$" > "$COPY_FIXTURE/cp-pid"
mv "$COPY_FIXTURE/cp-pid" "$COPY_FIXTURE/cp-started" || exit 2
if [ "$COPY_CASE" = interrupt ]; then
  for attempt in $(seq 500); do
    [ -f "$COPY_FIXTURE/cp-release" ] && exit 1
    sleep 0.01
  done
fi
exit 1
`;

type CopyCase = "fallback" | "interrupt";

const exerciseCopy = async (root: string, scenario: CopyCase) => {
  const source = join(root, "source");
  const destination = join(root, "destination");
  const started = join(root, "cp-started");
  const released = join(root, "cp-release");
  let interrupting = false;
  const pathsFilteredAfterInterrupt: string[] = [];
  const copy = copyHostTree(
    {
      source,
      destination,
      filter: ({ relativePath }) => {
        if (interrupting) pathsFilteredAfterInterrupt.push(relativePath);
        return relativePath !== "excluded";
      },
    },
    (text) => text,
  );

  if (scenario === "fallback") {
    const result = await Effect.runPromise(copy);
    assert.equal(await Bun.file(started).exists(), true, "native copy must fail after writing partial data");
    assert.deepEqual((await fs.readdir(destination)).sort(), ["kept", "root.txt"]);
    assert.deepEqual(await fs.readdir(join(destination, "kept")), ["child.txt"]);
    assert.equal(await fs.readFile(join(destination, "root.txt"), "utf8"), "root");
    assert.equal(await fs.readFile(join(destination, "kept", "child.txt"), "utf8"), "child");
    assert.equal(await fs.readFile(join(root, "outside", "sentinel"), "utf8"), "untouched");
    assert.equal(result.sizeBytes, 9);
    return;
  }

  const marker = (async () => {
    for await (const event of fs.watch(root, { signal: AbortSignal.timeout(3_000) })) {
      if (event.filename === "cp-started") return (await fs.readFile(started, "utf8")).trim();
    }
    throw new Error("fake cp did not start");
  })();
  const exit = await Effect.runPromise(
    Effect.gen(function* () {
      const copying = yield* Effect.forkChild(copy);
      const pid = yield* Effect.promise(() => marker);
      interrupting = true;
      const interrupt = yield* Effect.forkChild(Fiber.interrupt(copying), { startImmediately: true });
      yield* Effect.promise(() => fs.writeFile(released, ""));
      yield* Fiber.join(interrupt);
      assert.equal(existsSync(`/proc/${pid}`), false, "interruption must settle the running cp");
      return yield* Fiber.await(copying);
    }),
  );
  assert.equal(Exit.hasInterrupts(exit), true);
  assert.deepEqual(pathsFilteredAfterInterrupt, []);
  assert.equal(await Bun.file(join(destination, "root.txt")).exists(), false);
};

if (process.argv[2] === "--copy-fixture-child") {
  const { COPY_FIXTURE: root, COPY_CASE: scenario } = process.env;
  assert(root !== undefined && (scenario === "fallback" || scenario === "interrupt"));
  await exerciseCopy(root, scenario);
} else {
  const { expect, test } = await import("bun:test");
  for (const [scenario, name] of [
    ["fallback", "retries a failed native copy with only the filtered files"],
    ["interrupt", "settles an interrupted native copy without starting the filtered retry"],
  ] as const) {
    test.skipIf(process.platform !== "linux")(
      name,
      async () => {
        const root = await fs.mkdtemp(join(tmpdir(), "lando-native-copy-"));
        try {
          const source = join(root, "source");
          await fs.mkdir(join(source, "kept"), { recursive: true });
          await fs.writeFile(join(source, "kept", "child.txt"), "child");
          await fs.writeFile(join(source, "root.txt"), "root");
          await fs.writeFile(join(source, "excluded"), "skip");
          await fs.mkdir(join(root, "outside"));
          await fs.writeFile(join(root, "outside", "sentinel"), "untouched");
          await fs.writeFile(join(root, "cp"), fakeCp, { mode: 0o755 });
          const child = Bun.spawn([process.execPath, import.meta.path, "--copy-fixture-child"], {
            env: {
              ...process.env,
              PATH: `${root}:${process.env.PATH}`,
              COPY_FIXTURE: root,
              COPY_CASE: scenario,
            },
            stdout: "ignore",
            stderr: "pipe",
            timeout: 8_000,
          });
          const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
          expect(code, stderr).toBe(0);
        } finally {
          const readOnly = join(root, "destination", "read-only");
          if (existsSync(readOnly)) await fs.chmod(readOnly, 0o755);
          await fs.rm(root, { recursive: true, force: true });
        }
      },
      10_000,
    );
  }
}
