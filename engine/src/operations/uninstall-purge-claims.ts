/**
 * Uninstall's view of the engines a data root recorded resources on. Purge can only prove the
 * engine it is connected to, so every other recorded engine is a claim the user must resolve:
 * reconnect to it, or waive it explicitly with `--forget-engine`. A waiver drops Lando's records
 * and never claims the resources were removed, so every message names it as a separate decision.
 */
import {
  describeEngineClaim,
  forgetCommand,
  groupClaimsByEngine,
} from "@lando/container-runtime/purge-placement";
import type { PurgeEngineClaim } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";

import type { UnattributableRecord, UninstallMode } from "./uninstall.ts";

export class UninstallForgetEngineNeedsPurgeError extends Schema.TaggedError<UninstallForgetEngineNeedsPurgeError>()(
  "UninstallForgetEngineNeedsPurgeError",
  {
    message: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
    engines: Schema.Array(Schema.String),
  },
) {}

export class UninstallForgetEngineUnknownError extends Schema.TaggedError<UninstallForgetEngineUnknownError>()(
  "UninstallForgetEngineUnknownError",
  {
    message: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
    unknown: Schema.Array(Schema.String),
    known: Schema.Array(Schema.String),
  },
) {}

/** The refusal for records that name no engine: a waiver cannot cover them. */
export class UninstallUnattributableRecordsError extends Schema.TaggedError<UninstallUnattributableRecordsError>()(
  "UninstallUnattributableRecordsError",
  {
    message: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
    records: Schema.Array(
      Schema.Struct({
        providerId: Schema.String,
        kind: Schema.String,
        appRoots: Schema.Array(Schema.String),
        resources: Schema.Number,
      }),
    ),
  },
) {}

/** The refusal a plain `--purge` gets while a recorded engine cannot be verified. */
export class UninstallUnverifiedEnginesError extends Schema.TaggedError<UninstallUnverifiedEnginesError>()(
  "UninstallUnverifiedEnginesError",
  {
    message: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
    claims: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        engine: Schema.String,
        endpoint: Schema.String,
        kind: Schema.String,
        appRoots: Schema.Array(Schema.String),
        resources: Schema.Number,
      }),
    ),
  },
) {}

const describeEngines = (claims: ReadonlyArray<PurgeEngineClaim>): string =>
  groupClaimsByEngine(claims).map(describeEngineClaim).join("; ");

/**
 * Fail before any work when `--forget-engine` comes without `--purge`, names an id this run cannot
 * waive, or when a purge has unverifiable claims and no waiver for them.
 */
export const validateForgetEngines = (
  claims: ReadonlyArray<PurgeEngineClaim>,
  forgetEngines: ReadonlyArray<string>,
  mode: UninstallMode,
  unattributable: ReadonlyArray<UnattributableRecord> = [],
): Effect.Effect<
  void,
  | UninstallForgetEngineNeedsPurgeError
  | UninstallForgetEngineUnknownError
  | UninstallUnverifiedEnginesError
  | UninstallUnattributableRecordsError
> => {
  if (forgetEngines.length > 0 && mode !== "purge")
    return Effect.fail(
      new UninstallForgetEngineNeedsPurgeError({
        message:
          "`--forget-engine` drops Lando's records of an engine's resources, so it only works with `--purge`; `--keep-data` leaves every record in place.",
        remediation: `Rerun with \`${forgetCommand(forgetEngines)}\` to forget those records, or without \`--forget-engine\` to keep them.`,
        engines: [...forgetEngines],
      }),
    );
  const known = [...new Set(claims.map((claim) => claim.id))];
  const unknown = forgetEngines.filter((id) => !known.includes(id));
  if (unknown.length > 0)
    return Effect.fail(
      new UninstallForgetEngineUnknownError({
        message: `Lando has no unverifiable engine named ${unknown.map((id) => `\`${id}\``).join(", ")}. An engine that answers now needs no waiver.`,
        remediation:
          known.length === 0
            ? "Run `lando uninstall --purge --dry-run` to see whether any recorded engine needs a waiver."
            : `Name one of ${known.map((id) => `\`${id}\``).join(", ")}, or drop \`--forget-engine\`.`,
        unknown,
        known,
      }),
    );
  // A record that names no engine cannot be verified or waived, so no waiver makes it safe. Say
  // what a waiver does cover before refusing for what it does not.
  if (unattributable.length > 0) {
    const roots = [...new Set(unattributable.flatMap((record) => record.appRoots))];
    const providers = [...new Set(unattributable.map((record) => record.providerId))];
    return Effect.fail(
      new UninstallUnattributableRecordsError({
        message: `Purge cannot verify ${unattributable.length === 1 ? "a record" : `${unattributable.length} records`} that names no engine: ${unattributable
          .map((record) => `${record.providerId} ${record.kind} for ${record.appRoots.join(", ")}`)
          .join(
            "; ",
          )}. ${forgetEngines.length === 0 ? "" : `\`--forget-engine\` covers only the engines it names, not ${unattributable.length === 1 ? "this record" : "these records"}. `}Their resources are untouched.`,
        remediation: `Run ${providers
          .flatMap((providerId) =>
            roots.map(
              (root) =>
                `\`lando destroy --provider=${providerId} --yes\` from ${root}, or \`lando destroy --root ${root} --provider=${providerId} --yes\` if that folder is gone`,
            ),
          )
          .join("; ")} to drop those records, then retry the purge.`,
        records: unattributable.map((record) => ({
          providerId: record.providerId,
          kind: record.kind,
          appRoots: [...record.appRoots],
          resources: record.resources,
        })),
      }),
    );
  }
  if (claims.length === 0 || forgetEngines.length > 0) return Effect.void;
  return Effect.fail(
    new UninstallUnverifiedEnginesError({
      message: `Purge cannot verify ${groupClaimsByEngine(claims).length} recorded engine${groupClaimsByEngine(claims).length === 1 ? "" : "s"} for this data root: ${describeEngines(claims)}. Lando leaves those records untouched.`,
      remediation: `Reconnect to ${[...new Set(claims.map((claim) => claim.endpoint))].join(", ")} and retry \`lando uninstall --purge --yes\`, or run \`${forgetCommand([...new Set(claims.map((claim) => claim.id))])}\` to forget those records; Lando then removes nothing from that engine.`,
      claims: claims.map((claim) => ({
        id: claim.id,
        engine: claim.engine,
        endpoint: claim.endpoint,
        kind: claim.kind,
        appRoots: claim.appRoots.map(String),
        resources: claim.resources,
      })),
    }),
  );
};
