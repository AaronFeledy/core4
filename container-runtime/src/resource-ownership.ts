import { mapFailures } from "@lando/sdk/command-result";
import { canonicalJson } from "@lando/sdk/digest";
import { ProviderUnavailableError, StateStoreError } from "@lando/sdk/errors";
import type { PluginStateStore } from "@lando/sdk/plugins";
import {
  type AbsolutePath,
  type AppId,
  type AppPlan,
  type EngineIdentity,
  ProviderId,
  type ResourceOwnership,
  landoOwnedNetworkNames,
  planAppIdentity,
} from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { SCRATCH_ID_LABEL, scratchLabelsForPlan } from "./labels.ts";
import { isSharedNetwork } from "./native-ownership.ts";
import {
  type AdoptionBatch,
  ResourceOwnershipInventory as Inventory,
  type InventoryGroup,
  type OwnedResource,
  RESOURCE_OWNERSHIP_NAMESPACE,
  RESOURCE_OWNERSHIP_VERSION,
  type ResourceInventory,
  foreignGroups,
  groupIsEmpty,
  inventoryAdoptions,
  inventoryResources,
  legacyResourceDigest,
  migrateLegacyInventory,
  ownedGroups,
  ownershipFailure,
  resourcesForPlan,
  validate,
} from "./resource-ownership-inventory.ts";

export {
  type InventoryGroup,
  OwnedResource,
  RESOURCE_OWNERSHIP_VERSION,
  type ResourceInventory,
  ResourceOwnershipInventory,
  foreignGroups,
  groupBelongsToEngine,
  inventoryAdoptions,
  inventoryResources,
  ownedGroups,
  ownershipFailure,
} from "./resource-ownership-inventory.ts";

const keyFor = (resource: OwnedResource) => resource.identityDigest;
const inventoryKey = (root: AbsolutePath) => `${planAppIdentity({ root }).ownerKey}.json`;

/** The owned records a run may act on, flattened; an inventory with no owned member has none. */
export type OwnedInventory = {
  readonly resources: OwnedResource[];
  readonly adoptions: AdoptionBatch[];
};

/** A foreign group this run dropped: the engine that still holds the resources, by native name. */
export type ForeignRecordRelease = {
  readonly engine: EngineIdentity;
  readonly resources: string[];
};

export const makeResourceOwnershipStore = (
  providerId: string,
  state?: PluginStateStore,
  engine?: EngineIdentity,
) => {
  const open = (key: string) =>
    state === undefined
      ? Effect.fail(ownershipFailure(providerId))
      : state
          .open({
            namespace: RESOURCE_OWNERSHIP_NAMESPACE,
            key,
            schema: Inventory,
            version: RESOURCE_OWNERSHIP_VERSION,
            codec: "json",
            mode: 0o600,
            lock: "advisory",
            onCorrupt: "fail",
            onVersionMismatch: (raw, version): ResourceInventory => {
              if (version === 1 || version === 2 || version === 3) return migrateLegacyInventory(raw);
              throw new StateStoreError({
                reason: "version",
                operation: "resource-ownership",
                cause: version,
                remediation:
                  "Upgrade Lando or clear the resource-ownership state written by an incompatible build.",
              });
            },
          })
          .pipe(mapFailures((cause) => ownershipFailure(providerId, cause)));
  const loadRecord = Effect.fn("ResourceOwnership.loadRecord")(function* (key: string, root?: AbsolutePath) {
    const bucket = yield* open(key);
    const value = yield* bucket.get.pipe(mapFailures((cause) => ownershipFailure(providerId, cause)));
    return yield* Effect.try({
      try: () => {
        if (value === null) return undefined;
        if (inventoryKey(value.appRoot) !== key) throw ownershipFailure(providerId);
        return validate(value, root ?? value.appRoot, providerId);
      },
      catch: (cause) => ownershipFailure(providerId, cause),
    });
  });
  const load = (root: AbsolutePath) => loadRecord(inventoryKey(root), root);
  const ownedView = (owned: readonly InventoryGroup[]): OwnedInventory => ({
    resources: owned.flatMap((group) => group.resources),
    adoptions: owned.flatMap((group) => group.adoptions ?? []),
  });
  /**
   * Records the connected engine and the unattributed group hold: what this run may delete. A
   * provider with no persistent state has no records to inspect.
   */
  const loadOwned = (root: AbsolutePath) =>
    state === undefined
      ? Effect.succeed<OwnedInventory | undefined>(undefined)
      : load(root).pipe(
          Effect.map((inventory) =>
            inventory === undefined ? undefined : ownedView(ownedGroups(inventory, engine)),
          ),
        );
  /** Records another engine holds: never inspected, deleted, or retired by this run. */
  const loadForeign = (root: AbsolutePath) =>
    state === undefined
      ? Effect.succeed<readonly InventoryGroup[]>([])
      : load(root).pipe(
          Effect.map((inventory) => (inventory === undefined ? [] : foreignGroups(inventory, engine))),
        );
  const prepare = Effect.fn("ResourceOwnership.prepare")(function* (plan: AppPlan, previous?: AppPlan) {
    const owner = planAppIdentity(plan);
    const root = owner.appRoot;
    if (
      plan.root !== root ||
      owner.ownerKey !== planAppIdentity({ root }).ownerKey ||
      plan.provider !== providerId
    )
      return yield* Effect.fail(ownershipFailure(providerId));
    if (previous !== undefined && previous.root !== root) {
      const previousOwner = planAppIdentity(previous);
      if (
        previous.provider !== providerId ||
        previous.id !== plan.id ||
        previousOwner.appRoot !== previous.root ||
        previousOwner.ownerKey !== planAppIdentity({ root: previous.root }).ownerKey
      )
        return yield* Effect.fail(ownershipFailure(providerId));
      return yield* Effect.fail(
        new ProviderUnavailableError({
          providerId,
          operation: "resource-ownership",
          message: `App name ${plan.name} is still assigned to the project at ${previous.root}. Stopping that project does not release its name.`,
          remediation:
            "Change `name:` in this project's .lando.yml and run `lando start` again. To release the runtime name instead, run `lando destroy` from the other project, only if you intend to tear it down.",
          details: { root: previous.root, app: plan.id, name: plan.name, reason: "name-reserved" },
        }),
      );
    }
    const resources: OwnedResource[] = [];
    for (const attempt of previous === undefined ? [plan] : [previous, plan]) {
      const attemptOwner = planAppIdentity(attempt);
      if (
        attempt.root !== root ||
        attempt.provider !== providerId ||
        attemptOwner.appRoot !== root ||
        attemptOwner.ownerKey !== owner.ownerKey
      )
        return yield* Effect.fail(ownershipFailure(providerId));
      resources.push(...resourcesForPlan(attempt));
    }
    const bucket = yield* open(inventoryKey(root));
    yield* bucket
      .modify((current) => {
        if (current !== null) validate(current, root, providerId);
        const networkSlot = (item: OwnedResource) =>
          item.kind === "network"
            ? canonicalJson({
                appRoot: item.appRoot,
                ownerKey: item.ownerKey,
                providerId: item.providerId,
                appId: item.appId,
                nativeName: item.nativeName,
                role: item.role ?? null,
              })
            : undefined;
        const slotKey = (item: OwnedResource) => {
          const slot = networkSlot(item);
          return slot === undefined ? `resource:${keyFor(item)}` : `network:${slot}`;
        };
        const finalScratchId = scratchLabelsForPlan(plan)[SCRATCH_ID_LABEL];
        const finalNetworkNames = new Set(
          landoOwnedNetworkNames(plan).filter((name) => !isSharedNetwork(plan, name)),
        );
        const finalScratchSlots = new Set(
          finalScratchId === undefined
            ? []
            : resources
                .filter(
                  (item) =>
                    item.kind === "network" &&
                    item.scratchId === finalScratchId &&
                    finalNetworkNames.has(item.nativeName) &&
                    (item.role === "authored") ===
                      !!plan.networking?.authoredNetworks?.some(
                        (network) => !network.external && network.name === item.nativeName,
                      ),
                )
                .map((item) => networkSlot(item)),
        );
        const groups = current?.groups ?? [];
        const connectedIndex =
          engine === undefined
            ? -1
            : groups.findIndex((group) => group.engine?.fingerprint === engine.fingerprint);
        const unattributedIndex = groups.findIndex((group) => group.engine === undefined);
        // Without a connected identity the run writes the unattributed group and leaves every
        // attributed group untouched; with one it writes its own group and may take same-key
        // members out of the unattributed group only.
        const targetIndex = engine === undefined ? unattributedIndex : connectedIndex;
        const target = targetIndex < 0 ? undefined : groups[targetIndex];
        const donorIndex = engine === undefined ? -1 : unattributedIndex;
        const donor = donorIndex < 0 ? undefined : groups[donorIndex];
        const unionByKey = new Map<string, OwnedResource>();
        for (const item of [...(target?.resources ?? []), ...resources]) {
          const slot = networkSlot(item);
          const key = slot === undefined ? `resource:${keyFor(item)}` : `network:${slot}`;
          const existing = unionByKey.get(key);
          if (slot !== undefined && existing?.kind === "network" && item.kind === "network") {
            if (existing.scratchId !== undefined && item.scratchId === undefined) {
              // A prior scratch proof cannot be downgraded by an ordinary plan.
              // A previous ordinary attempt is allowed only when the final plan restores proof.
              if (!finalScratchSlots.has(slot)) throw ownershipFailure(providerId);
              continue;
            }
            if (
              existing.scratchId !== undefined &&
              item.scratchId !== undefined &&
              existing.scratchId !== item.scratchId
            )
              throw ownershipFailure(providerId);
          }
          unionByKey.set(key, item);
        }
        // Old unattributed rows still prove this data root, so they also suppress an unscoped duplicate.
        const pool = [...(target?.resources ?? []), ...(donor?.resources ?? []), ...resources];
        const scoped = new Set(
          pool
            .filter((item) => item.dataRoot === owner.dataRoot && item.dataRoot !== undefined)
            .map(legacyResourceDigest),
        );
        const union = [...unionByKey.values()].filter(
          (item) => item.dataRoot !== undefined || !scoped.has(item.identityDigest),
        );
        const attributedKeys = new Set(union.map(slotKey));
        const nextGroups = groups.map((group, index) => {
          if (index === targetIndex)
            return {
              ...(engine === undefined ? {} : { engine }),
              resources: union,
              ...(target?.adoptions === undefined ? {} : { adoptions: target.adoptions }),
            } satisfies InventoryGroup;
          if (index === donorIndex) {
            const resources = group.resources.filter((item) => !attributedKeys.has(slotKey(item)));
            return {
              resources,
              ...(group.adoptions === undefined ? {} : { adoptions: group.adoptions }),
            } satisfies InventoryGroup;
          }
          return group;
        });
        // Group identity survives removal, so a same-key member never migrates between engines.
        const defined = nextGroups.filter((group) => !groupIsEmpty(group));
        if (targetIndex < 0) {
          const created: InventoryGroup = {
            ...(engine === undefined ? {} : { engine }),
            resources: union,
          };
          if (!groupIsEmpty(created)) defined.push(created);
        }
        const all = defined.flatMap((group) => group.resources);
        return [
          undefined,
          {
            appRoot: root,
            ownerKey: owner.ownerKey,
            providerId: plan.provider,
            appIds: [...new Set(all.map((item) => item.appId))],
            groups: defined,
          } satisfies ResourceInventory,
        ];
      })
      .pipe(
        mapFailures((cause) => ownershipFailure(providerId, cause)),
        Effect.catchDefect((defect) =>
          Schema.is(ProviderUnavailableError)(defect) ? Effect.fail(defect) : Effect.die(defect),
        ),
      );
  });
  const retire = Effect.fn("ResourceOwnership.retire")(function* (
    root: AbsolutePath,
    resource: OwnedResource,
  ) {
    const bucket = yield* open(inventoryKey(root));
    yield* bucket
      .mutate((current) =>
        Effect.try({
          try: () => {
            // Another cleanup may already have retired the last member and removed the file.
            if (current === null) return { _tag: "Keep" as const, result: undefined };
            validate(current, root, providerId);
            const groups = current.groups
              .map((group) => ({
                ...group,
                resources: group.resources.filter((item) => keyFor(item) !== keyFor(resource)),
                // An empty batch still records that a data root's legacy adoption was checked.
                ...(group.adoptions === undefined
                  ? {}
                  : {
                      adoptions: group.adoptions.map((batch) => ({
                        ...batch,
                        receipts: batch.receipts.filter(
                          (receipt) =>
                            receipt.kind !== resource.kind ||
                            receipt.nativeName !== resource.nativeName ||
                            receipt.appId !== resource.appId,
                        ),
                      })),
                    }),
              }))
              .filter((group) => !groupIsEmpty(group));
            const resources = groups.flatMap((group) => group.resources);
            if (groups.length === 0) return { _tag: "Remove" as const, result: undefined };
            return {
              _tag: "Set" as const,
              value: {
                ...current,
                groups,
                appIds: [...new Set(resources.map((item) => item.appId))],
              },
              result: undefined,
            };
          },
          catch: (cause) => ownershipFailure(providerId, cause),
        }),
      )
      .pipe(mapFailures((cause) => ownershipFailure(providerId, cause)));
  });
  /**
   * Drops records an explicit decision waived. Only groups attributed to another engine change:
   * nothing is inspected, deleted, or retired, and the connected group is never touched.
   */
  const forgetForeign = Effect.fn("ResourceOwnership.forgetForeign")(function* (
    root: AbsolutePath,
    appIds: ReadonlyArray<AppId>,
  ) {
    if (engine === undefined) return [];
    const bucket = yield* open(inventoryKey(root));
    const released: ForeignRecordRelease[] = [];
    yield* bucket
      .mutate((current) =>
        Effect.try({
          try: () => {
            if (current === null) return { _tag: "Keep" as const, result: undefined };
            validate(current, root, providerId);
            const waived = new Set(appIds.map(String));
            const groups = current.groups
              .map((group) => {
                if (group.engine === undefined || group.engine.fingerprint === engine.fingerprint)
                  return group;
                const removed = group.resources.filter((item) => waived.has(String(item.appId)));
                if (removed.length > 0)
                  released.push({
                    engine: group.engine,
                    resources: [...new Set(removed.map((item) => item.nativeName))],
                  });
                return {
                  ...group,
                  resources: group.resources.filter((item) => !waived.has(String(item.appId))),
                  ...(group.adoptions === undefined
                    ? {}
                    : {
                        adoptions: group.adoptions.map((batch) => ({
                          ...batch,
                          receipts: batch.receipts.filter((receipt) => !waived.has(String(receipt.appId))),
                        })),
                      }),
                };
              })
              .filter((group) => !groupIsEmpty(group));
            if (groups.length === 0) return { _tag: "Remove" as const, result: undefined };
            return {
              _tag: "Set" as const,
              value: {
                ...current,
                groups,
                appIds: [...new Set(groups.flatMap((group) => group.resources).map((item) => item.appId))],
              },
              result: undefined,
            };
          },
          catch: (cause) => ownershipFailure(providerId, cause),
        }),
      )
      .pipe(mapFailures((cause) => ownershipFailure(providerId, cause)));
    return released;
  });
  /**
   * Drops every record the store's own engine holds. Used only by an explicit decision to forget an
   * engine, never by cleanup: no resource is inspected, deleted, or claimed removed.
   */
  const forgetEngine = Effect.fn("ResourceOwnership.forgetEngine")(function* (root: AbsolutePath) {
    if (engine === undefined) return [];
    const bucket = yield* open(inventoryKey(root));
    const released: string[] = [];
    yield* bucket
      .mutate((current) =>
        Effect.try({
          try: () => {
            if (current === null) return { _tag: "Keep" as const, result: undefined };
            validate(current, root, providerId);
            const groups = current.groups.filter((group) => {
              if (group.engine?.fingerprint !== engine.fingerprint) return true;
              released.push(...group.resources.map((item) => item.nativeName));
              return false;
            });
            if (groups.length === 0) return { _tag: "Remove" as const, result: undefined };
            return {
              _tag: "Set" as const,
              value: {
                ...current,
                groups,
                appIds: [...new Set(groups.flatMap((group) => group.resources).map((item) => item.appId))],
              },
              result: undefined,
            };
          },
          catch: (cause) => ownershipFailure(providerId, cause),
        }),
      )
      .pipe(mapFailures((cause) => ownershipFailure(providerId, cause)));
    return [...new Set(released)];
  });
  const recordAdoption = Effect.fn("ResourceOwnership.recordAdoption")(function* (
    root: AbsolutePath,
    batch: AdoptionBatch,
    verifiedVolumes: readonly OwnedResource[],
  ) {
    const bucket = yield* open(inventoryKey(root));
    yield* bucket
      .modify((current) => {
        const existing = current === null ? undefined : validate(current, root, providerId);
        const owned = existing === undefined ? [] : ownedGroups(existing, engine);
        if (
          existing !== undefined &&
          owned.some((group) =>
            group.adoptions?.some(
              (entry) => entry.dataRoot === batch.dataRoot && entry.previousAppId === batch.previousAppId,
            ),
          )
        )
          return [undefined, existing];
        const groups = existing?.groups ?? [];
        const targetIndex =
          engine === undefined
            ? groups.findIndex((group) => group.engine === undefined)
            : groups.findIndex((group) => group.engine?.fingerprint === engine.fingerprint);
        const target = targetIndex < 0 ? undefined : groups[targetIndex];
        const resources = [
          ...new Map(
            [...(target?.resources ?? []), ...verifiedVolumes].map((item) => [keyFor(item), item]),
          ).values(),
        ];
        const next: InventoryGroup = {
          ...(engine === undefined ? {} : { engine }),
          resources,
          adoptions: [...(target?.adoptions ?? []), batch],
        };
        const nextGroups =
          targetIndex < 0
            ? [...groups, next]
            : groups.map((group, index) => (index === targetIndex ? next : group));
        return [
          undefined,
          validate(
            {
              appRoot: root,
              ownerKey: planAppIdentity({ root }).ownerKey,
              providerId: ProviderId.make(providerId),
              appIds: [...new Set(nextGroups.flatMap((group) => group.resources).map((item) => item.appId))],
              groups: nextGroups,
            },
            root,
            providerId,
          ),
        ];
      })
      .pipe(mapFailures((cause) => ownershipFailure(providerId, cause)));
  });
  return {
    /** The engine this store was opened for; absent when the provider has no identity. */
    identity: engine,
    load,
    loadRecord,
    loadOwned,
    loadForeign,
    forgetForeign,
    forgetEngine,
    prepare,
    retire,
    recordAdoption,
    summary: (root: AbsolutePath) => load(root).pipe(Effect.map(resourceOwnershipSummary)),
  };
};

/** The public summary of one inventory; an inventory with no members has none. */
export const resourceOwnershipSummary = (
  inventory: ResourceInventory | undefined,
): ResourceOwnership | undefined => {
  const resources = inventory === undefined ? [] : inventoryResources(inventory);
  const adoptions = inventory === undefined ? [] : inventoryAdoptions(inventory);
  return inventory === undefined ||
    (resources.length === 0 && !adoptions.some((batch) => batch.receipts.length > 0))
    ? undefined
    : {
        appRoot: inventory.appRoot,
        ownerKey: inventory.ownerKey,
        providerId: inventory.providerId,
        appIds: [
          ...new Set([
            ...inventory.appIds,
            ...adoptions.flatMap((batch) => batch.receipts.map((receipt) => receipt.appId)),
          ]),
        ],
        members: [
          ...resources.map((resource) => ({
            kind: resource.kind,
            nativeName: resource.nativeName,
            appId: resource.appId,
            ...(resource.kind === "container" ? { service: resource.service } : {}),
          })),
          ...adoptions.flatMap((batch) =>
            batch.receipts.map((receipt) => ({
              kind: receipt.kind,
              nativeName: receipt.nativeName,
              appId: receipt.appId,
              dataRoot: receipt.dataRoot,
              ...(receipt.kind === "volume"
                ? receipt.volumeInstance === undefined
                  ? {}
                  : { volumeInstance: receipt.volumeInstance }
                : { nativeId: receipt.nativeId }),
            })),
          ),
        ],
      };
};
