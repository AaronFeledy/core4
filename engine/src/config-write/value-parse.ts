/**
 * Pure `--type` value parser for config write verbs. Parses a raw CLI string
 * into an encoded value per the requested type. `string` is the identity
 * default; `number`/`boolean` are strict scalar parses; `json` is
 * `JSON.parse`; `yaml` is one YAML 1.2 document through `Bun.YAML`, the parser
 * the Landofile load decoders use, so a flow value such as `[a, b]` or
 * `{kind: http, url: http://localhost:3000}` typed on the command line needs
 * no inner double quotes and writes as ordinary block YAML. Anything a YAML
 * document can hold that a config file cannot store (document markers, tags,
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

// A line starting with `---` or `...` followed by whitespace or the end of the
// line is always a YAML document marker; it cannot appear inside any scalar.
const DOCUMENT_MARKER = /^(?:---|\.\.\.)(?:[ \t]|$)/;

const hasDocumentMarker = (raw: string): boolean =>
  raw.split(/\r?\n/).some((line) => DOCUMENT_MARKER.test(line));

const PRIVATE_USE_START = 0xe000;
const PRIVATE_USE_END = 0xf8ff;

/** A string `raw` does not contain, so substituting it for `!` cannot collide with text. */
const tagSentinel = (raw: string): string => {
  for (let code = PRIVATE_USE_START; code <= PRIVATE_USE_END; code += 1) {
    const candidate = String.fromCodePoint(code);
    if (!raw.includes(candidate)) return candidate;
  }
  let candidate = String.fromCodePoint(PRIVATE_USE_START);
  while (raw.includes(candidate)) candidate += String.fromCodePoint(PRIVATE_USE_START);
  return candidate;
};

const restoreTagSentinel = (value: unknown, sentinel: string): unknown => {
  if (typeof value === "string") return value.replaceAll(sentinel, "!");
  if (Array.isArray(value)) return value.map((entry) => restoreTagSentinel(entry, sentinel));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key.replaceAll(sentinel, "!"),
      restoreTagSentinel(entry, sentinel),
    ]),
  );
};

const yamlDataEqual = (left: unknown, right: unknown): boolean => {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left))
    return (
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((entry, index) => yamlDataEqual(entry, right[index]))
    );
  if (left === null || typeof left !== "object" || right === null || typeof right !== "object") return false;
  if (Array.isArray(right)) return false;
  const entries = Object.entries(left);
  const rightRecord = right as Record<string, unknown>;
  return (
    entries.length === Object.keys(rightRecord).length &&
    entries.every(([key, entry]) => Object.hasOwn(rightRecord, key) && yamlDataEqual(entry, rightRecord[key]))
  );
};

/**
 * A `!` that YAML reads as a tag is syntax, and `Bun.YAML` drops the tag without
 * applying it, so the stored value would differ from what the author wrote. A
 * `!` that is text (inside a plain, quoted, or block scalar) changes nothing.
 * Substitute every `!` with a character `raw` cannot contain and compare: a
 * tag either breaks the parse or changes the document once the substitution is
 * mapped back, and literal text parses to the same document.
 */
const hasYamlTag = (raw: string, parsed: unknown): boolean => {
  if (!raw.includes("!")) return false;
  const sentinel = tagSentinel(raw);
  let substituted: unknown;
  try {
    substituted = Bun.YAML.parse(raw.replaceAll("!", sentinel));
  } catch (cause) {
    if (cause instanceof SyntaxError) return true;
    throw cause;
  }
  return !yamlDataEqual(parsed, restoreTagSentinel(substituted, sentinel));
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
  if (hasDocumentMarker(raw)) {
    return fail("yaml", raw, "A config value is one YAML document without `---` or `...` markers.");
  }
  try {
    const value: unknown = Bun.YAML.parse(raw);
    if (hasYamlTag(raw, value)) {
      return fail(
        "yaml",
        raw,
        "A config value cannot carry a YAML tag. Remove the tag, quote it inside the value, or pass `--type string` to store the text as written.",
      );
    }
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
