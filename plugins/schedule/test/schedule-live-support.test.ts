import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { waitForText } from "./schedule-live-support.ts";

describe("waitForText", () => {
  const roots: string[] = [];
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  test("keeps waiting while a job's evidence file exists but is still empty", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-schedule-evidence-"));
    roots.push(root);
    const path = join(root, "scheduled-tz.txt");
    await writeFile(path, "");
    const written = Bun.sleep(700).then(() => writeFile(path, "CST\n"));

    const text = await waitForText(path, 5_000, "the tick job zone");
    await written;

    expect(text).toBe("CST\n");
  });
});
