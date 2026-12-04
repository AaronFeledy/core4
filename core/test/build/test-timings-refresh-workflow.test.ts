import { describe, expect, test } from "bun:test";
import { chmod, mkdir, rename } from "node:fs/promises";
import { join, resolve } from "node:path";
import { renderTestTimingsRefreshWorkflow } from "../../../scripts/build-test-timings-refresh-workflow.ts";
import { UNIT_SHARD_COUNT } from "../../../scripts/test-selections.ts";
import { TEST_TIMINGS_FILE } from "../../../scripts/test-timing-data.ts";
import { SHARD_TIMING_ARTIFACT, SHARD_TIMING_FILENAME } from "../../../scripts/unit-shard-timings.ts";
import { createMaintenanceFixture } from "./support/maintenance-workflow-harness.ts";
import {
  type Fixture,
  baseline,
  branch,
  inventory,
  json,
  seedBaseline,
  seedRollingBranch,
} from "./support/timing-proposal-repository.ts";

const remoteBranch = `origin/${branch}`;
const script = resolve(import.meta.dirname, "../../../scripts/propose-test-timings.ts");
const yaml = renderTestTimingsRefreshWorkflow();

type Measurements = {
  readonly files?: Readonly<Record<string, number>>;
  readonly damage?:
    | "missing-artifact"
    | "invalid-timing"
    | "incomplete"
    | "duplicate"
    | "extra"
    | "empty"
    | "mismatched-sha";
  readonly run?: "stale" | "manual" | "none" | "failed";
};

const seedMeasurements = async (fixture: Fixture, measurement: Measurements = {}) => {
  const revision = await fixture.git("rev-parse", "main");
  const staleRevision = await fixture.git("rev-parse", "main^");
  const temp = join(fixture.runnerTemp, "github");
  const bin = join(fixture.root, "bin");
  const gh = join(bin, "gh");
  const bun = join(bin, "bun");
  await mkdir(temp);
  await Bun.write(
    join(temp, "runs.json"),
    json(
      measurement.run === "none"
        ? []
        : [
            {
              databaseId: 1234,
              headSha: measurement.run === "stale" ? staleRevision : revision,
              headBranch: "main",
              event: measurement.run === "manual" ? "workflow_dispatch" : "push",
              conclusion: measurement.run === "failed" ? "failure" : "success",
            },
          ],
    ),
  );
  const entries = Object.entries(measurement.files ?? inventory);
  for (let shard = 1; shard <= UNIT_SHARD_COUNT; shard++) {
    if (measurement.damage === "missing-artifact" && shard === 1) continue;
    const files = new Map(entries.filter((_, index) => index % UNIT_SHARD_COUNT === shard - 1));
    if (shard === 1) {
      if (measurement.damage === "incomplete") files.delete("scripts/absolute.test.ts");
      if (measurement.damage === "invalid-timing") files.set("scripts/absolute.test.ts", -1);
      if (measurement.damage === "extra") files.set("scripts/outside.test.ts", 100);
      if (measurement.damage === "duplicate") files.set("scripts/relative.test.ts", 100);
    }
    const name = `${SHARD_TIMING_ARTIFACT}-${shard}`;
    await mkdir(join(temp, name));
    await Bun.write(
      join(temp, name, SHARD_TIMING_FILENAME),
      json({
        version: 1,
        revision: measurement.damage === "mismatched-sha" && shard === 1 ? staleRevision : revision,
        files: measurement.damage === "empty" && shard === 1 ? {} : Object.fromEntries(files),
      }),
    );
  }
  await rename(gh, `${gh}-default`);
  await Bun.write(
    gh,
    `#!/bin/bash
set -euo pipefail
root="$RUNNER_TEMP/github"
case "$1 $2" in
  'run list')
    # Yield the trusted source only for the main push filter against this repository.
    test "$*" = "run list --repo fixture/repository --workflow ci.yml --branch main --event push --status success --limit 1 --json databaseId,headSha,headBranch,event,conclusion"
    cat "$root/runs.json" ;;
  'run download')
    test "$3 $4 $5 $6" = "1234 --repo fixture/repository --dir"
    mkdir -p "$7"
    destination="$7"
    shift 7
    while [ "$#" -gt 0 ]; do
      test "$1" = "--name"
      if [ -d "$root/$2" ]; then cp -R "$root/$2" "$destination/"; fi
      shift 2
    done ;;
  *) exec "$0-default" "$@" ;;
esac
`,
  );
  await Bun.write(
    bun,
    `#!/bin/bash
set -euo pipefail
test "$1 $2" = "run scripts/propose-test-timings.ts"
shift 2
export GITHUB_REPOSITORY=fixture/repository GITHUB_SERVER_URL=https://example.invalid
exec env -u NODE_PRESERVE_SYMLINKS "$REAL_BUN" run ${JSON.stringify(script)} "$@"
`,
  );
  await chmod(gh, 0o755);
  await chmod(bun, 0o755);
  return revision;
};

test("ships a separately scheduled timing refresh workflow rendered by codegen", async () => {
  const committed = await Bun.file(
    resolve(import.meta.dirname, "../../../.github/workflows/test-timings-refresh.yml"),
  ).text();
  expect(committed).toBe(yaml);
});

describe.skipIf(process.platform === "win32")("timing refresh proposal", () => {
  test("creates a one-file PR containing selective timing updates and source provenance", async () => {
    await using fixture = await createMaintenanceFixture({ domain: "tomcat" });
    await seedBaseline(fixture);
    const revision = await seedMeasurements(fixture);

    const result = await fixture.proposal(yaml);

    expect(result.exitCode, result.stderr).toBe(0);
    expect(await fixture.git("diff", "--name-only", "main", remoteBranch)).toBe(TEST_TIMINGS_FILE);
    expect(JSON.parse(await fixture.git("show", `${remoteBranch}:${TEST_TIMINGS_FILE}`))).toEqual({
      version: 1,
      revision,
      files: { ...inventory, "scripts/absolute.test.ts": 50, "scripts/relative.test.ts": 20_000 },
    });
    expect(await fixture.prBody()).toContain("https://example.invalid/fixture/repository/actions/runs/1234");
    expect(await fixture.prBody()).toContain(revision);
    expect(await fixture.commands()).toContain(`gh pr create --base main --head ${branch}`);
    expect(await fixture.commands()).not.toContain("gh workflow run");
  });

  test("reconciles a baseline conflict using current main, then updates the pending PR in place", async () => {
    await using fixture = await createMaintenanceFixture({
      domain: "tomcat",
      existingPr: true,
      existingPrBody:
        "Keep these review notes.\n\n<!-- maintenance-report:start -->\nOld source\n<!-- maintenance-report:end -->",
    });
    await seedBaseline(fixture);
    const pending = await seedRollingBranch(fixture, true);
    const revision = await seedMeasurements(fixture);

    const result = await fixture.proposal(yaml);

    expect(result.exitCode, result.stderr).toBe(0);
    expect(await fixture.git("merge-base", pending, remoteBranch)).toBe(pending);
    expect(await fixture.git("merge-base", "main", remoteBranch)).toBe(revision);
    expect(await fixture.git("diff", "--name-only", "main", remoteBranch)).toBe(TEST_TIMINGS_FILE);
    expect(JSON.parse(await fixture.git("show", `${remoteBranch}:${TEST_TIMINGS_FILE}`))).toEqual({
      version: 1,
      revision,
      files: { ...inventory, "scripts/absolute.test.ts": 50, "scripts/slower.test.ts": 1_500 },
    });
    expect(await fixture.prBody()).toStartWith("Keep these review notes.");
    expect(await fixture.commands()).toContain("gh pr edit 71");
    expect(await fixture.commands()).not.toContain("gh pr create");
  });

  test.each([
    [{ run: "stale" }, "not current main"],
    [{ run: "none" }, "No successful main push CI run"],
    [{ run: "manual" }, "Invalid successful main CI run metadata"],
    [{ run: "failed" }, "Invalid successful main CI run metadata"],
    [{ damage: "missing-artifact" }, "Missing timing document"],
    [{ damage: "invalid-timing" }, "Invalid timing data"],
    [{ damage: "incomplete" }, "cover 5 of 6 current unit test files"],
    [{ damage: "extra" }, "outside the current unit inventory"],
    [{ damage: "duplicate" }, "More than one shard measured"],
    [{ damage: "empty" }, "has no timings"],
    [{ damage: "mismatched-sha" }, "does not describe revision"],
  ] as const)(
    "does not re-publish pending timings for unfit measurements %j",
    async (measurement, reason) => {
      await using fixture = await createMaintenanceFixture({ domain: "tomcat", existingPr: true });
      await seedBaseline(fixture);
      const pending = await seedRollingBranch(fixture, true);
      await seedMeasurements(fixture, measurement);

      const result = await fixture.proposal(yaml);

      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toContain(reason);
      expect(await fixture.git("rev-parse", remoteBranch)).toBe(pending);
      expect(await fixture.commands()).not.toContain("gh pr");
    },
  );

  test("does not publish an otherwise complete measurement when only noise differs", async () => {
    await using fixture = await createMaintenanceFixture({ domain: "tomcat" });
    await seedBaseline(fixture);
    const { "scripts/deleted.test.ts": _, ...current } = baseline;
    await Bun.write(
      join(fixture.work, TEST_TIMINGS_FILE),
      json({
        version: 1,
        files: { ...current, "scripts/new.test.ts": 20 },
      }),
    );
    await fixture.git("commit", "-am", "synchronize baseline inventory");
    await fixture.git("push", "origin", "main");
    await seedMeasurements(fixture, {
      files: { ...inventory, "scripts/slower.test.ts": 1_249, "scripts/faster.test.ts": 1_000 },
    });

    const result = await fixture.proposal(yaml);

    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain("below the noise threshold");
    expect(await fixture.git("ls-remote", "--heads", "origin", branch)).toBe("");
    expect(await fixture.commands()).not.toContain("gh pr");
  });

  test("refuses to publish unrelated branch changes through the timing PR", async () => {
    await using fixture = await createMaintenanceFixture({ domain: "tomcat", existingPr: true });
    await seedBaseline(fixture);
    await seedRollingBranch(fixture, false);
    await fixture.git("checkout", branch);
    await Bun.write(join(fixture.work, "unrelated.txt"), "keep this change off the timing PR\n");
    await fixture.git("commit", "-am", "maintainer changes outside timings");
    const pending = await fixture.git("rev-parse", "HEAD");
    await fixture.git("push", "origin", branch);
    await fixture.git("checkout", "main");
    await seedMeasurements(fixture);

    const result = await fixture.proposal(yaml);

    expect(result.exitCode, result.stderr).toBe(1);
    expect(result.stdout).toContain("outside the owned paths");
    expect(await fixture.git("rev-parse", remoteBranch)).toBe(pending);
    expect(await fixture.commands()).not.toContain("gh pr");
  });
});
