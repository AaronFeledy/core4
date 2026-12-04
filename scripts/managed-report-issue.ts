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

// Letters, digits, and plain punctuation stay readable in the raw body; everything else becomes
// a numeric entity, which keeps untrusted markup, mentions, links, table pipes, and control
// characters inert. GitHub also autolinks `GH-123`-style references and 7-40 character hex
// words (commit SHAs), so a hyphen before a digit and the first character of a hex word are
// encoded too.
const REPORT_TEXT_SAFE = /^[\p{L}\p{N} ,()/]$/u;
const HEX_WORD = /(?<![\p{L}\p{N}])[0-9a-f]{7,40}(?![\p{L}\p{N}])/giu;
const STARTS_WITH_DIGIT = /^\p{N}/u;

export const escapeReportText = (text: string): string => {
  const hexWordStarts = new Set(Array.from(text.matchAll(HEX_WORD), (match) => match.index));
  let escaped = "";
  let offset = 0;
  for (const character of text) {
    const next = text.slice(offset + character.length, offset + character.length + 2);
    const literal =
      !hexWordStarts.has(offset) &&
      (REPORT_TEXT_SAFE.test(character) || (character === "-" && !STARTS_WITH_DIGIT.test(next)));
    escaped += literal ? character : `&#${character.codePointAt(0)};`;
    offset += character.length;
  }
  return escaped;
};
