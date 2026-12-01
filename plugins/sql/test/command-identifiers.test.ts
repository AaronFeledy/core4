import { describe, expect, test } from "bun:test";

import type { SqlCommandCreds } from "../src/families.ts";
import { dumpCommand, loadCommand, resetCommand } from "../src/families.ts";

// Names the credential schemas admit (any string) that a server reads differently when spliced
// unquoted: quote characters of every family, statement separators, case, punctuation, and text
// that looks like a client option.
const AUTHORED_NAMES = [
  "a`b",
  "a`;DROP DATABASE `other",
  "x; DROP DATABASE other",
  'a"b',
  'x"; DROP SCHEMA keep CASCADE; --',
  "a'b",
  "a]b",
  "a];DROP DATABASE [other",
  "Mixed-Case name",
  "back\\slash",
  "--init-command=DROP DATABASE other",
  "app$(SQLCMDPASSWORD)",
  "line\nbreak",
  "ünï🦄",
] as const;

type Quote = { readonly open: string; readonly close: string; readonly kind: "identifier" | "string" };
type LexedStatement = {
  readonly shape: string;
  readonly identifiers: ReadonlyArray<string>;
  readonly strings: ReadonlyArray<string>;
};

/**
 * Oracle for how a server splits SQL text: top-level `;` ends a statement, and each quoted
 * token (closing quote doubled to escape it) is decoded and replaced by `?` in the statement shape.
 */
const lexStatements = (sql: string, quotes: ReadonlyArray<Quote>): ReadonlyArray<LexedStatement> => {
  const statements: LexedStatement[] = [];
  let shape = "";
  let identifiers: string[] = [];
  let strings: string[] = [];
  const finish = () => {
    const trimmed = shape.replaceAll(/\s+/gu, " ").trim();
    if (trimmed.length > 0) statements.push({ shape: trimmed, identifiers, strings });
    shape = "";
    identifiers = [];
    strings = [];
  };
  let index = 0;
  while (index < sql.length) {
    const char = sql.charAt(index);
    const quote = quotes.find((candidate) => candidate.open === char);
    if (quote !== undefined) {
      let value = "";
      index += 1;
      while (true) {
        if (index >= sql.length) throw new Error(`unterminated ${quote.kind} in ${JSON.stringify(sql)}`);
        const inner = sql.charAt(index);
        if (inner === quote.close && sql.charAt(index + 1) === quote.close) {
          value += quote.close;
          index += 2;
        } else if (inner === quote.close) {
          index += 1;
          break;
        } else {
          value += inner;
          index += 1;
        }
      }
      (quote.kind === "identifier" ? identifiers : strings).push(value);
      shape += "?";
      continue;
    }
    if (char === ";") finish();
    else shape += char;
    index += 1;
  }
  finish();
  return statements;
};

const MYSQL_QUOTES = [{ open: "`", close: "`", kind: "identifier" }] as const satisfies ReadonlyArray<Quote>;
const POSTGRES_QUOTES = [
  { open: '"', close: '"', kind: "identifier" },
  { open: "'", close: "'", kind: "string" },
] as const satisfies ReadonlyArray<Quote>;

const optionValue = (argv: ReadonlyArray<string>, option: string): string => {
  const at = argv.indexOf(option);
  const value = argv[at + 1];
  if (at === -1 || value === undefined) throw new Error(`${option} missing from ${JSON.stringify(argv)}`);
  return value;
};

// The mysql clients' own short options that take the next argument as their value.
const MYSQL_VALUE_OPTIONS = new Set(["-h", "-P", "-u", "-D", "-e"]);

/**
 * Oracle for the mysql clients' option parser (my_getopt): arguments starting with `-` are options
 * until a bare `--`, and everything else is a positional argument.
 */
const mysqlPositionals = (argv: ReadonlyArray<string>): ReadonlyArray<string> => {
  const positionals: string[] = [];
  let index = 1;
  while (index < argv.length) {
    const arg = argv[index] ?? "";
    if (arg === "--") return [...positionals, ...argv.slice(index + 1)];
    if (arg.startsWith("-") && arg.length > 1) index += MYSQL_VALUE_OPTIONS.has(arg) ? 2 : 1;
    else {
      positionals.push(arg);
      index += 1;
    }
  }
  return positionals;
};

const credsFor = (overrides: Partial<SqlCommandCreds>): SqlCommandCreds => ({
  user: "app",
  database: "app",
  port: 3306,
  ...overrides,
});

describe("authored database names in client commands", () => {
  test.each(["mysql", "mariadb"] as const)(
    "%s reset drops and recreates exactly the configured database",
    (family) => {
      for (const database of AUTHORED_NAMES) {
        const sql = optionValue(resetCommand(family, credsFor({ database })), "-e");
        expect(lexStatements(sql, MYSQL_QUOTES)).toEqual([
          { shape: "DROP DATABASE IF EXISTS ?", identifiers: [database], strings: [] },
          { shape: "CREATE DATABASE ?", identifiers: [database], strings: [] },
        ]);
      }
    },
  );

  test.each(["mysql", "mariadb"] as const)(
    "%s dump and load read the database name as an argument",
    (family) => {
      for (const database of AUTHORED_NAMES) {
        for (const argv of [
          dumpCommand(family, credsFor({ database })),
          loadCommand(family, credsFor({ database })),
        ]) {
          expect(mysqlPositionals(argv)).toEqual([database]);
        }
      }
    },
  );

  test("postgres reset grants the recreated schema to exactly the configured user", () => {
    for (const user of AUTHORED_NAMES) {
      const sql = optionValue(resetCommand("postgres", credsFor({ user })), "-c");
      expect(lexStatements(sql, POSTGRES_QUOTES)).toEqual([
        { shape: "DROP SCHEMA public CASCADE", identifiers: [], strings: [] },
        { shape: "CREATE SCHEMA public", identifiers: [], strings: [] },
        { shape: "GRANT ALL ON SCHEMA public TO ?", identifiers: [user], strings: [] },
      ]);
    }
  });

  test("postgres reset keeps the case of the configured user", () => {
    const argv = resetCommand("postgres", credsFor({ user: "Lando" }));
    expect(optionValue(argv, "-c")).toBe(
      'DROP SCHEMA public CASCADE; CREATE SCHEMA public; GRANT ALL ON SCHEMA public TO "Lando";',
    );
  });

  test("mysql reset doubles backticks inside the database name", () => {
    const argv = resetCommand("mysql", credsFor({ database: "a`;DROP DATABASE `other" }));
    expect(optionValue(argv, "-e")).toBe(
      "DROP DATABASE IF EXISTS `a``;DROP DATABASE ``other`; CREATE DATABASE `a``;DROP DATABASE ``other`;",
    );
  });
});
