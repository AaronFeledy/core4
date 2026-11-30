import { basename, join } from "node:path";
import type { AppPlan, CommandWarning, ConfigLintViolation, ServiceName } from "@lando/sdk/schema";
import type { FileSystem } from "@lando/sdk/services";
import { type Context, Effect, Result } from "effect";

export const PHPUNIT_ENV_SHADOWED_CODE = "LANDO_PHPUNIT_ENV_SHADOWED";
export const PHPUNIT_ENV_LINT_RULE = "service.phpunit-env";

/** PHPUnit reads `phpunit.xml` first and falls back to `phpunit.xml.dist`. */
const PHPUNIT_FILE_NAMES = ["phpunit.xml", "phpunit.xml.dist"] as const;
const XML_COMMENT = /<!--[\s\S]*?-->/gu;
const ENV_ELEMENT = /<env\b([^>]*)>/giu;
const ATTRIBUTE = /([A-Za-z_:][A-Za-z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu;

export interface PhpunitEnvDeclaration {
  readonly file: string;
  readonly names: ReadonlyArray<string>;
}

export interface PhpunitEnvShadow {
  readonly service: ServiceName;
  readonly name: string;
  readonly file: string;
  readonly message: string;
  readonly remediation: string;
}

const isPhpServiceType = (type: string): boolean => type.startsWith("php:");

export const planHasPhpService = (plan: Pick<AppPlan, "services">): boolean =>
  Object.values(plan.services).some((service) => isPhpServiceType(service.type));

/**
 * The non-empty `<env>` names a PHPUnit configuration declares. Commented-out
 * entries are not declarations, and an empty value is a placeholder that sets
 * nothing (Drupal's SIMPLETEST_DB, for one).
 */
export const phpunitEnvNames = (xml: string): ReadonlyArray<string> => {
  const names = new Set<string>();
  for (const element of xml.replace(XML_COMMENT, "").matchAll(ENV_ELEMENT)) {
    const attributes = new Map<string, string>();
    for (const attribute of (element[1] ?? "").matchAll(ATTRIBUTE)) {
      const [, name, doubleQuoted, singleQuoted] = attribute;
      if (name !== undefined) attributes.set(name.toLowerCase(), doubleQuoted ?? singleQuoted ?? "");
    }
    const name = attributes.get("name");
    if (name === undefined || name.length === 0) continue;
    if ((attributes.get("value") ?? "").length === 0) continue;
    names.add(name);
  }
  return [...names].sort();
};

/** The first readable PHPUnit file in PHPUnit's precedence order, or none. */
export const readPhpunitEnv = Effect.fnUntraced(function* (
  fileSystem: Context.Service.Shape<typeof FileSystem>,
  appRoot: string,
) {
  for (const name of PHPUNIT_FILE_NAMES) {
    const file = join(appRoot, name);
    const text = yield* fileSystem.readText(file).pipe(Effect.result);
    if (Result.isFailure(text)) continue;
    return { file, names: phpunitEnvNames(text.success) } satisfies PhpunitEnvDeclaration;
  }
  return undefined;
});

/** One shadow per (PHP service, name) the service also sets in its container environment. */
export const selectPhpunitEnvShadows = (
  plan: Pick<AppPlan, "services">,
  declaration: PhpunitEnvDeclaration,
): ReadonlyArray<PhpunitEnvShadow> =>
  Object.values(plan.services).flatMap((service) => {
    if (!isPhpServiceType(service.type)) return [];
    return declaration.names
      .filter((name) => Object.hasOwn(service.environment, name))
      .map((name) => ({
        service: service.name,
        name,
        file: declaration.file,
        message: `${basename(declaration.file)} sets ${name} for tests, but services.${service.name} sets it in the container environment, where it wins, so tests read the container's value.`,
        remediation: `Move ${name} into services.${service.name}.dotenv.values, which Lando writes to .env where phpunit.xml overrides it, or remove it from the service's environment.`,
      }));
  });

export const selectPhpunitEnvWarnings = (
  plan: Pick<AppPlan, "services">,
  declaration: PhpunitEnvDeclaration,
): ReadonlyArray<CommandWarning> =>
  selectPhpunitEnvShadows(plan, declaration).map((shadow) => ({
    code: PHPUNIT_ENV_SHADOWED_CODE,
    message: shadow.message,
    remediation: shadow.remediation,
    context: { service: String(shadow.service), name: shadow.name, file: shadow.file },
  }));

export const selectPhpunitEnvLintViolations = (
  plan: Pick<AppPlan, "services">,
  declaration: PhpunitEnvDeclaration,
): ReadonlyArray<ConfigLintViolation> =>
  selectPhpunitEnvShadows(plan, declaration).map((shadow) => ({
    rule: PHPUNIT_ENV_LINT_RULE,
    severity: "warning",
    path: ["services", String(shadow.service), "environment", shadow.name],
    message: shadow.message,
    suggestion: shadow.remediation,
    scopes: ["effective"],
  }));
