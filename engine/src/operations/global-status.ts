import { causeRemediation } from "@lando/sdk/command-result";
import { ToolingExecError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, ServiceConnection, ServiceState } from "@lando/sdk/schema";
import { FileSystem, GlobalAppService, RuntimeProviderRegistry } from "@lando/sdk/services";
import { Effect, Option, Result, Schema } from "effect";

import { resolveGlobalPlacement } from "../global-app/placement.ts";
import {
  GlobalReconciliationPending,
  pendingWork,
  readGlobalReconciliation,
} from "../global-app/reconciliation.ts";
import { GlobalContributionStateSchema, readGlobalResolution } from "../global-app/resolution.ts";
import { EngineRecords } from "../providers/engine-records.ts";
import { hostProviderId } from "../providers/host-provider.ts";
import { observeRuntime } from "../providers/runtime-observation.ts";
import { withReadOnlyLandofile } from "../services/landofile-live.ts";
import { canonicalMissingAppRoot } from "./app-mutation-lock.ts";
import { type ObservedService, collectObservedConnections, observeService } from "./connection-collector.ts";
import { serviceStateOf } from "./connection-state.ts";
import { readGlobalLandofile } from "./global-plan.ts";

export interface GlobalStatusOptions {
  readonly services?: ReadonlyArray<string>;
}

export const GlobalStatusServiceSchema = Schema.Struct({
  app: Schema.String,
  service: Schema.String,
  api: Schema.Literal(4),
  type: Schema.String,
  provider: Schema.String,
  primary: Schema.Boolean,
  status: ServiceState,
  connections: Schema.Array(ServiceConnection),
  desired: Schema.Literals(["enabled", "disabled", "blocked", "unverified", "unmanaged", "unavailable"]),
  policy: Schema.optionalKey(GlobalContributionStateSchema),
  pending: Schema.Array(GlobalReconciliationPending),
});
export type GlobalStatusService = typeof GlobalStatusServiceSchema.Type;

export const GlobalStatusResultSchema = Schema.Struct({
  app: Schema.String,
  materialized: Schema.Boolean,
  revision: Schema.optionalKey(Schema.Number),
  policyState: Schema.Literals(["available", "unavailable"]),
  runtimeState: Schema.Literals(["available", "unavailable", "idle"]),
  services: Schema.Array(GlobalStatusServiceSchema),
  pending: Schema.Array(GlobalReconciliationPending),
  diagnostics: Schema.Array(Schema.String),
});
export type GlobalStatusResult = typeof GlobalStatusResultSchema.Type;

const diagnostic = (summary: string, cause: unknown): string => {
  const message = cause instanceof Error ? cause.message : undefined;
  const remediation = causeRemediation(cause);
  return [summary, message, remediation].filter(Boolean).join(" ");
};

/** Inspect retained resources even when current policy or the desired Landofile is invalid. */
export const globalStatus = Effect.fn("GlobalApp.status")(function* (options: GlobalStatusOptions = {}) {
  const app = yield* GlobalAppService;
  const paths = yield* app.paths;
  const fileSystem = yield* FileSystem;
  const materialized = yield* fileSystem.exists(paths.distLandofile);
  const root = yield* canonicalMissingAppRoot(paths.root);
  const placement = yield* Effect.result(resolveGlobalPlacement());
  const plan = placement._tag === "Success" ? placement.success.plan : undefined;
  const providerId = plan?.provider ?? (yield* hostProviderId);
  const registry = yield* RuntimeProviderRegistry;
  const selected = yield* Effect.result(registry.select(plan ?? providerId));
  const provider = selected._tag === "Success" ? selected.success : undefined;
  let resolution = yield* Effect.result(
    readGlobalResolution({
      providerId,
      ...(provider === undefined ? {} : { providerCapabilities: provider.capabilities }),
    }),
  );
  const composition =
    resolution._tag === "Success" && materialized
      ? yield* Effect.result(withReadOnlyLandofile(readGlobalLandofile({ resolution: resolution.success })))
      : undefined;
  if (composition?._tag === "Success" && composition.success.materialized) {
    resolution = Result.succeed(composition.success.resolution);
  }
  const receipt = yield* Effect.result(readGlobalReconciliation());
  const pending =
    receipt._tag === "Success"
      ? [...receipt.success.pending]
      : [pendingWork("evidence", [], "Pending reconciliation records could not be read.")];
  const diagnostics: string[] = [];
  if (placement._tag === "Failure")
    diagnostics.push(diagnostic("Applied global placement could not be read.", placement.failure));
  if (resolution._tag === "Failure")
    diagnostics.push(
      diagnostic("Saved global policy or contribution metadata could not be resolved.", resolution.failure),
    );
  if (receipt._tag === "Failure")
    diagnostics.push(diagnostic("Pending reconciliation records could not be read.", receipt.failure));
  if (selected._tag === "Failure")
    diagnostics.push(diagnostic("The global provider could not be selected.", selected.failure));
  if (composition?._tag === "Failure")
    diagnostics.push(
      diagnostic(
        "Desired configuration could not be validated; contribution rows show saved policy and plugin defaults.",
        composition.failure,
      ),
    );
  const availability =
    provider === undefined
      ? undefined
      : yield* Effect.result(
          observeRuntime(provider).pipe(
            Effect.flatMap((observation) =>
              observation.kind === "unavailable"
                ? observation.error === undefined
                  ? Effect.succeed(undefined)
                  : Effect.fail(observation.error)
                : Effect.succeed(observation.kind),
            ),
          ),
        );
  const online = availability?._tag === "Success" && availability.success === "running";
  const idle = availability?._tag === "Success" && availability.success === "idle";
  // Records that name another engine make this engine's silence no evidence of absence.
  const records = yield* Effect.serviceOption(EngineRecords);
  const recorded =
    provider === undefined || Option.isNone(records)
      ? undefined
      : yield* records.value.observe.pipe(
          Effect.flatMap((observed) => observed.placement(providerId, AbsolutePath.make(root))),
          Effect.catch(() => Effect.succeed(undefined)),
        );
  const elsewhere = recorded !== undefined && recorded.kind !== "observed" ? recorded : undefined;
  if (elsewhere?.kind === "foreign")
    diagnostics.push(
      `The global app's records belong to the engine at ${elsewhere.recorded.endpoint}; ${elsewhere.current.endpoint} is connected instead. Reconnect to ${elsewhere.recorded.endpoint} and retry.`,
    );
  if (elsewhere?.kind === "unavailable")
    diagnostics.push(
      "The global app's recorded engine could not be verified, so its resource state is unknown.",
    );
  const observed =
    provider === undefined || !online || elsewhere !== undefined
      ? undefined
      : yield* Effect.result(
          provider.list({ app: plan?.id ?? AppId.make("global"), includeUnplanned: true }),
        );
  const owned =
    observed?._tag === "Success"
      ? observed.success.filter(
          (service) =>
            service.app === (plan?.id ?? "global") &&
            service.appRoot === root &&
            service.providerId === providerId,
        )
      : [];
  const uncertain =
    observed?._tag === "Success"
      ? observed.success.filter(
          (service) =>
            service.app === (plan?.id ?? "global") &&
            (service.appRoot === undefined || service.providerId === undefined) &&
            (service.appRoot === undefined || service.appRoot === root) &&
            (service.providerId === undefined || service.providerId === providerId),
        )
      : [];
  if (uncertain.length > 0)
    diagnostics.push(
      "Some global runtime observations have incomplete ownership metadata; their resource state is unknown.",
    );
  if (!idle && elsewhere === undefined && observed?._tag !== "Success")
    diagnostics.push(
      diagnostic(
        "The global runtime could not be observed; resource state is unknown.",
        observed?._tag === "Failure"
          ? observed.failure
          : availability?._tag === "Failure"
            ? availability.failure
            : undefined,
      ),
    );
  const entries = resolution._tag === "Success" ? resolution.success.entries : [];
  const names = new Set([
    ...entries.map((entry) => entry.id),
    ...Object.values(plan?.services ?? {}).map((service) => String(service.name)),
    ...owned.map((service) => String(service.service)),
    ...uncertain.map((service) => String(service.service)),
    ...pending.flatMap((entry) => entry.services),
  ]);
  const missing = options.services?.find((name) => !names.has(name));
  if (missing !== undefined)
    return yield* Effect.fail(
      new ToolingExecError({
        message: `Unknown global service: ${missing}; available: ${[...names].sort().join(", ") || "none"}.`,
        tool: "meta:global:status",
        remediation: `Select a catalog or observed service: ${[...names].sort().join(", ") || "none"}.`,
      }),
    );
  const selectedNames = new Set(options.services?.length ? options.services : names);
  const observations: ObservedService[] = [];
  if (plan !== undefined) {
    for (const service of Object.values(plan.services)) {
      if (!selectedNames.has(String(service.name))) continue;
      // Inspect can synthesize ownership from the plan; inventory must establish it first.
      if (!owned.some((runtime) => runtime.service === service.name)) continue;
      const inspection =
        provider === undefined || !online
          ? undefined
          : yield* Effect.result(provider.inspect({ app: plan.id, service: service.name, plan }));
      if (inspection?._tag === "Success") observations.push(observeService(plan, inspection.success));
    }
  }
  const connections = plan === undefined ? [] : yield* collectObservedConnections(plan, observations);
  const services: GlobalStatusService[] = [...selectedNames].sort().map((name) => {
    const policy = entries.find((entry) => entry.id === name);
    const applied = Object.values(plan?.services ?? {}).find((service) => service.name === name);
    const runtime = owned.find((service) => service.service === name);
    const collected = connections.find((row) => row.name === name);
    const ownershipUnknown = uncertain.some((service) => service.service === name);
    const status =
      collected?.state ??
      (runtime !== undefined
        ? serviceStateOf(runtime)
        : (idle || observed?._tag === "Success") && !ownershipUnknown
          ? "stopped"
          : "unknown");
    const work = pending.filter((entry) => entry.services.length === 0 || entry.services.includes(name));
    if (ownershipUnknown)
      work.push(
        pendingWork(
          "evidence",
          [name],
          "Observed resource ownership is incomplete; absence cannot be verified.",
        ),
      );
    if (
      policy?.state === "disabled" &&
      status !== "stopped" &&
      !work.some((entry) => entry.phase === "containers" || entry.phase === "evidence")
    ) {
      work.push(
        pendingWork(
          status === "unknown" ? "evidence" : "containers",
          [name],
          "Disabled contribution still has running or unverified resources.",
        ),
      );
    }
    return {
      app: "global",
      service: name,
      api: 4,
      type:
        applied?.type ??
        (resolution._tag === "Success" ? resolution.success.services[name]?.type : undefined) ??
        "unknown",
      provider: String(applied?.provider ?? providerId),
      primary: applied?.primary ?? false,
      status,
      connections: collected?.connections ?? [],
      desired: policy?.state ?? (resolution._tag === "Success" ? "unmanaged" : "unavailable"),
      ...(policy === undefined ? {} : { policy }),
      pending: work,
    };
  });
  const allPending = [...pending];
  for (const service of services) {
    for (const work of service.pending) {
      if (
        !allPending.some(
          (entry) =>
            entry.phase === work.phase &&
            entry.message === work.message &&
            entry.services.join("\0") === work.services.join("\0"),
        )
      )
        allPending.push(work);
    }
  }
  return {
    app: "global",
    materialized,
    ...(resolution._tag === "Success" ? { revision: resolution.success.policy.revision } : {}),
    policyState: resolution._tag === "Success" ? ("available" as const) : ("unavailable" as const),
    runtimeState: idle
      ? ("idle" as const)
      : observed?._tag === "Success"
        ? ("available" as const)
        : ("unavailable" as const),
    services,
    pending: allPending,
    diagnostics,
  };
});
