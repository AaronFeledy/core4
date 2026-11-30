import {
  causeRemediation,
  failureOutcomeFromCause,
  storageResetStartRemediation,
} from "@lando/sdk/command-result";
import { ServiceNotFoundError, ServiceStorageResetError } from "@lando/sdk/errors";
import type { AppPlan } from "@lando/sdk/schema";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { Context, Effect, Exit, Option, Ref } from "effect";
import { CommandWarnings } from "../services/command-warnings.ts";
import { shellArg } from "../services/shell-quote.ts";
import { type ServiceObservation, observeServices } from "./service-observation.ts";

interface IncompleteStartState {
  readonly plan?: AppPlan;
  /** Stores this attempt tried to delete, which the provider may have deleted without an answer. */
  readonly storageDeleteAttempted: ReadonlyArray<string>;
  readonly storageDeleted: ReadonlyArray<string>;
  readonly storageCreated: ReadonlyArray<string>;
}

/**
 * Set by the outermost start-like operation. Nested starts (restart and rebuild run start)
 * share its first mutated plan instead of reporting twice or narrowing inventory to a subset.
 */
const IncompleteStartAttempt = Context.Reference<Ref.Ref<IncompleteStartState> | undefined>(
  "@lando/engine/IncompleteStartAttempt",
  { defaultValue: () => undefined },
);

const appendOnce = (names: ReadonlyArray<string>, name: string): ReadonlyArray<string> =>
  names.includes(name) ? names : [...names, name];

const markAttempt = (update: (state: IncompleteStartState) => IncompleteStartState): Effect.Effect<void> =>
  Effect.flatMap(IncompleteStartAttempt, (attempt) =>
    attempt === undefined ? Effect.void : Ref.update(attempt, update),
  );

/** Records that this attempt is about to change app resources. */
export const markStartMutation = (plan: AppPlan): Effect.Effect<void> =>
  markAttempt((state) => (state.plan === undefined ? { ...state, plan } : state));

export const markStorageDeleteAttempted = (store: string): Effect.Effect<void> =>
  markAttempt((state) => ({
    ...state,
    storageDeleteAttempted: appendOnce(state.storageDeleteAttempted, store),
  }));

export const markStorageDeleteRefused = (store: string): Effect.Effect<void> =>
  markAttempt((state) => ({
    ...state,
    storageDeleteAttempted: state.storageDeleteAttempted.filter((name) => name !== store),
  }));

export const markStorageDeleted = (store: string): Effect.Effect<void> =>
  markAttempt((state) => ({ ...state, storageDeleted: appendOnce(state.storageDeleted, store) }));

export const markStorageCreated = (store: string): Effect.Effect<void> =>
  markAttempt((state) => ({ ...state, storageCreated: appendOnce(state.storageCreated, store) }));

const listed = (names: ReadonlyArray<string>): string => (names.length === 0 ? "none" : names.join(", "));

export type IncompleteStartVerb = "start" | "restart" | "rebuild" | "storage:reset";

export interface IncompleteStartCommand {
  readonly verb: IncompleteStartVerb;
  readonly services?: readonly string[];
  /** A reset's container paths, repeated as shell-quoted `--path` arguments in rerun advice. */
  readonly paths?: readonly string[];
}

const VERB_LABEL: Readonly<Record<IncompleteStartVerb, string>> = {
  start: "Start",
  restart: "Restart",
  rebuild: "Rebuild",
  "storage:reset": "Storage reset",
};

const rerunCommand = (command: IncompleteStartCommand): string =>
  [
    `lando ${command.verb}`,
    ...(command.services ?? []).map((service) => `-s ${shellArg(service)}`),
    ...(command.paths ?? []).map((path) => `--path ${shellArg(path)}`),
  ].join(" ");

/**
 * Nothing changed, so the error's own remedy is the advice. The rerun hint is added only when that
 * remedy names no other Lando command and the refusal did not come from a storage reset, whose every
 * reason is pre-mutation and whose own remedy says what to fix.
 */
const permittedRerun = (command: IncompleteStartCommand, failure: unknown): string | undefined => {
  const rerun = rerunCommand(command);
  const remediation = causeRemediation(failure);
  const hasOtherCommand = [...(remediation ?? "").matchAll(/`(lando [^`]+)`/gu)].some(
    ([, named]) => named !== undefined && named !== rerun,
  );
  const invalidSelection = failure instanceof ServiceNotFoundError && failure.operation === "selectServices";
  const resetRefusal = failure instanceof ServiceStorageResetError;
  return hasOtherCommand || invalidSelection || resetRefusal ? undefined : rerun;
};

const unchangedNotice = (command: IncompleteStartCommand, failure: unknown): string => {
  const rerun = permittedRerun(command, failure);
  return `${VERB_LABEL[command.verb]} did not complete. No app resources changed.${
    rerun === undefined ? "" : ` Fix the reported error, then run \`${rerun}\`.`
  }`;
};

// Repeating a partial reset could delete a fresh volume again.
const storageAdvice = (state: IncompleteStartState): string | undefined => {
  const unconfirmed = state.storageDeleteAttempted.filter((store) => !state.storageDeleted.includes(store));
  if (state.storageDeleted.length === 0 && unconfirmed.length === 0 && state.storageCreated.length === 0)
    return undefined;
  return [
    ...(state.storageDeleted.length === 0
      ? []
      : [`Storage already deleted: ${listed(state.storageDeleted)}.`]),
    ...(unconfirmed.length === 0 ? [] : [`Storage may already be deleted: ${listed(unconfirmed)}.`]),
    ...(state.storageCreated.length === 0 ? [] : [`New volumes exist for: ${listed(state.storageCreated)}.`]),
    storageResetStartRemediation,
  ].join(" ");
};

const inventoryNotice = Effect.fnUntraced(function* (
  plan: AppPlan,
  {
    state,
    command,
    failure,
  }: {
    readonly state: IncompleteStartState;
    readonly command: IncompleteStartCommand;
    readonly failure: unknown;
  },
) {
  const services = Object.values(plan.services).map((service) => service.name);
  // Anything unobserved within the shared budget, provider selection included, is unverified.
  const registry = yield* Effect.serviceOption(RuntimeProviderRegistry);
  const observed: ReadonlyMap<string, ServiceObservation> = Option.isNone(registry)
    ? new Map()
    : yield* observeServices(registry.value.select(plan), plan, services);
  const running: string[] = [];
  const stopped: string[] = [];
  const unverified: string[] = [];
  for (const service of services) {
    const runtime = observed.get(service);
    if (runtime === undefined) {
      unverified.push(service);
      continue;
    }
    // Only a verified absent container is omitted; an id-less unknown is still unknown.
    if (runtime.status === "absent") continue;
    if (runtime.containerId === undefined) {
      unverified.push(service);
      continue;
    }
    switch (runtime.status) {
      case "running":
        running.push(service);
        break;
      case "restarting":
        running.push(`${service} (restarting)`);
        break;
      case "created":
      case "paused":
      case "exited":
      case "dead":
        stopped.push(service);
        break;
      case "removing":
      case "unknown":
        unverified.push(service);
        break;
      default: {
        const exhaustive: never = runtime.status;
        return exhaustive;
      }
    }
  }
  const inspection = "Inspect `lando info` and `lando logs`";
  const storage = storageAdvice(state);
  const rerun = permittedRerun(command, failure);
  const advice =
    storage !== undefined
      ? `${inspection}. ${storage}`
      : rerun === undefined
        ? `${inspection}.`
        : `${inspection}; fix the reported error, then run \`${rerun}\`.`;
  return `${VERB_LABEL[command.verb]} did not complete. Resources were left in place. Running: ${listed(running)}; created/stopped: ${listed(stopped)}; unverified: ${listed(unverified)}. Agent forwarding/file sync remain active where established. ${advice} Run \`lando stop\` to shut down or \`lando destroy\` to remove resources; named volumes require \`--volumes\`.`;
});

/**
 * Adds one human-only notice after a failed or interrupted start-like operation, listing what
 * the attempt left in place. Machine output and library callers get no notice.
 */
export const withIncompleteStartNotice = Effect.fnUntraced(function* <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  command: IncompleteStartCommand,
): Effect.fn.Return<A, E, R> {
  const owner = yield* IncompleteStartAttempt;
  const notices = Option.getOrUndefined(yield* Effect.serviceOption(CommandWarnings));
  if (owner !== undefined || notices === undefined || !notices.printsFailureNotices) return yield* effect;
  const mutated = yield* Ref.make<IncompleteStartState>({
    storageDeleteAttempted: [],
    storageDeleted: [],
    storageCreated: [],
  });
  return yield* effect.pipe(
    Effect.provideService(IncompleteStartAttempt, mutated),
    Effect.onExit((exit) =>
      Exit.isSuccess(exit)
        ? Effect.void
        : Ref.get(mutated).pipe(
            Effect.flatMap((state) => {
              const { error: failure } = failureOutcomeFromCause(exit.cause);
              return state.plan === undefined
                ? Effect.succeed(unchangedNotice(command, failure))
                : inventoryNotice(state.plan, { state, command, failure });
            }),
            Effect.flatMap(notices.addFailureNotice),
            // Even a defective notice sink must not append to the original command cause.
            Effect.ignoreCause,
          ),
    ),
  );
});
