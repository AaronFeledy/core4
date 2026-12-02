import { describe, expect, test } from "bun:test";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { makeHostGitTransportForTest } from "@lando/source-acquisition/git";
import { initOptionsFromInput } from "../../src/cli/command-specs/apps/init.ts";
import { startGitHttpServer } from "../_support/git-http-server.ts";
import { createGitRepository, runFixtureGit } from "../_support/git-repository.ts";
import { makeTestProcessRunner } from "../_support/recipe-source-session.ts";
import { withEnvVar } from "../_support/temp-cwd.ts";

const FIRST = "services: {}\n# first\n";
const MIDDLE = "services: {}\n# non-tip, untagged commit\n";
const TIP = "services: {}\n# default branch tip\n";
const RECIPE = `id: remote-recipe
title: Remote Recipe
description: A git sourced recipe.
version: 0.1.0
config:
  runtime: 4
  services:
    cache:
      type: redis
`;

const withRepository = async (
  body: (fixture: {
    readonly root: string;
    readonly server: ReturnType<typeof startGitHttpServer>;
    readonly repository: Awaited<ReturnType<typeof createGitRepository>>;
  }) => Promise<void>,
): Promise<void> => {
  const root = await mkdtemp(join(tmpdir(), "lando-git-http-"));
  const server = startGitHttpServer(root, { "old.git": "remote.git" });
  try {
    const repository = await createGitRepository(root, "remote.git", [
      { kind: "commit", files: { "fragment.yml": FIRST }, message: "first" },
      { kind: "git", args: ["tag", "-a", "v1", "-m", "annotated"] },
      { kind: "git", args: ["tag", "v1-lightweight"] },
      { kind: "git", args: ["branch", "release"] },
      { kind: "commit", files: { "fragment.yml": MIDDLE, "recipe.yml": RECIPE }, message: "middle" },
      {
        kind: "commit",
        files: { "fragment.yml": TIP, "recipe.yml": RECIPE.replace("type: redis", "type: mailpit") },
        message: "tip",
      },
    ]);
    const config = join(root, "global.gitconfig");
    await writeFile(config, "[core]\n autocrlf = true\n[protocol]\n version = 2\n[http]\n proxy =\n");
    await withEnvVar("GIT_CONFIG_NOSYSTEM", "1", () =>
      withEnvVar("GIT_CONFIG_COUNT", "0", () =>
        withEnvVar("GIT_CONFIG_GLOBAL", config, () => body({ root, server, repository })),
      ),
    );
  } finally {
    await server.stop();
    await rm(root, { recursive: true, force: true });
  }
};

describe.skipIf(Bun.which("git") === null)("host Git smart HTTP", () => {
  for (const selection of [
    { name: "annotated tag", ref: "v1", index: 0, bytes: FIRST },
    { name: "lightweight tag", ref: "v1-lightweight", index: 0, bytes: FIRST },
    { name: "branch", ref: "release", index: 0, bytes: FIRST },
    { name: "full non-tip commit SHA via protocol v2", ref: "sha", index: 1, bytes: MIDDLE },
    { name: "default branch when no ref is supplied", ref: undefined, index: 2, bytes: TIP },
  ]) {
    test(`checks out ${selection.name} with LF bytes despite global autocrlf=true`, async () => {
      await withRepository(async ({ root, server, repository }) => {
        const expectedSha = repository.commits[selection.index];
        if (expectedSha === undefined) throw new Error("Missing fixture commit");
        const ref = selection.ref === "sha" ? expectedSha : selection.ref;
        const dest = join(root, "acquired");
        const transport = makeHostGitTransportForTest(makeTestProcessRunner());
        const result = await transport.fetch({
          url: server.url("remote.git"),
          dest,
          ...(ref === undefined ? {} : { ref }),
        });
        expect(result.commit.toLowerCase()).toBe(expectedSha.toLowerCase());
        expect(await Bun.file(join(dest, "fragment.yml")).bytes()).toEqual(
          new TextEncoder().encode(selection.bytes),
        );
        expect(
          await access(join(dest, ".git")).then(
            () => true,
            () => false,
          ),
        ).toBe(false);
        expect(server.requests.some((request) => request.method === "POST")).toBe(true);
      });
    });
  }
});

const suppliedBinary = process.env.LANDO_TEST_COMPILED_CLI;
test.skipIf(suppliedBinary === undefined)(
  "compiled CLI acquires a non-tip HTTP Git include and recipe without host git",
  async () => {
    if (suppliedBinary === undefined) throw new Error("Missing compiled CLI");
    if (Bun.which("git") === null) throw new Error("Host Git is required only to run the fixture server");
    await withRepository(async ({ root, server, repository }) => {
      const sha = repository.commits[1];
      if (sha === undefined) throw new Error("Missing middle fixture commit");
      await runFixtureGit(repository.bare, ["config", "uploadpack.allowReachableSHA1InWant", "true"]);
      const url = server.url("old.git");
      const app = join(root, "app");
      const emptyPath = join(root, "empty-path");
      await mkdir(app);
      await mkdir(emptyPath);
      await writeFile(
        join(app, ".lando.yml"),
        `name: git-include
runtime: 4
includes:
  - source: ${url}
    path: fragment.yml
    version: ${sha}
`,
      );
      const env = {
        ...process.env,
        HOME: root,
        PATH: emptyPath,
        LANDO_USER_CACHE_ROOT: join(root, "cache"),
        LANDO_USER_CONF_ROOT: join(root, "conf"),
        LANDO_USER_DATA_ROOT: join(root, "data"),
        LANDO_SYSTEM_PLUGIN_ROOT: join(root, "plugins"),
      };
      const run = async (args: readonly string[], cwd = app, cache = env.LANDO_USER_CACHE_ROOT) => {
        const proc = Bun.spawn({
          cmd: [resolve(suppliedBinary), ...args],
          cwd,
          env: { ...env, LANDO_USER_CACHE_ROOT: cache },
          timeout: 20_000,
          stdout: "pipe",
          stderr: "pipe",
        });
        const [code, stdout, stderr] = await Promise.all([
          proc.exited,
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ]);
        expect(code, stdout + stderr).toBe(0);
      };
      await run(["app:config", "--format=json"]);
      expect(Bun.YAML.parse(await Bun.file(join(app, ".lando.lock.yml")).text())).toMatchObject({
        includes: [{ resolved: sha, checksum: new Bun.CryptoHasher("sha256").update(MIDDLE).digest("hex") }],
      });
      expect(server.requests.filter((request) => request.method === "POST")).toHaveLength(1);
      const destination = join(root, "generated");
      await run(
        [
          "init",
          destination,
          "--source=git",
          `--url=${url}@${sha}`,
          "--name=git-recipe",
          "--no-interactive",
          "--yes",
          "--format=json",
        ],
        root,
        join(root, "recipe-cache"),
      );
      expect(Bun.YAML.parse(await Bun.file(join(destination, ".lando.yml")).text())).toMatchObject({
        name: "git-recipe",
        runtime: 4,
        services: { cache: { type: "redis" } },
      });
      expect(
        server.requests.filter((request) => request.method === "POST").map((request) => request.path),
      ).toEqual(["/remote.git/git-upload-pack", "/remote.git/git-upload-pack"]);
    });
  },
  30_000,
);

test("native init grants the credential helper only to the opted-in HTTPS origin", () => {
  const flags = { source: "git", url: "https://recipes.test:444/recipe.git@main" };
  expect(initOptionsFromInput({ flags }).hostCredentialOrigin).toBeUndefined();
  expect(
    initOptionsFromInput({ flags: { ...flags, "git-credential-helper": true } }).hostCredentialOrigin,
  ).toBe("https://recipes.test:444");
  expect(() =>
    initOptionsFromInput({
      flags: { ...flags, url: "http://recipes.test/recipe.git", "git-credential-helper": true },
    }),
  ).toThrow("requires an explicit HTTPS Git recipe source");
});

test.skipIf(suppliedBinary === undefined)(
  "compiled CLI rejects an implicit include challenge without invoking host Git",
  async () => {
    if (suppliedBinary === undefined) throw new Error("Missing compiled CLI");
    const root = await mkdtemp(join(tmpdir(), "lando-include-no-helper-"));
    const marker = join(root, "host-git-invoked");
    let requests = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        requests += 1;
        return new Response("Authorization required", { status: 401 });
      },
    });
    try {
      const bin = join(root, "bin");
      await mkdir(bin);
      await writeFile(
        join(bin, "git"),
        `#!/bin/sh
: > "${marker}"
exit 5
`,
        { mode: 0o700 },
      );
      await writeFile(
        join(root, ".lando.yml"),
        `name: guarded-git-include
runtime: 4
includes:
  - source: ${server.url.origin}/private.git
    path: fragment.yml
`,
      );
      const proc = Bun.spawn({
        cmd: [resolve(suppliedBinary), "app:config", "--format=json"],
        cwd: root,
        env: {
          ...process.env,
          HOME: root,
          PATH: bin,
          LANDO_USER_CACHE_ROOT: join(root, "cache"),
          LANDO_USER_CONF_ROOT: join(root, "conf"),
          LANDO_USER_DATA_ROOT: join(root, "data"),
          LANDO_SYSTEM_PLUGIN_ROOT: join(root, "plugins"),
        },
        timeout: 20_000,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      expect(code, stdout + stderr).not.toBe(0);
      expect(stdout + stderr).toContain("LandofileIncludeError");
      expect(requests).toBe(1);
      await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);
