import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CacheError } from "@lando/sdk/errors";
import { AppPlanner, CacheService } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Deferred, Effect, Exit, Layer, ManagedRuntime } from "effect";
import { appPlanCachePath } from "../../src/cache/paths.ts";
import * as AppCacheService from "../../src/cache/service.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import * as AppPlannerLayer from "../../src/services/planner.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { pathsServiceLayer } from "../paths-service.ts";

const plan = (name: string, root: string) =>
  Effect.gen(function* () {
    const landofile = yield* compileTestLandofile({ name }, root);
    return yield* (yield* AppPlanner).plan(landofile, TestRuntimeProvider.capabilities);
  });

const cacheRuntime = AppCacheService.layerWithPrivateFileAccess.pipe(
  Layer.provide(PrivateFileAccessService.layerWithOptions({ platform: "linux" })),
);

test.each(["success", "failure"] as const)(
  "cold planning returns before a pending cache write (%s), and runtime shutdown waits for it",
  async (outcome) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lando-background-plan-")));
    const cacheRoot = join(root, "cache");
    const name = "background-cache";
    const started = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    let settled = false;
    const cache = Layer.effect(
      CacheService,
      Effect.map(CacheService, (base) =>
        CacheService.of({
          ...base,
          writeAtomic: (path, bytes) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(release);
              if (outcome === "failure")
                return yield* new CacheError({
                  message: "Cache file is not writable.",
                  key: path,
                  path,
                  remediation: "Fix the cache directory permissions.",
                });
              yield* base.writeAtomic(path, bytes);
            }).pipe(
              Effect.onExit((exit) =>
                Effect.sync(() => {
                  settled = !Exit.hasInterrupts(exit);
                }),
              ),
            ),
        }),
      ),
    ).pipe(Layer.provideMerge(cacheRuntime));
    const runtime = ManagedRuntime.make(
      AppPlannerLayer.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            cache,
            PluginRegistryLayer.layerWith({ user: false, app: false }, []),
            pathsServiceLayer({ userCacheRoot: cacheRoot }),
          ),
        ),
      ),
    );
    try {
      const result = await runtime.runPromise(plan(name, root).pipe(Effect.timeout("2 seconds")));
      expect(result.name).toBe(name);
      await Effect.runPromise(Deferred.await(started).pipe(Effect.timeout("2 seconds")));
      expect(settled).toBe(false);
      const closed = runtime.dispose().then(() => expect(settled).toBe(true));
      await Effect.runPromise(Deferred.succeed(release, undefined));
      await closed;
      expect(await Bun.file(appPlanCachePath(cacheRoot, name, root)).exists()).toBe(outcome === "success");
    } finally {
      await Effect.runPromise(Deferred.succeed(release, undefined));
      await runtime.dispose();
      await rm(root, { force: true, recursive: true });
    }
  },
);

test("planning without the runtime writer still writes the cache inline", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-inline-plan-")));
  const cacheRoot = join(root, "cache");
  const name = "inline-cache";
  try {
    await Effect.runPromise(
      plan(name, root).pipe(
        Effect.provide(
          AppPlannerLayer.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.effect(CacheService, CacheService).pipe(Layer.provide(cacheRuntime)),
                PluginRegistryLayer.layerWith({ user: false, app: false }, []),
                pathsServiceLayer({ userCacheRoot: cacheRoot }),
              ),
            ),
          ),
        ),
      ),
    );
    expect(await Bun.file(appPlanCachePath(cacheRoot, name, root)).exists()).toBe(true);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
