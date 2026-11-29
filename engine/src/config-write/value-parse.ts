/**
 * Pure `--type` value parser for config write verbs. Parses a raw CLI string
 * into an encoded value per the requested type. `string` is the identity
 * default; `number`/`boolean` are strict scalar parses; `json` is
 * `JSON.parse`; `yaml` is one YAML 1.2 document through `Bun.YAML`, the parser
 * the Landofile load decoders use, so a flow value such as `[a, b]` or
 * `{kind: http, url: http://localhost:3000}` typed on the command line needs
 * no inner double quotes and writes as ordinary block YAML. Anything a YAML
 * document can hold that a config file cannot store (several documents, tags,
 * non-finite numbers) is refused instead of written.
 */

import { causeMessage } from "@lando/sdk/errors";
import { Result } from "effect";

export type ValueType = "string" | "number" | "boolean" | "json" | "yaml";

export interface ValueParseFailure {
  readonly type: ValueType;
  readonly raw: string;
  readonly message: string;
}

const fail = (type: ValueType, raw: string, message: string): Result.Result<never, ValueParseFailure> =>
  Result.fail({ type, raw, message });

const DOCUMENT_START = /^---(?:[ \t].*)?$/;
const DOCUMENT_END = /^\.\.\.(?:[ \t].*)?$/;

/**
 * A config value is one document. `Bun.YAML.parse` merges several documents
 * into an array, which a single list document also produces, so count the
 * boundaries in the text instead. Directives (`%YAML`, `%TAG`), blank lines,
 * and comment lines are not content.
 */
const hasSeveralYamlDocuments = (raw: string): boolean => {
  let documents = 0;
  let endedByMarker = false;
  for (const line of raw.split(/\r?\n/)) {
    if (DOCUMENT_START.test(line)) {
      documents += 1;
      endedByMarker = false;
      continue;
    }
    if (DOCUMENT_END.test(line)) {
      documents = Math.max(documents, 1);
      endedByMarker = true;
      continue;
    }
    const text = line.trim();
    if (text === "" || text.startsWith("#") || text.startsWith("%")) continue;
    if (documents === 0 || endedByMarker) documents += 1;
    endedByMarker = false;
  }
  return documents > 1;
};

// A tag is `!` starting a node: the first token of the value or of an entry
// after `[`, `{`, `,`, `:`, or `-`. Bun.YAML drops the tag instead of acting on
// it, so `!override [a, b]` would store a plain list and `!!int '42'` a string.
// Quoted scalars and comments are skipped: a tag inside them is plain text.
const TAG_STARTS_NODE = new Set(["", "[", "{", ",", ":", "-"]);

const hasYamlTag = (raw: string): boolean => {
  let quote: '"' | "'" | undefined;
  let previous = "";
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw.charAt(index);
    if (quote === '"') {
      if (char === "\\") index += 1;
      else if (char === quote) quote = undefined;
      continue;
    }
    if (quote === "'") {
      if (char === "'" && raw.charAt(index + 1) === "'") index += 1;
      else if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      previous = char;
      continue;
    }
    if (/\s/.test(char)) continue;
    if (char === "#" && (index === 0 || /\s/.test(raw.charAt(index - 1)))) {
      const newline = raw.indexOf("\n", index);
      if (newline < 0) return false;
      index = newline;
      continue;
    }
    if (char === "!" && TAG_STARTS_NODE.has(previous)) return true;
    previous = char;
  }
  return false;
};

/** Why `value` cannot be stored as config data, if it cannot. */
const nonJsonProblem = (value: unknown): string | undefined => {
  if (value === null || typeof value === "string" || typeof value === "boolean") return undefined;
  if (typeof value === "number") {
    return Number.isFinite(value)
      ? undefined
      : `${String(value)} is not a finite number, which a config file cannot store.`;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const problem = nonJsonProblem(entry);
      if (problem !== undefined) return problem;
    }
    return undefined;
  }
  if (typeof value === "object") {
    for (const entry of Object.values(value)) {
      const problem = nonJsonProblem(entry);
      if (problem !== undefined) return problem;
    }
    return undefined;
  }
  return `${typeof value} is not a value a config file can store.`;
};

const yamlDetail = (cause: SyntaxError): string => cause.message.replace(/^YAML Parse error: /, "");

const parseYamlDocument = (raw: string): Result.Result<unknown, ValueParseFailure> => {
  if (hasSeveralYamlDocuments(raw)) {
    return fail("yaml", raw, "A config value is a single YAML document, but this value holds several.");
  }
  if (hasYamlTag(raw)) {
    return fail(
      "yaml",
      raw,
      "A config value cannot carry a YAML tag. Remove the tag, quote it inside the value, or pass `--type string` to store the text as written.",
    );
  }
  try {
    const value: unknown = Bun.YAML.parse(raw);
    const problem = nonJsonProblem(value);
    return problem === undefined ? Result.succeed(value) : fail("yaml", raw, problem);
  } catch (cause) {
    if (cause instanceof SyntaxError)
      return fail("yaml", raw, `The value is not valid YAML: ${yamlDetail(cause)}`);
    // Bun's parser and the data walk are recursive, so deeply nested input exhausts the stack.
    if (cause instanceof RangeError)
      return fail("yaml", raw, "The value is too deeply nested to store as config data.");
    throw cause;
  }
};

export const parseTypedValue = (raw: string, type: ValueType): Result.Result<unknown, ValueParseFailure> => {
  switch (type) {
    case "string":
      return Result.succeed(raw);
    case "number": {
      const num = Number(raw.trim());
      if (raw.trim() === "" || !Number.isFinite(num)) {
        return fail("number", raw, `\`${raw}\` is not a finite number.`);
      }
      return Result.succeed(num);
    }
    case "boolean": {
      const t = raw.trim();
      if (t === "true") return Result.succeed(true);
      if (t === "false") return Result.succeed(false);
      return fail("boolean", raw, `\`${raw}\` is not a boolean (expected \`true\` or \`false\`).`);
    }
    case "json":
      try {
        return Result.succeed(JSON.parse(raw) as unknown);
      } catch (cause) {
        return fail("json", raw, `\`${raw}\` is not valid JSON: ${causeMessage(cause)}`);
      }
    case "yaml":
      return parseYamlDocument(raw);
  }
};
