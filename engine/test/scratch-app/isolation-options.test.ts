import { expect, test } from "bun:test";
import { PortablePath } from "@lando/sdk/schema";
import { Result } from "effect";
import { resolveScratchIsolation } from "../../src/scratch-app/isolation-options.ts";

test.each([
  { source: { kind: "fork" }, mode: "full" },
  { source: { kind: "recipe", ref: "lamp" }, mode: "baked" },
] as const)("$source.kind keeps its isolation default when a cwd target is added", ({ source, mode }) => {
  expect(resolveScratchIsolation(source, { mountCwd: { target: "/caller" } })).toEqual(
    Result.succeed({ mode, cwdTarget: PortablePath.make("/caller"), overridesForkDefault: false }),
  );
});

test("the SDK none alias counts as an explicit cwd choice when setting a bare mount", () => {
  expect(resolveScratchIsolation({ kind: "fork" }, { isolate: "none", mountCwd: {} })).toEqual(
    Result.succeed({ mode: "cwd", cwdTarget: undefined, overridesForkDefault: false }),
  );
});
