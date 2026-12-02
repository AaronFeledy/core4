import { expect, spyOn, test } from "bun:test";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import { basename, join } from "node:path";
import { Effect } from "effect";
import { copy, withTree } from "./host-tree-copy-fixture.ts";

test.each(["clone", "cross-device", "mixed", "empty"] as const)(
  "reports actual file bytes with %s copy outcomes",
  (mode) =>
    withTree(async (source, destination) => {
      await fs.writeFile(join(source, "a"), mode === "empty" ? "" : "old");
      await fs.writeFile(join(source, "b"), mode === "empty" ? "" : "second");
      const original = fs.copyFile;
      const unsupported = Object.assign(new Error("clone cannot cross devices"), { code: "EXDEV" });
      const io = spyOn(fs, "copyFile").mockImplementation(async (from, to, flags = 0) => {
        if (
          (flags & constants.COPYFILE_FICLONE_FORCE) !== 0 &&
          (mode === "cross-device" || (mode === "mixed" && basename(String(from)) === "b"))
        )
          throw unsupported;
        if (mode !== "empty" && basename(String(from)) === "a") await fs.writeFile(from, "new and longer");
        await original(from, to, constants.COPYFILE_EXCL);
      });
      try {
        const result = await Effect.runPromise(copy({ source, destination }));
        expect(result).toEqual({ accelerated: mode === "clone", sizeBytes: mode === "empty" ? 0 : 20 });
        expect(await fs.readFile(join(destination, "a"), "utf8")).toBe(
          mode === "empty" ? "" : "new and longer",
        );
        expect(await fs.readFile(join(destination, "b"), "utf8")).toBe(mode === "empty" ? "" : "second");
      } finally {
        io.mockRestore();
      }
    }),
);
