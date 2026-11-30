import { expect, test } from "bun:test";
import { StorageListResult } from "@lando/sdk/schema";
import { Schema } from "effect";
import { storageListSpec } from "../../../src/cli/command-specs/app/storage/list";

test("the human inventory leads with service and path for each mount", () => {
  const result = Schema.decodeUnknownSync(StorageListResult)({
    app: "example",
    stores: [
      {
        store: "deps",
        scope: "app",
        role: "dependency-environment",
        presence: "unknown",
        mounts: [
          { service: "web", target: "/app/venv", serviceReset: "shared", pathReset: true },
          { service: "worker", target: "/venv", serviceReset: "subpath", pathReset: false },
        ],
      },
    ],
    unused: { observed: true, volumes: [] },
  });
  const [header, web, worker] = storageListSpec.render(result).split("\n");
  expect(header?.split(/\s{2,}/u)).toEqual(["SERVICE", "PATH", "CONTENTS", "RESET", "VOLUME"]);
  expect(web?.split(/\s{2,}/u).slice(0, 4)).toEqual([
    "web",
    "/app/venv",
    expect.any(String),
    "kept (shared; name every service or use --path)",
  ]);
  expect(worker?.split(/\s{2,}/u).slice(0, 4)).toEqual([
    "worker",
    "/venv",
    expect.any(String),
    "kept (subpath)",
  ]);
});

test("columns stay aligned in terminal cells when a path has wide characters", () => {
  const result = Schema.decodeUnknownSync(StorageListResult)({
    app: "example",
    stores: [
      {
        store: "files",
        scope: "service",
        role: "data",
        presence: "present",
        mounts: [
          { service: "web", target: "/データ", serviceReset: "replaced", pathReset: true },
          { service: "worker", target: "/data", serviceReset: "replaced", pathReset: true },
        ],
      },
    ],
    unused: { observed: true, volumes: [] },
  });
  const rows = storageListSpec.render(result).split("\n").slice(0, 3);
  // Service and path cells hold no spaces, so the third column starts after the second gap.
  const contentsColumn = (row: string) => Bun.stringWidth(/^\S+\s{2,}\S+\s{2,}/u.exec(row)?.[0] ?? "");
  const [header, web, worker] = rows.map(contentsColumn);
  expect([web, worker]).toEqual([header, header]);
});
