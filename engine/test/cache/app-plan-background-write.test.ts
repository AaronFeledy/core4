import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CacheError } from "@lando/sdk/errors";
import { AppPlanner, CacheService } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Context, Deferred, Effect, Exit, Layer, ManagedRuntime, Scope } from "effect";
import { TestClock } from "effect/testing";
import { AppPlanCacheWriter } from "../../src/cache/app-plan-writer.ts";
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

test.each([
  ["interrupted", Exit.interrupt(1)],
  ["failed", Exit.fail(new Error("command failed"))],
] as const)("%s runtime shutdown cancels pending cache writes before the drain deadline", async (_, exit) => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const writer = Context.get(
        yield* Layer.buildWithScope(AppPlanCacheWriter.layer, scope),
        AppPlanCacheWriter,
      );
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const finished = yield* Deferred.make<Exit.Exit<void>>();
      yield* writer.submit(
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.onExit((exit) => Deferred.succeed(finished, exit)),
        ),
      );
      yield* Deferred.await(started);

      const closing = yield* Scope.close(scope, exit).pipe(Effect.forkChild({ startImmediately: true }));
      try {
        yield* TestClock.adjust("1 second");
        expect(closing.pollUnsafe()).toEqual(Exit.void);
        expect(Exit.hasInterrupts(yield* Deferred.await(finished))).toBe(true);
      } finally {
        yield* Deferred.succeed(release, undefined);
      }
    }).pipe(Effect.provide(TestClock.layer())),
  );
});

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
