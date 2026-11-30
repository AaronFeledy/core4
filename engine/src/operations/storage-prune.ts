import { AGENT_SESSION_LABEL } from "@lando/container-runtime/labels";
import type { PruneStorageOptions, StoragePruneResult } from "@lando/sdk/app";
import { annotateFailureContext, primaryFailureReason } from "@lando/sdk/command-result";
import { VolumeOperationError } from "@lando/sdk/errors";
import { MessageInfoEvent } from "@lando/sdk/events";
import { type AppPlan, planDataId } from "@lando/sdk/schema";
import { EventService, type ProviderError, type RuntimeProviderShape, StateStore } from "@lando/sdk/services";
import { DateTime, Effect, Exit, Ref } from "effect";
import { type ResolvedAppTarget, resolveDesiredAppTargetReadOnly } from "../landofile/app-resolution.ts";
import { withHeldVolumesRemoved, withPlanVolumeCoordination } from "../lifecycle/volume-coordination.ts";
import { interruptOnAbort } from "../subsystems/healthcheck/attempt.ts";
import { appLockTarget, withAppMutationLock } from "./app-mutation-lock.ts";
import { heldByOf } from "./storage-list.ts";
import {
  type Candidate,
  type InventoryRow,
  approvalKey,
  candidateOf,
  frozenIdentity,
  lockedTarget,
  observePruneTarget,
  owningEngine,
} from "./storage-prune-target.ts";
import { proveOwnedVolume } from "./storage-reset.ts";

type Removed = StoragePruneResult["removed"][number];
type Skipped = StoragePruneResult["skipped"][number];
type Outcome =
  | { readonly kind: "removed"; readonly volume: Removed }
  | { readonly kind: "skipped"; readonly skip: Skipped };
/** Invocation-local deletion progress, reported only in the failure context. */
type DeletionProgress = { readonly deleted: readonly string[]; readonly pending?: string };

/**
 * Lists unused volumes and freezes each deletable one. An interactive preview may prepare the
 * owning runtime; it does so under the app lock and releases the lock before returning.
 */
export const previewStoragePrune = Effect.fn("StoragePrune.preview")(function* (
  target?: ResolvedAppTarget,
  options?: { readonly prepare?: true },
) {
  const initial = target ?? (yield* resolveDesiredAppTargetReadOnly);
  const { plan, provider, rows } =
    options?.prepare === true
      ? yield* withAppMutationLock(
          appLockTarget(initial.plan),
          lockedTarget(initial).pipe(Effect.flatMap((current) => observePruneTarget(current, "prepare"))),
        )
      : yield* observePruneTarget(initial, "observe");
  const engine = owningEngine(provider);
  const volumes = rows.map((row) => ({ listed: row.listed, candidate: candidateOf(row, engine)?.identity }));
  return { app: plan.name, target: initial, volumes };
});

/** Decides, under the held locks, whether a candidate must be kept; `undefined` lets it go. */
const recheckCandidate = Effect.fnUntraced(function* (input: {
  readonly plan: AppPlan;
  readonly provider: RuntimeProviderShape;
  readonly candidate: Candidate;
}): Effect.fn.Return<Outcome | undefined, ProviderError> {
  const { plan, provider, candidate } = input;
  const reported = { store: candidate.store.name, scope: candidate.store.scope };
  const proof = yield* proveOwnedVolume({ plan, store: candidate.store, provider });
  switch (proof.kind) {
    case "absent":
      return { kind: "skipped", skip: { ...reported, reason: "gone" } };
    case "unproven":
      return { kind: "skipped", skip: { ...reported, reason: "unproven", detail: proof.detail } };
    case "present":
      break;
    default:
      return proof satisfies never;
  }
  const current = approvalKey(frozenIdentity(owningEngine(provider), proof.identity));
  if (current !== approvalKey(candidate.identity) || Object.hasOwn(proof.labels, AGENT_SESSION_LABEL))
    return { kind: "skipped", skip: { ...reported, reason: "not-approved" } };
  const ref = { app: planDataId(plan), store: candidate.store.name, scope: candidate.store.scope };
  const holders = yield* provider.volumeHolders(ref, { reclaimStaleHelpers: true });
  const [first, ...rest] = holders.map(({ name }) => name);
  if (first === undefined) return undefined;
  return {
    kind: "skipped",
    skip: holders.every(({ helper }) => helper === true)
      ? { ...reported, reason: "helpers", holders: [first, ...rest] }
      : {
          ...reported,
          reason: "held",
          holders: [first, ...rest],
          heldBy: yield* heldByOf(plan, provider, holders),
        },
  };
});

const removeCandidate = Effect.fnUntraced(function* (input: {
  readonly plan: AppPlan;
  readonly provider: RuntimeProviderShape;
  readonly candidate: Candidate;
  readonly progress: Ref.Ref<DeletionProgress>;
}) {
  const { plan, provider, candidate, progress } = input;
  const { name, scope } = candidate.store;
  const events = yield* EventService;
  const kept = yield* recheckCandidate(input);
  if (kept !== undefined) return kept;
  const deleted = yield* Ref.make(false);
  // The app and volume locks protect this recheck from every operation that honors them. No
  // engine offers a generation-conditional delete, so a native Docker or Podman client that
  // replaces the volume between the last check and the engine's delete can still lose it.
  return yield* withHeldVolumesRemoved({
    provider,
    volumes: [
      { ref: { app: planDataId(plan), store: name, scope }, generation: candidate.identity.generation },
    ],
    // Announced only for a volume that passed the recheck. Narration may block on observers, so the
    // shared delete proves the generation again after it; a holder that appears meanwhile makes the
    // engine refuse the delete, which is reported as a held skip below.
    beforeRemove: () =>
      events
        .publish(
          MessageInfoEvent.make({ body: `Deleting unused volume ${name}.`, timestamp: DateTime.nowUnsafe() }),
        )
        .pipe(Effect.catchTag("EventError", () => Effect.void)),
    onAttempt: () => Ref.update(progress, ({ deleted }) => ({ deleted, pending: name })),
    onInUse: () => Ref.update(progress, ({ deleted }) => ({ deleted })),
    // The shared delete retires this generation's initialization receipt. The provider's ownership
    // inventory keeps the volume's member until a volume-removing destroy observes it absent and
    // retires it.
    recordRemoval: () =>
      Ref.set(deleted, true).pipe(
        Effect.andThen(Ref.update(progress, (current) => ({ deleted: [...current.deleted, name] }))),
      ),
    // A volume found absent at the shared delete's own recheck is rebound, not deleted.
    body: Ref.get(deleted).pipe(
      Effect.map(
        (removed): Outcome =>
          removed
            ? { kind: "removed", volume: { store: name, scope } }
            : { kind: "skipped", skip: { store: name, scope, reason: "gone" } },
      ),
    ),
  }).pipe(
    Effect.catchCause((cause) => {
      const primary = primaryFailureReason(cause);
      const refusal = primary?._tag === "Fail" ? primary.error : undefined;
      // The engine refused a delete because something uses the volume; it may not name the holder.
      return refusal instanceof VolumeOperationError && refusal.inUseBy !== undefined
        ? Effect.succeed<Outcome>({
            kind: "skipped",
            skip: { store: name, scope, reason: "held", holders: refusal.inUseBy },
          })
        : Effect.failCause(cause);
    }),
  );
});

/** Why an inventory row is kept without a deletion attempt under the lock. */
const keptRow = (row: InventoryRow, candidate: Candidate | undefined): Skipped => {
  const { store, scope, usage } = row.listed;
  const reported = scope === undefined ? { store } : { store, scope };
  switch (usage.kind) {
    case "unproven":
      return { ...reported, reason: "unproven", detail: "its exact native volume binding was not proven" };
    case "held":
      return { ...reported, reason: "held", holders: usage.holders, heldBy: usage.heldBy };
    case "helpers":
    case "unheld":
      return candidate === undefined
        ? { ...reported, reason: "unproven", detail: "it is not a volume this Lando created" }
        : { ...reported, reason: "not-approved" };
    default:
      return usage satisfies never;
  }
};

const executePrune = Effect.fnUntraced(function* (input: {
  readonly initial: ResolvedAppTarget;
  readonly approved: PruneStorageOptions["approved"];
  readonly progress: Ref.Ref<DeletionProgress>;
}) {
  const { plan, provider, rows } = yield* observePruneTarget(yield* lockedTarget(input.initial), "prepare");
  const engine = owningEngine(provider);
  const approvals = input.approved === undefined ? undefined : new Set(input.approved.map(approvalKey));
  const skipped: Skipped[] = [];
  const candidates: Candidate[] = [];
  for (const row of rows) {
    const candidate = candidateOf(row, engine);
    if (
      candidate !== undefined &&
      (approvals === undefined || approvals.has(approvalKey(candidate.identity)))
    )
      candidates.push(candidate);
    else skipped.push(keptRow(row, candidate));
  }
  const removed: Removed[] = [];
  if (candidates.length > 0) {
    // Delete in the canonical physical order the volume locks use, independent of listing order.
    candidates.sort(({ identity: left }, { identity: right }) =>
      left.coordinationKey < right.coordinationKey
        ? -1
        : left.coordinationKey > right.coordinationKey
          ? 1
          : 0,
    );
    const stores = candidates.map(({ store }) => store);
    const outcomes = yield* withPlanVolumeCoordination({
      plan: { ...plan, services: {}, stores },
      provider,
      stateStore: yield* StateStore,
      ownershipTolerantStores: new Set(stores.map(({ name }) => name)),
      body: () =>
        Effect.forEach(candidates, (candidate) =>
          removeCandidate({ plan, provider, candidate, progress: input.progress }),
        ),
    });
    for (const outcome of outcomes) {
      switch (outcome.kind) {
        case "removed":
          removed.push(outcome.volume);
          break;
        case "skipped":
          skipped.push(outcome.skip);
          break;
        default:
          return outcome satisfies never;
      }
    }
  }
  return { app: plan.name, removed, skipped } satisfies StoragePruneResult;
});

/**
 * Deletes unused volumes under the app mutation lock after reloading the desired plan at the
 * pinned root. With `approved`, only those frozen identities may be deleted; without it, the
 * candidates found under the lock are frozen and deleted without a prompt.
 */
export const pruneAppStorage = Effect.fn("StoragePrune.run")(function* (
  options?: PruneStorageOptions,
  target?: ResolvedAppTarget,
) {
  const initial = target ?? (yield* resolveDesiredAppTargetReadOnly);
  const progress = yield* Ref.make<DeletionProgress>({ deleted: [] });
  const run = withAppMutationLock(
    appLockTarget(initial.plan),
    executePrune({ initial, approved: options?.approved, progress }),
  );
  // A pending interrupt must not replace the annotated cause.
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(restore(interruptOnAbort(run, options?.signal)));
      if (Exit.isSuccess(exit)) return exit.value;
      const { deleted, pending } = yield* Ref.get(progress);
      if (deleted.length === 0 && pending === undefined) return yield* Effect.failCause(exit.cause);
      return yield* Effect.failCause(
        annotateFailureContext(exit.cause, {
          storagePruned: [...deleted],
          storagePruneUnconfirmed: pending === undefined ? [] : [pending],
        }),
      );
    }),
  );
});

export type StoragePruneError = Effect.Error<ReturnType<typeof pruneAppStorage>>;
