/**
 * Minimal, dependency-free YAML subset parser shared by `ConfigService`
 * (`core/src/services/config.ts`) and the cold-start root resolver
 * (`core/src/config/roots.ts`).
 *
 * This is the **single source of truth** for how `<userConfRoot>/config.yml` is
 * interpreted. `resolveUserDataRoot` runs on the `lando shellenv` fast path
 * (bootstrap `none`, no Effect runtime), so it
 * cannot import `ConfigService` (that module pulls in Effect). Previously
 * `roots.ts` hand-rolled its own line scanner, which diverged from
 * `parseConfigYaml` on duplicate keys, block-then-scalar, indented keys, and
 * YAML `null` — recreating the very `setup` vs `shellenv` PATH mismatch the
 * config.yml layer was added to fix. Both paths now parse with this module so
 * they cannot disagree.
 *
 * This module deliberately imports nothing from `@lando/sdk` (its error barrel
 * pulls Effect) — it throws a plain {@link MinimalYamlError} that callers map to
 * their own error type.
 */

import { MinimalYamlError, type YamlLocation, checkJsonKeys, recordKey } from "./yaml-keys.ts";

export { DuplicateYamlKeyError, MinimalYamlError } from "./yaml-keys.ts";

export const parseScalar = (value: string, location?: YamlLocation): unknown => {
  const trimmed = value.trim();
  if (trimmed === "") return "";
  if (trimmed === "null") return null;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (trimmed === "[]") return [];
  if (trimmed === "{}") return {};
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (trimmed.includes("{")) checkJsonKeys(trimmed, location ?? { line: 1, column: 1 });
      return parsed;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw new MinimalYamlError(
        `Unsupported YAML value${location === undefined ? "" : ` at line ${location.line}, column ${location.column}`}`,
      );
    }
  }
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return unescapeDoubleQuoted(trimmed.slice(1, -1));
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
};

const unescapeDoubleQuoted = (value: string): string => {
  try {
    return JSON.parse(`"${value}"`) as string;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    // Preserve unknown escapes in existing path values while decoding quotes and backslashes.
    return value.replace(/\\(["\\])/g, "$1");
  }
};

interface ParsedLine extends YamlLocation {
  readonly indent: number;
  readonly text: string;
}

const yamlError = (category: string, line: ParsedLine): MinimalYamlError =>
  new MinimalYamlError(`${category} at line ${line.line}, column ${line.indent + 1}`);

const MAPPING_KEY = String.raw`(?:[A-Za-z0-9_./-]+|"(?:[^"\\\u0000-\u001F]|\\(?:["\\/bfnrt]|u[0-9A-Fa-f]{4}))*")`;
const VALUE_PREFIX = new RegExp(`^ *(?:- \\s*)?(?:${MAPPING_KEY}:[ \\t]*)?`);
const MAP_ENTRY = new RegExp(`^(${MAPPING_KEY}):(.*)$`);
const LIST_MAP_ENTRY = new RegExp(`^(${MAPPING_KEY}):(?=\\s|$)(.*)$`);
const decodeKey = (key: string): string =>
  key.startsWith('"') ? unescapeDoubleQuoted(key.slice(1, -1)) : key;

/** Track quotes in quoted scalars and JSON flow values, not apostrophes in plain text. */
const stripInlineComment = (line: string): string => {
  const valueStart = VALUE_PREFIX.exec(line)?.[0].length ?? 0;
  const value = line.slice(valueStart);
  const quoted = /^["'[{]/.test(value);
  if (!quoted) {
    for (let index = valueStart; index < line.length; index += 1) {
      if (line[index] === "#" && (index === 0 || /\s/.test(line[index - 1] ?? ""))) {
        return line.slice(0, index);
      }
    }
    return line;
  }
  let inSingle = false;
  let inDouble = false;
  for (let index = valueStart; index < line.length; index += 1) {
    const char = line[index];
    if (inDouble && char === "\\") {
      index += 1;
      continue;
    }
    if (char === "'" && !inDouble) {
      if (inSingle && line[index + 1] === "'") {
        index += 1;
        continue;
      }
      inSingle = !inSingle;
      continue;
    }
    if (char === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (char === "#" && !inSingle && !inDouble && (index === 0 || /\s/.test(line[index - 1] ?? ""))) {
      return line.slice(0, index);
    }
  }
  return line;
};

const toLines = (text: string): ReadonlyArray<ParsedLine> => {
  const lines: ParsedLine[] = [];
  for (const [index, rawLine] of text.split(/\r?\n/).entries()) {
    const withoutComment = stripInlineComment(rawLine);
    const trimmedLine = withoutComment.trim();
    if (trimmedLine === "" || trimmedLine.startsWith("#")) continue;
    lines.push({
      indent: withoutComment.match(/^ */)?.[0].length ?? 0,
      column: withoutComment.length - withoutComment.trimStart().length + 1,
      line: index + 1,
      text: trimmedLine,
    });
  }
  return lines;
};

const scalarAfterKey = (at: YamlLocation, rawKey: string, rawValue: string) =>
  parseScalar(rawValue, {
    line: at.line,
    column: at.column + rawKey.length + 1 + rawValue.length - rawValue.trimStart().length,
  });

const parseList = (
  lines: ReadonlyArray<ParsedLine>,
  start: number,
  indent: number,
): readonly [ReadonlyArray<unknown>, number] => {
  const result: unknown[] = [];
  let index = start;
  while (index < lines.length) {
    const line = lines[index];
    if (line === undefined || line.indent < indent) break;
    if (line.indent > indent) throw yamlError("Malformed YAML indentation", line);
    if (!line.text.startsWith("- ")) break;

    const rawItem = line.text.slice(2);
    const value = rawItem.trimStart();
    const at = { line: line.line, column: line.column + 2 + rawItem.length - value.length };
    if (value === "") throw yamlError("Malformed YAML", line);
    const [, firstKey, firstRawValue] = LIST_MAP_ENTRY.exec(value) ?? [];
    if (firstKey !== undefined && firstRawValue !== undefined) {
      const key = decodeKey(firstKey);
      const seen = new Map([[key, at]]);
      const item: Record<string, unknown> = {
        [key]: scalarAfterKey(at, firstKey, firstRawValue),
      };
      index += 1;
      while (index < lines.length) {
        const child = lines[index];
        if (child === undefined || child.indent <= indent) break;
        if (child.text.startsWith("- ")) break;
        // Accept both the first key's physical alignment and the legacy two-space indent.
        if (child.indent !== at.column - 1 && child.indent !== indent + 2) {
          throw yamlError("Malformed YAML indentation", child);
        }
        const [, childKey, childRawValue] = MAP_ENTRY.exec(child.text) ?? [];
        if (childKey === undefined || childRawValue === undefined) throw yamlError("Malformed YAML", child);
        const key = decodeKey(childKey);
        recordKey(seen, key, { line: child.line, column: child.column });
        Object.defineProperty(item, key, {
          configurable: true,
          enumerable: true,
          writable: true,
          value: scalarAfterKey(child, childKey, childRawValue),
        });
        index += 1;
      }
      result.push(item);
      continue;
    }

    result.push(parseScalar(value, at));
    index += 1;
  }
  return [result, index];
};

const parseMap = (
  lines: ReadonlyArray<ParsedLine>,
  start: number,
  indent: number,
): readonly [Record<string, unknown>, number] => {
  const root: Record<string, unknown> = {};
  const seen = new Map<string, YamlLocation>();
  let index = start;
  while (index < lines.length) {
    const line = lines[index];
    if (line === undefined || line.indent < indent) break;
    if (line.text.startsWith("- ")) {
      if (line.indent > indent) throw yamlError("Malformed YAML indentation", line);
      break;
    }

    // A `key: value` line indented deeper than this map's own level (e.g. a
    // stray extra indent after a sibling scalar) has nowhere valid to nest —
    // the preceding key already consumed a scalar value, so it cannot hold a
    // child map. Record it on this map instead of hard-failing the whole
    // file; `parseMinimalYaml` favors recovering a usable root object over
    // rejecting a config.yml for a single misindented line.
    const [, rawKey, rawValue] = MAP_ENTRY.exec(line.text) ?? [];
    if (rawKey === undefined || rawValue === undefined) throw yamlError("Malformed YAML", line);
    const key = decodeKey(rawKey);
    recordKey(seen, key, { line: line.line, column: line.column });
    const assign = (value: unknown) =>
      Object.defineProperty(root, key, { configurable: true, enumerable: true, writable: true, value });
    if (rawValue.trim() === "") {
      const next = lines[index + 1];
      if (next === undefined || next.indent <= line.indent) {
        assign({});
        index += 1;
        continue;
      }
      if (next.text.startsWith("- ")) {
        const [items, nextIndex] = parseList(lines, index + 1, next.indent);
        assign(items);
        index = nextIndex;
        continue;
      }
      const [nested, nextIndex] = parseMap(lines, index + 1, next.indent);
      assign(nested);
      index = nextIndex;
      continue;
    }

    assign(scalarAfterKey(line, rawKey, rawValue));
    index += 1;
  }
  return [root, index];
};

export const parseMinimalYaml = (text: string): Record<string, unknown> => {
  const lines = toLines(text);
  const [parsed, index] = parseMap(lines, 0, 0);
  if (index < lines.length) {
    const line = lines[index];
    if (line !== undefined) throw yamlError("Malformed YAML", line);
  }
  return parsed;
};
