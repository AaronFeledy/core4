import { Record, Schema } from "effect";

// ============================================================================
// Warning codes emitted by Lando and its bundled plugins
// ============================================================================

export const CommandWarningDescriptor = Schema.Struct({
  summary: Schema.String.annotate({ description: "When Lando raises this warning." }),
  remediation: Schema.String.annotate({ description: "What to do about the reported condition." }),
  context: Schema.Record(Schema.String, Schema.String).annotate({
    description: "Context keys this warning can carry, with the meaning of each value.",
  }),
  owner: Schema.String.annotate({ description: "Package responsible for this warning." }),
}).annotate({
  identifier: "CommandWarningDescriptor",
  title: "Command warning descriptor",
  description: "The condition, recovery guidance, context keys, and owner of a Lando warning.",
});
export type CommandWarningDescriptor = typeof CommandWarningDescriptor.Type;

const databaseLogin = {
  service: "Database service name.",
  family: "Database engine family.",
  login: "Which configured login Lando checked.",
  changedMembers: "Comma-separated credential fields that changed since the last activation.",
} as const;

export const COMMAND_WARNING_CODES = {
  LANDO_ARTIFACT_REFRESH_FAILED: {
    summary: "An image refresh failed and the service is using the local copy.",
    remediation: "Rebuild once the registry is reachable.",
    context: {
      service: "Service using the image.",
      artifact: "Image reference.",
      cause: "Provider error tag.",
    },
    owner: "@lando/engine",
  },
  LANDO_BUILD_OUTPUT_CLEANUP_FAILED: {
    summary: "Lando could not clean up build output or read the records it needs for cleanup.",
    remediation:
      "Fix the reported access error. Remove a directory manually only if the notice calls for it; a sweep can still contain referenced transcripts.",
    context: {
      provider: "Build provider.",
      owner: "Build record owner.",
      phase: "Record store or composite cleanup phase.",
      path: "Directory being swept or removed.",
    },
    owner: "@lando/engine",
  },
  LANDO_BUILD_RESULT_NOT_RECORDED: {
    summary: "A build step failed and its failure could not be saved to the build-results cache.",
    remediation: "Restore access to the build-results cache before rebuilding.",
    context: {
      step: "Build step identifier.",
      service: "Service the step builds.",
      cause: "Redacted error recording the failure.",
    },
    owner: "@lando/engine",
  },
  LANDO_BUILT_IMAGE_CLEANUP_FAILED: {
    summary: "Unused build images could not be reclaimed, or the artifact index could not be read or locked.",
    remediation:
      "Restore access to the named provider for image cleanup, or to the build cache and operation locks for index cleanup.",
    context: {
      phase: "Cleanup phase: image or index.",
      provider: "Provider whose images could not be reclaimed.",
    },
    owner: "@lando/engine",
  },
  LANDO_CA_TRUST_INCOMPLETE: {
    summary:
      "Setup attempted to install CA trust, but a host trust store is not confirmed to trust the local CA.",
    remediation: "Follow the store-specific advice to install or verify the local CA in that store.",
    context: {
      store: "Trust store identifier.",
      location: "Location of the store, when known.",
      state: "Observed trust state.",
      reason: "Reason trust could not be established or verified.",
    },
    owner: "@lando/core",
  },
  LANDO_CONFIG_OTHER_SOURCE_INVALID: {
    summary: "A configuration repair can proceed, but another configuration source is invalid.",
    remediation: "Fix the other source named in the diagnostic.",
    context: {},
    owner: "@lando/engine",
  },
  LANDO_CONFIG_PREEXISTING_ISSUES: {
    summary: "A configuration edit leaves pre-existing validation issues in the file.",
    remediation: "Fix or unset the listed keys, or edit the configuration file.",
    context: {},
    owner: "@lando/engine",
  },
  LANDO_CRUN_EXEC_DENIED: {
    summary:
      "Rootless Podman before 6.2.1 with crun 1.31 or newer cannot exec when its service inherits a raised oom_score_adj.",
    remediation:
      "Upgrade Podman to 6.2.1 or later, or switch to the Lando-managed runtime with `lando setup --provider=lando`.",
    context: {
      podmanVersion: "Observed Podman version.",
      crunVersion: "Observed crun version.",
      issue: "Upstream issue URL.",
    },
    owner: "@lando/container-runtime",
  },
  LANDO_DATABASE_ADMIN_SEED_UNAVAILABLE: {
    summary: "Lando could not read or initialize its private database administrator seed.",
    remediation:
      "Check ownership and permissions on db-admin/key.v1 in your Lando data directory, or restore the original seed. Do not replace an existing seed.",
    context: {},
    owner: "@lando/engine",
  },
  LANDO_DATABASE_CREATED_ON_EXISTING_STORAGE: {
    summary: "Lando created an empty database on existing storage.",
    remediation:
      "Restore the previous database name to use its data, or restore a backup into the new database.",
    context: {
      service: "Database service name.",
      family: "Database engine family.",
      database: "New empty database name.",
    },
    owner: "@lando/engine",
  },
  LANDO_DATABASE_CREDENTIALS_REJECTED: {
    summary: "A database with a custom image or launcher rejected the configured login.",
    remediation: "Restore the previous credentials or update the database account in your image.",
    context: databaseLogin,
    owner: "@lando/engine",
  },
  LANDO_DATABASE_CREDENTIAL_CONVERGENCE_FAILED: {
    summary: "Lando could not verify or apply a service's database credentials.",
    remediation: "Follow the recovery advice for the failed check or mutation before retrying.",
    context: {
      service: "Database service name.",
      family: "Database engine family.",
      reason: "Reason convergence failed.",
      mutation: "Credential mutation that failed.",
      completed: "Comma-separated mutations already completed.",
    },
    owner: "@lando/engine",
  },
  LANDO_DATABASE_MISSING: {
    summary: "The configured database is not accessible to the checked login on a custom image or launcher.",
    remediation: "Restore the previous database name or grant that login access in your image.",
    context: databaseLogin,
    owner: "@lando/engine",
  },
  LANDO_DATA_VOLUME_RECREATED: {
    summary: "A data volume recorded for this app was recreated without its previous contents.",
    remediation: "Restore a database snapshot if available, or re-import the data from a backup.",
    context: {
      app: "App identifier.",
      service: "Service that mounts the volume.",
      volume: "Native volume name.",
      target: "Mount destination.",
      engineReplaced: "Whether the engine fingerprint changed.",
      recordedEngine: "Endpoint of the previously recorded engine.",
    },
    owner: "@lando/engine",
  },
  LANDO_DOTENV_NOT_WRITTEN: {
    summary:
      "A scratch or global app declares a dotenv file, but Lando writes dotenv files only for apps started from their own directory.",
    remediation: "Set these values under the service's environment, or start the app from its own directory.",
    context: {
      service: "Service that declares the dotenv file.",
      file: "App-relative dotenv file the service declares.",
    },
    owner: "@lando/engine",
  },
  LANDO_ENGINE_RECORDS_FORGOTTEN: {
    summary: "Lando forgot an app's records for an engine without removing resources from that engine.",
    remediation: "Check the reported engine for any listed resources before removing them manually.",
    context: {
      providerId: "Runtime provider identifier.",
      root: "App root.",
      engine: "Forgotten engine fingerprint.",
      endpoint: "Recorded engine endpoint.",
      resources: "Comma-separated resources that may remain.",
    },
    owner: "@lando/engine",
  },
  LANDO_EVENT_FRAMES_DROPPED: {
    summary: "The event output reader fell behind and missed frames.",
    remediation: "Use a reader that keeps up with the event stream.",
    context: {},
    owner: "@lando/sdk",
  },
  LANDO_HELPER_COMMANDS_UNAVAILABLE: {
    summary: "A service mount hides Lando helper commands inside the container.",
    remediation: "Move the conflicting mount to another path to use those commands.",
    context: {
      service: "Affected service.",
      mount: "Conflicting mount path.",
      commands: "Helper commands hidden by the mount.",
    },
    owner: "@lando/engine",
  },
  LANDO_HOST_SHELL_SYNTAX: {
    summary: "A host tooling command or event step uses syntax that Bun Shell cannot run.",
    remediation: "Apply the suggested syntax change and run `lando app:config:lint` to see all findings.",
    context: { path: "Configuration path of the host command." },
    owner: "@lando/engine",
  },
  LANDO_LOCAL_CA_UNTRUSTED: {
    summary:
      "The system trust store does not include the local CA; browsers may warn on the app's HTTPS URLs.",
    remediation: "Run `lando setup` without `--skip-install-ca`.",
    context: { certsTrusted: "System trust result (false)." },
    owner: "@lando/engine",
  },
  LANDO_MESSAGE_WARN: {
    summary:
      "A publisher supplied a warning message without a code of its own. Context keys, if present, are supplied by the publisher.",
    remediation: "Read the message and follow the publisher's advice.",
    context: {},
    owner: "@lando/engine",
  },
  LANDO_NODE_PACKAGE_MANAGER_STALE: {
    summary:
      "A service was built with a different package manager installation than its current package.json selects.",
    remediation: "Run `lando start` to rebuild the service.",
    context: {
      service: "Affected service.",
      built: "Package manager in the built service.",
      declared: "Package manager currently selected.",
    },
    owner: "@lando/engine",
  },
  LANDO_NONROOT_LOW_PORT_UNVERIFIED: {
    summary: "Lando cannot verify that the service account may bind a declared low container port.",
    remediation:
      "Use an unprivileged listen port or verify that the runtime allows the account to bind this port.",
    context: {
      service: "Affected service.",
      provider: "Runtime provider.",
      user: "Configured container account.",
      port: "Container listen port.",
      policy: "Low-port permission policy, reported as unknown because Lando did not verify it.",
    },
    owner: "@lando/engine",
  },
  LANDO_OWNERSHIP_INVENTORY_UNREADABLE: {
    summary: "Lando could not read a provider's ownership inventory while listing apps.",
    remediation:
      "Check the provider plugin's state permissions or restore the inventory from a trusted backup, then rerun `lando list`.",
    context: { providerId: "Provider whose inventory could not be read." },
    owner: "@lando/core",
  },
  LANDO_PHPUNIT_ENV_SHADOWED: {
    summary:
      "A PHP service sets a name in its container environment that the app's phpunit.xml or phpunit.xml.dist also sets for tests, so tests read the container's value; a forced entry leaves the container's value in $_SERVER, which Laravel reads before getenv().",
    remediation:
      "Move a literal value into the service's dotenv values, which Lando writes to .env where the PHPUnit file overrides it, or remove the name from the service's environment. A secret or route value can't be written to .env, so remove it from the environment or stop declaring it in the PHPUnit file.",
    context: {
      service: "PHP service whose environment shadows the test setting.",
      name: "Environment variable name that both the service and PHPUnit set.",
      file: "PHPUnit file Lando read.",
    },
    owner: "@lando/engine",
  },
  LANDO_RECOVERY_SNAPSHOT_RETENTION_FAILED: {
    summary: "A database mutation completed, but Lando could not prune older recovery snapshots.",
    remediation:
      "Run `lando db:snapshots` to inspect them. Lando retries pruning after the next import, reset, or restore.",
    context: {
      service: "Database service name.",
      operation: "SQLite operation that completed.",
      recoverySnapshot: "Retained SQLite recovery snapshot ID.",
    },
    owner: "@lando/sql",
  },
  LANDO_ROUTER_PORTS_UNANSWERED: {
    summary: "At least one advertised proxy port did not answer HTTP.",
    remediation:
      "During setup, run `lando doctor`, then `lando global:restart`. For revalidation, inspect Traefik's startup log and the ports in `lando global:info`.",
    context: {
      httpPort: "Advertised HTTP port.",
      httpsPort: "Advertised HTTPS port.",
      check: "Setup or revalidation probe.",
    },
    owner: "@lando/proxy-traefik",
  },
  LANDO_ROUTE_URL_DRIFT: {
    summary: "A service's recorded environment uses route facts that no longer match the target service.",
    remediation: "Run `lando start` to give the consuming service the current route.",
    context: {
      app: "App identifier.",
      consumer: "Service with stale environment values.",
      target: "Service whose route changed.",
      recorded: "Recorded target URL.",
      current: "Currently resolved target URL.",
    },
    owner: "@lando/engine",
  },
  LANDO_SCRIPT_INVALID: {
    summary: "A script could not be loaded while Lando refreshed the app command cache.",
    remediation: "Run `lando app:config:lint`, fix the reported source, then retry your command.",
    context: { path: "Script file path." },
    owner: "@lando/core",
  },
  LANDO_SERVICE_NOT_RESUMED: {
    summary:
      "Lando could not confirm that a service resumed and became ready after a failed SQLite operation.",
    remediation: "Run `lando start` to bring the service back.",
    context: { service: "Service whose return to readiness Lando could not confirm." },
    owner: "@lando/sql",
  },
  LANDO_SERVICE_RESTARTING: {
    summary: "A supervised service is restarting during its readiness check.",
    remediation: "Inspect the service logs using the command in the notice.",
    context: {
      service: "Restarting service.",
      reason: "Readiness failure reason.",
      exitCode: "Last known exit code.",
      logTail: "Redacted tail of the service log.",
    },
    owner: "@lando/engine",
  },
  LANDO_TOOLING_INVALID: {
    summary: "A tooling task is unavailable while Lando refreshes the app command cache.",
    remediation: "Run `lando app:config:lint`, fix the reported source, then retry your command.",
    context: { path: "Tooling configuration source path.", task: "Unavailable task name." },
    owner: "@lando/core",
  },
  LANDO_VERSION_CONSTRAINT_SKIPPED: {
    summary:
      "LANDO_SKIP_VERSION_CONSTRAINT is set and the running Lando version does not satisfy a declared constraint.",
    remediation: "Use a Lando version that satisfies the constraint or update the declared range.",
    context: {
      range: "Required version range.",
      source: "Source declaring the constraint.",
      layer: "Configuration layer.",
      order: "Constraint order.",
      runningVersion: "Running Lando version.",
    },
    owner: "@lando/engine",
  },
  LANDO_WARNINGS_OMITTED: {
    summary: "The command produced more warnings than the result can retain.",
    remediation: "Fix the reported warnings, then rerun the command to see any that remain.",
    context: { omitted: "Number of additional warnings omitted." },
    owner: "@lando/sdk",
  },
} as const satisfies Readonly<Record<`LANDO_${string}`, CommandWarningDescriptor>>;

export const CommandWarningCode = Schema.Union(
  Record.keys(COMMAND_WARNING_CODES).map((code) =>
    Schema.Literal(code).annotate({ description: COMMAND_WARNING_CODES[code].summary }),
  ),
).annotate({
  identifier: "CommandWarningCode",
  title: "Command warning code",
  description: "Registered Lando warning codes and the condition each one reports.",
});
export type CommandWarningCode = typeof CommandWarningCode.Type;

type Publishable = Exclude<CommandWarningCode, "LANDO_WARNINGS_OMITTED" | "LANDO_EVENT_FRAMES_DROPPED">;
type ContextFor<C extends Publishable> = Readonly<
  Record<keyof (typeof COMMAND_WARNING_CODES)[C]["context"], string>
>;
type OptionalKeys<T, K extends keyof T> = Omit<T, K> & Partial<Pick<T, K>>;
type LoginContext = OptionalKeys<ContextFor<"LANDO_DATABASE_MISSING">, "changedMembers">;
type ContextVariants = {
  LANDO_DATABASE_MISSING: LoginContext;
  LANDO_DATABASE_CREDENTIALS_REJECTED: LoginContext;
  LANDO_CA_TRUST_INCOMPLETE: OptionalKeys<ContextFor<"LANDO_CA_TRUST_INCOMPLETE">, "reason" | "location">;
  LANDO_DATABASE_CREDENTIAL_CONVERGENCE_FAILED: OptionalKeys<
    ContextFor<"LANDO_DATABASE_CREDENTIAL_CONVERGENCE_FAILED">,
    "mutation" | "completed"
  >;
  LANDO_DATA_VOLUME_RECREATED: OptionalKeys<ContextFor<"LANDO_DATA_VOLUME_RECREATED">, "recordedEngine">;
  LANDO_RECOVERY_SNAPSHOT_RETENTION_FAILED: OptionalKeys<
    ContextFor<"LANDO_RECOVERY_SNAPSHOT_RETENTION_FAILED">,
    "operation" | "recoverySnapshot"
  >;
  LANDO_SERVICE_RESTARTING: OptionalKeys<ContextFor<"LANDO_SERVICE_RESTARTING">, "exitCode" | "logTail">;
  LANDO_BUILD_OUTPUT_CLEANUP_FAILED:
    | (Omit<ContextFor<"LANDO_BUILD_OUTPUT_CLEANUP_FAILED">, "path"> & { readonly path?: never })
    | (Pick<ContextFor<"LANDO_BUILD_OUTPUT_CLEANUP_FAILED">, "provider" | "path"> & {
        readonly owner?: never;
        readonly phase?: never;
      });
  LANDO_BUILT_IMAGE_CLEANUP_FAILED:
    | { readonly phase: "index"; readonly provider?: never }
    | (ContextFor<"LANDO_BUILT_IMAGE_CLEANUP_FAILED"> & { readonly phase: "image" });
};

/** Check conditional context fields before spreading them so typos don't escape excess-property checks. */
export type LandoCommandWarning = {
  [C in Publishable]: {
    readonly code: C;
    readonly message: string;
    readonly remediation?: string;
  } & (keyof ContextFor<C> extends never
    ? { readonly context?: never }
    : { readonly context: C extends keyof ContextVariants ? ContextVariants[C] : ContextFor<C> });
}[Publishable];
