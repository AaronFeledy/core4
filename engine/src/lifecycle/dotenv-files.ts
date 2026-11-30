import { mapFailures } from "@lando/sdk/command-result";
import { ManagedFileError } from "@lando/sdk/errors";
import { MessageInfoEvent } from "@lando/sdk/events";
import {
  AbsolutePath,
  type AppPlan,
  type ManagedFile,
  PortablePath,
  planAppIdentity,
} from "@lando/sdk/schema";
import { EventService, ManagedFileService } from "@lando/sdk/services";
import { DateTime, Effect, Option } from "effect";
import { markStartMutation } from "../operations/start-incomplete-notice.ts";
import { dotenvFilesForPlan } from "../planner/dotenv.ts";

export const DOTENV_BLOCK_NOTICE =
  "Lando rewrites this block from the app's Landofile on every start. Put your own settings below it; later lines win.";

const DOTENV_OWNER = "lando:dotenv";

// Keep the managed-file service's conflict and I/O advice; add context only
// when the dotenv destination changes the remedy.
const remediationFor = (error: ManagedFileError, file: string, service: string): string => {
  switch (error.reason) {
    case "path":
      return `services.${service}.dotenv.file (${file}) must be a regular file inside the app root; Lando does not write through a link that leaves it. Point it at a path inside the app, or remove dotenv and set the values yourself.`;
    case "decode":
      return `${file} is not valid UTF-8 text; Lando only edits UTF-8 dotenv files.`;
    case "format":
      return `services.${service}.dotenv cannot be written to ${file}. Check the declared values, then run the command again.`;
    case "conflict":
    case "io":
      return error.remediation;
  }
};

const dotenvError = (error: ManagedFileError, file: string, service: string): ManagedFileError =>
  new ManagedFileError({
    reason: error.reason,
    operation: error.operation,
    path: error.path ?? file,
    cause: error,
    remediation: remediationFor(error, file, service),
  });

/**
 * Reconcile every dotenv file the plan declares before any container exists:
 * one fenced block per file, holding the merged values of every service that
 * names it. The whole plan is reconciled regardless of `--service`, because a
 * file's content is an app-level fact. Scratch and global apps never get here.
 */
export const reconcileDotenvFiles = Effect.fn("AppOperation.reconcileDotenvFiles")(function* (plan: AppPlan) {
  const files = dotenvFilesForPlan(plan);
  const [first] = files;
  if (first === undefined) return;
  const managedFile = yield* Effect.serviceOption(ManagedFileService);
  if (Option.isNone(managedFile)) {
    const service = first.services[0] ?? "this app";
    return yield* Effect.fail(
      new ManagedFileError({
        reason: "io",
        operation: "apply",
        path: first.file,
        remediation: `This app declares services.${service}.dotenv, but ManagedFileService is not available in this runtime.`,
      }),
    );
  }
  const appRoot = planAppIdentity(plan).appRoot;
  const entries: Array<ManagedFile> = files.map((file) => ({
    id: `${DOTENV_OWNER}:${file.file}`,
    owner: DOTENV_OWNER,
    path: PortablePath.make(file.file),
    base: AbsolutePath.make(appRoot),
    mode: "block",
    format: "env",
    marker: "dotenv",
    content: { kind: "structured", data: file.values },
    onConflict: "overwrite",
    ensureBlock: {
      notice: DOTENV_BLOCK_NOTICE,
      ...(file.seed === undefined ? {} : { seed: PortablePath.make(file.seed) }),
    },
  }));
  const service = (file: string): string =>
    files.find((candidate) => file === candidate.file || file.endsWith(`/${candidate.file}`))?.services[0] ??
    "this app";
  const mapDotenvFailure = (error: ManagedFileError): ManagedFileError =>
    dotenvError(error, error.path ?? entries[0]?.path ?? ".env", service(error.path ?? ""));
  const planned = yield* managedFile.value.plan(entries).pipe(mapFailures(mapDotenvFailure));
  // The preview can miss a concurrent edit, and apply can fail after writing
  // one of several files. Mark mutations from apply as well as from the preview.
  if (
    planned.entries.some(
      (entry) => entry.action === "create" || entry.action === "update" || entry.action === "adopt-detected",
    )
  )
    yield* markStartMutation(plan);
  const result = yield* managedFile.value.apply(entries).pipe(
    Effect.scoped,
    Effect.onError(() => markStartMutation(plan)),
    mapFailures(mapDotenvFailure),
  );
  if (result.entries.some((entry) => entry.action === "create" || entry.action === "update"))
    yield* markStartMutation(plan);
  const events = yield* Effect.serviceOption(EventService);
  if (Option.isNone(events)) return;
  for (const entry of result.entries) {
    const body = ((): string | undefined => {
      switch (entry.action) {
        case "create": {
          const seed = entries.find((candidate) => candidate.id === entry.id)?.ensureBlock?.seed;
          return entry.seedApplied === true
            ? `Lando created ${entry.path} from ${seed ?? "its seed file"} and added its settings block.`
            : `Lando created ${entry.path} with its settings block.`;
        }
        case "update":
          return `Lando updated its settings block in ${entry.path}.`;
        case "skip-unchanged":
        case "skip-adopted":
        case "conflict":
        case "adopt-detected":
          return undefined;
      }
    })();
    if (body === undefined) continue;
    // Events are observational: a failed publish never fails the activation.
    yield* events.value
      .publish(MessageInfoEvent.make({ body, timestamp: DateTime.nowUnsafe() }))
      .pipe(Effect.catchCause(() => Effect.void));
  }
});
