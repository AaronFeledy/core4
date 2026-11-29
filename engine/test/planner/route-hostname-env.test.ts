import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GlobalConfig, ServiceName } from "@lando/sdk/schema";
import { ConfigService, PluginRegistry } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { Effect, Layer, Schema } from "effect";
import { ROUTE_HOSTNAME_ENV_EXTENSION_KEY } from "../../src/planner/route-hostname-env.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { planApp } from "../plan-app.ts";

const VITE = "__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS";
const WEB = ServiceName.make("web");

const planDocument = async (root: string, document: unknown, config?: GlobalConfig) => {
  const landofile = await Effect.runPromise(compileTestLandofile(document, root));
  const configLayer =
    config === undefined
      ? Layer.empty
      : Layer.succeed(
          ConfigService,
          ConfigService.of({
            load: Effect.succeed(config),
            get: (key) => Effect.succeed(config[key]),
          }),
        );
  const plan = await Effect.runPromise(
    Effect.gen(function* () {
      const registry = yield* PluginRegistry;
      return yield* planApp(
        {
          landofile,
          providerCapabilities: TestRuntimeProvider.capabilities,
          appRoot: root,
        },
        Layer.succeed(PluginRegistry, registry),
      );
    }).pipe(Effect.provide(Layer.mergeAll(PluginRegistryLayer.layer, BunFileSystem.layer, configLayer))),
  );
  return plan.services[WEB]?.environment[VITE];
};

const withRoot = async (use: (root: string) => Promise<void>) => {
  const root = await mkdtemp(join(tmpdir(), "lando-route-env-"));
  try {
    await use(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

test("records the filled key on the planned service so a hostname rewrite can follow it", async () => {
  await withRoot(async (root) => {
    // Given
    const document = { name: "vite-app", services: { web: { type: "node:22" } } };
    const landofile = await Effect.runPromise(compileTestLandofile(document, root));

    // When
    const plan = await Effect.runPromise(
      Effect.gen(function* () {
        const registry = yield* PluginRegistry;
        return yield* planApp(
          { landofile, providerCapabilities: TestRuntimeProvider.capabilities, appRoot: root },
          Layer.succeed(PluginRegistry, registry),
        );
      }).pipe(Effect.provide(Layer.mergeAll(PluginRegistryLayer.layer, BunFileSystem.layer))),
    );

    // Then
    expect(plan.services[WEB]?.extensions[ROUTE_HOSTNAME_ENV_EXTENSION_KEY]).toEqual({ keys: [VITE] });
  });
});

test("defaults Vite's allowed-host variable to the service's own generated route hostname", async () => {
  await withRoot(async (root) => {
    // Given
    const document = {
      name: "vite-app",
      services: { web: { type: "node:22" }, worker: { type: "node:22" } },
    };

    // When
    const value = await planDocument(root, document);

    // Then
    expect(value).toBe("web.vite-app.lndo.site");
  });
});

test("never names another service's route", async () => {
  await withRoot(async (root) => {
    // Given
    const document = {
      name: "vite-app",
      services: { web: { type: "node:22" }, worker: { type: "node:22" } },
    };

    // When
    const plan = await Effect.runPromise(
      Effect.gen(function* () {
        const landofile = yield* compileTestLandofile(document, root);
        const registry = yield* PluginRegistry;
        return yield* planApp(
          { landofile, providerCapabilities: TestRuntimeProvider.capabilities, appRoot: root },
          Layer.succeed(PluginRegistry, registry),
        );
      }).pipe(Effect.provide(Layer.mergeAll(PluginRegistryLayer.layer, BunFileSystem.layer))),
    );

    // Then
    expect(plan.services[ServiceName.make("worker")]?.environment[VITE]).toBe("worker.vite-app.lndo.site");
  });
});

test.each([
  {
    scenario: "an HTTPS route declared after an HTTP route",
    routes: [
      { hostname: "plain.example.test", scheme: "http" },
      { hostname: "secure.example.test", scheme: "both" },
    ],
    expected: "secure.example.test",
  },
  {
    scenario: "an HTTP route only",
    routes: [{ hostname: "plain.example.test", scheme: "http" }],
    expected: "plain.example.test",
  },
])("follows $scenario", async ({ routes, expected }) => {
  await withRoot(async (root) => {
    // Given
    const document = { name: "vite-app", services: { web: { type: "node:22", routes } } };

    // When
    const value = await planDocument(root, document);

    // Then
    expect(value).toBe(expected);
  });
});

test.each([
  [
    "routing is disabled",
    { name: "vite-app", router: { enabled: false }, services: { web: { type: "node:22" } } },
  ],
  [
    "the service declares no routes",
    { name: "vite-app", services: { web: { type: "node:22", routes: [] } } },
  ],
  [
    "every route is a wildcard",
    {
      name: "vite-app",
      services: {
        web: { type: "node:22", routes: [{ hostname: "*.vite-app.lndo.site", scheme: "https" }] },
      },
    },
  ],
])("omits the variable when %s", async (_scenario, document) => {
  await withRoot(async (root) => {
    // Given / When
    const value = await planDocument(root, document);

    // Then
    expect(value).toBeUndefined();
  });
});

test("keeps an authored empty value as the opt-out", async () => {
  await withRoot(async (root) => {
    // Given
    const document = {
      name: "vite-app",
      services: { web: { type: "node:22", environment: { [VITE]: "" } } },
    };

    // When
    const value = await planDocument(root, document);

    // Then
    expect(value).toBe("");
  });
});

test("keeps a value read from an env file", async () => {
  await withRoot(async (root) => {
    // Given
    await writeFile(join(root, "vite.env"), `${VITE}=from-file.example.test\n`);
    const document = {
      name: "vite-app",
      services: { web: { type: "node:22", env_file: "vite.env" } },
    };

    // When
    const value = await planDocument(root, document);

    // Then
    expect(value).toBe("from-file.example.test");
  });
});

test("keeps a serviceDefaults value from the global config", async () => {
  await withRoot(async (root) => {
    // Given
    const config = Schema.decodeUnknownSync(GlobalConfig)({
      serviceDefaults: { environment: { [VITE]: "from-defaults.example.test" } },
    });
    const document = { name: "vite-app", services: { web: { type: "node:22" } } };

    // When
    const value = await planDocument(root, document, config);

    // Then
    expect(value).toBe("from-defaults.example.test");
  });
});

test("changes the planned value when the route hostname changes", async () => {
  await withRoot(async (root) => {
    // Given
    const withRoute = (hostname: string) => ({
      name: "vite-app",
      services: { web: { type: "node:22", routes: [{ hostname, scheme: "both" }] } },
    });

    // When
    const before = await planDocument(root, withRoute("before.example.test"));
    const after = await planDocument(root, withRoute("after.example.test"));

    // Then
    expect(before).toBe("before.example.test");
    expect(after).toBe("after.example.test");
  });
});
