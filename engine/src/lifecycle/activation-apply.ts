import type { AppPlan, CommandWarning } from "@lando/sdk/schema";
import {
  EnvironmentValueResolver,
  type EnvironmentValueResolverSession,
  EventService,
  StateStore,
} from "@lando/sdk/services";
import { Effect, Option } from "effect";
import { publishCommandWarnings, recordCommandWarningOnce } from "../landofile/command-warnings.ts";
import type { PreparedRuntimeProvider } from "../providers/prepared.ts";
import { makeActivationCredentialWorker } from "./activation-credentials.ts";
import { HostMountPoints, prepareHostMountPoints } from "./host-mount-points.ts";
import { recreatedVolumeWarnings } from "./recreated-volumes.ts";
import { type PreparedRouteUrls, lowerRouteUrls } from "./route-url-bindings.ts";
import { recordRouteUrlEvidence } from "./route-url-evidence.ts";
import { type PreparedCertificates, stampPreparedCertificates } from "./service-certificates.ts";
import { withPlanVolumeCoordination } from "./volume-coordination.ts";
import { volumeCreationRecorder } from "./volume-initialization.ts";

export const openDatabaseCredentialSession = Effect.fnUntraced(function* (plan: AppPlan) {
  if (!Object.values(plan.services).some((service) => service.connection !== undefined)) return undefined;
  return yield* (yield* EnvironmentValueResolver).openSession();
});

export interface ActivationApply<E, R> {
  readonly provider: PreparedRuntimeProvider;
  readonly plan: AppPlan;
  readonly certificates: PreparedCertificates;
  readonly routeUrls?: PreparedRouteUrls | undefined;
  readonly reconcile: boolean;
  /** The plan names every service of the app, so the provider records it as the whole applied plan. */
  readonly complete?: boolean;
  readonly recordedPlan?: AppPlan;
  readonly completionPlan?: AppPlan;
  readonly signal?: AbortSignal;
  readonly beforeApply?: Effect.Effect<void, E, R>;
  readonly environment?: EnvironmentValueResolverSession;
  readonly previousPlan?: AppPlan | undefined;
  /**
   * The unfiltered recorded plan a recreated data volume is judged against. Defaults to
   * `previousPlan`, which credentials own; a caller holding a wider record passes it here.
   */
  readonly volumeBaseline?: AppPlan | undefined;
  /** Full desired mount intent when completion uses an observation/recording view. */
  readonly credentialPlan?: AppPlan;
}

// A host with no event channel still records warnings for machine output. A warning that cannot
// be printed never fails the activation it describes.
const reportWarnings = Effect.fnUntraced(function* (warnings: ReadonlyArray<CommandWarning>) {
  if (warnings.length === 0) return;
  const events = yield* Effect.serviceOption(EventService);
  yield* Option.isSome(events)
    ? publishCommandWarnings(warnings).pipe(
        Effect.provideService(EventService, events.value),
        Effect.catchTag("EventError", () => Effect.void),
      )
    : Effect.forEach(warnings, recordCommandWarningOnce);
});

export const applyActivation = Effect.fn("Activation.apply")(
  <E = never, R = never>(request: ActivationApply<E, R>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const stamped = yield* stampPreparedCertificates(request.plan, request.certificates);
        const plan = yield* Effect.fromResult(lowerRouteUrls(stamped, request.routeUrls));
        yield* reportWarnings(request.provider.advisories ?? []);
        const record = request.recordedPlan ?? (plan === stamped ? undefined : stamped);
        const recordedPlan =
          record === undefined ? undefined : recordRouteUrlEvidence(record, stamped, request.routeUrls);
        const session = request.environment ?? (yield* (yield* EnvironmentValueResolver).openSession());
        const stateStore = yield* StateStore;
        const credentials = yield* makeActivationCredentialWorker({
          plan,
          provider: request.provider,
          previousPlan: request.previousPlan,
          desiredPlan: request.credentialPlan ?? request.completionPlan,
          complete: request.complete === true,
          session,
        });
        const applied = yield* withPlanVolumeCoordination({
          plan,
          provider: request.provider,
          stateStore,
          cachePolicy: "apply",
          body: Effect.fn("Activation.applyUnderVolumeLocks")(function* ({ verify }) {
            yield* verify;
            const onVolumeCreated = yield* volumeCreationRecorder(request.provider, plan);
            const hostMountPoints = yield* Effect.serviceOption(HostMountPoints);
            yield* request.beforeApply ?? Effect.void;
            // Provider creation would make a missing directory as the container user, which under a
            // user-namespace mapping is not the host user. Create them as the host user first; a host
            // that injects the service (tests, embedding hosts) supplies its own implementation.
            if (Option.isSome(hostMountPoints)) yield* hostMountPoints.value.prepare(plan);
            else yield* prepareHostMountPoints(plan);
            return yield* request.provider.apply(plan, {
              reconcile: request.reconcile,
              ...(request.complete === undefined ? {} : { complete: request.complete }),
              ...(recordedPlan === undefined ? {} : { recordedPlan }),
              ...(request.completionPlan === undefined ? {} : { completionPlan: request.completionPlan }),
              ...(request.signal === undefined ? {} : { signal: request.signal }),
              resolveServiceEnvironment: (service) => session.resolveEnvironment(service.environment),
              ...(credentials === undefined || request.provider.healthyDependencyContinuation !== true
                ? {}
                : { continueHealthyDependency: credentials.continueHealthyDependency }),
              onVolumeCreated,
            });
          }),
        });
        const baseline = request.volumeBaseline ?? request.previousPlan;
        const facts = applied.createdVolumes ?? [];
        if (baseline !== undefined && facts.length > 0) {
          yield* reportWarnings(
            recreatedVolumeWarnings({ facts, baseline, engine: request.provider.engineIdentity }),
          );
        }
        const credentialChanges = yield* credentials?.finish(applied) ?? Effect.succeed([]);
        return { ...applied, ...(credentialChanges.length === 0 ? {} : { credentialChanges }) };
      }),
    ),
);
