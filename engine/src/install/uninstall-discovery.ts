import { describeEngineClaim, groupClaimsByEngine } from "@lando/container-runtime/purge-placement";
import { normalizeHostPlatform } from "@lando/paths";
import type { ProviderUnavailableError } from "@lando/sdk/errors";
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
import type {
  DiscoveredApp,
  PreparedUninstallCleanup,
  UnattributableRecord,
} from "../operations/uninstall.ts";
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

/** A recorded resource that names no engine, so no waiver can cover it. */
const unattributableLine = (input: {
  readonly providerId: string;
  readonly kind: string;
  readonly appRoots: ReadonlyArray<string>;
  readonly resources: number;
}): string =>
  `${input.providerId}: a recorded ${input.kind.replace("-", " ")} for ${input.appRoots.join(", ")} (${plural(input.resources, "resource")}) names no engine, so purge cannot verify it and \`--forget-engine\` cannot waive it.`;

export const providerPurgeHooks = (
  modules: readonly Pick<LandoPluginModule, "runtimeProviders">[],
): readonly UninstallProviderHook[] =>
  modules.flatMap((module) =>
    [...(module.runtimeProviders?.values() ?? [])].flatMap(({ id, purge }) =>
      purge === undefined ? [] : [{ providerId: id, purge }],
    ),
  );

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;

const sentence = (parts: ReadonlyArray<string>): string =>
  parts.map((part) => part.replace(/[.;\s]+$/u, "")).join("; ");

const summary = (result: ProviderPurgeResult): string =>
  [
    `${result.endpoint}: removed ${plural(result.removed.length, "resource")}.`,
    ...(result.retained.length === 0 ? [] : [`Kept: ${sentence(result.retained)}.`]),
    ...(result.failed.length === 0 ? [] : [`Failed: ${sentence(result.failed)}.`]),
    ...(result.outsideScope === 0
      ? []
      : [`Left ${plural(result.outsideScope, "resource")} from other installations in place.`]),
    ...(result.forgotten === undefined || result.forgotten.length === 0
      ? []
      : [
          `Forgot Lando's records for ${result.forgotten.map((entry) => `${entry.endpoint} (${entry.engine.slice(0, 12)})`).join(", ")}; the waiver itself removed nothing there.`,
        ]),
  ].join(" ");

const claimDetail = (claims: ReadonlyArray<ProviderPurgeClaim>, providerId: string): readonly string[] =>
  groupClaimsByEngine(claims).map(
    (group) => `${providerId}: ${describeEngineClaim(group)}; Lando leaves those records untouched.`,
  );

export const makePrepareUninstallCleanup =
  (
    hooks: readonly UninstallProviderHook[],
    exec: RuntimeExec = defaultRuntimeExec,
    platform: NodeJS.Platform = process.platform,
    seams: UninstallRuntimeSeams = {},
  ) =>
  async (
    userDataRoot: string,
    userCacheRoot: string,
    forgetEngines?: readonly string[],
  ): Promise<PreparedUninstallCleanup> => {
    const claims: ProviderPurgeClaim[] = [];
    const forgotten: ProviderPurgeForgottenEngine[] = [];
    const unattributable: UnattributableRecord[] = [];
    const env = seams.hostEnv ?? { ...process.env };
    const dataRoot = await Effect.runPromise(canonicalMissingAppRoot(userDataRoot));
    const buildStore = await Effect.runPromise(artifactBuildStoreKey(userCacheRoot));
    const input = {
      platform: normalizeHostPlatform({ platform, env: { ...env } }),
      env,
      dataRoot,
      buildStore,
      ...(forgetEngines === undefined ? {} : { forgetEngines }),
    };
    const observed = await Effect.runPromise(
      Effect.forEach(hooks, ({ providerId, purge }) =>
        Effect.map(Effect.result(purge(input)), (result) => ({ providerId, result })),
      ),
    );
    const apps: DiscoveredApp[] = [];
    const details: string[] = [];
    const sweeps: Array<() => Effect.Effect<ProviderPurgeResult, ProviderUnavailableError>> = [];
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
      for (const record of found.unattributableRecords ?? []) {
        const entry = {
          providerId,
          kind: record.kind,
          appRoots: record.appRoots.map(String),
          resources: record.resources,
        };
        unattributable.push(entry);
        details.push(unattributableLine(entry));
      }
      for (const path of found.unreadableAppliedState ?? [])
        details.push(
          `${providerId}: unreadable applied state at ${path}; resources without independent ownership evidence are retained.`,
        );
      switch (found.kind) {
        case "skipped":
          details.push(
            found.probeAnswered === true
              ? `${providerId}: ${found.endpoint} answered an identity probe but its resources could not be listed, so cleanup was skipped (${found.reason.replace(/\.$/u, "")}). Reconnect and retry \`lando uninstall --purge --dry-run\` when it is ready.`
              : `${providerId}: no engine answered at ${found.endpoint}; cleanup was skipped (${found.reason.replace(/\.$/u, "")}).`,
          );
          // A skipped engine can still be forgotten, so keep its sweep when it has one.
          if (found.sweep !== undefined) sweeps.push(found.sweep);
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
          sweeps.push(found.sweep);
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
      ...(unattributable.length === 0 ? {} : { unattributable }),
      // Read lazily: the sweep fills this during cleanup, after the plan is built.
      forgotten: () => [...forgotten],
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
        const results = await Effect.runPromise(Effect.forEach(sweeps, (sweep) => Effect.result(sweep())));
        const blocked = results.find(Result.isFailure);
        if (blocked !== undefined && Result.isFailure(blocked))
          throw uninstallCleanupFailure(
            `Incomplete provider cleanup. ${causeMessage(blocked.failure)} ${blocked.failure.remediation.replace(/\.$/u, "")}`,
            blocked.failure,
          );
        const swept = results.flatMap((result) => (Result.isSuccess(result) ? [result.success] : []));
        forgotten.push(...swept.flatMap((result) => result.forgotten ?? []));
        const actual = [...details, ...swept.map(summary)].join(" ");
        const retained = swept.flatMap((result) => result.retained);
        const failed = swept.flatMap((result) => result.failed);
        if (retained.length > 0 || failed.length > 0)
          throw new UninstallResourceCleanupError({
            message: `Incomplete provider cleanup. ${actual}`,
            removed: swept.flatMap((result) => result.removed),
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
