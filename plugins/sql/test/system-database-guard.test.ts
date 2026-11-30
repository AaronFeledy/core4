import { afterEach, expect, test } from "bun:test";
import { type DatabaseConnection, PortNumber } from "@lando/sdk/schema";
import { Effect } from "effect";
import { executeDbCommand } from "../src/execute.ts";
import { cleanupSqlTestDeps, makeSqlTestDeps } from "./support/fakes.ts";

afterEach(cleanupSqlTestDeps);

const connection = (family: DatabaseConnection["family"], database: string): DatabaseConnection => ({
  family,
  port: PortNumber.make(family === "mongodb" ? 27017 : 3306),
  creds: { user: "lando", password: "secret", database },
});

test.each([
  ["reset", "mysql:8.0", "mysql"],
  ["reset", "mongodb", "admin"],
  ["import", "mariadb", "information_schema"],
  ["import", "mongodb", "local"],
] as const)(
  "refuses %s into the %s system database %s before touching the service",
  async (action, type, database) => {
    const family = type.startsWith("mysql") ? "mysql" : type === "mariadb" ? "mariadb" : "mongodb";
    const harness = makeSqlTestDeps({ password: "secret", type, connection: connection(family, database) });

    const error = await Effect.runPromise(
      executeDbCommand(harness.deps, {
        action,
        yes: true,
        ...(action === "import" ? { file: "dump.sql" } : {}),
      }).pipe(Effect.flip),
    );

    expect(error).toMatchObject({
      _tag: "SqlCredentialTargetError",
      reason: "unsafe-name",
      remediation: expect.stringContaining("`creds.database` under `services.database`"),
    });
    expect(harness.execs()).toEqual([]);
    expect(harness.snapshots()).toEqual([]);
  },
);
