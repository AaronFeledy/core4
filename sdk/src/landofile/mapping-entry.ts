import { type KeyPosition, RepeatedMappingKey } from "./parse-diagnostic.ts";
import { type YamlReferenceState, registerYamlMerge } from "./yaml-references.ts";

// A double-quoted key carries the JSON escape subset the emitter writes, so any
// string key round-trips even when YAML cannot hold it plain.
const QUOTED_KEY = String.raw`"(?:[^"\\\u0000-\u001F]|\\(?:["\\/bfnrt]|u[0-9A-Fa-f]{4}))*"`;
const MAPPING_ENTRY_PATTERN = new RegExp(
  `^(${QUOTED_KEY}|<<|[A-Za-z0-9_.@/-]+(?::[A-Za-z0-9_.@/-]+)*):((?:\\s+.*)?)$`,
);
const MAPPING_ENTRY_FALLBACK_PATTERN = new RegExp(`^(${QUOTED_KEY}|<<|[A-Za-z0-9_.@/-]+):(.*)$`);

export interface MappingEntry {
  readonly key: string;
  // Columns and comment reconstruction use the spelling, not the decoded key.
  readonly rawKey: string;
  readonly rawValue: string;
  readonly isMergeKey: boolean;
}

export const unescapeDoubleQuotedScalar = (value: string): string =>
  value.replace(/\\(u[0-9a-fA-F]{4}|[\\"/nrtbf])/g, (_, escaped: string) => {
    if (escaped.startsWith("u") && escaped.length === 5) {
      return String.fromCharCode(Number.parseInt(escaped.slice(1), 16));
    }
    if (escaped === "n") return "\n";
    if (escaped === "r") return "\r";
    if (escaped === "t") return "\t";
    if (escaped === "b") return "\b";
    if (escaped === "f") return "\f";
    return escaped;
  });

export const splitMappingEntry = (
  text: string,
  options: { readonly compactValue?: boolean } = {},
): MappingEntry | undefined => {
  const match =
    text.match(MAPPING_ENTRY_PATTERN) ??
    (options.compactValue === true ? text.match(MAPPING_ENTRY_FALLBACK_PATTERN) : null);
  if (match === null) return undefined;
  const rawKey = match[1];
  const rawValue = match[2];
  if (rawKey === undefined || rawValue === undefined) return undefined;
  const quoted = rawKey.startsWith('"');
  return {
    key: quoted ? unescapeDoubleQuotedScalar(rawKey.slice(1, -1)) : rawKey,
    rawKey,
    rawValue,
    isMergeKey: !quoted && rawKey === "<<",
  };
};

export const claimMappingKey = (
  keyPositions: Map<string, KeyPosition>,
  entry: MappingEntry,
  position: KeyPosition,
): void => {
  if (entry.isMergeKey) return;
  const first = keyPositions.get(entry.key);
  if (first === undefined) {
    keyPositions.set(entry.key, position);
    return;
  }
  throw new RepeatedMappingKey(entry.key, first, position);
};

export const assignKeyedValue = (
  references: YamlReferenceState,
  target: Record<string, unknown>,
  entry: MappingEntry,
  value: unknown,
  location: { readonly line: number; readonly column: number },
): void => {
  if (entry.isMergeKey) {
    registerYamlMerge(references, target, value, location);
    return;
  }
  // `__proto__` is an ordinary document key, so define the property instead of
  // assigning through a setter that would mutate the prototype.
  Object.defineProperty(target, entry.key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
};
