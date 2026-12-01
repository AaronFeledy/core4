import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { makeLandoPaths } from "@lando/paths";
import { type AppPlan, PortNumber, PortablePath, ServiceName, type ServicePlan } from "@lando/sdk/schema";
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
import { mssqlExec } from "../lifecycle/mssql-exec-support.ts";
import { identityPlan, identityTarget } from "./data-identity-support.ts";
import { makeHarness, web } from "./start-progress-topology-support.ts";

const catalog = {
  postgres: { image: "postgres:16", mount: "/var/lib/postgresql/data", port: 5432, user: "app_user" },
  mssql: {
    image: "mcr.microsoft.com/mssql/server:2022-latest",
    mount: "/var/opt/mssql",
    port: 1433,
    user: "sa",
  },
} as const;

const databasePlan = (family: keyof typeof catalog): AppPlan => {
  const { command: _command, sqlite: _sqlite, nonSqlCreds: _nonSqlCreds, ...base } = web;
  const { image, mount, port, user } = catalog[family];
  const db: ServicePlan = {
    ...base,
    extensions: { "@lando/core/catalog-database": image },
    type: family,
    serviceTypeId: family,
    artifact: { kind: "ref", ref: image },
    mounts: [{ type: "volume", store: "db-data", target: PortablePath.make(mount), readOnly: false }],
    endpoints: [],
    connection: {
      family,
      port: PortNumber.make(port),
      creds: { user, password: "FixturePassword1!", database: "appdb" },
    },
  };
  return {
    ...identityPlan("db-app"),
    stores: [{ name: "db-data", kind: "data", scope: "service" }],
    services: { [db.name]: db },
  };
};

const service = ServiceName.make(web.name);
const ownerKey = (plan: AppPlan) => routeOwnerFromPlan(plan).ownerKey;

const failedBefore = (harness: ReturnType<typeof makeHarness>, plan: AppPlan) =>
  Effect.runPromise(readCredentialConvergenceFailures(harness.stateStore.service, ownerKey(plan)));

const withFailedDatabase = async (
  plan: AppPlan,
  body: (harness: ReturnType<typeof makeHarness>) => Promise<void>,
) => {
  const harness = makeHarness({ plannedApp: plan, appliedPlans: [plan] });
  try {
    await Effect.runPromise(
      recordCredentialConvergence(harness.stateStore.service, ownerKey(plan), service, "failed"),
    );
    await body(harness);
  } finally {
    await rm(harness.userDataRoot, { recursive: true, force: true });
  }
};

const reconcile = (
  harness: ReturnType<typeof makeHarness>,
  plan: AppPlan,
  request: { readonly apply: boolean; readonly execStream: RuntimeProviderShape["execStream"] },
) => {
  const physical = {
    nativeName: "db-data",
    ownerRoot: plan.root,
    generation: "fixture-generation",
    coordinationKey: "fixture-volume-key",
    origin: "created" as const,
  };
  const provider: RuntimeProviderShape = {
    ...TestRuntimeProvider,
    id: String(plan.provider),
    capabilities: { ...TestRuntimeProvider.capabilities, serviceExec: true },
    inspect: () =>
      Effect.succeed({
        app: plan.id,
        appRoot: plan.root,
        providerId: plan.provider,
        service,
        containerId: "native-db",
        status: "running" as const,
        publications: { status: "unknown" as const },
      }),
    observeBoundVolume: () => Effect.succeed({ ref: { app: plan.id, store: "db-data" }, identity: physical }),
    execStream: request.execStream,
  };
  const registry = makeTestRuntimeProviderRegistry({
    resolveAppliedPlan: () => Effect.succeed(plan),
    readAppliedPlanStrict: () => Effect.succeed(plan),
    select: () => Effect.succeed(provider),
  });
  const { landofile } = identityTarget(plan);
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
  return Effect.runPromise(
    Effect.flatMap(DatabaseCredentialConvergence, (convergence) =>
      convergence.reconcile({ root: plan.root, apply: request.apply }),
    ).pipe(Effect.provide(credentialConvergence.pipe(Layer.provide(dependencies)))),
  );
};

test.each([
  ["unscoped", false, []],
  ["provider-scoped", true, [service]],
] as const)("%s destroy and a remembered convergence failure", async (_label, scoped, remembered) => {
  const plan = databasePlan("postgres");
  await withFailedDatabase(plan, async (harness) => {
    // When: teardown removes the database container
    const result = await Effect.runPromise(
      destroyApp(scoped ? { providerId: plan.provider } : {}, identityTarget(plan)).pipe(
        Effect.provideService(PathsService, makeLandoPaths({ userDataRoot: harness.userDataRoot })),
        Effect.provide(harness.layer),
      ),
    );
    // Then: only an unscoped destroy forgets it; another provider may still run the database
    expect(result.outcome).toBe("destroyed");
    expect([...(await failedBefore(harness, plan))]).toEqual([...remembered]);
  });
});

test("db:creds:apply clears a remembered convergence failure once the database matches", async () => {
  const plan = databasePlan("postgres");
  await withFailedDatabase(plan, async (harness) => {
    const preview = await reconcile(harness, plan, {
      apply: false,
      execStream: () =>
        Stream.make(
          { kind: "stdout" as const, chunk: new TextEncoder().encode("lando-matched\n") },
          { exitCode: 0 },
        ),
    });

    expect(preview).toMatchObject({ service, outcome: "already-matched" });
    expect([...(await failedBefore(harness, plan))]).toEqual([]);
  });
});

test("db:creds:apply --yes clears a remembered convergence failure after applying the changes", async () => {
  const plan = databasePlan("mssql");
  await withFailedDatabase(plan, async (harness) => {
    const state = { databaseExists: false };
    const execStream = mssqlExec(state);

    // A preview changes nothing, so the failure stays remembered.
    expect(await reconcile(harness, plan, { apply: false, execStream })).toMatchObject({
      outcome: "planned",
      changedMembers: ["database"],
    });
    expect([...(await failedBefore(harness, plan))]).toEqual([service]);

    expect(await reconcile(harness, plan, { apply: true, execStream })).toMatchObject({
      outcome: "applied",
      changedMembers: ["database"],
    });
    expect(state.databaseExists).toBe(true);
    expect([...(await failedBefore(harness, plan))]).toEqual([]);
  });
});
