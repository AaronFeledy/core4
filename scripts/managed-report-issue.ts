import * as Schema from "effect/Schema";

const Issues = Schema.Array(
  Schema.Array(
    Schema.Struct({
      number: Schema.Number,
      title: Schema.String,
      body: Schema.NullOr(Schema.String),
      state: Schema.Literals(["open", "closed"]),
      pull_request: Schema.optionalKey(Schema.Unknown),
      user: Schema.Struct({ login: Schema.String }),
    }),
  ),
);

export type ManagedIssueIdentity = {
  readonly title: string;
  readonly marker: string;
};

// Paginated REST listing includes closed issues and avoids the search index's create lag.
export const managedIssueListArgs = (repo: string): readonly string[] => [
  "api",
  "--paginate",
  "--slurp",
  `repos/${repo}/issues?state=all&per_page=100`,
];

export const ownedReportIssues = (output: string, { title, marker }: ManagedIssueIdentity) =>
  Schema.decodeUnknownSync(Issues)(JSON.parse(output))
    .flat()
    .filter(
      (issue) =>
        issue.pull_request === undefined &&
        issue.title === title &&
        issue.user.login === "github-actions[bot]" &&
        issue.body?.startsWith(`${marker}\n`),
    );

// Letters, digits, and punctuation that cannot form Markdown, mentions, or autolinks stay
// readable in the raw body; everything else becomes a numeric entity, which keeps untrusted
// markup, mentions, links, table pipes, and control characters inert.
const REPORT_TEXT_SAFE = /^[\p{L}\p{N} ,()/-]$/u;

export const escapeReportText = (text: string): string =>
  Array.from(text, (character) =>
    REPORT_TEXT_SAFE.test(character) ? character : `&#${character.codePointAt(0)};`,
  ).join("");
