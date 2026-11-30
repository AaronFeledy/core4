import type { StoragePruneCandidate } from "@lando/sdk/app";
import { FileSyncStopError, ProviderUnavailableError } from "@lando/sdk/errors";
import { AbsolutePath, type DataStorePlan, type VolumeIdentity } from "@lando/sdk/schema";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import { Effect } from "effect";
import {
  type ResolvedAppTarget,
  resolveDesiredAppTargetAtRootReadOnly,
} from "../landofile/app-resolution.ts";
import { observeRuntime, prepareTeardownOwners } from "../providers/runtime-observation.ts";
import { readJournal } from "./accelerated-start-journal.ts";
import { recordedStartCommand } from "./accelerated-start-record.ts";
import { appLockTarget } from "./app-mutation-lock.ts";
import { canonicalAppRoot } from "./app-root-identity.ts";
import { reconcileAppDataIdentity } from "./data-identity-reconcile.ts";
import { resolveStorageOwner, unusedAppVolumes } from "./storage-list.ts";

export type InventoryRow = Effect.Success<ReturnType<typeof unusedAppVolumes>>[number];
/** A deletable volume and the exact identity frozen for its approval. */
export type Candidate = { readonly store: DataStorePlan; readonly identity: StoragePruneCandidate };
/** `observe` never launches a runtime; `prepare` uses teardown preparation on the proven owner. */
type Readiness = "observe" | "prepare";

export const owningEngine = (provider: RuntimeProviderShape): string => {
  const fingerprint = provider.engineIdentity?.fingerprint;
  return fingerprint === undefined ? provider.id : `${provider.id}@${fingerprint}`;
};

export const frozenIdentity = (engine: string, identity: VolumeIdentity): StoragePruneCandidate => ({
  ownerRoot: identity.ownerRoot,
  engine,
  nativeName: identity.nativeName,
  coordinationKey: identity.coordinationKey,
  generation: identity.generation,
});

export const approvalKey = (candidate: StoragePruneCandidate): string =>
  JSON.stringify([
    candidate.ownerRoot,
    candidate.engine,
    candidate.nativeName,
    candidate.coordinationKey,
    candidate.generation,
  ]);

/**
 * Only a volume this Lando created, with an exact native binding, that nothing holds or only Lando
 * data helpers hold, can become a candidate. The locked recheck removes helpers it proves stale.
 */
export const candidateOf = (row: InventoryRow, engine: string): Candidate | undefined => {
  if (!("binding" in row)) return undefined;
  switch (row.listed.usage.kind) {
    case "unheld":
    case "helpers":
      break;
    case "held":
      return undefined;
    default:
      return row.listed.usage satisfies never;
  }
  const identity = row.binding.identity;
  const { scope, store } = row.listed;
  if (identity?.origin !== "created" || scope === undefined || scope === "global") return undefined;
  return { store: { name: store, scope, kind: "data" }, identity: frozenIdentity(engine, identity) };
};

const inventoryUnavailable = (providerId: string, readiness: Readiness) =>
  new ProviderUnavailableError({
    providerId,
    operation: "getStatus",
    message: "Lando can't read a complete volume inventory because the app's runtime is not running.",
    remediation:
      readiness === "prepare"
        ? "Start the app's runtime, for example with `lando start`, then retry storage:prune."
        : "Lando starts a stopped runtime for storage:prune only when it can ask you first. Start the app's runtime with `lando start` and review its volumes with `lando storage:list`, then rerun storage:prune where Lando can show a prompt, or pass `--yes`.",
  });

/**
 * Resolves the owning provider from applied placement, refusing unsafe evidence, and makes its
 * live inventory readable. Preparation applies only to an owner proven by an applied plan.
 */
export const observePruneTarget = Effect.fn("StoragePrune.observeTarget")(function* (
  desired: ResolvedAppTarget,
  readiness: Readiness,
) {
  const { app, plan } = yield* reconcileAppDataIdentity(desired, { readOnly: true });
  const { pending } = yield* readJournal(app);
  if (pending !== null && pending.phase !== "completed")
    return yield* new FileSyncStopError({
      engineId: pending.engineId,
      sessionRef: pending.appId,
      message: "An unfinished accelerated start prevents pruning this app's storage.",
      remediation: `Run \`${recordedStartCommand(pending)}\` to finish the start, then retry storage:prune.`,
    });
  const owned = yield* resolveStorageOwner({ app, plan, command: "storage:prune" });
  const { provider } = owned;
  if (readiness === "prepare" && owned.applied) yield* prepareTeardownOwners([provider], "storage:prune");
  else {
    const runtime = yield* observeRuntime(provider);
    switch (runtime.kind) {
      case "running":
        break;
      case "unavailable":
        return yield* runtime.error ?? inventoryUnavailable(provider.id, readiness);
      case "idle":
        return yield* inventoryUnavailable(provider.id, readiness);
      default:
        return runtime satisfies never;
    }
  }
  return { plan: owned.plan, provider, rows: yield* unusedAppVolumes(owned.plan, provider) };
});

/** Reloads the desired plan, read-only, at exactly the root the held app lock pinned. */
export const lockedTarget = (initial: ResolvedAppTarget) =>
  canonicalAppRoot(String(appLockTarget(initial.plan).root)).pipe(
    Effect.flatMap((root) => resolveDesiredAppTargetAtRootReadOnly(AbsolutePath.make(root))),
  );
