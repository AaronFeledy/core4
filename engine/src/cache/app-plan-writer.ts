import { CacheService } from "@lando/sdk/services";
import { Context, Effect, FiberSet, Layer, Option } from "effect";
import { writeCachedAppPlan } from "./app-plan.ts";

export class AppPlanCacheWriter extends Context.Service<
  AppPlanCacheWriter,
  { readonly submit: (write: Effect.Effect<void>) => Effect.Effect<void> }
>()("@lando/engine/AppPlanCacheWriter") {
  static readonly layer = Layer.effect(
    this,
    Effect.gen(function* () {
      const pending = yield* FiberSet.make<void>();
      // Drain before the set's own finalizer interrupts remaining fibers. Allow a cold Windows ACL
      // request and its cleanup to finish, without waiting through a backlog of stalled requests.
      yield* Effect.addFinalizer(() =>
        FiberSet.awaitEmpty(pending).pipe(Effect.timeoutOption("90 seconds"), Effect.asVoid),
      );
      return AppPlanCacheWriter.of({
        submit: (write) => FiberSet.run(pending, { startImmediately: false })(write).pipe(Effect.asVoid),
      });
    }),
  );
}

export const publishAppPlanCache = Effect.fnUntraced(function* (
  cache: Context.Service.Shape<typeof CacheService>,
  input: Parameters<typeof writeCachedAppPlan>[0],
) {
  const writer = yield* Effect.serviceOption(AppPlanCacheWriter);
  const write = writeCachedAppPlan(input).pipe(Effect.provideService(CacheService, cache), Effect.ignore);
  yield* Option.match(writer, { onNone: () => write, onSome: (writer) => writer.submit(write) });
});
