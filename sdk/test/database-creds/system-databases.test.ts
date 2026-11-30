import { describe, expect, test } from "bun:test";
import { isSystemDatabase, systemDatabaseNames, systemDatabaseRefusal } from "@lando/sdk/database-creds";

const plan = { name: "shop", identity: { dataName: "shop" } };

describe("system databases", () => {
  test.each([
    ["postgres", ["template0", "template1"]],
    ["mysql", ["mysql", "information_schema", "performance_schema", "sys"]],
    ["mariadb", ["mysql", "information_schema", "performance_schema", "sys"]],
    ["mongodb", ["admin", "config", "local"]],
    ["mssql", ["master", "model", "msdb", "tempdb"]],
  ] as const)("%s reserves %j", (family, names) => {
    expect(systemDatabaseNames(family)).toEqual(names);
    for (const name of names) expect(isSystemDatabase(family, name)).toBe(true);
    expect(isSystemDatabase(family, "shop")).toBe(false);
  });

  test("compares SQL Server names case-insensitively and other families exactly", () => {
    expect(isSystemDatabase("mssql", "MASTER")).toBe(true);
    expect(isSystemDatabase("mysql", "MYSQL")).toBe(false);
    expect(isSystemDatabase("postgres", "postgres")).toBe(false);
  });

  test("refuses an authored system database with name guidance", () => {
    const refusal = systemDatabaseRefusal({ family: "mssql", service: "db", database: "master", plan });

    expect(refusal).toMatchObject({
      _tag: "SqlCredentialTargetError",
      reason: "unsafe-name",
      service: "db",
      message: expect.stringContaining("`master` is a SQL Server system database"),
      remediation:
        "Set `creds.database` under `services.db` to a name that is not a SQL Server system database (master, model, msdb, tempdb).",
    });
  });

  test("says when the name is the app's own name that creds.database defaults to", () => {
    const refusal = systemDatabaseRefusal({
      family: "mongodb",
      service: "db",
      database: "admin",
      plan: { name: "admin", identity: { dataName: "admin" } },
    });

    expect(refusal?.message).toContain("`creds.database` defaults to the app's name");
    expect(refusal?.message).toContain("`admin`");
  });

  test("leaves an ordinary database name alone", () => {
    expect(
      systemDatabaseRefusal({ family: "mongodb", service: "db", database: "shop", plan }),
    ).toBeUndefined();
  });
});
