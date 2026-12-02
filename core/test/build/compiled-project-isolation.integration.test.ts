import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as Schema from "effect/Schema";
import { runCaptured } from "./fixtures/host-execution-process.ts";
import { removeAcceptanceRoot } from "./fixtures/opentui-acceptance-cleanup.ts";

const suppliedBinary = process.env.LANDO_TEST_COMPILED_CLI;
const readAppConfig = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      ok: Schema.Literal(true),
      result: Schema.Struct({ app: Schema.String }),
    }),
  ),
);

describe.skipIf(suppliedBinary === undefined)("compiled CLI project isolation", () => {
  let root = "";
  let binary = "";
  let env: NodeJS.ProcessEnv = {};

  const runCli = async (project: string, args: readonly string[]) => {
    const result = await runCaptured([binary, ...args], join(root, project), env);
    expect(result.exitCode, result.stderr + result.stdout).toBe(0);
    expect(result.stderr).toBe("");
    return result.stdout;
  };

  beforeAll(async () => {
    if (suppliedBinary === undefined || suppliedBinary === "")
      throw new Error("Supply a native binary with LANDO_TEST_COMPILED_CLI");
    root = await mkdtemp(join(tmpdir(), "lando-compiled-project-isolation-"));
    binary = join(root, process.platform === "win32" ? "lando.exe" : "lando");
    env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(LANDO_|BUN_|PWD$)/i.test(key))),
      LANDO_USER_CONF_ROOT: join(root, "conf"),
      LANDO_USER_CACHE_ROOT: join(root, "cache"),
      LANDO_USER_DATA_ROOT: join(root, "data"),
      LANDO_SYSTEM_PLUGIN_ROOT: join(root, "system-plugins"),
    };
    await copyFile(resolve(suppliedBinary), binary);

    const yaml = join(root, "yaml");
    const author = join(root, "author");
    await mkdir(join(yaml, "nested"), { recursive: true });
    await mkdir(author);
    await writeFile(join(yaml, "package.json"), "{broken\n");
    await writeFile(join(yaml, ".lando.yml"), "name: yaml-isolation\n");
    await writeFile(join(author, "package.json"), '{"type":"module"}\n');
    await writeFile(join(author, ".env"), "LANDO_PROJECT_ISOLATION_CANARY=dotenv-absorbed\n");
    await writeFile(join(author, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
    await writeFile(join(author, "preload.ts"), 'throw new Error("BUNFIG_PRELOAD_CANARY");\n');
    await writeFile(
      join(author, ".lando.ts"),
      'export default { name: process.env.LANDO_PROJECT_ISOLATION_CANARY ?? "typescript-isolation" };\n',
    );
  }, 60_000);

  afterAll(async () => {
    if (root !== "") await removeAcceptanceRoot(root);
  });

  describe.each([
    ["in the working directory", "yaml"],
    ["in an ancestor of the working directory", "yaml/nested"],
  ] as const)("with a malformed package.json %s", (_location, cwd) => {
    test("prints the version without diagnostics", async () => {
      const output = await runCli(cwd, ["--version"]);
      expect(output.trim()).toMatch(/^\d+\.\d+\.\d+\S*$/u);
    }, 60_000);

    test("reads the YAML Landofile without diagnostics", async () => {
      const output = await runCli(cwd, ["app:config", "--format=json"]);
      expect(readAppConfig(output).result.app).toBe("yaml-isolation");
    }, 60_000);
  });

  test("loads a TypeScript Landofile without applying ambient dotenv or preloads", async () => {
    const output = await runCli("author", ["app:config", "--format=json"]);
    expect(readAppConfig(output).result.app).toBe("typescript-isolation");
  }, 60_000);
});
