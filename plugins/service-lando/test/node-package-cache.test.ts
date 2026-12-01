import { describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import { posix } from "node:path";
import { runInNewContext } from "node:vm";
import { sha256Hex } from "@lando/sdk/digest";
import {
  LandofileShape,
  PortablePath,
  type ServiceConfig,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import type { ServiceTypeProjectFileInput } from "@lando/sdk/services";
import { Schema } from "effect";

import { node22ServiceType } from "../src/services/node.ts";
import {
  NODE_PACKAGE_CACHE,
  NODE_PACKAGE_CACHE_PRELOAD,
  NODE_PACKAGE_CACHE_PRELOAD_SOURCE,
  NODE_PACKAGE_CACHE_STEP_ID,
  NODE_PACKAGE_CACHE_TARGET,
  withNodePackageCachePreload,
} from "../src/services/node-package-cache.ts";
import { PACKAGE_MANAGER_INSTALL_ROOT } from "../src/services/node-package-manager-install.ts";
import { composeServicePlan } from "./support/compose-harness.ts";

const metadata = {
  resolvedAt: "2026-11-23T00:00:00Z",
  source: "/srv/apps/node-cache/.lando.yml",
  runtime: 4 as const,
};

const BuildSteps = Schema.Struct({
  buildSteps: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.optionalKey(Schema.String),
        phase: Schema.optionalKey(Schema.String),
        command: Schema.Unknown,
        user: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
});

const PRELOAD_OPTION = `--require=${NODE_PACKAGE_CACHE_PRELOAD}`;

const present = (path: string, text: string): ServiceTypeProjectFileInput => ({
  path,
  present: true,
  text,
  sha256: sha256Hex(text),
});

// The planner declares project files only for a catalog-owned toolchain.
const CATALOG_FILES = [present("package.json", JSON.stringify({ name: "app" }))];

const decodeService = (raw: unknown): ServiceConfig => {
  const landofile = Schema.decodeUnknownSync(LandofileShape)({ name: "node-cache", services: { web: raw } });
  const service = landofile.services?.[ServiceName.make("web")];
  if (service === undefined) throw new Error("web service missing");
  return service;
};

const composeNodePlan = (
  raw: Record<string, unknown>,
  projectFiles: ReadonlyArray<ServiceTypeProjectFileInput> = CATALOG_FILES,
): Promise<ServicePlan> =>
  composeServicePlan({
    serviceType: node22ServiceType,
    service: decodeService({ type: node22ServiceType.id, ...raw }),
    appRoot: "/srv/apps/node-cache",
    appName: "node-cache",
    serviceName: "web",
    metadata,
    projectFiles,
  });

const cacheStep = (plan: ServicePlan) =>
  (
    Schema.decodeUnknownSync(BuildSteps)(plan.extensions["@lando/core/service-features"]).buildSteps ?? []
  ).find((step) => step.id === NODE_PACKAGE_CACHE_STEP_ID);

const cacheMount = (plan: ServicePlan) =>
  plan.mounts.filter((mount) => mount.target === NODE_PACKAGE_CACHE_TARGET);

describe("shared Node package cache plan", () => {
  test("mounts the shared cache, loads the preload, and installs it in the image", async () => {
    const plan = await composeNodePlan({});

    expect(cacheMount(plan)).toEqual([
      {
        type: "volume",
        origin: "service",
        store: NODE_PACKAGE_CACHE.store,
        target: PortablePath.make(NODE_PACKAGE_CACHE_TARGET),
        readOnly: false,
      },
    ]);
    expect(plan.environment.NODE_OPTIONS).toBe(PRELOAD_OPTION);
    expect(cacheStep(plan)).toMatchObject({ phase: "build", user: "root" });
    // The preload bytes ride in the step argv, so changing them changes the image build key.
    expect(cacheStep(plan)?.command).toContain(NODE_PACKAGE_CACHE_PRELOAD_SOURCE);
    for (const name of ["npm_config_cache", "npm_config_store_dir", "pnpm_config_store_dir"]) {
      expect(plan.environment[name]).toBeUndefined();
    }
  });

  test("puts the preload ahead of an authored NODE_OPTIONS", async () => {
    const plan = await composeNodePlan({ environment: { NODE_OPTIONS: "--max-old-space-size=4096" } });

    expect(plan.environment.NODE_OPTIONS).toBe(`${PRELOAD_OPTION} --max-old-space-size=4096`);
  });

  test.each([
    { label: "packageCache is false", raw: { packageCache: false }, files: CATALOG_FILES },
    { label: "the author owns the image", raw: { image: "my/node:22" }, files: [] },
  ])("configures no shared cache when $label", async ({ raw, files }) => {
    const plan = await composeNodePlan(raw, files);

    expect(cacheMount(plan)).toEqual([]);
    expect(plan.environment.NODE_OPTIONS).toBeUndefined();
    expect(cacheStep(plan)).toBeUndefined();
  });

  test("lets an authored mount at the cache target replace the shared volume", async () => {
    const plan = await composeNodePlan({ mounts: [`/tmp/my-node-cache:${NODE_PACKAGE_CACHE_TARGET}`] });

    expect(cacheMount(plan)).toEqual([
      {
        type: "bind",
        origin: "authored",
        source: "/tmp/my-node-cache",
        target: PortablePath.make(NODE_PACKAGE_CACHE_TARGET),
        readOnly: false,
        realization: "passthrough",
      },
    ]);
    expect(plan.environment.NODE_OPTIONS).toBe(PRELOAD_OPTION);
  });
});

describe("withNodePackageCachePreload", () => {
  test("keeps every authored NODE_OPTIONS form after the preload", () => {
    const prefix = `${PRELOAD_OPTION} `;
    expect(withNodePackageCachePreload(undefined)).toBe(PRELOAD_OPTION);
    expect(withNodePackageCachePreload("")).toBe(PRELOAD_OPTION);
    expect(withNodePackageCachePreload({ _tag: "SecretRef", reference: "node-options" })).toEqual({
      _tag: "BoundText",
      parts: [prefix, { reference: "node-options", encoding: "raw" }],
    });
    expect(
      withNodePackageCachePreload({
        _tag: "BoundText",
        parts: ["--inspect ", { reference: "token", encoding: "uri-component" }],
      }),
    ).toEqual({
      _tag: "BoundText",
      parts: [prefix, "--inspect ", { reference: "token", encoding: "uri-component" }],
    });
    expect(
      withNodePackageCachePreload({ _tag: "RouteText", parts: [{ service: "web", encoding: "raw" }] }),
    ).toEqual({ _tag: "RouteText", parts: [prefix, { service: "web", encoding: "raw" }] });
  });
});

// The preload runs inside the container. These tests execute its real source
// against an in-memory filesystem so they do not depend on the host layout.
const ROOT = NODE_PACKAGE_CACHE_TARGET;
const NPM_CLI = "/usr/local/lib/node_modules/npm/bin/npm-cli.js";
const pnpmCli = (version: string) => `${PACKAGE_MANAGER_INSTALL_ROOT}/pnpm/${version}/package/bin/pnpm.cjs`;
const DEFAULT_NS = "0 1000 1\n1 100000 65536";
const KEEP_ID_NS = "0 1 1000\n1000 0 1\n1001 1001 64536";

interface PreloadRun {
  readonly script?: string;
  readonly args?: ReadonlyArray<string>;
  readonly env?: Record<string, string>;
  readonly uid?: number;
  readonly uidMap?: string;
  readonly cwd?: string;
  readonly files?: Record<string, string>;
  /** Directories that already exist under the cache root, by owning uid. */
  readonly owners?: Record<string, number>;
  readonly links?: Record<string, string>;
  /** Paths whose realpath lookup fails. */
  readonly missing?: ReadonlyArray<string>;
  /** Directories, by prefix, that this writer may not create or write. */
  readonly readOnly?: ReadonlyArray<string>;
}

const errno = (code: string): Error => Object.assign(new Error(code), { code });

const runPreload = (run: PreloadRun) => {
  const uid = run.uid ?? 0;
  const env: Record<string, string> = { ...run.env };
  const owners: Record<string, number> = { ...run.owners };
  const created: string[] = [];
  const denied = (path: string) => (run.readOnly ?? []).some((prefix) => path.startsWith(prefix));
  const files: Record<string, string> = { "/proc/self/uid_map": run.uidMap ?? DEFAULT_NS, ...run.files };
  const fs = {
    constants: { W_OK: 2 },
    realpathSync: (path: string) => {
      if (run.missing?.includes(path)) throw errno("ENOENT");
      return run.links?.[path] ?? posix.resolve(path);
    },
    mkdirSync: (path: string) => {
      if (owners[path] !== undefined) return;
      if (denied(path)) throw errno("EACCES");
      for (let at = path; at !== ROOT && owners[at] === undefined; at = posix.dirname(at)) owners[at] = uid;
      created.push(path);
    },
    statSync: (path: string) => {
      const owner = owners[path];
      if (owner === undefined) throw errno("ENOENT");
      return { isDirectory: () => true, uid: owner };
    },
    accessSync: (path: string) => {
      if (denied(path)) throw errno("EACCES");
    },
    readFileSync: (path: string) => {
      const text = files[path];
      if (text === undefined) throw errno("ENOENT");
      return text;
    },
  };
  const modules: Record<string, unknown> = {
    "node:fs": fs,
    "node:path": posix,
    "node:crypto": crypto,
  };
  const process = {
    argv: ["/usr/local/bin/node", run.script ?? NPM_CLI, ...(run.args ?? [])],
    env,
    cwd: () => run.cwd ?? "/app",
    geteuid: () => uid,
  };
  runInNewContext(NODE_PACKAGE_CACHE_PRELOAD_SOURCE, { process, require: (id: string) => modules[id] });
  return { env, created };
};

const npmCache = (run: PreloadRun) => runPreload(run).env.npm_config_cache;

describe("node package cache preload", () => {
  test("gives an npm writer its own directory under the shared root", () => {
    const { env, created } = runPreload({ uid: 0 });

    expect(env.npm_config_cache).toStartWith(`${ROOT}/0-`);
    expect(env.npm_config_cache).toEndWith("/npm");
    expect(created).toEqual([env.npm_config_cache ?? ""]);
  });

  test("shares one directory between writers with the same uid and namespace", () => {
    expect(npmCache({ uid: 0 })).toBe(npmCache({ uid: 0 }));
    expect(npmCache({ uid: 1000, uidMap: KEEP_ID_NS })).toBe(npmCache({ uid: 1000, uidMap: KEEP_ID_NS }));
  });

  test("separates writers by uid and by user namespace", () => {
    const paths = new Set([
      npmCache({ uid: 0 }),
      npmCache({ uid: 1000 }),
      npmCache({ uid: 1000, uidMap: KEEP_ID_NS }),
      npmCache({ uid: 0, uidMap: KEEP_ID_NS }),
    ]);
    expect(paths.size).toBe(4);
  });

  test("follows a symlinked npm bin to the npm CLI", () => {
    const run = {
      script: "/usr/local/bin/npx",
      links: { "/usr/local/bin/npx": NPM_CLI.replace("npm-cli", "npx-cli") },
    };
    expect(npmCache(run)).toStartWith(`${ROOT}/0-`);
  });

  test("leaves processes that are not a package manager alone", () => {
    const { env, created } = runPreload({ script: "/app/server.js", env: { PORT: "3000" } });

    expect(env).toEqual({ PORT: "3000" });
    expect(created).toEqual([]);
  });

  test("never changes a cache the author pointed elsewhere, in any letter case", () => {
    for (const name of ["npm_config_cache", "NPM_CONFIG_CACHE"]) {
      const { env, created } = runPreload({ env: { [name]: "/tmp/npm" } });

      expect(env).toEqual({ [name]: "/tmp/npm" });
      expect(created).toEqual([]);
    }
  });

  test("refuses a writer directory that another uid planted or that is a symlink", () => {
    const own = npmCache({ uid: 0 }) ?? "";
    const writer = posix.dirname(own);

    expect(npmCache({ uid: 0, owners: { [writer]: 1000 } })).toBeUndefined();
    expect(npmCache({ uid: 0, links: { [own]: "/tmp/elsewhere" } })).toBeUndefined();
  });

  test("re-points a cache inherited from a different writer", () => {
    const parent = npmCache({ uid: 0 }) ?? "";
    const child = npmCache({ uid: 1000, env: { npm_config_cache: parent } });

    expect(child).toStartWith(`${ROOT}/1000-`);
  });

  test("keeps the manager default when the shared root is not writable", () => {
    expect(npmCache({ readOnly: [ROOT] })).toBeUndefined();
    expect(
      npmCache({ readOnly: [ROOT], env: { npm_config_cache: `${ROOT}/0-inherited/npm` } }),
    ).toBeUndefined();
  });

  test("drops a pnpm store setting an npm child inherited from pnpm", () => {
    const { env } = runPreload({ env: { npm_config_store_dir: `${ROOT}/0-abc/pnpm` } });

    expect(env.npm_config_store_dir).toBeUndefined();
  });

  test.each([
    ["10.15.0", "npm_config_store_dir", "pnpm_config_store_dir"],
    ["11.29.0", "pnpm_config_store_dir", "npm_config_store_dir"],
  ])("sets the store variable pnpm %s reads", (version, used, unused) => {
    const { env } = runPreload({ script: pnpmCli(version) });

    expect(env[used]).toStartWith(`${ROOT}/0-`);
    expect(env[used]).toEndWith("/pnpm");
    expect(env[unused]).toBeUndefined();
    expect(env.npm_config_cache).toBeUndefined();
  });

  const PINNED = `${ROOT}/0-0123456789ab/pnpm`;
  const pinnedOwners = (uid: number) => ({ [posix.dirname(PINNED)]: uid, [PINNED]: uid });

  test("keeps the store an existing node_modules was installed from", () => {
    const pinned = PINNED;
    const yaml = `layoutVersion: 5\nstoreDir: ${pinned}/v10\nvirtualStoreDir: .pnpm\n`;
    const json = JSON.stringify({ layoutVersion: 5, storeDir: `${pinned}/v10` }, null, 2);

    for (const text of [yaml, json]) {
      const { env } = runPreload({
        script: pnpmCli("10.15.0"),
        cwd: "/app/packages/web",
        owners: pinnedOwners(0),
        files: { "/app/node_modules/.modules.yaml": text },
      });
      expect(env.npm_config_store_dir).toBe(pinned);
    }
  });

  test("reads the store pin from the directory pnpm is told to run in", () => {
    const pinned = PINNED;
    const { env } = runPreload({
      script: pnpmCli("11.29.0"),
      args: ["-C", "/srv/site", "install"],
      owners: pinnedOwners(0),
      files: { "/srv/site/node_modules/.modules.yaml": `storeDir: ${pinned}/v11\n` },
    });

    expect(env.pnpm_config_store_dir).toBe(pinned);
  });

  test("leaves pnpm on its own default when node_modules pins a store Lando does not manage", () => {
    const { env, created } = runPreload({
      script: pnpmCli("10.15.0"),
      env: { npm_config_store_dir: `${ROOT}/0-inherited/pnpm` },
      files: { "/app/node_modules/.modules.yaml": "storeDir: /root/.local/share/pnpm/store/v10\n" },
    });

    expect(env.npm_config_store_dir).toBeUndefined();
    expect(created).toEqual([]);
  });

  test("never creates or borrows another writer's pinned store", () => {
    const files = { "/app/node_modules/.modules.yaml": `storeDir: ${PINNED}/v10\n` };
    const absent = runPreload({ script: pnpmCli("10.15.0"), uid: 1000, files });
    const foreign = runPreload({ script: pnpmCli("10.15.0"), uid: 1000, owners: pinnedOwners(0), files });

    expect(absent.env.npm_config_store_dir).toBeUndefined();
    expect(absent.created).toEqual([]);
    expect(foreign.env.npm_config_store_dir).toBeUndefined();
  });

  test("never follows a pinned store out of the cache root", () => {
    const writer = posix.dirname(npmCache({ uid: 0 }) ?? "");
    const { env, created } = runPreload({
      script: pnpmCli("10.15.0"),
      files: { "/app/node_modules/.modules.yaml": `storeDir: ${writer}/../../../../../tmp/evil/v10\n` },
    });

    expect(env.npm_config_store_dir).toBeUndefined();
    expect(created).toEqual([]);
  });

  test("changes nothing when the program path cannot be resolved", () => {
    const { env, created } = runPreload({ missing: [NPM_CLI], env: { PORT: "3000" } });

    expect(env).toEqual({ PORT: "3000" });
    expect(created).toEqual([]);
  });
});
