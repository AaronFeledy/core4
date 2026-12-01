import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { makeLandoPaths } from "@lando/paths";
import { type AppPlan, PortNumber, PortablePath, type ServicePlan } from "@lando/sdk/schema";
import {
  DatabaseCredentialConvergence,
  PathsService,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  UserAppResolver,
} from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Layer, Stream } from "effect";
import {
  readCredentialConvergenceFailures,
  recordCredentialConvergence,
} from "../../src/lifecycle/credential-convergence-failures.ts";
import { routeOwnerFromPlan } from "../../src/lifecycle/route-owner.ts";
import { layer as credentialConvergence } from "../../src/operations/database-credential-convergence.ts";
import { destroyApp } from "../../src/operations/destroy.ts";
import { identityPlan, identityTarget } from "./data-identity-support.ts";
import { makeHarness, web } from "./start-progress-topology-support.ts";

const { command: _command, sqlite: _sqlite, nonSqlCreds: _nonSqlCreds, ...base } = web;
const db: ServicePlan = {
  ...base,
  extensions: { "@lando/core/catalog-database": "postgres:16" },
  type: "postgres",
  serviceTypeId: "postgres",
  artifact: { kind: "ref", ref: "postgres:16" },
  mounts: [
    {
      type: "volume",
      store: "db-data",
      target: PortablePath.make("/var/lib/postgresql/data"),
      readOnly: false,
    },
  ],
  endpoints: [],
  connection: {
    family: "postgres",
    port: PortNumber.make(5432),
    creds: { user: "app_user", password: "FixturePassword1!", database: "appdb" },
  },
};
const app = identityPlan("db-app");
const dbPlan: AppPlan = {
  ...app,
  stores: [{ name: "db-data", kind: "data", scope: "service" }],
  services: { [db.name]: db },
};
const ownerKey = routeOwnerFromPlan(dbPlan).ownerKey;
const target = identityTarget(dbPlan);

const failedBefore = (harness: ReturnType<typeof makeHarness>) =>
  Effect.runPromise(readCredentialConvergenceFailures(harness.stateStore.service, ownerKey));

const withFailedDatabase = async (body: (harness: ReturnType<typeof makeHarness>) => Promise<void>) => {
  const harness = makeHarness({ plannedApp: dbPlan, appliedPlans: [dbPlan] });
  try {
    await Effect.runPromise(
      recordCredentialConvergence(harness.stateStore.service, ownerKey, db.name, "failed"),
    );
    await body(harness);
  } finally {
    await rm(harness.userDataRoot, { recursive: true, force: true });
  }
};

test.each([
  ["unscoped", false, []],
  ["provider-scoped", true, [db.name]],
] as const)("%s destroy and a remembered convergence failure", async (_label, scoped, remembered) => {
  await withFailedDatabase(async (harness) => {
    // When: teardown removes the database container
    const result = await Effect.runPromise(
      destroyApp(scoped ? { providerId: dbPlan.provider } : {}, target).pipe(
        Effect.provideService(PathsService, makeLandoPaths({ userDataRoot: harness.userDataRoot })),
        Effect.provide(harness.layer),
      ),
    );
    // Then: only an unscoped destroy forgets it; another provider may still run the database
    expect(result.outcome).toBe("destroyed");
    expect([...(await failedBefore(harness))]).toEqual([...remembered]);
  });
});

test("db:creds:apply clears a remembered convergence failure once the database matches", async () => {
  await withFailedDatabase(async (harness) => {
    const physical = {
      nativeName: "db-data",
      ownerRoot: dbPlan.root,
      generation: "fixture-generation",
      coordinationKey: "fixture-volume-key",
      origin: "created" as const,
    };
    const provider: RuntimeProviderShape = {
      ...TestRuntimeProvider,
      id: String(dbPlan.provider),
      capabilities: { ...TestRuntimeProvider.capabilities, serviceExec: true },
      inspect: () =>
        Effect.succeed({
          app: dbPlan.id,
          appRoot: dbPlan.root,
          providerId: dbPlan.provider,
          service: db.name,
          containerId: "native-db",
          status: "running" as const,
          publications: { status: "unknown" as const },
        }),
      observeBoundVolume: () =>
        Effect.succeed({ ref: { app: dbPlan.id, store: "db-data" }, identity: physical }),
      execStream: () =>
        Stream.make(
          { kind: "stdout" as const, chunk: new TextEncoder().encode("lando-matched\n") },
          { exitCode: 0 },
        ),
    };
    const registry = makeTestRuntimeProviderRegistry({
      resolveAppliedPlan: () => Effect.succeed(dbPlan),
      readAppliedPlanStrict: () => Effect.succeed(dbPlan),
      select: () => Effect.succeed(provider),
    });
    const { landofile } = target;
    if (landofile === undefined) throw new Error("Expected the fixture Landofile");
    const dependencies = Layer.mergeAll(
      harness.layer,
      Layer.succeed(RuntimeProviderRegistry, registry),
      Layer.succeed(UserAppResolver, {
        current: Effect.succeed(landofile),
        load: () => Effect.succeed(landofile),
      }),
      Layer.succeed(PathsService, makeLandoPaths({ userDataRoot: harness.userDataRoot })),
    );

    const preview = await Effect.runPromise(
      Effect.flatMap(DatabaseCredentialConvergence, (service) =>
        service.reconcile({ root: dbPlan.root, apply: false }),
      ).pipe(Effect.provide(credentialConvergence.pipe(Layer.provide(dependencies)))),
    );

    expect(preview).toMatchObject({ service: db.name, outcome: "already-matched" });
    expect([...(await failedBefore(harness))]).toEqual([]);
  });
});
