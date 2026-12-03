import { CacheService } from "@lando/sdk/services";
import { Context, Effect, Exit, FiberSet, Layer, Option } from "effect";
import { RuntimeShutdownSignal } from "../runtime/interrupt.ts";
import { writeCachedAppPlan } from "./app-plan.ts";

export class AppPlanCacheWriter extends Context.Service<
  AppPlanCacheWriter,
  { readonly submit: (write: Effect.Effect<void>) => Effect.Effect<void> }
>()("@lando/engine/AppPlanCacheWriter") {
  static readonly layer = Layer.effect(
    this,
    Effect.gen(function* () {
      const pending = yield* FiberSet.make<void>();
      const signal = yield* RuntimeShutdownSignal;
      const canceled =
        signal === undefined
          ? Effect.never
          : Effect.callback<void>((resume) => {
              if (signal.aborted) return resume(Effect.void);
              const abort = () => resume(Effect.void);
              signal.addEventListener("abort", abort, { once: true });
              return Effect.sync(() => signal.removeEventListener("abort", abort));
            });
      // Drain before the set interrupts remaining fibers. A signal that arrives during a
      // successful close can't change its Exit, but can still end the best-effort drain.
      yield* Effect.addFinalizer((exit) =>
        Exit.isSuccess(exit)
          ? FiberSet.awaitEmpty(pending).pipe(
              Effect.raceFirst(canceled),
              Effect.timeoutOption("90 seconds"),
              Effect.asVoid,
            )
          : Effect.void,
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
