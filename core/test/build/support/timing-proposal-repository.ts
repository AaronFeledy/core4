import { join } from "node:path";
import { TEST_TIMINGS_FILE } from "../../../../scripts/test-timing-data.ts";
import type { createMaintenanceFixture } from "./maintenance-workflow-harness.ts";

export const branch = "automation/test-timings-refresh";
export const inventory = {
  "scripts/absolute.test.ts": 100,
  "scripts/relative.test.ts": 21_000,
  "scripts/unchanged.test.ts": 0,
  "scripts/slower.test.ts": 1_250,
  "scripts/faster.test.ts": 700,
  "scripts/new.test.ts": 20,
};
export const baseline = {
  "scripts/absolute.test.ts": 50,
  "scripts/relative.test.ts": 20_000,
  "scripts/unchanged.test.ts": 0,
  "scripts/slower.test.ts": 1_000,
  "scripts/faster.test.ts": 1_000,
  "scripts/deleted.test.ts": 5_000,
};

export type Fixture = Awaited<ReturnType<typeof createMaintenanceFixture>>;
export const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

export const seedBaseline = async (fixture: Fixture) => {
  await Bun.write(join(fixture.work, "package.json"), json({ workspaces: [] }));
  await Bun.write(join(fixture.work, TEST_TIMINGS_FILE), json({ version: 1, files: baseline }));
  for (const path of Object.keys(inventory)) await Bun.write(join(fixture.work, path), "export {};\n");
  await fixture.git("add", "package.json", "scripts", TEST_TIMINGS_FILE);
  await fixture.git("commit", "-m", "commit timing baseline and unit inventory");
  await fixture.git("push", "origin", "main");
};

export const seedRollingBranch = async (fixture: Fixture, advanceMain: boolean) => {
  await fixture.git("checkout", "-b", branch);
  await Bun.write(
    join(fixture.work, TEST_TIMINGS_FILE),
    json({
      version: 1,
      files: { ...baseline, "scripts/slower.test.ts": 5_000, "scripts/relative.test.ts": 24_000 },
    }),
  );
  await fixture.git("commit", "-am", "pending timings");
  const pending = await fixture.git("rev-parse", "HEAD");
  await fixture.git("push", "origin", branch);
  await fixture.git("checkout", "main");
  if (advanceMain) {
    await Bun.write(
      join(fixture.work, TEST_TIMINGS_FILE),
      json({
        version: 1,
        files: { ...baseline, "scripts/slower.test.ts": 1_500, "scripts/relative.test.ts": 21_000 },
      }),
    );
    await fixture.git("commit", "-am", "refresh conflicting baseline on main");
    await fixture.git("push", "origin", "main");
  }
  return pending;
};
