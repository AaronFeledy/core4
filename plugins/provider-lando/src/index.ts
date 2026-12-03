import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { volumeWitnessImage } from "@lando/container-runtime/data-plane";
import { preflightDataRootPurge } from "@lando/container-runtime/data-root-purge";
import { libpodPullDialect, libpodWaitDialect } from "@lando/container-runtime/dialect";
import type {
  EngineHttpRequest,
  EngineHttpResponse,
  PodmanApiClient,
  ProviderErrorContext,
} from "@lando/container-runtime/engine-api";
import { podmanEngineIdentity } from "@lando/container-runtime/engine-identity";
import { validateHealthcheckExecution } from "@lando/container-runtime/healthcheck-attempt";
import { buildContainerArtifact } from "@lando/container-runtime/image-build";
import { makeEnsureImage } from "@lando/container-runtime/image-ensure";
import { listContainerArtifacts } from "@lando/container-runtime/image-list";
import {
  type PullImageOptions,
  buildImagePullRequest,
  parseImagePullFrame,
  pullImage as runtimePullImage,
} from "@lando/container-runtime/image-pull";
import { removeContainerArtifact } from "@lando/container-runtime/image-remove";
import {
  type ResolveContainerHelper,
  makeProviderLogSourceBinding,
} from "@lando/container-runtime/log-source-binding";
import { serviceContainerName } from "@lando/container-runtime/plan";
import { makePodmanApiClient as makeRuntimePodmanApiClient } from "@lando/container-runtime/podman/api-client";
import {
  type BringDownOptions,
  bringDown as runtimeBringDown,
} from "@lando/container-runtime/podman/bring-down";
import {
  type BringUpOptions,
  podmanVolumeCreationLabels,
  bringUp as runtimeBringUp,
  scratchLabelsForPlan,
} from "@lando/container-runtime/podman/bring-up";
import { composeKnobsForDialect } from "@lando/container-runtime/podman/compose-knobs";
import {
  type ContainerDiedEventsOptions,
  parseContainerEventPayloads,
  getContainerDiedEvents as runtimeGetContainerDiedEvents,
} from "@lando/container-runtime/podman/container-events";
import {
  discoverLabeledContainers,
  mergeDiscoveredContainers,
} from "@lando/container-runtime/podman/discover";
import {
  type ExecOptions,
  exec as runtimeExec,
  execStream as runtimeExecStream,
} from "@lando/container-runtime/podman/exec";
import { type InspectOptions, inspect as runtimeInspect } from "@lando/container-runtime/podman/inspect";
import { type LogsOptions, logs as runtimeLogs } from "@lando/container-runtime/podman/logs";
import {
  type MachineSshBridgeHost,
  makeMachineSshBridge,
} from "@lando/container-runtime/podman/machine-ssh-bridge";
import { resolveManagedRuntimeDir } from "@lando/container-runtime/podman/managed-runtime-dir";
import {
  MINIMUM_PODMAN_VERSION,
  podmanVersionMeetsFloor,
} from "@lando/container-runtime/podman/version-floor";
import {
  type VolumePruneOptions,
  buildLandoVolumeFilters,
  buildVolumePruneRequest,
  parseVolumePruneResult,
  pruneVolumes as runtimePruneVolumes,
  volumeMatchesFilters,
} from "@lando/container-runtime/podman/volume-prune";
import {
  bindResolvedProviderOps,
  makeProviderPlanState,
  makeResourceOwnershipStore,
  noPlanErrorFactory,
  notImplementedError,
  providerHostInputs,
  rememberAppliedPlan,
} from "@lando/container-runtime/provider-assembly";
import { redactorFor, runtimeDiagnosticContext, withApiReason } from "@lando/container-runtime/redact";
import {
  type ResolvedProviderOperation,
  readAppEnvironment,
} from "@lando/container-runtime/runtime-provider";
import {
  BRING_DOWN_NO_OP,
  type ServiceLifecycleOptions,
  postExactServiceLifecycle as runtimePostExactServiceLifecycle,
  postServiceLifecycle as runtimePostServiceLifecycle,
} from "@lando/container-runtime/service-lifecycle";
import {
  type WaitForExitOptions,
  waitForExit as runtimeWaitForExit,
} from "@lando/container-runtime/wait-for-exit";
import { runtimeLayoutPaths } from "@lando/paths";
import { mapFailures } from "@lando/sdk/command-result";
import {
  type AppliedStateVersionError,
  ProviderUnavailableError,
  ServiceExecError,
  type StateStoreError,
} from "@lando/sdk/errors";
import type { LogFileAccess } from "@lando/sdk/log-follow";
import { type PluginStateStore, definePlugin } from "@lando/sdk/plugins";
import type { RetryPolicy } from "@lando/sdk/probe";
import {
  type AppPlan,
  type HostPlatform,
  PluginManifest,
  ProviderId,
  hostPlatformFamily,
  landoServiceNetworkAttachments,
} from "@lando/sdk/schema";
import {
  Downloader,
  PathsService,
  ProcessRunner,
  type ProviderError,
  RuntimeProvider,
  type RuntimeProviderShape,
} from "@lando/sdk/services";
import { isNewerVersionStoreError, storeErrorRemediation } from "@lando/state-store";
import { type Context, Effect, Layer, Schema, Semaphore, Stream } from "effect";
import { inspectAppliedFileSync, verifiedFileSyncSessions } from "./applied-file-sync.ts";
import {
  appliedStateInspectError,
  inspectAppliedPlan,
  listAppliedPlans,
  loadAppliedPlanStrict,
  persistAppliedPlan,
  pruneAppliedPlan,
  removeAppliedPlan,
} from "./applied-state.ts";
import {
  declaredProviderLandoCapabilities,
  inspectProviderEngine,
  mvpProviderCapabilities,
  withResourceControl,
} from "./capabilities.ts";
import type { CatatonitPackage } from "./catatonit-provision.ts";
import { withContainerHelper } from "./convenience-helper.ts";
import { type DelegatedScopeHost, systemDelegatedScopeHost } from "./delegated-scope.ts";
import { ensureRuntime } from "./ensure-runtime.ts";
import { managedConmonPath, reapLingeringExecConmons } from "./exec-conmon.ts";
import { makeProviderHostMaintainer } from "./host-maintainer.ts";
import { makeWindowsHostProxyBridge } from "./host-proxy-bridge.ts";
import { rejectIntelMacHost } from "./host-support.ts";
import type { RuntimeGenerationStore } from "./linux-runtime-generation.ts";
import { readRuntimePid } from "./linux-runtime-reaper.ts";
import { managedResourceControl } from "./managed-resource-control.ts";
import { makeManagedRuntimeCgroupCheck } from "./managed-runtime-cgroup-check.ts";
import { makeManagedRuntimeCurrentCheck } from "./managed-runtime-current-check.ts";
import { managedRuntimePodmanArgv0 } from "./managed-runtime-service.ts";
import {
  makeManagedRuntimeSocketPathCheck,
  validateManagedSocketPathLength,
} from "./managed-runtime-socket-path.ts";
import {
  managedNativeHealthScheduling,
  runtimeSchedulesNativeHealth,
  serviceSchedulesNativeHealth,
  withNativeHealth,
} from "./native-health-runtime.ts";
import { makePluginArtifactDownload, makePluginRuntimeState } from "./plugin-runtime.ts";
import {
  type PodmanServiceRunner,
  buildPodmanServiceArgs,
  makeSystemPodmanServiceRunner,
} from "./podman-service-runner.ts";
import { applyPrerequisiteHostChanges } from "./prerequisite-changes.ts";
import {
  type LinuxHostRelease,
  planPrerequisiteHostChanges,
  readLinuxHostRelease,
} from "./prerequisite-provision.ts";
import { LANDO_CTX, LANDO_CTX_BASE, providerContextForEnv } from "./provider-context.ts";
import { providerStatus } from "./provider-status.ts";
import {
  type RootlessProbes,
  classifyRootlessFailure,
  makeSystemRootlessProbes,
} from "./rootless-preflight.ts";
import { type ArtifactDownload, makeDefaultRuntimeBundleDownloader } from "./runtime-bundle.ts";
import { readInstalledVersion } from "./runtime-extract.ts";
import type { RuntimeShutdownStore } from "./runtime-shutdown.ts";
import { teardownManagedRuntime } from "./runtime-shutdown-teardown.ts";
import {
  type RuntimeServiceStatus,
  probeRuntimeServiceStatus,
  teardownRuntimeService as teardownManagedRuntimeService,
} from "./runtime-status.ts";
import {
  MANAGED_MACHINE_NAME,
  type PodmanCommandRunner,
  type PodmanMachineRunner,
  type RuntimeBundleDownloader,
  type RuntimeSetupProgress,
  makeSystemPodmanMachineRunner,
  setupProviderLando,
} from "./setup.ts";
import { runSmokeReadinessProbe } from "./smoke-probe.ts";
import {
  isManagedNftMissingMessage,
  landoStartFailureRemediation,
  makeLandoStartFailureRemediation,
  startFailureRemediation,
} from "./start-remediation.ts";
import { type UserManagerHost, makeSystemUserManagerHost, resolveProcessUserName } from "./user-manager.ts";
import { hasHostSystemd } from "./user-systemd-session.ts";
import { windowsMachineNetworkPlan } from "./windows-machine-network.ts";
import {
  WINDOWS_COMPAT_NETWORK_LIST_PATH,
  makeWindowsPublishedRecovery,
  publishedFactsFromCompatResponses,
  supportsWindowsPublishedRecovery,
} from "./windows-publish-recovery.ts";
import { windowsStdinExec, windowsStdinExecStream } from "./windows-stdin-exec.ts";
import { inspectWindowsSyncHelper, removeWindowsSyncHelper } from "./windows-sync-helper.ts";
import { quiesceRetainedWindowsSyncWriters } from "./windows-sync-recovery.ts";
import {
  makeWindowsSyncTargetOperations,
  prepareWindowsSyncTargets,
  windowsSyncPermissionsForUser,
} from "./windows-sync-targets.ts";
import { makeWslMountPropagationCheck } from "./wsl-mount-propagation.ts";

export type { PodmanApiClient } from "@lando/container-runtime/engine-api";
export {
  appliedPlanPath,
  appliedPlansDir,
  listAppliedPlans,
  loadAppliedPlanStrict,
  persistAppliedPlan,
  pruneAppliedPlan,
  removeAppliedPlan,
} from "./applied-state.ts";
export { buildImagePullRequest, parseContainerEventPayloads, parseImagePullFrame, withApiReason };
export type PodmanHttpRequest = EngineHttpRequest;
export type PodmanHttpResponse = EngineHttpResponse;
export type { ImagePullFrame, PullImageDeps, PulledImage } from "@lando/container-runtime/image-pull";
export type { BringDownOptions } from "@lando/container-runtime/podman/bring-down";
export type { BringUpOptions, StartFailureRemediation } from "@lando/container-runtime/podman/bring-up";
export type { EmitComposeOptions, EmitComposeResult } from "@lando/container-runtime/podman/compose";
export type { ContainerDiedEventsOptions } from "@lando/container-runtime/podman/container-events";
export type { ExecOptions } from "@lando/container-runtime/podman/exec";
export type { InspectOptions } from "@lando/container-runtime/podman/inspect";
export type { LogsOptions } from "@lando/container-runtime/podman/logs";
export type { PodmanVersionNumbers } from "@lando/container-runtime/podman/version-floor";
export { parsePodmanVersionNumbers } from "@lando/container-runtime/podman/version-floor";
export type {
  LandoVolumeFilterOptions,
  PrunedVolume,
  VolumeFilterMap,
  VolumePruneError,
  VolumePruneOptions,
  VolumePruneParse,
  VolumePruneReport,
} from "@lando/container-runtime/podman/volume-prune";
export type {
  ServiceLifecycleAction,
  ServiceLifecycleOptions,
} from "@lando/container-runtime/service-lifecycle";
export type { WaitForExitOptions } from "@lando/container-runtime/wait-for-exit";
export {
  decodeProviderCapabilities,
  introspectProviderCapabilities,
  linuxMvpCapabilities,
  macosMvpCapabilities,
  mvpProviderCapabilities,
  providerLandoCapabilitiesForPlatform,
} from "./capabilities.ts";
export type { EnsureRuntimeDeps } from "./ensure-runtime.ts";
export { ensureRuntime } from "./ensure-runtime.ts";
export type {
  MachineTrustDecision,
  MachineTrustInput,
  RecordedMachineOwnership,
} from "./machine-trust.ts";
export {
  IMPORT_NATIVE_CA_FLAG,
  buildManagedMachineInitArgs,
  buildManagedMachineTrustSyncArgs,
  resolveMachineTrustImport,
  windowsHyperVPrepRemediation,
} from "./machine-trust.ts";
export { buildManagedRuntimeServiceArgs } from "./managed-runtime-service.ts";
export type { EnsureManagedNftOptions, NftManifest } from "./nft-provision.ts";
export {
  NFT_MANIFEST,
  NFT_TOOL_VERSION,
  ensureManagedNft,
  hasUsableManagedNft,
  managedNftBinPath,
} from "./nft-provision.ts";
export { makePluginArtifactDownload } from "./plugin-runtime.ts";
export type { PodmanServiceRunner, PodmanServiceSpec } from "./podman-service-runner.ts";
export {
  RuntimeLaunchError,
  buildPodmanServiceArgs,
  makeSystemPodmanServiceRunner,
} from "./podman-service-runner.ts";
export { PREREQUISITE_APPLY_ORDER, PREREQUISITE_CHANGES } from "./prerequisite-changes.ts";
export type { LinuxHostRelease } from "./prerequisite-provision.ts";
export {
  parseLinuxHostRelease,
  planPrerequisiteHostChanges,
  readLinuxHostRelease,
} from "./prerequisite-provision.ts";
export type {
  RootlessPrerequisite,
  RootlessProbeResults,
  RootlessProbes,
} from "./rootless-preflight.ts";
export {
  RootlessPrerequisiteError,
  classifyRootlessFailure,
  makeSystemRootlessProbes,
} from "./rootless-preflight.ts";
export type {
  ArtifactDownload,
  ArtifactDownloadRequest,
  ArtifactDownloadResult,
  DefaultRuntimeBundleDownloaderOptions,
  OverrideRuntimeBundleManifest,
  RuntimeBundleDownloaderOptions,
  RuntimeBundleEntry,
  RuntimeBundleManifest,
} from "./runtime-bundle.ts";
export {
  ProviderBundleChecksumError,
  RUNTIME_BUNDLE_MANIFEST,
  RUNTIME_BUNDLE_MANIFEST_ENV,
  makeDefaultRuntimeBundleDownloader,
  makeRuntimeBundleDownloader,
  resolveRuntimeBundleEntry,
  runtimeBundleCachePath,
} from "./runtime-bundle.ts";
export type { RuntimeServiceStatus, RuntimeStatusDeps } from "./runtime-status.ts";
export { probeRuntimeServiceStatus, teardownRuntimeService } from "./runtime-status.ts";
export type {
  PodmanCommandRunner,
  PodmanMachineRunner,
  PodmanMachineStatus,
  PodmanVersionSource,
  RuntimeBundle,
  RuntimeBundleDownloader,
  RuntimeSetupPhase,
  RuntimeSetupProgress,
  SetupOptions,
  SetupResult,
} from "./setup.ts";
export {
  IntelMacUnsupportedError,
  MANAGED_MACHINE_NAME,
  PodmanMachinePrerequisiteError,
  PodmanNotInstalledError,
  PodmanSocketUnreachableError,
  PodmanVersionUnsupportedError,
  WindowsMachineOsUnsupportedError,
  WindowsMachinePrerequisiteError,
  ensureMacOSPodmanMachine,
  ensureWindowsPodmanMachine,
  isIntelMacHost,
  makeSystemPodmanCommandRunner,
  makeSystemPodmanMachineRunner,
  providerStatePath,
  setupProviderLando,
  stopMacOSPodmanMachine,
  stopWindowsPodmanMachine,
  teardownMacOSPodmanMachine,
  teardownWindowsPodmanMachine,
  upgradeMacOSPodmanMachine,
  upgradeWindowsPodmanMachine,
} from "./setup.ts";
export type { SmokeOperation, SmokeProbeDeps } from "./smoke-probe.ts";
export {
  DEFAULT_BASE_IMAGE,
  ProviderLandoSmokeError,
  runBuildSmokeProbe,
  runContainerSmokeProbe,
  runHealthSmokeProbe,
  runSmokeReadinessProbe,
} from "./smoke-probe.ts";
export { prepareWindowsDockerCli } from "./windows-docker-cli.ts";
export {
  type PreparedWindowsSyncTargets,
  type WindowsSyncTargetOperations,
  makeWindowsSyncTargetOperations,
  prepareWindowsSyncTargets,
  windowsSyncPermissionsForUser,
} from "./windows-sync-targets.ts";
export type {
  RootMountPropagation,
  WslMountPropagationReaders,
} from "./wsl-mount-propagation.ts";
export {
  makeWslMountPropagationCheck,
  parseRootMountPropagation,
} from "./wsl-mount-propagation.ts";
export {
  buildLandoVolumeFilters,
  buildVolumePruneRequest,
  composeKnobsForDialect,
  isManagedNftMissingMessage,
  parseVolumePruneResult,
  scratchLabelsForPlan,
  startFailureRemediation,
  volumeMatchesFilters,
};

export const makePodmanApiClient = (socketPath: string): PodmanApiClient =>
  makeRuntimePodmanApiClient(socketPath, providerContextForEnv({ ...process.env }));

export const bringUp = (plan: AppPlan, options: Omit<BringUpOptions, "ctx" | "startFailureRemediation">) =>
  Effect.flatMap(withContainerHelper(options), (resolved) =>
    runtimeBringUp(plan, {
      ...resolved,
      ctx: providerContextForEnv({ ...process.env }),
      startFailureRemediation: landoStartFailureRemediation,
    }),
  );

export const bringDown = (
  plan: AppPlan,
  options: Omit<BringDownOptions, "ctx">,
): ReturnType<typeof runtimeBringDown> =>
  runtimeBringDown(plan, { ...options, ctx: providerContextForEnv({ ...process.env }) });

const reapPlanExecConmons = (runtimeBinDir: string | undefined, plan: AppPlan): Effect.Effect<number> =>
  runtimeBinDir === undefined
    ? Effect.succeed(0)
    : reapLingeringExecConmons({
        conmonPath: managedConmonPath(runtimeBinDir),
        names: new Set(
          Object.values(plan.services).map((service) => serviceContainerName(plan, service.name)),
        ),
      });

export const exec = (
  plan: AppPlan,
  target: Parameters<typeof runtimeExec>[1],
  command: Parameters<typeof runtimeExec>[2],
  options: Omit<ExecOptions, "ctx">,
) =>
  Effect.flatMap(
    command.tty === true || command.raw === true || options.raw === true
      ? Effect.succeed(options)
      : withContainerHelper(options),
    (resolved) =>
      runtimeExec(plan, target, command, { ...resolved, ctx: providerContextForEnv({ ...process.env }) }),
  );

export const execStream = (
  plan: AppPlan,
  target: Parameters<typeof runtimeExecStream>[1],
  command: Parameters<typeof runtimeExecStream>[2],
  options: Omit<ExecOptions, "ctx">,
) =>
  Stream.unwrap(
    Effect.map(
      command.tty === true || command.raw === true || options.raw === true
        ? Effect.succeed(options)
        : withContainerHelper(options),
      (resolved) =>
        runtimeExecStream(plan, target, command, {
          ...resolved,
          ctx: providerContextForEnv({ ...process.env }),
        }),
    ),
  );

export const inspect = (
  plan: AppPlan,
  target: Parameters<typeof runtimeInspect>[1],
  options: Omit<InspectOptions, "ctx">,
) => runtimeInspect(plan, target, { ...options, ctx: providerContextForEnv({ ...process.env }) });

export const logs = (
  plan: AppPlan,
  target: Parameters<typeof runtimeLogs>[1],
  options: Parameters<typeof runtimeLogs>[2],
  runtime: Omit<LogsOptions, "ctx">,
) => runtimeLogs(plan, target, options, { ...runtime, ctx: providerContextForEnv({ ...process.env }) });

export const waitForExit = (
  plan: AppPlan,
  target: Parameters<typeof runtimeWaitForExit>[1],
  options: Omit<WaitForExitOptions, "ctx" | "dialect">,
) =>
  runtimeWaitForExit(plan, target, {
    ...options,
    ctx: providerContextForEnv({ ...process.env }),
    dialect: libpodWaitDialect,
  });

export const postServiceLifecycle = (
  plan: AppPlan,
  target: Parameters<typeof runtimePostServiceLifecycle>[1],
  action: Parameters<typeof runtimePostServiceLifecycle>[2],
  options: Omit<ServiceLifecycleOptions, "ctx">,
) =>
  runtimePostServiceLifecycle(plan, target, action, {
    ...options,
    ctx: providerContextForEnv({ ...process.env }),
  });

export const pullImage = <E = never>(
  api: PodmanApiClient,
  reference: string,
  options: Omit<PullImageOptions<E>, "ctx" | "dialect"> = {},
) =>
  runtimePullImage(api, reference, {
    ...options,
    ctx: providerContextForEnv({ ...process.env }),
    dialect: libpodPullDialect,
  });

export const getContainerDiedEvents = (
  api: PodmanApiClient,
  options: Omit<ContainerDiedEventsOptions, "ctx"> & { readonly ctx?: ProviderErrorContext } = {},
) =>
  runtimeGetContainerDiedEvents(api, {
    ...options,
    ctx: options.ctx ?? providerContextForEnv({ ...process.env }),
  });

export { composePath, emitCompose, renderCompose } from "./provider-context.ts";

export const pruneVolumes = (api: PodmanApiClient, options: Omit<VolumePruneOptions, "ctx">) =>
  runtimePruneVolumes(api, { ...options, ctx: providerContextForEnv({ ...process.env }) });

export { MINIMUM_PODMAN_VERSION, podmanVersionMeetsFloor };

export const PLUGIN_NAME = "@lando/provider-lando" as const;
const WINDOWS_MANAGED_MACHINE_PIPE = "\\\\.\\pipe\\podman-lando";

const makeUnavailable = (operation: string) => notImplementedError(LANDO_CTX.providerId, operation);

const makeNoPlanError = noPlanErrorFactory({
  providerId: LANDO_CTX.providerId,
  implementer: "The provider",
  remediation:
    "Run `lando start` (or `lando app:start`) to start the app, then retry. Alternatively, pass an AppPlan directly via `target.plan`.",
});

const probeRuntimeSocketStatus = (podmanApi?: PodmanApiClient): Effect.Effect<RuntimeServiceStatus> => {
  if (podmanApi === undefined) {
    return Effect.succeed({ running: false, socketReachable: false, ownedServiceProcess: false });
  }

  return podmanApi.info.pipe(
    Effect.as({ running: true, socketReachable: true, ownedServiceProcess: false }),
    Effect.catchCause(() =>
      Effect.succeed({ running: false, socketReachable: false, ownedServiceProcess: false }),
    ),
  );
};

export interface ProviderLayerOptions {
  readonly machineSshBridgeHost?: MachineSshBridgeHost;
  readonly podmanApi?: PodmanApiClient;
  readonly processRunner?: Context.Service.Shape<typeof ProcessRunner>;
  readonly podmanCommand?: PodmanCommandRunner;
  readonly podmanMachine?: PodmanMachineRunner;
  readonly platform: HostPlatform;
  readonly arch?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly runtimeBundleDownloader?: RuntimeBundleDownloader;
  readonly artifactDownload?: ArtifactDownload;
  readonly nftCacheDir?: string;
  readonly _catatonitPackage?: CatatonitPackage;
  readonly stateDir?: string;
  readonly appliedPlanState?: PluginStateStore;
  readonly appliedPlanStateDir?: string;
  readonly runtimeBinDir?: string;
  readonly runtimeRunDir?: string;
  readonly runtimeStorageDir?: string;
  readonly runtimeConfigDir?: string;
  readonly socketPath?: string;
  readonly providerSocketPath?: string;
  readonly providerPidPath?: string;
  readonly podmanApiFactory?: (socketPath: string) => PodmanApiClient;
  readonly podmanService?: PodmanServiceRunner;
  readonly rootlessProbes?: RootlessProbes;
  readonly userManagerHost?: UserManagerHost;
  /**
   * Host view for launching the managed Linux service in a delegated systemd user scope and for
   * declaring `deploy.resources`. Omitted: the service launches undelegated and the knob is withheld.
   */
  readonly delegatedScopeHost?: DelegatedScopeHost;
  readonly linuxHostRelease?: LinuxHostRelease;
  readonly readinessPolicy?: RetryPolicy;
  readonly smokeRetryPolicy?: RetryPolicy;
  readonly eventService?: BringUpOptions["eventService"];
  readonly logFileAccess?: LogFileAccess;
  readonly resolveContainerHelper?: ResolveContainerHelper;
  readonly runtimeLock?: <A, E>(body: Effect.Effect<A, E>) => Effect.Effect<A, E | StateStoreError>;
  /** Lando user-data root; file-mode bind copies live beneath it. */
  readonly userDataRoot?: string;
  readonly runtimeGenerationStore?: RuntimeGenerationStore;
  readonly runtimeShutdownStore?: RuntimeShutdownStore;
  readonly sanitizeAppliedPlan: (plan: AppPlan) => AppPlan;
}

interface RuntimeProviderServiceControls {
  readonly getRuntimeServiceStatus: Effect.Effect<RuntimeServiceStatus>;
  readonly teardownRuntimeService: Effect.Effect<{ readonly terminated: boolean; readonly pid?: number }>;
}

type RuntimeProviderWithServiceControls = RuntimeProviderShape & RuntimeProviderServiceControls;
type RuntimeProviderWithContainerEvents = RuntimeProviderWithServiceControls & {
  readonly getContainerDiedEvents: ReturnType<typeof getContainerDiedEvents>;
};

export const makeRuntimeProvider = Effect.fnUntraced(function* (options: ProviderLayerOptions) {
  const ctx = yield* runtimeDiagnosticContext({
    ...LANDO_CTX_BASE,
    env: { ...(options.env ?? process.env) },
  });
  return yield* makeRuntimeProviderWithContext(options, ctx);
});

const makeRuntimeProviderWithContext = (options: ProviderLayerOptions, LANDO_CTX: ProviderErrorContext) => {
  const providerId = ProviderId.make("lando");
  const platform = options.platform;
  const effectiveEnv = options.env ?? process.env;
  const family = hostPlatformFamily(platform);
  const externalSocketPath = options.socketPath;
  const managedSocketPath =
    options.providerSocketPath === undefined
      ? undefined
      : family === "win32"
        ? WINDOWS_MANAGED_MACHINE_PIPE
        : options.providerSocketPath;
  const socketPath = externalSocketPath ?? managedSocketPath;
  const podmanApi =
    options.podmanApi ??
    (socketPath === undefined
      ? undefined
      : options.podmanApiFactory === undefined
        ? makeRuntimePodmanApiClient(socketPath, LANDO_CTX)
        : options.podmanApiFactory(socketPath));
  const stateDir = options.stateDir;
  const runtimeBinDir = options.runtimeBinDir;
  const shouldManageRuntime = externalSocketPath === undefined && managedSocketPath !== undefined;
  const withWindowsPublishedLifecycle = <A, E>(
    operation: string,
    body: Effect.Effect<A, E>,
  ): Effect.Effect<A, E | ProviderUnavailableError> => {
    if (!shouldManageRuntime || family !== "win32") return body;
    const stateStore = options.appliedPlanState;
    if (stateStore === undefined)
      return Effect.fail(
        new ProviderUnavailableError({
          providerId,
          operation,
          message: "The managed Windows published-service lifecycle lock is unavailable.",
          remediation: "Restore Lando's private plugin state store before changing global services.",
        }),
      );
    return stateStore
      .withLock("windows-published-lifecycle", body, {
        wait: "operation",
        resource: "Windows port publishing",
      })
      .pipe(
        Effect.catchTag("StateStoreError", (cause) =>
          Effect.fail(
            new ProviderUnavailableError({
              providerId,
              operation,
              message: isNewerVersionStoreError(cause)
                ? cause.message
                : "Could not complete the managed Windows published-service operation under its lifecycle lock.",
              remediation: storeErrorRemediation(
                cause,
                "Wait for the other global service operation to finish, then retry. If the wait persists, inspect the managed Podman machine and global services.",
              ),
              cause,
            }),
          ),
        ),
      );
  };
  const withGlobalPublishedLifecycle = <A, E>(
    appId: string,
    operation: string,
    body: Effect.Effect<A, E>,
  ): Effect.Effect<A, E | ProviderUnavailableError> =>
    appId === "global" ? withWindowsPublishedLifecycle(operation, body) : body;
  const ensureSocketPath = shouldManageRuntime ? managedSocketPath : undefined;
  const arch = options.arch ?? process.arch;
  const podmanBin =
    runtimeBinDir === undefined ? "podman" : managedRuntimePodmanArgv0(runtimeBinDir, platform);
  const serviceRunner = options.podmanService ?? makeSystemPodmanServiceRunner();
  const skipSetupSocketProbe =
    externalSocketPath === undefined && managedSocketPath !== undefined && options.podmanApi === undefined;
  let runtimeVersion: string | undefined;
  let bundleVersion: string | undefined;
  const machineRunner =
    options.podmanMachine ??
    (family === "linux" || runtimeBinDir === undefined
      ? undefined
      : makeSystemPodmanMachineRunner(
          managedRuntimePodmanArgv0(runtimeBinDir, platform),
          MANAGED_MACHINE_NAME,
          platform,
          undefined,
          effectiveEnv,
        ));
  const artifactDownloadMissing = (): ProviderUnavailableError =>
    new ProviderUnavailableError({
      providerId: "lando",
      operation: "setup",
      message: "provider-lando runtime-bundle setup requires an injected artifactDownload function.",
      remediation:
        "Construct the provider through the core runtime provider registry so the shared artifact downloader can be injected.",
    });
  const missingArtifactDownload: ArtifactDownload = () => Effect.fail(artifactDownloadMissing());
  const makeSetupRuntimeBundleDownloader = (
    url?: string,
    sha256?: string,
  ): RuntimeBundleDownloader | undefined =>
    stateDir === undefined
      ? undefined
      : makeDefaultRuntimeBundleDownloader({
          stateDir,
          platform,
          arch,
          ...(url === undefined ? { env: effectiveEnv } : { env: {} }),
          ...(url === undefined ? {} : { url }),
          ...(sha256 === undefined ? {} : { sha256 }),
          artifactDownload: options.artifactDownload ?? missingArtifactDownload,
        });
  const canEnsure =
    podmanApi !== undefined &&
    shouldManageRuntime &&
    ensureSocketPath !== undefined &&
    options.runtimeStorageDir !== undefined &&
    options.runtimeRunDir !== undefined &&
    options.runtimeConfigDir !== undefined &&
    options.providerPidPath !== undefined;
  const rootlessProbes = options.rootlessProbes ?? makeSystemRootlessProbes(effectiveEnv);
  const ensureGuard = Semaphore.makeUnsafe(1);
  const withLaunchLock = <A, E>(body: Effect.Effect<A, E>) =>
    ensureGuard.withPermits(1)(options.runtimeLock?.(body) ?? body);
  const ensureEffectFor = (
    progress?: RuntimeSetupProgress,
    runtimeBundleVersion?: string,
    prepareNativeInit = false,
  ): Effect.Effect<void, ProviderUnavailableError> =>
    canEnsure
      ? ensureRuntime({
          platform,
          arch,
          prepareNativeInit,
          ...(runtimeBinDir === undefined ? {} : { runtimeBinDir }),
          podmanApi,
          serviceRunner,
          ...(machineRunner === undefined ? {} : { machineRunner }),
          podmanBin,
          storageDir: options.runtimeStorageDir,
          runRoot: options.runtimeRunDir,
          configDir: options.runtimeConfigDir,
          socketPath: ensureSocketPath,
          pidPath: options.providerPidPath,
          ...(runtimeBundleVersion === undefined ? {} : { runtimeBundleVersion }),
          rootlessProbes,
          ...(family === "linux" && options.delegatedScopeHost !== undefined
            ? { delegatedScope: options.delegatedScopeHost }
            : {}),
          withLaunchLock: progress === undefined ? withLaunchLock : (body) => body,
          ...(options.runtimeShutdownStore === undefined
            ? {}
            : { admit: options.runtimeShutdownStore.admit }),
          ...(options.runtimeGenerationStore === undefined
            ? {}
            : { generationStore: options.runtimeGenerationStore }),
          ...(options.readinessPolicy === undefined ? {} : { readinessPolicy: options.readinessPolicy }),
          ...(progress === undefined
            ? {}
            : {
                setupProgress: {
                  helpers: (body) => progress.run("helpers", body),
                  launch: (body) => progress.run("launch", body),
                  readiness: (body) => progress.run("readiness", body),
                },
              }),
          ...(options.artifactDownload !== undefined &&
          options.nftCacheDir !== undefined &&
          runtimeBinDir !== undefined &&
          family === "linux"
            ? {
                nftProvision: {
                  download: options.artifactDownload,
                  cacheDir: options.nftCacheDir,
                  arch,
                },
              }
            : {}),
          ...(prepareNativeInit && family === "linux" && runtimeBinDir !== undefined
            ? {
                catatonitProvision: {
                  runtimeBinDir,
                  download: options.artifactDownload ?? missingArtifactDownload,
                  cacheDir: options.nftCacheDir ?? `${runtimeBinDir}/.init-downloads`,
                  arch,
                  ...(options._catatonitPackage === undefined ? {} : { package: options._catatonitPackage }),
                },
              }
            : {}),
        })
      : Effect.void;
  const physicalNetworkPlan = (plan: AppPlan): Effect.Effect<AppPlan, ProviderUnavailableError> => {
    if (!shouldManageRuntime || family !== "win32") return Effect.succeed(plan);
    if (machineRunner?.createdAt === undefined) {
      return Effect.fail(
        new ProviderUnavailableError({
          providerId,
          operation: "network",
          message: "The managed Windows Podman machine has no verifiable generation.",
          remediation: "Run `lando setup` and check `podman machine inspect lando` before starting an app.",
        }),
      );
    }
    return machineRunner.createdAt.pipe(
      Effect.flatMap((createdAt) =>
        Effect.try({
          try: () => windowsMachineNetworkPlan(plan, createdAt),
          catch: (cause) =>
            new ProviderUnavailableError({
              providerId,
              operation: "network",
              message: "The app plan refers to a different Windows Podman machine generation.",
              remediation: "Replan the app with the current Lando-managed Podman machine and retry.",
              cause,
            }),
        }),
      ),
    );
  };
  const ensureEffect = ensureEffectFor();
  const preparePlan = (plan: AppPlan) =>
    ensureEffectFor(
      undefined,
      undefined,
      Object.values(plan.services).some((service) => service.init === true),
    );
  const beforeOperation = (
    operation: ResolvedProviderOperation,
    plan?: AppPlan,
    service?: keyof AppPlan["services"],
  ) => {
    switch (operation) {
      case "restart":
      case "resume":
        return ensureEffectFor(
          undefined,
          undefined,
          service !== undefined && plan?.services[service]?.init === true,
        );
      case "run":
      case "runStream":
      case "exportVolume":
      case "importVolume":
      case "snapshotVolume":
      case "restoreVolume":
      case "importArtifact":
        return ensureEffect;
      case "readAppEnvironment":
      case "suspend":
      case "waitForExit":
      case "exec":
      case "execStream":
      case "inspect":
      case "locateVolume":
      case "volumeHolders":
      case "observeVolume":
      case "observeBoundVolume":
      case "adoptVolume":
      case "removeVolumeSnapshot":
      case "listVolumeSnapshots":
      case "listVolumes":
      case "removeVolume":
      case "copyToService":
      case "copyFromService":
      case "exportArtifact":
        return Effect.void;
      default: {
        const exhaustive: never = operation;
        return exhaustive;
      }
    }
  };
  const ensureBefore = <A, E, R>(effect: Effect.Effect<A, E, R>) => ensureEffect.pipe(Effect.andThen(effect));
  return Effect.gen(function* () {
    const shouldProbeCapabilities = options.podmanApi !== undefined || externalSocketPath !== undefined;
    const delegatedScopeHost = family === "linux" ? options.delegatedScopeHost : undefined;
    const managedServiceSpec = canEnsure
      ? buildPodmanServiceArgs({
          podmanBin,
          storageDir: options.runtimeStorageDir,
          runRoot: options.runtimeRunDir,
          configDir: options.runtimeConfigDir,
          socketPath: ensureSocketPath,
          privateRuntimeDir: undefined,
        })
      : undefined;
    const managedCapabilities =
      !shouldProbeCapabilities &&
      canEnsure &&
      managedServiceSpec !== undefined &&
      delegatedScopeHost !== undefined
        ? managedResourceControl({
            platform,
            host: delegatedScopeHost,
            pidPath: options.providerPidPath,
            spec: managedServiceSpec,
            serviceRunner,
            podmanApi,
          }).pipe(
            Effect.map((control) => withResourceControl(mvpProviderCapabilities(platform, arch), control)),
          )
        : undefined;
    const inspected =
      shouldProbeCapabilities && podmanApi !== undefined
        ? yield* inspectProviderEngine(podmanApi, platform)
        : undefined;
    const engineIdentity =
      inspected === undefined || socketPath === undefined
        ? undefined
        : podmanEngineIdentity(inspected.info, socketPath);
    const baseCapabilities =
      inspected === undefined
        ? (managedCapabilities ?? Effect.succeed(mvpProviderCapabilities(platform, arch)))
        : Effect.succeed(inspected.capabilities);
    // Only the managed Linux service can be vouched for; an external socket keeps `serviceHealth: none`.
    const { runtimeRunDir, providerPidPath } = options;
    const capabilities =
      !shouldProbeCapabilities &&
      family === "linux" &&
      runtimeBinDir !== undefined &&
      runtimeRunDir !== undefined &&
      providerPidPath !== undefined &&
      managedServiceSpec !== undefined
        ? Effect.zipWith(
            baseCapabilities,
            readInstalledVersion(runtimeBinDir).pipe(
              Effect.flatMap((installedVersion) =>
                managedNativeHealthScheduling({
                  installedVersion,
                  runRoot: runtimeRunDir,
                  pidPath: providerPidPath,
                  spec: managedServiceSpec,
                  serviceRunner,
                }),
              ),
            ),
            withNativeHealth,
          )
        : baseCapabilities;
    const { capabilities: resolvedCapabilities, logSourceBinding } = yield* capabilities.pipe(
      Effect.map((resolved) => {
        const logSourceBinding = makeProviderLogSourceBinding({
          ...(LANDO_CTX.redactor === undefined ? {} : { redactor: LANDO_CTX.redactor }),
          sourceEnv: LANDO_CTX.env,
          providerId: LANDO_CTX.providerId,
          logFileAccess: options.logFileAccess,
          helperTarget: resolved.hostProxy?.containerTargets[0],
          resolveHelper: options.resolveContainerHelper,
        });
        return {
          capabilities: {
            ...resolved,
            artifactBuild: podmanApi !== undefined && resolved.artifactBuild,
            artifactPull: podmanApi !== undefined && resolved.artifactPull,
            serviceLogSources: logSourceBinding.supported,
          },
          logSourceBinding,
        };
      }),
    );
    const execHelper = {
      resolveContainerHelper: options.resolveContainerHelper,
      helperTarget: resolvedCapabilities.hostProxy?.containerTargets[0],
    };
    const planState = makeProviderPlanState({
      ...(engineIdentity === undefined ? {} : { engineIdentity }),
      ctx: LANDO_CTX,
      userDataRoot: options.userDataRoot,
      ...(podmanApi === undefined
        ? {}
        : {
            api: podmanApi,
            pullHelperImage: (ref) =>
              runtimePullImage(podmanApi, ref, {
                ctx: LANDO_CTX,
                dialect: libpodPullDialect,
                policy: "missing",
              }),
          }),
      ...(socketPath === undefined
        ? {}
        : { endpointNamespace: socketPath.startsWith("/") ? `unix://${socketPath}` : socketPath }),
      capabilities: resolvedCapabilities,
      redactor: redactorFor(LANDO_CTX),
      volumeCreationLabels: podmanVolumeCreationLabels,
      providerId,
      providerName: "provider-lando",
      ...(options.appliedPlanState === undefined ? {} : { appliedPlanState: options.appliedPlanState }),
      sanitizeAppliedPlan: options.sanitizeAppliedPlan,
      load: loadAppliedPlanStrict,
      persist: persistAppliedPlan,
      remove: removeAppliedPlan,
    });
    const providerBringDown = planState.bringDownWith(podmanApi === undefined ? {} : { api: podmanApi });
    const { appliedPlans } = planState;
    const plans = appliedPlans.plans;
    const resolvePlan = appliedPlans.resolvePlan;

    const freshPlanForTeardown = Effect.fnUntraced(function* (
      target: Parameters<RuntimeProviderShape["bringDown"]>[0],
      requireReceipt: boolean,
    ): Effect.fn.Return<AppPlan | undefined, ProviderUnavailableError | AppliedStateVersionError> {
      const state = options.appliedPlanState;
      if (state === undefined) {
        if (!requireReceipt) return target.plan ?? (yield* resolvePlan(target.app));
        return yield* Effect.fail(
          new ProviderUnavailableError({
            providerId,
            operation: "quiesceForFileSync",
            message: "Durable applied app state is unavailable; running writers cannot be verified.",
            remediation: "Recover the applied provider state before stopping an app with file sync.",
          }),
        );
      }
      const prior = yield* inspectAppliedPlan(state, target.app);
      if (prior.status === "unreadable" || prior.status === "newer-version")
        return yield* Effect.fail(
          appliedStateInspectError({
            providerId,
            layout: "per-app",
            read: prior,
            appId: target.app,
          }),
        );
      if (requireReceipt && prior.status === "missing") {
        return yield* Effect.fail(
          new ProviderUnavailableError({
            providerId,
            operation: "applied-state.teardown",
            message: "The applied app plan cannot be verified before teardown.",
            remediation: "Recover the saved applied plan and retry without changing app volumes.",
          }),
        );
      }
      if (prior.status === "missing") return target.plan;
      if (target.plan !== undefined && prior.plan.root !== target.plan.root) {
        return yield* Effect.fail(
          new ProviderUnavailableError({
            providerId,
            operation: "applied-state.teardown",
            message: "The saved applied app plan belongs to a different app root.",
            remediation: "Inspect the applied plan and retry from the original app directory.",
          }),
        );
      }
      return prior.plan;
    });
    const hydratePlansFromDisk =
      options.appliedPlanState === undefined || options.appliedPlanStateDir === undefined
        ? Effect.void
        : listAppliedPlans(options.appliedPlanState, options.appliedPlanStateDir).pipe(
            Effect.tap(({ plans: diskPlans }) =>
              Effect.sync(() => {
                plans.clear();
                for (const diskPlan of diskPlans) {
                  plans.set(diskPlan.id, diskPlan);
                }
              }),
            ),
            Effect.asVoid,
          );

    const processRunnerOption =
      options.processRunner === undefined ? yield* Effect.serviceOption(ProcessRunner) : undefined;
    const processRunner =
      options.processRunner ?? (processRunnerOption?._tag === "Some" ? processRunnerOption.value : undefined);
    // A caller that injects host probes owns every host fact, including the user manager.
    const userManagerHost =
      options.userManagerHost ??
      (options.rootlessProbes === undefined
        ? makeSystemUserManagerHost(existsSync, processRunner, effectiveEnv)
        : undefined);
    const setupAccountUser = userManagerHost?.account()?.user ?? resolveProcessUserName(effectiveEnv);
    const windowsStdinOptions =
      processRunner === undefined
        ? undefined
        : { podmanBin, connectionName: `${MANAGED_MACHINE_NAME}-root`, processRunner };
    const shouldUseWindowsStdinCli = (command: Parameters<typeof runtimeExec>[2]) =>
      family === "win32" &&
      shouldManageRuntime &&
      command.stdinStream !== undefined &&
      command.tty !== true &&
      command.terminalSize === undefined &&
      command.terminalResize === undefined;
    const missingWindowsStdinRunner = (target: Parameters<typeof runtimeExec>[1]) =>
      new ServiceExecError({
        providerId: "lando",
        operation: "exec",
        service: target.service,
        message: "Managed Windows Podman stdin execution requires ProcessRunner.",
        remediation: "Retry with the standard Lando runtime layer that provides ProcessRunner.",
      });
    const privateRuntimeDir =
      shouldManageRuntime && family === "linux" && options.runtimeRunDir !== undefined
        ? yield* resolveManagedRuntimeDir(dirname(options.runtimeRunDir))
        : undefined;
    const managedRuntimeStatusDeps =
      shouldManageRuntime &&
      managedSocketPath !== undefined &&
      options.runtimeStorageDir !== undefined &&
      options.runtimeRunDir !== undefined &&
      options.runtimeConfigDir !== undefined &&
      options.providerPidPath !== undefined
        ? {
            ...(podmanApi === undefined ? {} : { podmanApi }),
            serviceRunner,
            spec: buildPodmanServiceArgs({
              podmanBin,
              storageDir: options.runtimeStorageDir,
              runRoot: options.runtimeRunDir,
              configDir: options.runtimeConfigDir,
              socketPath: managedSocketPath,
              privateRuntimeDir,
            }),
            pidPath: options.providerPidPath,
          }
        : undefined;
    const runtimeServiceStatus =
      managedRuntimeStatusDeps === undefined
        ? probeRuntimeSocketStatus(podmanApi)
        : probeRuntimeServiceStatus(managedRuntimeStatusDeps);
    const managedRuntimeServicePaths =
      shouldManageRuntime &&
      runtimeBinDir !== undefined &&
      managedSocketPath !== undefined &&
      options.runtimeStorageDir !== undefined &&
      options.runtimeRunDir !== undefined &&
      options.runtimeConfigDir !== undefined &&
      options.providerPidPath !== undefined
        ? {
            platform,
            runtimeBinDir,
            runtimeStorageDir: options.runtimeStorageDir,
            runtimeRunDir: options.runtimeRunDir,
            runtimeConfigDir: options.runtimeConfigDir,
            providerSocketPath: managedSocketPath,
            providerPidPath: options.providerPidPath,
          }
        : undefined;
    const apiOptions = podmanApi === undefined ? {} : { api: podmanApi };
    let reconcileAfterServiceLifecycle: (
      plan: AppPlan,
      target: Parameters<typeof runtimePostServiceLifecycle>[1],
    ) => Effect.Effect<void, ProviderError> = () => Effect.void;
    const resolvedOps = bindResolvedProviderOps(planState, {
      readAppEnvironment: (target, names) =>
        readAppEnvironment(target, names, { api: podmanApi, ctx: LANDO_CTX }),
      ctx: LANDO_CTX,
      noPlanError: makeNoPlanError,
      before: beforeOperation,
      service: {
        restart: (plan, target) =>
          withGlobalPublishedLifecycle(
            String(plan.id),
            "restart",
            Effect.gen(function* () {
              const refreshGlobal = shouldManageRuntime && family === "win32" && String(plan.id) === "global";
              const currentPlan = refreshGlobal
                ? yield* freshPlanForTeardown({ app: target.app, plan }, true)
                : plan;
              if (
                refreshGlobal &&
                (currentPlan === undefined || currentPlan.services[target.service] === undefined)
              )
                return yield* Effect.fail(
                  new ProviderUnavailableError({
                    providerId,
                    operation: "restart",
                    message: "The global service is absent from the saved applied plan.",
                    remediation: "Inspect the applied global service state and retry after it is reconciled.",
                  }),
                );
              const activePlan = currentPlan ?? plan;
              yield* runtimePostServiceLifecycle(activePlan, target, "restart", {
                ...apiOptions,
                ctx: LANDO_CTX,
              });
              return yield* reconcileAfterServiceLifecycle(activePlan, target);
            }),
          ),
        resume: (target, identity) =>
          withGlobalPublishedLifecycle(
            String(target.app),
            "resume",
            Effect.suspend(() =>
              runtimePostExactServiceLifecycle(target, identity, "start", {
                ...apiOptions,
                ctx: LANDO_CTX,
              }),
            ),
          ),
        suspend: (target, identity) =>
          withGlobalPublishedLifecycle(
            String(target.app),
            "suspend",
            Effect.suspend(() =>
              runtimePostExactServiceLifecycle(target, identity, "stop", {
                ...apiOptions,
                ctx: LANDO_CTX,
              }),
            ),
          ),
        waitForExit: (plan, target, waitOptions) =>
          runtimeWaitForExit(plan, target, {
            ...apiOptions,
            ctx: LANDO_CTX,
            dialect: libpodWaitDialect,
            ...(waitOptions?.signal === undefined ? {} : { signal: waitOptions.signal }),
          }),
        exec: (plan, target, command) =>
          shouldUseWindowsStdinCli(command)
            ? windowsStdinOptions === undefined
              ? Effect.fail(missingWindowsStdinRunner(target))
              : windowsStdinExec(plan, target, command, windowsStdinOptions)
            : runtimeExec(plan, target, command, {
                ...apiOptions,
                ctx: LANDO_CTX,
                ...execHelper,
              }),
        execStream: (plan, target, command) =>
          shouldUseWindowsStdinCli(command)
            ? windowsStdinOptions === undefined
              ? Stream.fail(missingWindowsStdinRunner(target))
              : windowsStdinExecStream(plan, target, command, windowsStdinOptions)
            : runtimeExecStream(plan, target, command, {
                ...apiOptions,
                ctx: LANDO_CTX,
                ...execHelper,
              }),
        inspect: Effect.fnUntraced(function* (plan, target) {
          const physical = yield* physicalNetworkPlan(plan);
          return yield* runtimeInspect(physical, target, { ...apiOptions, ctx: LANDO_CTX });
        }),
      },
    });

    const recoveryRequest = podmanApi?.request;
    const recoveryCreatedAt = machineRunner?.createdAt;
    const recoverySnapshot = machineRunner?.publishedRuleSnapshot;
    const recoveryHostOwners = machineRunner?.hostPortOwners;
    const recoveryDeleteRule = machineRunner?.deletePublishedRule;
    const recoveryState = options.appliedPlanState;
    const publishedRecovery =
      shouldManageRuntime &&
      family === "win32" &&
      recoveryRequest !== undefined &&
      recoveryCreatedAt !== undefined &&
      recoverySnapshot !== undefined &&
      recoveryHostOwners !== undefined &&
      recoveryDeleteRule !== undefined &&
      recoveryState !== undefined
        ? makeWindowsPublishedRecovery({
            stateStore: recoveryState,
            machineCreated: recoveryCreatedAt,
            guestSnapshot: recoverySnapshot.pipe(
              Effect.flatMap((snapshot) =>
                snapshot === undefined
                  ? Effect.fail(new Error("The managed machine is not WSL."))
                  : Effect.succeed(snapshot),
              ),
            ),
            hostPortOwners: recoveryHostOwners,
            deleteRule: recoveryDeleteRule,
            facts: Effect.fn("ProviderLando.publishedPortFacts")(function* (containerId) {
              const request = recoveryRequest;
              const containerResponse = yield* request({
                method: "GET",
                path: `/containers/${encodeURIComponent(containerId)}/json`,
              });
              if (containerResponse.status < 200 || containerResponse.status >= 300)
                return yield* Effect.fail(new Error("Published container inspect failed."));
              const container = yield* Effect.try({
                try: (): unknown => JSON.parse(containerResponse.body),
                catch: (cause) => cause,
              });
              const networks = (container as { NetworkSettings?: { Networks?: Record<string, unknown> } })
                .NetworkSettings?.Networks;
              const [networkName] = networks === undefined ? [] : Object.keys(networks);
              if (networkName === undefined)
                return yield* Effect.fail(new Error("Published network is missing."));
              const [networkResponse, allNetworksResponse, machineCreated, guest] = yield* Effect.all([
                request({ method: "GET", path: `/networks/${encodeURIComponent(networkName)}` }),
                request({ method: "GET", path: WINDOWS_COMPAT_NETWORK_LIST_PATH }),
                recoveryCreatedAt,
                recoverySnapshot,
              ]);
              if (
                networkResponse.status < 200 ||
                networkResponse.status >= 300 ||
                allNetworksResponse.status < 200 ||
                allNetworksResponse.status >= 300 ||
                guest === undefined
              )
                return yield* Effect.fail(new Error("Published network ownership metadata is unavailable."));
              return yield* Effect.try({
                try: () =>
                  publishedFactsFromCompatResponses({
                    containerBody: containerResponse.body,
                    networkBody: networkResponse.body,
                    networkListBody: allNetworksResponse.body,
                    machineCreated,
                    kernelBootId: guest.kernelBootId,
                  }),
                catch: (cause) =>
                  new ProviderUnavailableError({
                    providerId: LANDO_CTX.providerId,
                    operation: "publishedPortFacts",
                    message: "Podman returned invalid published-port ownership metadata.",
                    remediation: "Inspect the Lando-owned published container and retry.",
                    cause,
                  }),
              });
            }),
          })
        : undefined;
    const reconcilePublishedServices = Effect.fn("ProviderLando.reconcilePublishedServices")(function* (
      physicalPlan: AppPlan,
      onlyService?: Parameters<typeof runtimePostServiceLifecycle>[1]["service"],
    ): Effect.fn.Return<void, ProviderError> {
      if (publishedRecovery === undefined || recoverySnapshot === undefined) return;
      const snapshot = yield* recoverySnapshot;
      if (snapshot === undefined) return;
      for (const service of Object.values(physicalPlan.services)) {
        if (onlyService !== undefined && service.name !== onlyService) continue;
        if (
          !supportsWindowsPublishedRecovery({
            networking: physicalPlan.networking,
            attachments: landoServiceNetworkAttachments(physicalPlan, service),
            endpoints: service.endpoints,
          })
        )
          continue;
        const inspected = yield* runtimeInspect(
          physicalPlan,
          { app: physicalPlan.id, service: service.name },
          { ...apiOptions, ctx: LANDO_CTX },
        );
        if (inspected.containerId === undefined) {
          return yield* Effect.fail(
            new ProviderUnavailableError({
              providerId: LANDO_CTX.providerId,
              operation: "reconcilePublishedPorts",
              message: "The running published container has no provider identity.",
              remediation: "Retry after inspecting the Lando-owned Podman container.",
            }),
          );
        }
        yield* publishedRecovery.reconcileAndRecord(inspected.containerId);
      }
    });
    reconcileAfterServiceLifecycle = (plan, target) =>
      physicalNetworkPlan(plan).pipe(
        Effect.flatMap((physicalPlan) => reconcilePublishedServices(physicalPlan, target.service)),
      );
    const occupiedPublishPorts =
      shouldManageRuntime && family === "win32" ? machineRunner?.occupiedPublishPorts : undefined;
    const matchingMachinePorts = machineRunner?.matchingPublishPorts;
    const apiRequest = podmanApi?.request;
    const legacyMatchingPublishPorts = Effect.fnUntraced(function* (
      containerId: string,
      ports: ReadonlyArray<number>,
    ) {
      if (apiRequest === undefined || matchingMachinePorts === undefined) return [];
      const response = yield* apiRequest({
        method: "GET",
        path: `/containers/${encodeURIComponent(containerId)}/json`,
      });
      if (response.status < 200 || response.status >= 300) return [];
      const inspected: unknown = yield* Effect.try({
        try: () => JSON.parse(response.body),
        catch: (cause) =>
          new ProviderUnavailableError({
            providerId: ProviderId.make("lando"),
            operation: "matchingPublishPorts",
            message: "Podman returned invalid container network metadata.",
            cause,
            remediation:
              "Install or start the `lando` provider and confirm it can perform `matchingPublishPorts`.",
          }),
      });
      if (
        typeof inspected !== "object" ||
        inspected === null ||
        !("Id" in inspected) ||
        inspected.Id !== containerId ||
        !("NetworkSettings" in inspected) ||
        typeof inspected.NetworkSettings !== "object" ||
        inspected.NetworkSettings === null ||
        !("Networks" in inspected.NetworkSettings) ||
        typeof inspected.NetworkSettings.Networks !== "object" ||
        inspected.NetworkSettings.Networks === null
      )
        return [];
      const addresses = Object.values(inspected.NetworkSettings.Networks).flatMap((network) =>
        typeof network === "object" &&
        network !== null &&
        "IPAddress" in network &&
        typeof network.IPAddress === "string"
          ? [network.IPAddress]
          : [],
      );
      return yield* matchingMachinePorts(ports, addresses);
    });
    const matchingPublishPorts =
      shouldManageRuntime &&
      family === "win32" &&
      matchingMachinePorts !== undefined &&
      apiRequest !== undefined
        ? (containerId: string, ports: ReadonlyArray<number>) =>
            withWindowsPublishedLifecycle(
              "matchingPublishPorts",
              Effect.gen(function* () {
                const snapshot = recoverySnapshot === undefined ? undefined : yield* recoverySnapshot;
                return publishedRecovery !== undefined && snapshot !== undefined
                  ? yield* publishedRecovery.matchingPorts(containerId, ports)
                  : yield* legacyMatchingPublishPorts(containerId, ports);
              }),
            )
        : undefined;
    const appliedPlanState = options.appliedPlanState;
    const windowsSyncImage = volumeWitnessImage.ref;
    const windowsSyncTargets =
      shouldManageRuntime &&
      family === "win32" &&
      appliedPlanState !== undefined &&
      podmanApi?.request !== undefined
        ? makeWindowsSyncTargetOperations(podmanApi, appliedPlanState, (image) =>
            runtimePullImage(podmanApi, image, {
              ctx: LANDO_CTX,
              dialect: libpodPullDialect,
              policy: "missing",
            }).pipe(
              Effect.asVoid,
              mapFailures((cause) =>
                cause instanceof ProviderUnavailableError
                  ? cause
                  : new ProviderUnavailableError({
                      providerId: "lando",
                      operation: "prepareFileSyncTargets",
                      message: "Could not prepare the pinned Windows sync helper image.",
                      remediation: "Retry after checking the managed Podman image store.",
                      cause,
                    }),
              ),
            ),
          )
        : undefined;
    const provider: RuntimeProviderWithContainerEvents = {
      ...RuntimeProvider.of({
        id: "lando",
        displayName: "Lando Runtime Provider",
        version: "0.0.0",
        platform,
        runtimeIdentity: socketPath ?? `lando:${platform}`,
        ...(engineIdentity === undefined ? {} : { engineIdentity }),
        capabilities: {
          ...resolvedCapabilities,
          ...(windowsSyncTargets === undefined ? {} : { fileSyncTargets: "prepared-volume" as const }),
        },
        isAvailable: Effect.succeed(true),
        appliedPlans:
          options.appliedPlanState === undefined || options.appliedPlanStateDir === undefined
            ? Effect.succeed([])
            : listAppliedPlans(options.appliedPlanState, options.appliedPlanStateDir).pipe(
                Effect.map(({ plans }) => plans),
              ),
        ensureReady: ensureEffect,
        ...(family === "win32" && appliedPlanState !== undefined && podmanApi !== undefined
          ? {
              inspectAppliedFileSync: (plan: AppPlan) =>
                inspectAppliedFileSync(appliedPlanState, podmanApi, plan),
              ...(windowsSyncTargets === undefined
                ? {}
                : {
                    prepareFileSyncTargets: (plan: AppPlan) =>
                      ensureEffect.pipe(
                        Effect.andThen(prepareWindowsSyncTargets(plan, windowsSyncImage, windowsSyncTargets)),
                        Effect.map(({ targets }) => ({
                          targets: targets.map(({ session, endpoint, permissions }) => ({
                            session,
                            endpoint: {
                              _tag: "container" as const,
                              containerId: endpoint.containerId,
                              path: endpoint.path,
                              volumeName: endpoint.volumeName,
                              permissions,
                            },
                          })),
                        })),
                      ),
                    quiesceRetainedFileSync: Effect.fn("LandoProvider.quiesceRetainedFileSync")(function* (
                      plan: AppPlan,
                    ) {
                      const sessions = verifiedFileSyncSessions(plan);
                      if (sessions === undefined)
                        return yield* Effect.fail(
                          new ProviderUnavailableError({
                            providerId: "lando",
                            operation: "quiesceRetainedFileSync",
                            message: "Retained sync plan cannot be verified.",
                            remediation: "Restore the recorded app plan before retrying retained cleanup.",
                          }),
                        );
                      const specs = sessions.map((session) => ({
                        session,
                        permissions: windowsSyncPermissionsForUser(plan.services[session.service]?.user),
                      }));
                      if (specs.some(({ permissions }) => permissions === undefined))
                        return yield* Effect.fail(
                          new ProviderUnavailableError({
                            providerId: "lando",
                            operation: "quiesceRetainedFileSync",
                            message: "Retained sync helper ownership has an unsupported service user.",
                            remediation: "Restore the recorded numeric service user before retrying cleanup.",
                          }),
                        );
                      const preparedVolumeNames: string[] = [];
                      const targets = yield* Effect.forEach(specs, ({ session, permissions }) => {
                        if (permissions === undefined)
                          return Effect.fail(
                            new ProviderUnavailableError({
                              providerId: "lando",
                              operation: "quiesceRetainedFileSync",
                              message: "Retained sync helper identity is incomplete.",
                              remediation: "Restore the saved app plan before retrying cleanup.",
                            }),
                          );
                        return inspectWindowsSyncHelper(podmanApi, appliedPlanState, {
                          appId: String(plan.id),
                          appName: plan.name,
                          service: String(session.service),
                          mountKey: session.mountKey,
                          image: windowsSyncImage,
                          owner: permissions.owner,
                          group: permissions.group,
                        }).pipe(
                          Effect.map((owned) => {
                            const volumeName = session.target._tag === "volume" ? session.target.name : "";
                            if (owned !== undefined) preparedVolumeNames.push(volumeName);
                            return {
                              volumeName,
                              ...(owned !== undefined && "containerId" in owned
                                ? { containerId: owned.containerId }
                                : {}),
                            };
                          }),
                        );
                      });
                      yield* quiesceRetainedWindowsSyncWriters(podmanApi, plan, targets);
                      return { preparedVolumeNames };
                    }),
                    disposeFileSyncTargets: Effect.fn("LandoProvider.disposeFileSyncTargets")(function* (
                      plan: AppPlan,
                    ) {
                      const sessions = verifiedFileSyncSessions(plan);
                      if (sessions === undefined)
                        return yield* Effect.fail(
                          new ProviderUnavailableError({
                            providerId: "lando",
                            operation: "disposeFileSyncTargets",
                            message: "The applied accelerated mount plan cannot be verified for cleanup.",
                            remediation: "Restore the saved app plan before retrying sync cleanup.",
                          }),
                        );
                      const owned = sessions.map((session) => ({
                        session,
                        permissions: windowsSyncPermissionsForUser(plan.services[session.service]?.user),
                      }));
                      if (owned.some(({ permissions }) => permissions === undefined))
                        return yield* Effect.fail(
                          new ProviderUnavailableError({
                            providerId: "lando",
                            operation: "disposeFileSyncTargets",
                            message: "Saved sync helper ownership has an unsupported service user.",
                            remediation: "Restore the applied numeric service user before retrying cleanup.",
                          }),
                        );
                      for (const { session, permissions } of owned) {
                        if (permissions === undefined)
                          return yield* Effect.fail(
                            new ProviderUnavailableError({
                              providerId: "lando",
                              operation: "disposeFileSyncTargets",
                              message: "Saved sync helper owner was lost.",
                              remediation: "Restore the applied plan and retry cleanup.",
                            }),
                          );
                        yield* removeWindowsSyncHelper(
                          podmanApi,
                          appliedPlanState,
                          {
                            appId: String(plan.id),
                            appName: plan.name,
                            service: String(session.service),
                            mountKey: session.mountKey,
                            image: windowsSyncImage,
                            owner: permissions.owner,
                            group: permissions.group,
                          },
                          { removeVolume: true },
                        );
                      }
                    }),
                  }),
            }
          : {}),
        ...(occupiedPublishPorts === undefined ? {} : { occupiedPublishPorts }),
        ...(matchingPublishPorts === undefined ? {} : { matchingPublishPorts }),
        ...(shouldManageRuntime && family === "win32" && stateDir !== undefined
          ? {
              openHostProxyBridge: makeWindowsHostProxyBridge({
                podmanBin,
                stateDir,
                machineName: MANAGED_MACHINE_NAME,
              }),
            }
          : {}),
        ...(shouldManageRuntime && family !== "linux" && stateDir !== undefined
          ? {
              openAgentSocketBridge: makeMachineSshBridge({
                podmanBin,
                stateDir,
                machineName: MANAGED_MACHINE_NAME,
                sshBinary: family === "win32" ? "ssh.exe" : "ssh",
                providerId: "lando",
                ...(options.machineSshBridgeHost === undefined ? {} : { host: options.machineSshBridgeHost }),
              }).openAgentSocketBridge,
            }
          : {}),
        ...resolvedOps,
        planHostChanges: Effect.fn("RuntimeProvider.planHostChanges")(function* () {
          if (shouldManageRuntime && family === "linux") {
            if (managedSocketPath !== undefined) {
              const overLimit = validateManagedSocketPathLength(managedSocketPath, {
                operation: "plan-setup",
              });
              if (overLimit !== undefined) {
                return yield* Effect.fail(overLimit);
              }
            }
            return yield* planPrerequisiteHostChanges({
              platform,
              host: options.linuxHostRelease ?? readLinuxHostRelease(),
              probes: rootlessProbes,
              user: setupAccountUser,
              hasSystemd: hasHostSystemd(),
              ...(userManagerHost === undefined ? {} : { userManager: userManagerHost }),
            });
          }
          if (
            shouldManageRuntime &&
            family === "win32" &&
            process.platform === "win32" &&
            Bun.which("ssh.exe") === null
          ) {
            return yield* Effect.fail(
              new ProviderUnavailableError({
                providerId: "lando",
                operation: "plan-setup",
                message: "Windows OpenSSH Client is required for Lando container-to-host commands.",
                remediation:
                  "Install Windows OpenSSH Client in Settings > System > Optional features, then rerun `lando setup`.",
              }),
            );
          }
          return [];
        }),
        setup: Effect.fn("RuntimeProvider.setup")(function* (setupOptions) {
          const smokeEnabled = Reflect.get(setupOptions.setupFlags ?? {}, "smoke") === true;
          const result = yield* setupProviderLando({
            withRuntimeLock: withLaunchLock,
            endpointOwnership: shouldManageRuntime ? "managed" : "external",
            env: effectiveEnv,
            ...(podmanApi === undefined ? {} : { podmanApi }),
            ...(options.podmanCommand === undefined ? {} : { podmanCommand: options.podmanCommand }),
            ...(options.podmanMachine === undefined ? {} : { podmanMachine: options.podmanMachine }),
            ...(options.artifactDownload === undefined ? {} : { artifactDownload: options.artifactDownload }),
            ...(shouldManageRuntime &&
            options.artifactDownload !== undefined &&
            options.nftCacheDir !== undefined
              ? {
                  nftArtifactDownload: options.artifactDownload,
                  nftCacheDir: options.nftCacheDir,
                }
              : {}),
            platform,
            arch,
            ...(() => {
              if (!shouldManageRuntime) return {};
              const setupRuntimeBundleDownloader =
                setupOptions.runtimeBundleUrl === undefined
                  ? (options.runtimeBundleDownloader ??
                    makeSetupRuntimeBundleDownloader(undefined, undefined))
                  : makeSetupRuntimeBundleDownloader(
                      setupOptions.runtimeBundleUrl,
                      setupOptions.runtimeBundleSha256,
                    );
              return setupRuntimeBundleDownloader === undefined
                ? {}
                : { runtimeBundleDownloader: setupRuntimeBundleDownloader };
            })(),
            ...(stateDir === undefined ? {} : { stateDir }),
            ...(!shouldManageRuntime || runtimeBinDir === undefined ? {} : { runtimeBinDir }),
            ...(!shouldManageRuntime || options.runtimeConfigDir === undefined
              ? {}
              : { runtimeConfigDir: options.runtimeConfigDir }),
            ...(socketPath === undefined ? {} : { socketPath }),
            ...(skipSetupSocketProbe ? { skipSocketProbe: true } : {}),
            ...(smokeEnabled && canEnsure ? { smoke: true } : {}),
            ...(canEnsure
              ? {
                  managedRuntimeSetup: Effect.fn("ProviderLando.managedRuntimeSetup")(function* (
                    progress: RuntimeSetupProgress,
                  ) {
                    if (family === "linux") {
                      yield* progress.run(
                        "prerequisites",
                        applyPrerequisiteHostChanges(setupOptions.hostChanges).pipe(
                          Effect.andThen(
                            Effect.suspend(() => {
                              const failure = classifyRootlessFailure(rootlessProbes.probe(), undefined, {
                                hasSystemd: hasHostSystemd(),
                              });
                              return failure === undefined ? Effect.void : Effect.fail(failure);
                            }),
                          ),
                        ),
                      );
                    }
                    yield* ensureEffectFor(progress, progress.runtimeBundleVersion, true);
                    const { runtimeRunDir: runRoot, providerPidPath: pidPath } = options;
                    const setupScheduledHealth =
                      family === "linux" &&
                      runRoot !== undefined &&
                      pidPath !== undefined &&
                      runtimeSchedulesNativeHealth(progress.runtimeBundleVersion)
                        ? readRuntimePid(pidPath).pipe(
                            Effect.flatMap((pid) =>
                              pid === undefined
                                ? Effect.succeed(false)
                                : serviceSchedulesNativeHealth({ runRoot, pidPath }, pid, serviceRunner),
                            ),
                          )
                        : Effect.succeed(false);
                    if (smokeEnabled) {
                      // Setup can start a user manager and relaunch the runtime after bootstrap.
                      const smokeCapabilities =
                        managedCapabilities === undefined ? resolvedCapabilities : yield* managedCapabilities;
                      yield* progress.run(
                        "smoke",
                        Effect.scoped(
                          runSmokeReadinessProbe({
                            podmanApi,
                            resourceLimits:
                              smokeCapabilities.composeKnobs?.supported.includes("deploy.resources") === true,
                            // Judged on the runtime setup just installed and launched, which must
                            // also have acknowledged that it schedules checks.
                            scheduledHealth: yield* setupScheduledHealth,
                            ...(options.smokeRetryPolicy === undefined
                              ? {}
                              : { retryPolicy: options.smokeRetryPolicy }),
                          }),
                        ),
                      );
                    }
                  }),
                }
              : { readinessCheck: ensureEffect }),
            ...(options.eventService === undefined ? {} : { eventService: options.eventService }),
          });
          runtimeVersion = result.podmanVersion;
          bundleVersion = result.runtimeBundleVersion;
        }),
        getStatus: rejectIntelMacHost(platform, arch).pipe(
          Effect.andThen(
            providerStatus({
              api: podmanApi,
              platform: family,
              machine: machineRunner,
              ...(options.runtimeShutdownStore === undefined
                ? {}
                : { receipt: options.runtimeShutdownStore.read }),
              managedPaths:
                canEnsure && runtimeBinDir !== undefined
                  ? {
                      runtimeBinDir,
                      providerSocketPath: ensureSocketPath,
                      providerPidPath: options.providerPidPath,
                    }
                  : undefined,
            }),
          ),
        ),
        getVersions: Effect.sync(() => ({
          provider: "0.0.0",
          ...(runtimeVersion === undefined ? {} : { runtime: runtimeVersion }),
          ...(bundleVersion === undefined ? {} : { bundle: bundleVersion }),
        })),
        buildArtifact:
          podmanApi === undefined
            ? () => Effect.fail(makeUnavailable("buildArtifact"))
            : (spec) =>
                ensureBefore(
                  buildContainerArtifact(spec, {
                    providerId: LANDO_CTX.providerId,
                    api: podmanApi,
                    sourceEnv: LANDO_CTX.env,
                  }),
                ),
        pullArtifact:
          podmanApi === undefined
            ? () => Effect.fail(makeUnavailable("pullArtifact"))
            : (spec) =>
                ensureBefore(
                  runtimePullImage(podmanApi, spec.ref, {
                    ctx: LANDO_CTX,
                    dialect: libpodPullDialect,
                    ...(spec.policy === undefined ? {} : { policy: spec.policy }),
                    ...(spec.platform === undefined ? {} : { platform: spec.platform }),
                    publish: (event) =>
                      options.eventService?.publish(event).pipe(Effect.catch(() => Effect.void)) ??
                      Effect.void,
                  }).pipe(
                    Effect.map((result) => ({
                      providerId,
                      ref: result.ref,
                      ...(result.digest === undefined ? {} : { digest: result.digest }),
                    })),
                  ),
                ),
        removeArtifact: (request) =>
          podmanApi === undefined
            ? Effect.fail(makeUnavailable("removeArtifact"))
            : removeContainerArtifact(podmanApi, request, LANDO_CTX),
        listArtifacts: (selector) =>
          podmanApi === undefined
            ? Effect.fail(makeUnavailable("listArtifacts"))
            : listContainerArtifacts(podmanApi, selector, LANDO_CTX),
        adoptDataRoot: Effect.fn("RuntimeProvider.adoptDataRoot")(function* (plan, witness) {
          if (plan.identity?.dataRoot === undefined) return;
          const previous = yield* appliedPlans.resolveMutationPlan(plan.id);
          if (previous === undefined || previous.identity?.dataRoot !== undefined) return;
          yield* planState.ownership.adopt(
            yield* physicalNetworkPlan(plan),
            yield* physicalNetworkPlan(previous),
            witness,
          );
        }),
        healthyDependencyContinuation: true,
        apply: Effect.fn("RuntimeProvider.apply")(function* (plan, applyOptions) {
          yield* validateHealthcheckExecution(plan, applyOptions.executeReadinessAttempt);
          const previous = yield* appliedPlans.resolveMutationPlan(plan.id);
          yield* preparePlan(plan);
          const physicalPlan = yield* physicalNetworkPlan(plan);
          const previousPhysicalPlan =
            previous === undefined ? undefined : yield* physicalNetworkPlan(previous);
          const adoptionReceipts = yield* planState.ownership.prepare(physicalPlan, previousPhysicalPlan);
          const result = yield* withGlobalPublishedLifecycle(
            String(plan.id),
            "apply",
            runtimeBringUp(physicalPlan, {
              adoptionReceipts,
              ...(applyOptions.executeReadinessAttempt === undefined
                ? {}
                : { executeReadinessAttempt: applyOptions.executeReadinessAttempt }),
              ...(podmanApi === undefined
                ? {}
                : {
                    api: podmanApi,
                    ensureImage: makeEnsureImage(podmanApi, {
                      ctx: LANDO_CTX,
                      dialect: libpodPullDialect,
                    }),
                  }),
              ctx: LANDO_CTX,
              ...execHelper,
              startFailureRemediation: makeLandoStartFailureRemediation(platform),
              platform,
              ...(socketPath === undefined ? {} : { daemonUrl: socketPath }),
              userDataRoot: options.userDataRoot ?? effectiveEnv.LANDO_USER_DATA_ROOT,
              ...(options.eventService === undefined ? {} : { eventService: options.eventService }),
              ...(applyOptions.signal === undefined ? {} : { signal: applyOptions.signal }),
              ...(applyOptions.resolveServiceEnvironment === undefined
                ? {}
                : { resolveServiceEnvironment: applyOptions.resolveServiceEnvironment }),
              reconcile: applyOptions.reconcile,
              onVolumeCreated: applyOptions.onVolumeCreated,
              continueHealthyDependency: applyOptions.continueHealthyDependency,
              completionPlan: applyOptions.completionPlan ?? applyOptions.recordedPlan ?? plan,
            }).pipe(
              Effect.tap(() => planState.removeOrphanedNetworks(physicalPlan, previousPhysicalPlan)),
              Effect.tap(() => rememberAppliedPlan(appliedPlans, plan, applyOptions)),
              Effect.tap(() => reconcilePublishedServices(physicalPlan)),
            ),
          );
          return result;
        }),
        quiesceForFileSync: (target) =>
          withGlobalPublishedLifecycle(
            String(target.app),
            "quiesceForFileSync",
            Effect.gen(function* () {
              const plan = yield* freshPlanForTeardown(target, true);
              if (plan === undefined) {
                return yield* Effect.fail(
                  new ProviderUnavailableError({
                    providerId,
                    operation: "quiesceForFileSync",
                    message: "The applied app plan is unavailable; running writers cannot be verified.",
                    remediation:
                      "Recover the applied provider state before destroying an app with file sync.",
                  }),
                );
              }
              const physicalPlan = yield* physicalNetworkPlan(plan);
              return yield* runtimeBringDown(physicalPlan, {
                adoptionReceipts: yield* planState.ownership.receiptsFor(physicalPlan),
                ...(podmanApi === undefined ? {} : { api: podmanApi }),
                ctx: LANDO_CTX,
                volumes: false,
                purgeCaches: false,
              }).pipe(
                Effect.tap(() => reapPlanExecConmons(runtimeBinDir, physicalPlan)),
                Effect.map(({ receipts, shutdownObservations }) => ({
                  containers: receipts,
                  shutdownObservations,
                })),
              );
            }),
          ),
        cleanupOwnedResources: planState.cleanupOwnedResources,
        bringDown: (target, bringDownOptions) =>
          withGlobalPublishedLifecycle(
            String(target.app),
            "bringDown",
            Effect.gen(function* () {
              const plan = yield* freshPlanForTeardown(target, false);
              if (plan === undefined) return BRING_DOWN_NO_OP;
              const physicalPlan = yield* physicalNetworkPlan(plan);
              return yield* providerBringDown.app(
                { app: target.app, plan: physicalPlan, options: bringDownOptions },
                reapPlanExecConmons(runtimeBinDir, physicalPlan),
              );
            }),
          ),
        bringDownObserved: (observed, containers) =>
          withGlobalPublishedLifecycle(
            String(observed.app),
            "bringDownObserved",
            providerBringDown.observed(observed, containers).pipe(
              Effect.tap(() =>
                runtimeBinDir === undefined || observed.containerId === undefined
                  ? Effect.void
                  : reapLingeringExecConmons({
                      conmonPath: managedConmonPath(runtimeBinDir),
                      containerIds: new Set([observed.containerId]),
                    }),
              ),
            ),
          ),
        logs: (target, logOptions) =>
          Stream.unwrap(
            resolvePlan(target.app).pipe(
              Effect.map((recorded) => target.plan ?? recorded),
              Effect.flatMap((plan) =>
                plan === undefined
                  ? Effect.succeed(Stream.fail(makeNoPlanError(target.app, "logs")))
                  : Effect.succeed(
                      runtimeLogs(plan, target, logOptions, {
                        ...(podmanApi === undefined ? {} : { api: podmanApi }),
                        ctx: LANDO_CTX,
                        ...logSourceBinding.bind(podmanApi, serviceContainerName(plan, target.service)),
                      }),
                    ),
              ),
            ),
          ),
        list: (filter) =>
          hydratePlansFromDisk.pipe(
            Effect.flatMap(() =>
              Effect.forEach(
                Array.from(plans.values()).filter(
                  (plan) => filter.app === undefined || plan.id === filter.app,
                ),
                (plan) =>
                  Effect.forEach(Object.values(plan.services), (service) =>
                    runtimeInspect(
                      plan,
                      { app: plan.id, service: service.name },
                      { ...(podmanApi === undefined ? {} : { api: podmanApi }), ctx: LANDO_CTX },
                    ).pipe(
                      // Inspected labels prove ownership; a row without a container keeps the plan's scratch identity.
                      Effect.map((snapshot) => ({
                        ...snapshot,
                        appRoot: plan.root,
                        labels: snapshot.labels ?? scratchLabelsForPlan(plan),
                      })),
                    ),
                  ),
              ),
            ),
            Effect.map((snapshots) => snapshots.flat()),
            Effect.flatMap((snapshots) =>
              filter.includeUnplanned === true || snapshots.length === 0
                ? discoverLabeledContainers(podmanApi, LANDO_CTX).pipe(
                    Effect.map((discovered) =>
                      filter.includeUnplanned === true
                        ? mergeDiscoveredContainers(snapshots, discovered, filter.includeScratch === true)
                        : snapshots,
                    ),
                  )
                : Effect.succeed(snapshots),
            ),
            Effect.map((snapshots) =>
              filter.app === undefined
                ? snapshots
                : snapshots.filter((snapshot) => snapshot.app === filter.app),
            ),
          ),
      }),
      getRuntimeServiceStatus: runtimeServiceStatus,
      getContainerDiedEvents:
        podmanApi === undefined ? Effect.succeed([]) : getContainerDiedEvents(podmanApi, { ctx: LANDO_CTX }),
      teardownRuntimeService:
        managedRuntimeServicePaths === undefined
          ? Effect.succeed({ terminated: false })
          : teardownManagedRuntimeService({ paths: managedRuntimeServicePaths }),
    };

    return provider satisfies RuntimeProviderShape;
  });
};

export const layer = (options: ProviderLayerOptions) =>
  Layer.effect(RuntimeProvider, makeRuntimeProvider(options));

export const manifest = Schema.decodeSync(PluginManifest)({
  name: PLUGIN_NAME,
  version: "0.0.0",
  api: 4,
  requires: { "@lando/core": "^4.0.0" },
  description: "Reference Lando-managed RuntimeProvider implementation.",
  enabled: true,
  contributes: {
    providers: ["lando"],
    setup: {
      flags: [
        {
          name: "runtime-bundle-url",
          description: "Override the Lando-managed runtime bundle URL for setup.",
          type: "option",
        },
        {
          name: "runtime-bundle-sha256",
          description: "Pinned SHA-256 paired with --runtime-bundle-url for verifying a local bundle.",
          type: "option",
        },
        {
          name: "smoke",
          description: "Verify container run, image build, and healthcheck operations during setup.",
          type: "boolean",
        },
        {
          name: "enable-linger",
          description:
            "Approve enabling systemd lingering when no systemd user manager runs for you; setup cannot finish without it when your session has no runtime directory. It stays enabled across logout and reboot; --yes does not approve it.",
          type: "boolean",
        },
      ],
    },
  },
  entry: "./src/index.ts",
});

export const plugin = definePlugin({
  name: manifest.name,
  manifest,
  doctorChecks: [
    makeWslMountPropagationCheck(),
    makeManagedRuntimeSocketPathCheck(),
    makeManagedRuntimeCgroupCheck(),
    makeManagedRuntimeCurrentCheck(),
  ],
  hostMaintainers: [
    {
      id: "lando-runtime-service",
      teardown: teardownManagedRuntime,
    },
    makeProviderHostMaintainer(),
  ],
  runtimeProviders: new Map([
    [
      ProviderId.make("lando"),
      {
        id: ProviderId.make("lando"),
        purge: Effect.fn("Lando.preflightMachinePurge")(function* (input) {
          if (input.platform !== "darwin" && input.platform !== "win32") return undefined;
          const endpoint =
            input.platform === "win32"
              ? WINDOWS_MANAGED_MACHINE_PIPE
              : runtimeLayoutPaths(input.dataRoot, input.platform).providerSocketPath;
          const ctx = providerContextForEnv(input.env);
          return yield* preflightDataRootPurge(makeRuntimePodmanApiClient(endpoint, ctx), ctx, {
            ...input,
            endpoint,
            pluginId: PLUGIN_NAME,
          });
        }),
        declaredCapabilities: (platform, arch) =>
          declaredProviderLandoCapabilities(platform, arch, systemDelegatedScopeHost),
        resourceOwnership: (ctx, root) => makeResourceOwnershipStore("lando", ctx.stateStore).summary(root),
        appliedStateInventory: (ctx) =>
          Effect.flatMap(PathsService, (paths) =>
            listAppliedPlans(ctx.stateStore, paths.pluginStateDir(PLUGIN_NAME)),
          ),
        readAppliedPlanStrict: (ctx, appId) => loadAppliedPlanStrict(ctx.stateStore, appId),
        pruneAppliedPlan: (ctx, target) => pruneAppliedPlan(ctx.stateStore, target),
        make: Effect.fn("RuntimeProvider.make")(function* (ctx) {
          const { paths, platform, env, resolveContainerHelper, sanitizeAppliedPlan, eventService } =
            yield* providerHostInputs;
          const downloader = yield* Downloader;
          const runtimeState = yield* makePluginRuntimeState(ctx);
          return yield* makeRuntimeProvider({
            platform,
            env,
            stateDir: `${paths.roots.userDataRoot}/providers`,
            userDataRoot: paths.roots.userDataRoot,
            appliedPlanState: ctx.stateStore,
            appliedPlanStateDir: paths.pluginStateDir(PLUGIN_NAME),
            runtimeBinDir: paths.runtimeBinDir,
            runtimeRunDir: paths.runtimeRunDir,
            runtimeStorageDir: paths.runtimeStorageDir,
            runtimeConfigDir: paths.runtimeConfigDir,
            providerSocketPath: paths.providerSocketPath,
            providerPidPath: paths.providerPidPath,
            delegatedScopeHost: systemDelegatedScopeHost,
            artifactDownload: makePluginArtifactDownload(downloader),
            ...(eventService === undefined ? {} : { eventService }),
            nftCacheDir: paths.toolDownloadsDir("nft"),
            resolveContainerHelper,
            sanitizeAppliedPlan,
            ...runtimeState,
          });
        }),
      },
    ],
  ]),
});
