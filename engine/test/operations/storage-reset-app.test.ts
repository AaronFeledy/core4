import { expect, test } from "bun:test";
import type { AppPlan } from "@lando/sdk/schema";
import type { ServiceRuntimeInfo } from "@lando/sdk/services";
import { Effect, Layer } from "effect";
import { startApp } from "../../src/operations/start.ts";
import { resetAppStorage } from "../../src/operations/storage-reset-app.ts";
import * as BuildOrchestrator from "../../src/services/build-orchestrator.ts";
import { byTag, web } from "./start-progress-topology-support.ts";
import {
  container,
  database,
  db,
  dbStore,
  desired,
  fixture,
  queue,
  resetDb,
  resetProvider,
  target,
  volume,
  volumeMount,
} from "./storage-reset-app-support.ts";

test("ordinary selected start recreates a removed holder still listed in the applied plan", async () => {
  const { provider, layer, seed, inspect, appliedWithReconcile } = fixture();
  await seed();
  const before = await inspect(db);
  const receipt = await Effect.runPromise(provider.bringDownObserved(before, "remove"));
  expect(receipt.action).toBe("removed");
  expect(await Effect.runPromise(Effect.flip(provider.inspect(container(db))))).toMatchObject({
    _tag: "ServiceNotFoundError",
  });

  await Effect.runPromise(startApp({ services: [db] }, target).pipe(Effect.provide(layer)));

  const after = await inspect(db);
  expect(after.status).toBe("running");
  expect(after.containerId).toBeString();
  expect(after.containerId).not.toBe(before.containerId);
  expect(appliedWithReconcile).toEqual([false]);
  expect(await Effect.runPromise(provider.volumeHolders(volume(dbStore)))).toEqual([
    expect.objectContaining({ id: after.containerId }),
  ]);
});

test("reset replaces only the selected data volume and reports the old deletion and fresh creation", async () => {
  const app = fixture();
  await app.seed();
  const [dbBefore, webBefore, queueBefore] = await app.generations();
  expect([dbBefore, webBefore, queueBefore]).toEqual([
    expect.any(String),
    expect.any(String),
    expect.any(String),
  ]);

  const result = await app.reset();

  const [dbAfter, webAfter, queueAfter] = await app.generations();
  expect(byTag(app.events, "pre-service-stop").map(({ serviceName }) => serviceName)).toEqual([db]);
  expect(byTag(app.events, "post-service-stop").map(({ serviceName }) => serviceName)).toEqual([db]);
  expect(byTag(app.events, "message.info").filter(({ body }) => body.startsWith("Deleting "))).toEqual([
    expect.objectContaining({
      body: expect.stringContaining(`db storage at /var/lib/mysql (volume ${dbStore})`),
    }),
  ]);
  expect(dbAfter).toBeString();
  expect(dbAfter).not.toBe(dbBefore);
  expect([webAfter, queueAfter]).toEqual([webBefore, queueBefore]);
  expect(result.storage).toEqual({
    reset: [
      {
        store: dbStore,
        scope: "service",
        role: "data",
        mounts: [{ service: db, target: "/var/lib/mysql" }],
        previous: "removed",
        fresh: "created",
      },
    ],
    kept: [],
  });
});

test("reset recreates the holder without stopping a running prerequisite or outside service", async () => {
  const app = fixture();
  await app.seed();
  const [holder, prerequisite, outside] = await Promise.all([
    app.inspect(db),
    app.inspect(queue),
    app.inspect(web.name),
  ]);

  await app.reset();

  const recreated = await app.inspect(db);
  expect(recreated.status).toBe("running");
  expect(recreated.containerId).toBeString();
  expect(recreated.containerId).not.toBe(holder.containerId);
  expect(await app.inspect(queue)).toMatchObject({
    status: "running",
    containerId: prerequisite.containerId,
  });
  expect(await app.inspect(web.name)).toMatchObject({ status: "running", containerId: outside.containerId });
  expect(byTag(app.events, "pre-service-stop").map(({ serviceName }) => serviceName)).toEqual([db]);
  expect(app.appliedWithReconcile).toEqual([false]);
});

test("reset uses the normal build policy and publishes start, not rebuild, events", async () => {
  const artifactRefresh: (boolean | undefined)[] = [];
  const appForce: (boolean | undefined)[] = [];
  const app = fixture({
    harness: {
      onBuild: (_, options) => artifactRefresh.push(options?.refresh),
      onBuildApp: (_, options) => appForce.push(options?.force),
    },
  });
  await app.seed();

  await app.reset();

  expect(artifactRefresh).toEqual([undefined]);
  expect(appForce).toEqual([undefined]);
  expect(byTag(app.events, "pre-start")).toHaveLength(1);
  expect(byTag(app.events, "post-start")).toHaveLength(1);
  expect(byTag(app.events, "pre-rebuild")).toEqual([]);
  expect(byTag(app.events, "post-rebuild")).toEqual([]);
});

test("with a locally available source image, a reset holder is recreated on the same image identity", async () => {
  const provider = resetProvider();
  const localDigest = `sha256:${"1".repeat(64)}`;
  const refreshedDigest = `sha256:${"2".repeat(64)}`;
  const images = new Map<string, string>();
  const inspect = (name: typeof db) =>
    provider.inspect(container(name)).pipe(
      Effect.map((row): ServiceRuntimeInfo => {
        const imageIdentity = row.containerId === undefined ? undefined : images.get(row.containerId);
        return imageIdentity === undefined ? row : { ...row, imageIdentity };
      }),
    );
  const app = fixture({
    provider,
    harness: {
      providerOverrides: {
        capabilities: { ...provider.capabilities, artifactPull: true },
        pullArtifact: ({ ref, policy }) =>
          Effect.succeed({
            ref,
            providerId: desired.provider,
            digest: policy === "always" ? refreshedDigest : localDigest,
          }),
      },
      apply: (plan, options) =>
        provider.apply(plan, options).pipe(
          Effect.tap(() =>
            Effect.gen(function* () {
              const image = plan.services[db]?.artifact;
              if (image?.kind !== "ref" || image.digest === undefined) return;
              const { containerId } = yield* provider.inspect(container(db));
              if (containerId !== undefined) images.set(containerId, image.digest);
            }),
          ),
        ),
    },
  });
  const layer = BuildOrchestrator.layer.pipe(Layer.provideMerge(app.layer));
  await Effect.runPromise(startApp({ services: [db] }, app.target).pipe(Effect.provide(layer)));
  const before = await Effect.runPromise(inspect(db));
  expect(before.imageIdentity).toBe(localDigest);

  await Effect.runPromise(resetAppStorage(resetDb, app.target).pipe(Effect.provide(layer)));

  const after = await Effect.runPromise(inspect(db));
  expect(after.status).toBe("running");
  expect(after.containerId).not.toBe(before.containerId);
  expect(after.imageIdentity).toBe(before.imageIdentity);
});

test("reset starts a never-started app without trying to delete absent storage", async () => {
  const app = fixture({ prior: null });
  const result = await app.reset();

  expect(result.storage.reset).toEqual([
    expect.objectContaining({ store: dbStore, previous: "absent", fresh: "created" }),
  ]);
  expect(await app.inspect(db)).toMatchObject({ status: "running" });
  expect(await app.inspect(queue)).toMatchObject({ status: "running" });
  expect(byTag(app.events, "pre-service-stop")).toEqual([]);
});

test("reset refuses an approval when the selected stores changed after preview", async () => {
  const changed: AppPlan = {
    ...desired,
    services: {
      ...desired.services,
      [db]: { ...database, mounts: [...database.mounts, volumeMount("extra-data", "/extra")] },
    },
    stores: [...desired.stores, { name: "extra-data", scope: "service", kind: "data" }],
  };
  const earlier = await fixture().preview();
  const app = fixture({ wanted: changed, prior: desired });
  await app.seed();
  const before = await app.generations();
  const containers = await Promise.all([db, queue, web.name].map(app.inspect));

  const error = await app.refuse({
    ...resetDb,
    approved: { stores: earlier.reset.map(({ store }) => store.name), holders: earlier.holders },
  });

  expect(error).toMatchObject({ _tag: "ServiceStorageResetError", reason: "selection-changed" });
  expect(await app.generations()).toEqual(before);
  expect(await Promise.all([db, queue, web.name].map(app.inspect))).toEqual(containers);
  expect(byTag(app.events, "pre-service-stop")).toEqual([]);
});
