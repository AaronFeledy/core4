import { expect, test } from "bun:test";
import { PlanfulVolumeCoverage } from "@lando/container-runtime/provider-assembly";
import { AbsolutePath, AppId, type EngineIdentity, ProviderId, appIdentityKey } from "@lando/sdk/schema";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import { CommandWarnings, makeCommandWarnings } from "../../src/landofile/command-warnings.ts";
import { prepareOwnedResourceCleanupFrom } from "../../src/operations/owned-resource-teardown.ts";
import {
  EngineRecords,
  type ForgetEngineRecordsInput,
  type ForgottenEngineRecords,
} from "../../src/providers/engine-records.ts";

const root = AbsolutePath.make("/apps/teardown-foreign");
const providerId = ProviderId.make("test");
const appId = AppId.make("app");
const engineA: EngineIdentity = { fingerprint: "a".repeat(64), endpoint: "unix:///a.sock" };
const engineC: EngineIdentity = { fingerprint: "c".repeat(64), endpoint: "unix:///c.sock" };
const hints = {
  appRoot: root,
  ownerKey: appIdentityKey("owner", root),
  providerId,
  appIds: [appId],
};

const fixture = () => {
  const forgotten: ForgetEngineRecordsInput[] = [];
  let cleanupCalls = 0;
  const provider = {
    ...TestRuntimeProvider,
    id: providerId,
    engineIdentity: engineC,
    isAvailable: Effect.succeed(true),
    getStatus: Effect.succeed({ state: "running" as const }),
    cleanupOwnedResources: () =>
      Effect.sync(() => {
        cleanupCalls += 1;
        return { servicesRemoved: [], networksRemoved: 0, volumesRemoved: { data: 0, cache: 0 } };
      }),
  };
  const releases: ForgottenEngineRecords[] = [
    { engine: engineA, resources: ["lando-app--web", "lando-app"] },
  ];
  const warnings = makeCommandWarnings(false);
  const records = EngineRecords.of({
    groups: () =>
      Effect.succeed([
        {
          engine: engineA,
          resources: [
            {
              kind: "container" as const,
              nativeName: "lando-app--web",
              service: "web" as never,
              appId,
              appRoot: root,
              ownerKey: hints.ownerKey,
              providerId,
              identityDigest: "digest",
            },
          ],
        },
      ]),
    forget: (input: ForgetEngineRecordsInput) =>
      Effect.sync(() => {
        forgotten.push(input);
        return releases;
      }),
    observe: Effect.die("observe is not used by teardown preparation"),
  });
  const layer = Layer.mergeAll(
    Layer.succeed(CommandWarnings, warnings),
    Layer.succeed(
      // The provider graph supplies the records service; tests provide the same tags directly.
      EngineRecords,
      records,
    ),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        list: Effect.succeed([providerId]),
        capabilities: Effect.succeed(provider.capabilities),
        select: () => Effect.succeed(provider),
      }),
    ),
  );
  return { layer, forgotten, cleanupCalls: () => cleanupCalls, warnings };
};

test("preparation refuses a root whose only records belong to another engine", async () => {
  const f = fixture();
  const failure = await Effect.runPromise(
    Effect.flip(
      prepareOwnedResourceCleanupFrom([hints], root, { volumes: true }).pipe(Effect.provide(f.layer)),
    ),
  );
  expect(failure).toMatchObject({ operation: "resource-ownership" });
  expect((failure as { readonly details?: unknown }).details).toMatchObject({
    reason: "foreign-engine",
    endpoint: engineA.endpoint,
    currentEndpoint: engineC.endpoint,
  });
  expect((failure as { readonly remediation: string }).remediation).toContain("--provider=test");
  expect(f.forgotten).toEqual([]);
  expect(f.cleanupCalls()).toBe(0);
});

test("an explicit decision forgets the records, warns, and reports nothing removed", async () => {
  const f = fixture();
  const result = await Effect.runPromise(
    prepareOwnedResourceCleanupFrom([hints], root, { volumes: true }, { forgetForeign: true }).pipe(
      Effect.provide(f.layer),
    ),
  );
  expect(f.forgotten).toEqual([{ providerId, root, appIds: [appId] }]);
  expect(f.cleanupCalls()).toBe(0);
  // Preparation forgot the records and returned the cleanup the caller runs; nothing is removed.
  const cleaned = await Effect.runPromise(
    (result as Effect.Effect<unknown>).pipe(
      Effect.provideService(PlanfulVolumeCoverage, undefined),
    ) as Effect.Effect<{
      servicesRemoved: readonly string[];
      networksRemoved: number;
      volumesRemoved: unknown;
    }>,
  );
  expect(cleaned).toMatchObject({
    servicesRemoved: [],
    networksRemoved: 0,
    volumesRemoved: { data: 0, cache: 0 },
  });
  const recorded = await Effect.runPromise(f.warnings.list);
  expect(recorded.map((warning) => warning.code)).toEqual(["LANDO_ENGINE_RECORDS_FORGOTTEN"]);
  expect(recorded[0]?.message).toContain(engineA.endpoint);
  expect(recorded[0]?.remediation).toContain("lando-app--web");
});
