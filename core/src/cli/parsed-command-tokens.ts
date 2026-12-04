import { type OclifFlagDefinition, parseFlagsAndPositionals } from "./compiled-argv";
import type { CommandTokens } from "./invocation";

/** Interpret the normalized lead, never the literal command tail. */
export const parseCommandTokens = (
  tokens: CommandTokens,
  flags: Readonly<Record<string, OclifFlagDefinition>>,
  options: Parameters<typeof parseFlagsAndPositionals>[2],
) => {
  const lead = parseFlagsAndPositionals(tokens.argv.slice(0, tokens.tailStart), flags, options);
  const explicitSeparator = tokens.argv[tokens.tailStart] === "--";
  return {
    flags: lead.flags,
    positionals: [...lead.positionals, ...tokens.argv.slice(tokens.tailStart + (explicitSeparator ? 1 : 0))],
    ...(explicitSeparator ? { separatorAt: lead.positionals.length } : {}),
  };
};

export const bindCommandPositionals = (
  positionals: ReadonlyArray<string>,
  definitions: Readonly<Record<string, { readonly multiple?: boolean }>> = {},
  options: { readonly includeEmptyMultiple?: true } = {},
) => {
  const args: Record<string, unknown> = {};
  const entries = Object.entries(definitions);
  for (const [index, [name, definition]] of entries.entries()) {
    if (definition.multiple === true) {
      if (index < positionals.length || options.includeEmptyMultiple) args[name] = positionals.slice(index);
      return { args, raw: [] };
    }
    const value = positionals[index];
    if (value !== undefined) args[name] = value;
  }
  return { args, raw: positionals.slice(entries.length) };
};
