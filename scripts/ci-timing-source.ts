import * as Schema from "effect/Schema";

const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Instant = Schema.DateTimeUtcFromString;
const Conclusion = Schema.Struct({ conclusion: Schema.NullOr(Schema.String) });
const Run = Schema.Struct({
  id: PositiveInt,
  created_at: Instant,
  run_attempt: PositiveInt,
  conclusion: Conclusion.fields.conclusion,
});
const Job = Schema.Struct({
  id: PositiveInt,
  name: Schema.String,
  conclusion: Conclusion.fields.conclusion,
  created_at: Schema.optionalKey(Schema.NullOr(Instant)),
  started_at: Schema.NullOr(Instant),
  completed_at: Schema.NullOr(Instant),
  runner_id: Schema.NullOr(Count),
  steps: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        started_at: Schema.optionalKey(Schema.NullOr(Instant)),
        completed_at: Schema.optionalKey(Schema.NullOr(Instant)),
        conclusion: Conclusion.fields.conclusion,
      }),
    ),
  ),
});
const RunPages = Schema.NonEmptyArray(
  Schema.Struct({ total_count: Count, workflow_runs: Schema.Array(Run) }),
);
const JobPages = Schema.NonEmptyArray(Schema.Struct({ total_count: Count, jobs: Schema.Array(Job) }));

export const DAY_MS = 86_400_000;
const CREATED_FILTER_LIMIT = 1_000;

export class CiTimingReportError extends Error {
  override readonly name = "CiTimingReportError";
  constructor(readonly detail: string) {
    super(detail);
  }
}

export type JobTiming = {
  readonly id: number;
  readonly name: string;
  readonly queueMs: number | undefined;
  readonly runMs: number;
};

type Attempt = {
  readonly cancelled: boolean;
  readonly jobs: readonly JobTiming[];
};

export type CiRun = {
  readonly createdAtMs: number;
  readonly attempts: readonly Attempt[];
};

type GitHubGet = (args: readonly string[]) => Promise<string>;

const jobTiming = (job: typeof Job.Type): JobTiming | undefined => {
  const started = job.started_at?.epochMilliseconds;
  const completed = job.completed_at?.epochMilliseconds;
  if (
    started === undefined ||
    completed === undefined ||
    completed < started ||
    job.conclusion === null ||
    job.conclusion === "skipped" ||
    (job.conclusion === "cancelled" && completed === started)
  ) {
    return undefined;
  }
  // GitHub assigns synthetic start/end times even when no runner executed the job.
  const stepRan = job.steps?.some(
    (step) =>
      step.conclusion !== "skipped" &&
      step.started_at != null &&
      step.completed_at != null &&
      step.completed_at.epochMilliseconds > step.started_at.epochMilliseconds,
  );
  if (!job.runner_id && !stepRan) return undefined;
  const created = job.created_at?.epochMilliseconds;
  return {
    id: job.id,
    name: job.name,
    queueMs: created !== undefined && created <= started ? started - created : undefined,
    runMs: completed - started,
  };
};

function requireCompletePages(
  path: string,
  pages: readonly { readonly total_count: number }[],
  items: readonly { readonly id: number }[],
): void {
  if (
    pages.some((page) => page.total_count !== items.length) ||
    new Set(items.map(({ id }) => id)).size !== items.length
  ) {
    throw new CiTimingReportError(`Incomplete or inconsistent pagination for ${path}; report not published.`);
  }
}

export async function collectCiRuns(get: GitHubGet, repo: string, asOfMs: number): Promise<readonly CiRun[]> {
  const base = `repos/${repo}/actions`;
  const created =
    `${new Date(asOfMs - 7 * DAY_MS).toISOString()}..${new Date(asOfMs).toISOString()}`.replaceAll(
      ".000Z",
      "Z",
    );
  const runsPath = `${base}/workflows/ci.yml/runs?per_page=100&created=${encodeURIComponent(created)}`;
  const runsPages = Schema.decodeUnknownSync(RunPages)(
    JSON.parse(await get(["api", "--paginate", "--slurp", runsPath])),
  );
  const runs = runsPages.flatMap((page) => page.workflow_runs);
  if (
    runs.length >= CREATED_FILTER_LIMIT ||
    runsPages.some((page) => page.total_count >= CREATED_FILTER_LIMIT)
  ) {
    throw new CiTimingReportError(
      "The 7-day CI search reached GitHub's 1,000-run limit; report not published.",
    );
  }
  requireCompletePages(runsPath, runsPages, runs);

  const collected: CiRun[] = [];
  for (const run of runs) {
    const attempts: Attempt[] = [];
    for (let number = 1; number <= run.run_attempt; number++) {
      const path = `${base}/runs/${run.id}/attempts/${number}`;
      const conclusion =
        number === run.run_attempt
          ? run.conclusion
          : Schema.decodeUnknownSync(Conclusion)(JSON.parse(await get(["api", path]))).conclusion;
      const pages = Schema.decodeUnknownSync(JobPages)(
        JSON.parse(await get(["api", "--paginate", "--slurp", `${path}/jobs?per_page=100`])),
      );
      const jobs = pages.flatMap((page) => page.jobs);
      requireCompletePages(`${path}/jobs`, pages, jobs);
      attempts.push({
        cancelled: conclusion === "cancelled",
        jobs: jobs.flatMap((job) => jobTiming(job) ?? []),
      });
    }
    collected.push({ createdAtMs: run.created_at.epochMilliseconds, attempts });
  }
  return collected;
}
