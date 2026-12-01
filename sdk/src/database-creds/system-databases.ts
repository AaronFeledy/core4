import { SqlCredentialTargetError } from "../errors/sql.ts";
import type { DatabaseFamily } from "./families.ts";

/**
 * Databases each server owns for itself. Lando never creates, retargets, grants an application
 * login on, resets, or imports into one of them. SQL Server compares names case-insensitively.
 */
const SYSTEM_DATABASES = {
  postgres: { product: "PostgreSQL", names: ["template0", "template1"], caseInsensitive: false },
  mysql: {
    product: "MySQL",
    names: ["mysql", "information_schema", "performance_schema", "sys"],
    caseInsensitive: false,
  },
  mariadb: {
    product: "MariaDB",
    names: ["mysql", "information_schema", "performance_schema", "sys"],
    caseInsensitive: false,
  },
  mongodb: { product: "MongoDB", names: ["admin", "config", "local"], caseInsensitive: false },
  mssql: { product: "SQL Server", names: ["master", "model", "msdb", "tempdb"], caseInsensitive: true },
} as const satisfies Record<
  DatabaseFamily,
  { readonly product: string; readonly names: readonly string[]; readonly caseInsensitive: boolean }
>;

/** The system database names of a family. */
export const systemDatabaseNames = (family: DatabaseFamily): ReadonlyArray<string> =>
  SYSTEM_DATABASES[family].names;

/** Whether `database` names a system database of its family. */
export const isSystemDatabase = (family: DatabaseFamily, database: string): boolean => {
  const { names, caseInsensitive } = SYSTEM_DATABASES[family];
  const compared = caseInsensitive ? database.toLowerCase() : database;
  return names.some((name) => name === compared);
};

/**
 * The database `creds.database` defaults to: the app's data name, or `<name>_db` when that name is
 * a system database of the family. No family reserves a name ending in `_db`, and the suffix keeps
 * the name a plain identifier in every family.
 */
export const defaultDatabaseName = (family: DatabaseFamily, dataName: string): string =>
  isSystemDatabase(family, dataName) ? `${dataName}_db` : dataName;

/**
 * The refusal for a `creds.database` that names a system database of its family, or `undefined`
 * for any other name. Lando never defaults to one, so the name is always authored.
 */
export const systemDatabaseRefusal = (input: {
  readonly family: DatabaseFamily;
  readonly service: string;
  readonly database: string;
}): SqlCredentialTargetError | undefined => {
  if (!isSystemDatabase(input.family, input.database)) return undefined;
  const { product, names } = SYSTEM_DATABASES[input.family];
  return new SqlCredentialTargetError({
    reason: "unsafe-name",
    service: input.service,
    message: `\`${input.database}\` is a ${product} system database, so Lando does not use it as the app's database.`,
    remediation: `Set \`creds.database\` under \`services.${input.service}\` to a name that is not a ${product} system database (${names.join(", ")}).`,
  });
};
