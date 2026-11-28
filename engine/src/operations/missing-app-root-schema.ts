import { AbsolutePath, AppId, EngineIdentity, ProviderId } from "@lando/sdk/schema";
import { Schema } from "effect";
import { PendingStart } from "./accelerated-start-record.ts";

/** An engine that still holds a root's records, so this engine's silence is not absence. */
export const ForeignEngineHolding = Schema.Struct({
  providerId: ProviderId,
  recorded: EngineIdentity,
  current: Schema.optionalKey(EngineIdentity),
});
export type ForeignEngineHolding = typeof ForeignEngineHolding.Type;

export const MissingAppRoot = Schema.Struct({
  root: AbsolutePath,
  apps: Schema.Array(AppId),
  providers: Schema.Array(ProviderId),
  appliedState: Schema.Boolean,
  runtimeObserved: Schema.Boolean,
  fileSyncCopiesRemovable: Schema.Boolean,
  services: Schema.Array(Schema.String),
  dataVolumes: Schema.Array(Schema.String),
  cacheVolumes: Schema.Array(Schema.String),
  journals: Schema.Array(PendingStart),
  foreignOnly: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Every provider that recorded this root and could be classified reports a foreign engine.",
  }),
  unverifiedProviders: Schema.optionalKey(Schema.Array(ProviderId)).annotate({
    description:
      "Providers whose records for this root could not be classified, so no command may claim them.",
  }),
  foreignEngines: Schema.optionalKey(Schema.Array(ForeignEngineHolding)).annotate({
    description:
      "Engines that recorded this root. Their resources are reported, never removed, while the connected engine cannot verify them.",
  }),
});
export type MissingAppRoot = typeof MissingAppRoot.Type;

export const MissingRootScan = Schema.Struct({
  providerId: ProviderId,
  runtimeObserved: Schema.Boolean,
  recordedState: Schema.Boolean,
  message: Schema.String,
  complete: Schema.Boolean,
  errorTag: Schema.optionalKey(Schema.String),
  remediation: Schema.optionalKey(Schema.String),
});
export type MissingRootScan = typeof MissingRootScan.Type;
