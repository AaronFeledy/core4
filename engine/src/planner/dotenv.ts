import { LandofileValidationError } from "@lando/sdk/errors";
import {
  type AppPlan,
  type CurrentExecutableAppPlan,
  type ServiceDotenvConfig,
  type ServiceDotenvPlan,
  type ValidationIssue,
  canonicalDotenvFilePath,
  validationIssue,
} from "@lando/sdk/schema";
import { Effect } from "effect";

const DOTENV_DEFAULT_FILE = ".env";
/** Values may carry tab, newline, and carriage return; every other control character is refused. */
const hasControlCharacter = (value: string): boolean =>
  [...value].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f;
  });
// Case-insensitive: a case-insensitive checkout can hold `.LANDO.YML`.
const LANDOFILE_BASENAME = /^\.lando(?:\.[\w.-]+)*\.(?:ya?ml|ts|js)$/iu;

const bytewise = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

const sortedValues = (values: Readonly<Record<string, string>>): Record<string, string> =>
  Object.fromEntries(Object.entries(values).sort(([left], [right]) => bytewise(left, right)));

const invalid = (input: {
  readonly landofilePath: string;
  readonly path: ReadonlyArray<string | number>;
  readonly message: string;
  readonly suggestion: string;
}): LandofileValidationError =>
  new LandofileValidationError({
    file: input.landofilePath,
    message: input.message,
    remediation: input.suggestion,
    issues: [validationIssue([...input.path], input.message, input.suggestion)],
  });

/**
 * Normalize one authored `services.<name>.dotenv` declaration into its plan
 * shape. `file` defaults to `.env` here, not in the schema, so the published
 * authored struct carries no default.
 */
export const resolveServiceDotenv = (input: {
  readonly landofilePath: string;
  readonly name: string;
  readonly config: ServiceDotenvConfig;
}): Effect.Effect<ServiceDotenvPlan, LandofileValidationError> => {
  const { name } = input;
  const path = ["services", name, "dotenv"] as const;
  const file = canonicalDotenvFilePath(input.config.file ?? DOTENV_DEFAULT_FILE);
  if (LANDOFILE_BASENAME.test(file.split("/").at(-1) ?? file)) {
    return Effect.fail(
      invalid({
        landofilePath: input.landofilePath,
        path: [...path, "file"],
        message: "dotenv.file cannot be a Landofile.",
        suggestion: "Choose another file, such as .env.",
      }),
    );
  }
  const seed = input.config.seed === undefined ? undefined : canonicalDotenvFilePath(input.config.seed);
  if (seed === file) {
    return Effect.fail(
      invalid({
        landofilePath: input.landofilePath,
        path: [...path, "seed"],
        message: "dotenv.seed cannot be the dotenv file itself.",
        suggestion: "Choose the file Lando copies into the dotenv file, such as .env.example.",
      }),
    );
  }
  for (const [key, value] of Object.entries(input.config.values)) {
    if (!hasControlCharacter(value)) continue;
    return Effect.fail(
      invalid({
        landofilePath: input.landofilePath,
        path: [...path, "values", key],
        message: `services.${name}.dotenv.values.${key} contains a control character Lando cannot write to a dotenv file.`,
        suggestion:
          "Remove the control character; a dotenv value is a single line and Lando refuses to write the rest.",
      }),
    );
  }
  return Effect.succeed({
    file,
    ...(seed === undefined ? {} : { seed }),
    values: sortedValues(input.config.values),
  });
};

type Declaration = { readonly name: string; readonly dotenv: ServiceDotenvPlan };

const declarationsOf = (
  services: Readonly<Record<string, { readonly name: string; readonly dotenv?: ServiceDotenvPlan }>>,
): ReadonlyArray<Declaration> =>
  Object.values(services).flatMap((service) =>
    service.dotenv === undefined ? [] : [{ name: service.name, dotenv: service.dotenv }],
  );

interface MergedFile {
  readonly seed?: string;
  readonly values: Readonly<Record<string, string>>;
  readonly services: ReadonlyArray<string>;
}

const mergeDeclarations = (declarations: ReadonlyArray<Declaration>) => {
  const files = new Map<string, { seed?: string; values: Record<string, string>; services: string[] }>();
  const issues: Array<ValidationIssue> = [];
  for (const { name, dotenv } of declarations) {
    const entry = files.get(dotenv.file) ?? { values: {}, services: [] };
    entry.services.push(name);
    if (entry.seed !== undefined && dotenv.seed !== undefined && entry.seed !== dotenv.seed) {
      const first = entry.services[0];
      issues.push(
        validationIssue(
          ["services", name, "dotenv", "seed"],
          `Services ${first ?? "one service"} and ${name} declare different seed files for ${dotenv.file}.`,
          `Use one seed for ${dotenv.file} on every service that declares it.`,
        ),
      );
    }
    if (entry.seed === undefined && dotenv.seed !== undefined) entry.seed = dotenv.seed;
    for (const [key, value] of Object.entries(dotenv.values)) {
      // A plain object lookup would treat inherited names such as `constructor`
      // as an already-declared value.
      const existing = Object.hasOwn(entry.values, key) ? entry.values[key] : undefined;
      if (existing !== undefined && existing !== value) {
        const first = entry.services[0];
        issues.push(
          validationIssue(
            ["services", name, "dotenv", "values", key],
            `Services ${first ?? "one service"} and ${name} both keep ${key} in ${dotenv.file} but disagree on its value.`,
            `Give ${key} the same value on every service that declares ${dotenv.file}, or point one service at a different file.`,
          ),
        );
        continue;
      }
      entry.values[key] = value;
    }
    files.set(dotenv.file, entry);
  }
  return { files, issues };
};

const mergedFile = (entry: MergedFile): MergedFile => ({
  ...(entry.seed === undefined ? {} : { seed: entry.seed }),
  values: sortedValues(entry.values),
  services: [...entry.services].sort(bytewise),
});

export const mergeDotenvFiles = (input: {
  readonly landofilePath: string;
  readonly services: Readonly<Record<string, { readonly name: string; readonly dotenv?: ServiceDotenvPlan }>>;
}): Effect.Effect<ReadonlyMap<string, MergedFile>, LandofileValidationError> => {
  const { files, issues } = mergeDeclarations(declarationsOf(input.services));
  if (issues.length > 0) {
    const [first] = issues;
    return Effect.fail(
      new LandofileValidationError({
        file: input.landofilePath,
        message: first?.message ?? "Services disagree about a dotenv file.",
        remediation: first?.suggestion ?? "Make every service that declares a dotenv file agree on it.",
        issues,
      }),
    );
  }
  return Effect.succeed(new Map([...files].map(([file, entry]) => [file, mergedFile(entry)] as const)));
};

/**
 * Give every service that declares a dotenv file the file's merged content, so
 * the plan states the values the service will read and the create fingerprint
 * changes for every consumer when any key of that file changes.
 */
export const adoptDotenvFiles = (
  landofilePath: string,
  plan: CurrentExecutableAppPlan,
): Effect.Effect<CurrentExecutableAppPlan, LandofileValidationError> =>
  mergeDotenvFiles({
    landofilePath,
    services: plan.services,
  }).pipe(
    Effect.map((files) => {
      if (files.size === 0) return plan;
      return {
        ...plan,
        services: Object.fromEntries(
          Object.entries(plan.services).map(([name, service]) => {
            const dotenv = service.dotenv;
            if (dotenv === undefined) return [name, service] as const;
            const merged = files.get(dotenv.file);
            if (merged === undefined) return [name, service] as const;
            return [
              name,
              {
                ...service,
                dotenv: {
                  file: dotenv.file,
                  ...(merged.seed === undefined ? {} : { seed: merged.seed }),
                  values: merged.values,
                },
              },
            ] as const;
          }),
        ),
      };
    }),
  );

/**
 * `adoptDotenvFiles` stamps every declaring service with the same merged content,
 * so the first declaration for a file already contains all its values.
 */
export const dotenvFilesForPlan = (
  plan: Pick<AppPlan, "services">,
): ReadonlyArray<MergedFile & { readonly file: string }> => {
  const files = new Map<
    string,
    { seed?: string; values: Readonly<Record<string, string>>; services: string[] }
  >();
  for (const [name, service] of Object.entries(plan.services)) {
    const dotenv = service.dotenv;
    if (dotenv === undefined) continue;
    const entry = files.get(dotenv.file) ?? {
      ...(dotenv.seed === undefined ? {} : { seed: dotenv.seed }),
      values: dotenv.values,
      services: [],
    };
    entry.services.push(name);
    files.set(dotenv.file, entry);
  }
  return [...files]
    .map(([file, entry]) => ({
      file,
      ...(entry.seed === undefined ? {} : { seed: entry.seed }),
      values: entry.values,
      services: [...entry.services].sort(bytewise),
    }))
    .sort((left, right) => bytewise(left.file, right.file));
};
