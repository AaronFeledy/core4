import * as Schema from "effect/Schema";

const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Instant = Schema.DateTimeUtcFromString;
const Conclusion = Schema.NullOr(Schema.String);
const AttemptResponse = Schema.Struct({ conclusion: Conclusion });
const Run = Schema.Struct({
  id: PositiveInt,
  created_at: Instant,
  run_attempt: PositiveInt,
  conclusion: Conclusion,
});
const Job = Schema.Struct({
  id: PositiveInt,
  name: Schema.String,
  conclusion: Conclusion,
  created_at: Schema.optionalKey(Schema.NullOr(Instant)),
  started_at: Schema.NullOr(Instant),
  completed_at: Schema.NullOr(Instant),
  runner_id: Schema.NullOr(Count),
  steps: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        started_at: Schema.optionalKey(Schema.NullOr(Instant)),
        completed_at: Schema.optionalKey(Schema.NullOr(Instant)),
        conclusion: Conclusion,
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
export const RUN_FETCH_CONCURRENCY = 8;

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

export type CiRunCollection = {
  readonly runs: readonly CiRun[];
  /** Runs whose attempts or jobs could not be read after retries. */
  readonly unreadable: number;
};

/** Above this share of unreadable runs, the report would mislead; publish nothing. */
const MAX_UNREADABLE_SHARE = 0.1;

type GitHubGet = (args: readonly string[]) => Promise<string>;

const mapBounded = async <A, B>(
  items: readonly A[],
  limit: number,
  run: (item: A) => Promise<B>,
): Promise<B[]> => {
  const results: B[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let index = next++; index < items.length; index = next++) {
      results[index] = await run(items[index] as A);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
};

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

export async function collectCiRuns(get: GitHubGet, repo: string, asOfMs: number): Promise<CiRunCollection> {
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

  // One request per run attempt; serially, a week of runs outlasts the job's time limit.
  const read = await mapBounded(runs, RUN_FETCH_CONCURRENCY, async (run): Promise<CiRun | undefined> => {
    try {
      const attempts: Attempt[] = [];
      for (let number = 1; number <= run.run_attempt; number++) {
        const path = `${base}/runs/${run.id}/attempts/${number}`;
        const conclusion =
          number === run.run_attempt
            ? run.conclusion
            : Schema.decodeUnknownSync(AttemptResponse)(JSON.parse(await get(["api", path]))).conclusion;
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
      return { createdAtMs: run.created_at.epochMilliseconds, attempts };
    } catch (error) {
      console.error(`Skipping run ${run.id}: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  });
  const collected = read.flatMap((run) => run ?? []);
  const unreadable = runs.length - collected.length;
  if (unreadable > runs.length * MAX_UNREADABLE_SHARE) {
    throw new CiTimingReportError(
      `${unreadable} of ${runs.length} CI runs could not be read; report not published.`,
    );
  }
  return { runs: collected, unreadable };
}
