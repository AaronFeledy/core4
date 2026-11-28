import { engineIdentityId, foreignEngineDiagnosis } from "@lando/container-runtime/engine-identity";
import { orDieWithRole } from "@lando/sdk/command-result";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  type AbsolutePath,
  type AppId,
  type EngineIdentity,
  type OwnedResourcesCleanupResult,
  type ProviderId,
  type ResourceOwnership,
  type VolumeRemovalCounts,
  addVolumeRemovalCounts,
  noVolumesRemoved,
  volumesRemovedAny,
} from "@lando/sdk/schema";
import {
  EventService,
  type OwnedResourcesCleanupOptions,
  RuntimeProviderRegistry,
} from "@lando/sdk/services";
import { Effect, Option } from "effect";
import { publishCommandWarnings, recordCommandWarning } from "../landofile/command-warnings.ts";
import { runAllAndMergeFailures } from "../lifecycle/failure-compensation.ts";
import { EngineRecords, type ForgottenEngineRecords } from "../providers/engine-records.ts";

/**
 * An explicit teardown decision. Without one, records another engine holds stop the cleanup:
 * this run cannot check that engine, so it cannot treat its silence as absence.
 */
export interface OwnedCleanupDecision {
  readonly forgetForeign: true;
}

/** The resources another engine holds for the app ids this cleanup was asked about. */
const foreignHoldings = Effect.fnUntraced(function* (input: {
  readonly providerId: ProviderId;
  readonly root: AbsolutePath;
  readonly appIds: ReadonlyArray<AppId>;
  readonly current: EngineIdentity | undefined;
}) {
  const records = yield* Effect.serviceOption(EngineRecords);
  // Without a connected identity nothing can be proven foreign, so every guard fails open.
  if (input.current === undefined || Option.isNone(records)) return undefined;
  const groups = yield* records.value.groups(input.providerId, input.root);
  if (groups === undefined) return undefined;
  const selected = new Set(input.appIds.map(String));
  const mine = (resource: { readonly appId: AppId }) => selected.has(String(resource.appId));
  const owned = groups
    .filter((group) => group.engine === undefined || group.engine.fingerprint === input.current?.fingerprint)
    .flatMap((group) => group.resources)
    .filter(mine);
  const foreign = groups
    .filter((group) => group.engine !== undefined && group.engine.fingerprint !== input.current?.fingerprint)
    .map((group) => ({ engine: group.engine, resources: group.resources.filter(mine) }))
    .filter((group) => group.resources.length > 0);
  if (owned.length > 0 || foreign.length === 0) return undefined;
  return foreign;
});

const forgottenWarning = (input: {
  readonly providerId: ProviderId;
  readonly root: AbsolutePath;
  readonly entry: ForgottenEngineRecords;
}) => ({
  code: "LANDO_ENGINE_RECORDS_FORGOTTEN",
  message: `Forgot Lando's records for ${input.root} on ${input.providerId} engine ${engineIdentityId(input.entry.engine)} at ${input.entry.engine.endpoint}.`,
  remediation:
    input.entry.resources.length === 0
      ? "Lando removed nothing from that engine."
      : `Lando removed nothing from that engine. These resources may remain there: ${input.entry.resources.join(", ")}.`,
  context: {
    providerId: String(input.providerId),
    root: String(input.root),
    engine: input.entry.engine.fingerprint,
    endpoint: input.entry.engine.endpoint,
    resources: input.entry.resources.join(","),
  },
});

export const prepareOwnedResourceCleanup = Effect.fnUntraced(function* (
  root: AbsolutePath,
  options: OwnedResourcesCleanupOptions,
) {
  const registry = yield* RuntimeProviderRegistry;
  const evidence = yield* registry.resolveTeardownEvidence(root);
  const ownership = evidence.kind !== "absent" ? (evidence.ownership ?? []) : [];
  return yield* prepareOwnedResourceCleanupFrom(ownership, root, options);
});

export const prepareOwnedResourceCleanupFrom = Effect.fnUntraced(function* (
  ownership: ReadonlyArray<ResourceOwnership>,
  root: AbsolutePath,
  options: OwnedResourcesCleanupOptions,
  decision?: OwnedCleanupDecision,
) {
  const registry = yield* RuntimeProviderRegistry;
  const records = yield* Effect.serviceOption(EngineRecords);
  const providers = yield* Effect.forEach(ownership, (hints) =>
    Effect.gen(function* () {
      const provider = yield* registry.select(hints.providerId);
      const foreign = yield* foreignHoldings({
        providerId: hints.providerId,
        root,
        appIds: hints.appIds,
        current: provider.engineIdentity,
      });
      if (foreign !== undefined) {
        const [first] = foreign;
        const recorded = first?.engine ?? { fingerprint: "unknown", endpoint: "unknown" };
        const diagnosis = foreignEngineDiagnosis({
          providerId: String(hints.providerId),
          recorded,
          current: provider.engineIdentity,
          forget: `Run \`lando destroy --provider=${hints.providerId} --yes\` to forget Lando's records without removing anything from that engine.`,
        });
        if (decision?.forgetForeign !== true)
          return yield* Effect.fail(
            new ProviderUnavailableError({
              providerId: hints.providerId,
              operation: "resource-ownership",
              message: diagnosis.message,
              remediation: diagnosis.remediation,
              details: {
                reason: "foreign-engine",
                root: String(root),
                endpoint: recorded.endpoint,
                engine: recorded.fingerprint,
                ...(provider.engineIdentity === undefined
                  ? {}
                  : {
                      currentEndpoint: provider.engineIdentity.endpoint,
                      currentEngine: provider.engineIdentity.fingerprint,
                    }),
              },
            }),
          );
        if (Option.isNone(records)) return undefined;
        const forgotten = yield* records.value.forget({
          providerId: hints.providerId,
          root,
          appIds: hints.appIds,
        });
        if (forgotten.length > 0) {
          const warnings = forgotten.map((entry) =>
            forgottenWarning({ providerId: hints.providerId, root, entry }),
          );
          // A setup or sweep caller may have no event stream; the warning is still recorded.
          const events = yield* Effect.serviceOption(EventService);
          yield* Option.isSome(events)
            ? publishCommandWarnings(warnings).pipe(
                Effect.provideService(EventService, events.value),
                orDieWithRole("cleanup"),
              )
            : Effect.forEach(warnings, recordCommandWarning, { discard: true });
        }
        return undefined;
      }
      const cleanup = provider.cleanupOwnedResources;
      if (cleanup === undefined || !(yield* provider.isAvailable))
        return yield* Effect.fail(
          new ProviderUnavailableError({
            providerId: hints.providerId,
            operation: "cleanupOwnedResources",
            message: "The ownership inventory provider is unavailable or cannot clean up resources.",
            remediation: "Restore the owning provider before retrying teardown.",
          }),
        );
      if ((yield* provider.getStatus).state === "idle")
        return yield* Effect.fail(
          new ProviderUnavailableError({
            providerId: hints.providerId,
            operation: "cleanupOwnedResources",
            message: "The owning runtime is still idle; stored resources could not be inspected or removed.",
            remediation: "Inspect the runtime readiness failure with `lando doctor`, then retry destroy.",
          }),
        );
      return (cleanupRoot: AbsolutePath, cleanupOptions: OwnedResourcesCleanupOptions) =>
        cleanup(cleanupRoot, { ...cleanupOptions, appIds: hints.appIds });
    }),
  );
  const cleanups = providers.filter((cleanup) => cleanup !== undefined);
  return Effect.gen(function* () {
    const result: {
      servicesRemoved: Array<OwnedResourcesCleanupResult["servicesRemoved"][number]>;
      networksRemoved: number;
      volumesRemoved: VolumeRemovalCounts;
      skipped: Array<NonNullable<OwnedResourcesCleanupResult["skipped"]>[number]>;
    } = {
      servicesRemoved: [],
      networksRemoved: 0,
      volumesRemoved: { ...noVolumesRemoved },
      skipped: [],
    };
    yield* runAllAndMergeFailures(
      cleanups.map((cleanup) =>
        cleanup(root, options).pipe(
          Effect.flatMap((removed) =>
            Effect.sync(() => {
              result.servicesRemoved.push(...removed.servicesRemoved);
              result.networksRemoved += removed.networksRemoved;
              result.volumesRemoved = addVolumeRemovalCounts(result.volumesRemoved, removed.volumesRemoved);
              result.skipped.push(...(removed.skipped ?? []));
            }),
          ),
        ),
      ),
    );
    const { skipped, ...removed } = result;
    return { ...removed, ...(skipped.length === 0 ? {} : { skipped }) };
  });
});

export const ownedCleanupChanged = (result: OwnedResourcesCleanupResult): boolean =>
  result.servicesRemoved.length > 0 || result.networksRemoved > 0 || volumesRemovedAny(result.volumesRemoved);
