import { normalizeHostPlatform } from "@lando/paths";
import { causeMessage } from "@lando/sdk/errors";
import type {
  LandoPluginModule,
  ProviderPurgeClaim,
  ProviderPurgeForgottenEngine,
  ProviderPurgeHook,
  ProviderPurgeResult,
} from "@lando/sdk/plugins";
import { Effect, Result } from "effect";
import { canonicalMissingAppRoot } from "../operations/app-mutation-lock.ts";
import type { DiscoveredApp, PreparedUninstallCleanup } from "../operations/uninstall.ts";
import { artifactBuildStoreKey } from "../services/build-artifact-name.ts";
import { UninstallResourceCleanupError, uninstallCleanupFailure } from "./uninstall-cleanup-error.ts";
import { assertManagedStorageResolved } from "./uninstall-managed-storage.ts";
import { cleanupUninstallResources } from "./uninstall-resource-cleanup.ts";
import {
  type RuntimeExec,
  type UninstallRuntimeSeams,
  availableUninstallRuntimes,
  defaultRuntimeExec,
} from "./uninstall-runtime.ts";
import { assertUninstallSyncSafe } from "./uninstall-sync-preflight.ts";

export type UninstallProviderHook = { readonly providerId: string; readonly purge: ProviderPurgeHook };

export const providerPurgeHooks = (
  modules: readonly Pick<LandoPluginModule, "runtimeProviders">[],
): readonly UninstallProviderHook[] =>
  modules.flatMap((module) =>
    [...(module.runtimeProviders?.values() ?? [])].flatMap(({ id, purge }) =>
      purge === undefined ? [] : [{ providerId: id, purge }],
    ),
  );

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;

const summary = (result: ProviderPurgeResult): string =>
  [
    `${result.endpoint}: removed ${plural(result.removed.length, "resource")}.`,
    ...(result.retained.length === 0 ? [] : [`Kept: ${result.retained.join("; ")}.`]),
    ...(result.failed.length === 0 ? [] : [`Failed: ${result.failed.join("; ")}.`]),
    ...(result.outsideScope === 0
      ? []
      : [`Left ${plural(result.outsideScope, "resource")} from other installations in place.`]),
    ...(result.forgotten === undefined || result.forgotten.length === 0
      ? []
      : [
          `Forgot Lando's records for ${result.forgotten.map((entry) => `${entry.endpoint} (${entry.engine.slice(0, 12)})`).join(", ")}; nothing was removed there.`,
        ]),
  ].join(" ");

const claimDetail = (claims: ReadonlyArray<ProviderPurgeClaim>, providerId: string): readonly string[] =>
  claims.map(
    (claim) =>
      `${providerId}: recorded engine \`${claim.id}\` at ${claim.endpoint} (${claim.kind}${claim.appRoots.length === 0 ? "" : ` for ${claim.appRoots.join(", ")}`}) cannot be verified from here, so its ${plural(claim.resources, "resource")} stay untouched.`,
  );

export const makePrepareUninstallCleanup =
  (
    hooks: readonly UninstallProviderHook[],
    exec: RuntimeExec = defaultRuntimeExec,
    platform: NodeJS.Platform = process.platform,
    seams: UninstallRuntimeSeams = {},
  ) =>
  async (userDataRoot: string, userCacheRoot: string): Promise<PreparedUninstallCleanup> => {
    const claims: ProviderPurgeClaim[] = [];
    const forgotten: ProviderPurgeForgottenEngine[] = [];
    const env = seams.hostEnv ?? { ...process.env };
    const dataRoot = await Effect.runPromise(canonicalMissingAppRoot(userDataRoot));
    const buildStore = await Effect.runPromise(artifactBuildStoreKey(userCacheRoot));
    const input = {
      platform: normalizeHostPlatform({ platform, env: { ...env } }),
      env,
      dataRoot,
      buildStore,
    };
    const observed = await Effect.runPromise(
      Effect.forEach(hooks, ({ providerId, purge }) =>
        Effect.map(Effect.result(purge(input)), (result) => ({ providerId, result })),
      ),
    );
    const apps: DiscoveredApp[] = [];
    const details: string[] = [];
    const observations = observed.flatMap(({ providerId, result }) => {
      if (Result.isFailure(result)) {
        throw uninstallCleanupFailure(
          `Cannot inspect ${providerId} resources: ${causeMessage(result.failure)} ${result.failure.remediation.replace(/\.$/u, "")}`,
          result.failure,
        );
      }
      const found = result.success;
      if (!found) return [];
      claims.push(...(found.unverifiedClaims ?? []));
      details.push(...claimDetail(found.unverifiedClaims ?? [], providerId));
      for (const path of found.unreadableAppliedState ?? [])
        details.push(
          `${providerId}: unreadable applied state at ${path}; resources without independent ownership evidence are retained.`,
        );
      switch (found.kind) {
        case "skipped":
          details.push(
            `${providerId}: no engine answered at ${found.endpoint}; cleanup was skipped (${found.reason.replace(/\.$/u, "")}).`,
          );
          return [];
        case "reachable": {
          const { container, network, volume, image } = found.counts;
          details.push(
            `${providerId} (${found.endpoint}): this installation owns ${plural(container, "container")}, ${plural(network, "network")}, ${plural(volume, "volume")}, and ${plural(image, "built image")} there.`,
          );
          apps.push(
            ...found.apps.map(({ appId, appRoot }) => ({
              appId,
              appRoot,
              appName: appId,
              providerId,
              services: [],
            })),
          );
          return [found];
        }
        default:
          return found satisfies never;
      }
    });
    const scope = "Resources from other Lando installations stay in place.";
    return {
      apps,
      detail: [...details, scope].join(" "),
      ...(claims.length === 0 ? {} : { claims }),
      ...(forgotten.length === 0 ? {} : { forgotten: () => [...forgotten] }),
      cleanup: async () => {
        const runtimes = await availableUninstallRuntimes({ userDataRoot, platform, exec, seams });
        if (platform === "win32")
          await assertUninstallSyncSafe({
            userDataRoot,
            runtimes,
            exec,
            hostSyncPresent: observations.some(({ syncPresent }) => syncPresent),
            seams,
          });
        const sweeps = await Effect.runPromise(
          Effect.forEach(observations, (found) => Effect.result(found.sweep())),
        );
        const blocked = sweeps.find(Result.isFailure);
        if (blocked !== undefined && Result.isFailure(blocked))
          throw uninstallCleanupFailure(
            `Incomplete provider cleanup. ${causeMessage(blocked.failure)} ${blocked.failure.remediation.replace(/\.$/u, "")}`,
            blocked.failure,
          );
        const results = sweeps.flatMap((sweep) => (Result.isSuccess(sweep) ? [sweep.success] : []));
        forgotten.push(...results.flatMap((result) => result.forgotten ?? []));
        const actual = [...details, ...results.map(summary)].join(" ");
        const retained = results.flatMap((result) => result.retained);
        const failed = results.flatMap((result) => result.failed);
        if (retained.length > 0 || failed.length > 0)
          throw new UninstallResourceCleanupError({
            message: `Incomplete provider cleanup. ${actual}`,
            removed: results.flatMap((result) => result.removed),
            retained,
            failed,
            remediation: "Inspect retained or failed resources and recover their data before retrying purge.",
          });
        for (const runtime of runtimes) {
          await cleanupUninstallResources(exec, runtime, seams);
          await assertManagedStorageResolved(exec, runtime, seams);
        }
        return actual;
      },
    };
  };
