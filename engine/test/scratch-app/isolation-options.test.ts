import { expect, test } from "bun:test";
import { PortablePath } from "@lando/sdk/schema";
import { Result } from "effect";
import { resolveScratchIsolation } from "../../src/scratch-app/isolation-options.ts";

test.each([
  { source: { kind: "fork" }, mode: "full" },
  { source: { kind: "recipe", ref: "lamp" }, mode: "baked" },
] as const)("$source.kind keeps its isolation default when a cwd target is added", ({ source, mode }) => {
  expect(resolveScratchIsolation(source, { cwdMountTarget: "/caller" })).toEqual(
    Result.succeed({ mode, cwdTarget: PortablePath.make("/caller") }),
  );
});

test("explicit SDK cwd isolation does not add a named mount", () => {
  expect(resolveScratchIsolation({ kind: "fork" }, { isolate: "cwd" })).toEqual(
    Result.succeed({ mode: "cwd", cwdTarget: undefined }),
  );
});
