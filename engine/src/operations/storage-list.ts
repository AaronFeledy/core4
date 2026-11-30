import { VOLUME_INSTANCE_LABEL } from "@lando/container-runtime/labels";
import { adoptionReceiptsFromSummary } from "@lando/container-runtime/native-ownership";
import { unusedAppVolumeMatcher } from "@lando/container-runtime/planned-volume-proof";
import type { StorageListResult } from "@lando/sdk/app";
import { AppResolveError } from "@lando/sdk/errors";
import {
  type AppPlan,
  type AppRef,
  LANDO_DATA_ROOT_LABEL,
  planAppIdentity,
  planDataId,
} from "@lando/sdk/schema";
import { RuntimeProviderRegistry, type RuntimeProviderShape } from "@lando/sdk/services";
import { Effect, Result } from "effect";
import { type ResolvedAppTarget, resolveDesiredAppTargetReadOnly } from "../landofile/app-resolution.ts";
import { sameVolumeLocation } from "../lifecycle/volume-location.ts";
import { requireOwningEngine, resolveAppPlacement } from "../providers/app-placement.ts";
import { observeRuntime } from "../providers/runtime-observation.ts";
import { reconcileAppDataIdentity } from "./data-identity-reconcile.ts";
import { mountedVolumes, selectedStore } from "./storage-reset-planned.ts";
import { classifyServiceStorageReset, selectStorageReset } from "./storage-reset-selection.ts";

type Store = StorageListResult["stores"][number];
type Unused = Extract<StorageListResult["unused"], { observed: true }>["volumes"][number];
const metadataLookup = { metadataOnly: true } as const;

/**
 * The provider that owns an app's storage: the one its applied plans name, or the desired provider
 * when nothing was applied, so a changed default never redirects storage commands. Reads applied
 * state only; it never contacts or prepares a runtime. The returned plan names the owner.
 */
export const resolveStorageOwner = Effect.fn("AppStorage.resolveOwner")(function* (input: {
  readonly app: AppRef;
  readonly plan: AppPlan;
  readonly command: "storage:list";
}) {
  const { app, plan, command } = input;
  const placement = yield* resolveAppPlacement(app, plan.provider);
  const records = [...(placement.plan === undefined ? [] : [placement.plan]), ...placement.superseded];
  const owners = [...new Set(records.map(({ provider }) => provider))];
  if (owners.length > 1)
    return yield* new AppResolveError({
      reason: "ambiguous",
      detail: "provider-resources",
      message: `App ${plan.name} has applied plans on runtime providers ${owners.join(", ")}.`,
      remediation: `Run \`lando start\` to retire the superseded realization, then retry ${command}.`,
    });
  const [owner] = owners;
  const providerId = owner ?? plan.provider;
  const registry = yield* RuntimeProviderRegistry;
  yield* registry.readAppliedPlanStrict({ id: plan.id, provider: providerId });
  const provider = yield* registry.select(providerId);
  yield* requireOwningEngine(provider, app.kind, records);
  return { provider, applied: owner !== undefined, plan: { ...plan, provider: providerId } };
});

export const unusedAppVolumes = Effect.fn("AppStorage.unusedVolumes")(function* (
  plan: AppPlan,
  provider: Pick<RuntimeProviderShape, "listVolumes" | "locateVolume" | "volumeHolders">,
) {
  const volumes = yield* provider.listVolumes({ app: planDataId(plan) });
  const registry = yield* RuntimeProviderRegistry;
  const readOwnership = registry.resourceOwnership;
  const receipts =
    readOwnership !== undefined &&
    plan.identity?.dataRoot !== undefined &&
    volumes.some(({ labels }) => labels?.[LANDO_DATA_ROOT_LABEL] === undefined)
      ? adoptionReceiptsFromSummary(yield* readOwnership(plan.provider, plan.root))
      : [];
  const matches = unusedAppVolumeMatcher(plan, receipts);
  const root = planAppIdentity(plan).appRoot;
  return yield* Effect.forEach(
    volumes.filter(({ ref, labels }) => matches(ref.store, labels ?? {})),
    (volume) =>
      Effect.gen(function* () {
        const { ref, createdAt, identity } = volume;
        const listed = {
          store: ref.store,
          ...(ref.scope === undefined ? {} : { scope: ref.scope }),
          ...(createdAt === undefined ? {} : { createdAt }),
        };
        const unproven = { volume, listed: { ...listed, usage: { kind: "unproven" } } } as const;
        if (identity === undefined || identity.nativeName !== ref.store || identity.ownerRoot !== root)
          return unproven;
        const binding = yield* provider.locateVolume(ref, metadataLookup);
        if (
          binding.presence !== "present" ||
          !sameVolumeLocation(binding, identity) ||
          binding.identity?.generation !== identity.generation ||
          !sameVolumeLocation(binding, binding.identity) ||
          binding.identity.ownerRoot !== root ||
          binding.labels?.[VOLUME_INSTANCE_LABEL] !== identity.generation ||
          !matches(binding.nativeName, binding.labels)
        )
          return unproven;
        const [first, ...rest] = yield* provider.volumeHolders(ref);
        const usage: Unused["usage"] =
          first === undefined
            ? { kind: "unheld" }
            : { kind: "held", holders: [first.name, ...rest.map(({ name }) => name)] };
        return { volume, listed: { ...listed, usage } };
      }),
  );
});

/** A reset naming only a service that mounts `store` either replaces it or keeps it for a reason. */
const serviceResetOf = (
  selection: ReturnType<typeof classifyServiceStorageReset> | undefined,
  store: string,
): Store["mounts"][number]["serviceReset"] => {
  const kept = selection?.kept.find((entry) => entry.store.name === store);
  switch (kept?.disposition) {
    case "protected":
      return kept.reason;
    case undefined:
      if (selection?.reset.some((entry) => entry.store.name === store) === true) return "replaced";
      break;
    case "not-targeted":
      break;
    default:
      return kept satisfies never;
  }
  throw new TypeError(`A reset naming one service that mounts ${store} neither replaced nor kept it.`);
};

const plannedStores = (plan: AppPlan): readonly Omit<Store, "presence">[] => {
  const selection = new Map(
    Object.values(plan.services).map(({ name }) => [
      name,
      classifyServiceStorageReset(plan, new Set([name])),
    ]),
  );
  return plan.stores.map((store) => {
    const mounts = mountedVolumes(plan, store.name);
    const [first] = mounts;
    const entry = first === undefined ? undefined : selectedStore({ plan, store, roleFrom: first, mounts });
    return {
      store: store.name,
      scope: store.scope,
      role: entry?.role ?? (store.kind === "cache" ? "cache" : "data"),
      ...(entry?.databaseFamily === undefined ? {} : { databaseFamily: entry.databaseFamily }),
      mounts: (entry?.mounts ?? []).map(({ service, target }) => {
        const path = selectStorageReset(plan, {
          services: [service],
          scope: { kind: "targets", targets: [target] },
        });
        return {
          service,
          target,
          serviceReset: serviceResetOf(selection.get(service), store.name),
          pathReset:
            Result.isSuccess(path) && path.success.reset.some((entry) => entry.store.name === store.name),
        };
      }),
    };
  });
};

export const listAppStorage = Effect.fn("AppStorage.list")(function* (target?: ResolvedAppTarget) {
  const desired = yield* reconcileAppDataIdentity(target ?? (yield* resolveDesiredAppTargetReadOnly), {
    readOnly: true,
  });
  const { plan, provider } = yield* resolveStorageOwner({ ...desired, command: "storage:list" });
  const runtime = yield* observeRuntime(provider);
  const stores = yield* Effect.forEach(plannedStores(plan), (store) =>
    (runtime.kind === "running"
      ? provider
          .locateVolume({ app: planDataId(plan), store: store.store, scope: store.scope }, metadataLookup)
          .pipe(
            Effect.map(({ presence }) => presence ?? "unknown"),
            Effect.catch(() => Effect.succeed("unknown" as const)),
          )
      : Effect.succeed("unknown" as const)
    ).pipe(Effect.map((presence): Store => ({ ...store, presence }))),
  );
  const unused: StorageListResult["unused"] =
    runtime.kind === "running"
      ? yield* unusedAppVolumes(plan, provider).pipe(
          Effect.map((volumes) => ({
            observed: true as const,
            volumes: volumes.map(({ listed }) => listed),
          })),
          Effect.catch((error) => Effect.succeed({ observed: false as const, reason: error.message })),
        )
      : {
          observed: false,
          reason:
            runtime.kind === "idle"
              ? "The container runtime is idle."
              : (runtime.error?.message ?? "The container runtime is unavailable."),
        };
  return { app: plan.name, stores, unused } satisfies StorageListResult;
});
