import { mapFailures } from "@lando/sdk/command-result";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import type {
  PluginStateStore,
  ProviderPurgeClaim,
  ProviderPurgeForgottenEngine,
  ProviderPurgePreflight,
  ProviderPurgeResult,
} from "@lando/sdk/plugins";
import { AbsolutePath, AppId, type AppliedStateInventory, type EngineIdentity } from "@lando/sdk/schema";
import { Effect } from "effect";
import type { AppliedPlanStoreError } from "./applied-state.ts";
import { type DataRootPurgeOptions, preflightDataRootPurge } from "./data-root-purge.ts";
import type { EngineApiClient, ProviderErrorContext } from "./engine-api.ts";
import { engineEndpointDisplay, matchesEnginePlacement } from "./engine-identity.ts";
import { makeResourceOwnershipStore } from "./resource-ownership.ts";
import { listResourceOwnershipRecords, openPurgeState } from "./resource-ownership-records.ts";

/** The provider's own applied-state record operations, injected so purge never guesses their layout. */
export type AppliedPlanRecords = {
  readonly list: (
    state: PluginStateStore,
    root: string,
  ) => Effect.Effect<AppliedStateInventory, AppliedPlanStoreError>;
  readonly remove: (state: PluginStateStore, appId: AppId) => Effect.Effect<void, AppliedPlanStoreError>;
};

/** One record purge found, with the internals it needs to forget it. */
type RecordedClaim = Omit<ProviderPurgeClaim, "engine"> & {
  readonly identity: EngineIdentity;
  readonly appIds: readonly string[];
  readonly planIds: readonly string[];
};

export const purgeClaimId = (identity: EngineIdentity): string => identity.fingerprint.slice(0, 12);

/** Claims carry their engine, so an id never names two engines even after a truncation collision. */
const withUniqueIds = (claims: ReadonlyArray<Omit<RecordedClaim, "id">>): RecordedClaim[] => {
  const byFingerprint = new Map<string, Omit<RecordedClaim, "id">[]>();
  for (const claim of claims) {
    const entries = byFingerprint.get(claim.identity.fingerprint) ?? [];
    entries.push(claim);
    byFingerprint.set(claim.identity.fingerprint, entries);
  }
  const ids = new Map<string, string>();
  for (const fingerprint of byFingerprint.keys()) {
    let length = 12;
    while (
      length < fingerprint.length &&
      [...byFingerprint.keys()].some(
        (other) => other !== fingerprint && other.slice(0, length) === fingerprint.slice(0, length),
      )
    )
      length += 4;
    ids.set(fingerprint, fingerprint.slice(0, length));
  }
  return claims.map((claim) => ({
    ...claim,
    id: ids.get(claim.identity.fingerprint) ?? purgeClaimId(claim.identity),
  }));
};

const publicClaim = (claim: RecordedClaim): ProviderPurgeClaim => ({
  id: claim.id,
  engine: claim.identity.fingerprint,
  endpoint: claim.endpoint,
  kind: claim.kind,
  appRoots: claim.appRoots,
  resources: claim.resources,
});

const claimList = (claims: ReadonlyArray<RecordedClaim>): string =>
  claims
    .map(
      (claim) =>
        `${claim.id} (${claim.endpoint}, ${claim.kind}${claim.appRoots.length === 0 ? "" : ` for ${claim.appRoots.join(", ")}`})`,
    )
    .join("; ");

export const forgetCommand = (providerId: string, claims: ReadonlyArray<RecordedClaim>): string => {
  const ids = [...new Set(claims.map((claim) => claim.id))];
  return `lando uninstall --purge --forget-engine ${ids.join(" --forget-engine ")}`;
};

const guardPurgePlacement = Effect.fn("DataRootPurge.guardPlacement")(function* (
  providerId: string,
  input: Omit<DataRootPurgeOptions, "endpoint"> & { readonly forgetEngines?: readonly string[] },
  inventory: AppliedPlanRecords,
  found: ProviderPurgePreflight,
  current?: Effect.Effect<EngineIdentity | undefined>,
) {
  const { state, pluginRoot } = yield* openPurgeState(providerId, input);
  const failure = (message: string, remediation: string) =>
    new ProviderUnavailableError({ providerId, operation: "uninstall.purge", message, remediation });
  const { plans, unreadable } = yield* inventory
    .list(state, pluginRoot)
    .pipe(mapFailures((cause) => failure(cause.message, cause.remediation)));
  const observation = unreadable.length
    ? { ...found, unreadableAppliedState: unreadable.map(({ path }) => path) }
    : found;
  const selected = current === undefined ? undefined : yield* current;
  const waived = new Set(input.forgetEngines ?? []);

  const recorded = Effect.gen(function* () {
    const claims: Omit<RecordedClaim, "id">[] = [];
    for (const plan of plans) {
      if (plan.engineIdentity === undefined) continue;
      claims.push({
        identity: plan.engineIdentity,
        endpoint: engineEndpointDisplay(plan.engineIdentity.endpoint),
        kind: "applied-plan",
        appRoots: plan.identity?.appRoot === undefined ? [plan.root] : [plan.identity.appRoot],
        resources: Object.keys(plan.services).length + plan.stores.length,
        appIds: [String(plan.id)],
        planIds: [String(plan.id)],
      });
    }
    for (const summary of yield* listResourceOwnershipRecords(providerId, pluginRoot, state)) {
      const inventory = yield* makeResourceOwnershipStore(providerId, state).load(summary.appRoot);
      for (const group of inventory?.groups ?? []) {
        if (group.engine === undefined) continue;
        claims.push({
          identity: group.engine,
          endpoint: engineEndpointDisplay(group.engine.endpoint),
          kind: "inventory",
          appRoots: [summary.appRoot],
          resources: group.resources.length,
          appIds: [...new Set(group.resources.map((resource) => String(resource.appId)))],
          planIds: [],
        });
      }
    }
    return withUniqueIds(claims);
  });

  const claims = yield* recorded;
  // Applied plans follow #2843's placement rule; inventory groups match by fingerprint alone, because
  // two engines can take turns behind one socket path.
  const verified = (claim: RecordedClaim): boolean =>
    selected !== undefined &&
    (claim.kind === "applied-plan"
      ? matchesEnginePlacement(claim.identity, selected)
      : claim.identity.fingerprint === selected.fingerprint);
  const unverified = claims.filter((claim) => !verified(claim));

  const forget = Effect.fn("DataRootPurge.forgetEngines")(function* (targets: ReadonlyArray<RecordedClaim>) {
    const forgotten = new Map<string, ProviderPurgeForgottenEngine>();
    for (const claim of targets) {
      const store = makeResourceOwnershipStore(providerId, state, claim.identity);
      const resources =
        claim.kind === "inventory"
          ? yield* store.forgetEngine(AbsolutePath.make(claim.appRoots[0] ?? ""))
          : yield* Effect.forEach(claim.planIds, (id) =>
              inventory.remove(state, AppId.make(id)).pipe(
                Effect.as([] as string[]),
                mapFailures((cause) => failure(cause.message, cause.remediation)),
              ),
            ).pipe(Effect.map((removed) => removed.flat()));
      const key = claim.identity.fingerprint;
      const existing = forgotten.get(key);
      forgotten.set(key, {
        engine: key,
        endpoint: claim.endpoint,
        appRoots: [...new Set([...(existing?.appRoots ?? []), ...claim.appRoots])],
        resources: [...new Set([...(existing?.resources ?? []), ...resources])],
      });
    }
    return [...forgotten.values()];
  });

  const blockedReason = (targets: ReadonlyArray<RecordedClaim>) =>
    `Purge cannot verify ${claims.length === 0 ? "the" : ""} recorded ${providerId} engines: ${claimList(targets)}.`;
  const blockedRemediation = (targets: ReadonlyArray<RecordedClaim>) =>
    `Reconnect to ${[...new Set(targets.map((claim) => claim.endpoint))].join(", ")} and retry. If an engine is gone for good, run \`${forgetCommand(providerId, targets)}\` to forget its records; Lando then removes nothing from that engine.`;

  /**
   * Prove again at execution: the connection may have moved since the plan was built, and an id the
   * preflight accepted must still name an engine this run cannot verify.
   */
  const recordSweep = Effect.fn("DataRootPurge.sweepRecorded")(function* (
    sweep: () => Effect.Effect<ProviderPurgeResult, ProviderUnavailableError>,
  ) {
    const proven = yield* recorded;
    const now = current === undefined ? undefined : yield* current;
    const still = proven.filter((claim) => !verifiedAgainst(claim, now));
    const blocked = still.filter((claim) => !waived.has(claim.id));
    if (blocked.length > 0)
      return {
        endpoint: found.endpoint,
        removed: [],
        retained: [`${blockedReason(blocked)} ${blockedRemediation(blocked)}`],
        failed: [],
        outsideScope: 0,
      } satisfies ProviderPurgeResult;
    const forgotten = yield* forget(still);
    const result = yield* sweep();
    return {
      ...result,
      ...(forgotten.length === 0 ? {} : { forgotten }),
    } satisfies ProviderPurgeResult;
  });
  const verifiedAgainst = (claim: RecordedClaim, current: EngineIdentity | undefined): boolean =>
    current !== undefined &&
    (claim.kind === "applied-plan"
      ? matchesEnginePlacement(claim.identity, current)
      : claim.identity.fingerprint === current.fingerprint);

  if (observation.kind === "skipped") {
    if (claims.length === 0) {
      if ((yield* listResourceOwnershipRecords(providerId, pluginRoot, state)).length === 0)
        return observation;
      return yield* failure(
        `Purge skipped ${found.endpoint}, but ${providerId} still has recorded resources this build cannot attribute to an engine.`,
        `Reconnect the ${providerId} engine that holds those resources and retry \`lando uninstall --purge --dry-run\`. If that engine is gone for good, the records cannot be waived automatically: repair or remove them under the ${providerId} provider state in Lando's data root.`,
      );
    }
    return {
      ...observation,
      ...(unverified.length === 0 ? {} : { unverifiedClaims: unverified.map(publicClaim) }),
      sweep: () =>
        recordSweep(() =>
          Effect.succeed({
            endpoint: found.endpoint,
            removed: [],
            retained: [],
            failed: [],
            outsideScope: 0,
          }),
        ),
    };
  }
  return {
    ...observation,
    ...(unverified.length === 0 ? {} : { unverifiedClaims: unverified.map(publicClaim) }),
    sweep: () => recordSweep(observation.sweep),
  };
});

export const preflightRecordedPurge = Effect.fn("DataRootPurge.preflightRecorded")(function* (
  ctx: ProviderErrorContext,
  input: Omit<DataRootPurgeOptions, "endpoint">,
  inventory: AppliedPlanRecords,
  connection:
    | Extract<ProviderPurgePreflight, { kind: "skipped" }>
    | {
        readonly api: EngineApiClient;
        readonly endpoint: string;
        readonly identify: (info: unknown, endpoint: string) => EngineIdentity | undefined;
      },
) {
  if ("kind" in connection) return yield* guardPurgePlacement(ctx.providerId, input, inventory, connection);
  const { api, endpoint, identify } = connection;
  const found = yield* preflightDataRootPurge(api, ctx, { ...input, endpoint });
  const identity = api.info.pipe(
    Effect.timeout("2 seconds"),
    Effect.map((info) => identify(info, endpoint)),
    Effect.catch(() => Effect.succeed(undefined)),
  );
  return yield* guardPurgePlacement(ctx.providerId, input, inventory, found, identity);
});

export type { RecordedClaim };
export const recordedClaims = (claims: ReadonlyArray<RecordedClaim>): ReadonlyArray<ProviderPurgeClaim> =>
  claims.map(publicClaim);
