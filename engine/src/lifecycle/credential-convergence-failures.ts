/**
 * Catalog database services whose last credential convergence failed, per app owner. A kept,
 * unchanged service is otherwise skipped by activation, so this record is what makes the next
 * start retry the convergence its warning promised. A verified convergence clears the entry,
 * whatever proved it (activation or `db:creds:apply`); teardown forgets the whole record.
 *
 * The record is advisory: without it Lando only loses the automatic retry. A corrupt file reads
 * as empty and the next write replaces it; any other read or write failure warns and continues,
 * so it never fails the command that touched it.
 */

import type { StateStoreError } from "@lando/sdk/errors";
import { ServiceName } from "@lando/sdk/schema";
import { StateStore, type StateStoreShape, type StateWrite } from "@lando/sdk/services";
import { defineTransitions, illegalTransitionMessage, planTransition } from "@lando/sdk/transitions";
import { Effect, Schema } from "effect";
import { publishCommandWarnings } from "../services/command-warnings.ts";

export const CREDENTIAL_CONVERGENCE_FAILURES_VERSION = 1 as const;

export const CredentialConvergenceFailures = Schema.Struct({ services: Schema.Array(ServiceName) });
type CredentialConvergenceFailures = typeof CredentialConvergenceFailures.Type;

/** `present`: the service's last convergence failed. The file exists only while some service is. */
export const credentialConvergenceFailureTransitions = defineTransitions<"absent" | "present">()({
  "record-failure": { from: ["absent"], to: "present", settledIn: ["present"] },
  "record-verified": { from: ["present"], to: "absent", settledIn: ["absent"] },
  forget: { from: ["present"], to: "absent", settledIn: ["absent"] },
});

export type CredentialConvergenceOutcome = "failed" | "verified";

export type CredentialConvergenceWrite =
  | { readonly operation: "record-failure" | "record-verified"; readonly service: ServiceName }
  | { readonly operation: "forget" };

const bucket = (store: StateStoreShape, ownerKey: string) =>
  store.open({
    root: "userData",
    namespace: "credential-convergence-failures",
    key: `${ownerKey}.json`,
    schema: CredentialConvergenceFailures,
    version: CREDENTIAL_CONVERGENCE_FAILURES_VERSION,
    codec: "json",
    lock: "advisory",
    onCorrupt: "discard",
  });

const unavailable =
  (operation: "read" | "write") =>
  (_error: StateStoreError): Effect.Effect<void> =>
    publishCommandWarnings([
      {
        code: "LANDO_DATABASE_CREDENTIAL_RETRY_NOT_RECORDED",
        message: `Lando could not ${operation} its record of failed database credential checks, so an unchanged start may not retry a failed check.`,
        remediation:
          "Restore access to credential-convergence-failures in your Lando data directory. Until then, `lando restart --service <service>` checks that database's credentials again.",
        context: { operation },
      },
    ]);

/**
 * Pure, so the durable store and any in-memory double apply the same table. A service write
 * reads that service's entry; `forget` reads the whole record's presence.
 */
export const planCredentialConvergenceWrite = (
  current: CredentialConvergenceFailures | null,
  write: CredentialConvergenceWrite,
): Effect.Effect<StateWrite<CredentialConvergenceFailures, void>> => {
  const services = current?.services ?? [];
  const subject = write.operation === "forget" ? undefined : write.service;
  const others = services.filter((name) => name !== subject);
  const from =
    subject === undefined
      ? current === null
        ? "absent"
        : "present"
      : services.includes(subject)
        ? "present"
        : "absent";
  const plan = planTransition(credentialConvergenceFailureTransitions, write.operation, from, (to) => {
    if (subject === undefined) return null;
    const next = to === "present" ? [...others, subject].sort() : others;
    return next.length === 0 ? null : { services: next };
  });
  switch (plan._tag) {
    case "Keep":
      return Effect.succeed({ _tag: "Keep", result: undefined });
    case "Write":
      return Effect.succeed(
        plan.value === null
          ? { _tag: "Remove", result: undefined }
          : { _tag: "Set", value: plan.value, result: undefined },
      );
    case "Illegal":
      // Every state is a `from` or `settledIn` of every edge, so the table cannot refuse.
      return Effect.die(
        illegalTransitionMessage("The credential convergence record", write.operation, plan.verdict),
      );
  }
};

const write = (store: StateStoreShape, ownerKey: string, change: CredentialConvergenceWrite) =>
  Effect.flatMap(bucket(store, ownerKey), (records) =>
    records.mutate((current) => planCredentialConvergenceWrite(current, change)),
  ).pipe(Effect.catchTag("StateStoreError", unavailable("write")));

export const readCredentialConvergenceFailures = Effect.fn("CredentialConvergenceFailures.read")(function* (
  store: StateStoreShape,
  ownerKey: string,
) {
  const record = yield* Effect.flatMap(bucket(store, ownerKey), (records) => records.get).pipe(
    Effect.catchTag("StateStoreError", (error) => Effect.as(unavailable("read")(error), null)),
  );
  return new Set<ServiceName>(record?.services ?? []);
});

export const recordCredentialConvergence = Effect.fn("CredentialConvergenceFailures.record")(function* (
  store: StateStoreShape,
  ownerKey: string,
  service: ServiceName,
  outcome: CredentialConvergenceOutcome,
) {
  yield* write(store, ownerKey, {
    operation: outcome === "failed" ? "record-failure" : "record-verified",
    service,
  });
});

/** Teardown removed the containers, so the next start converges every catalog database anyway. */
export const forgetCredentialConvergenceFailures = Effect.fn("CredentialConvergenceFailures.forget")(
  function* (ownerKey: string) {
    yield* write(yield* StateStore, ownerKey, { operation: "forget" });
  },
);
