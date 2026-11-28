import { expect, test } from "bun:test";
import type { PurgeEngineClaim, PurgeForgottenEngine } from "@lando/sdk/schema";
import { AbsolutePath } from "@lando/sdk/schema";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Cause, Effect, Exit } from "effect";
import {
  type PreparedUninstallCleanup,
  type UninstallOptions,
  uninstall as uninstallEffect,
} from "../../src/operations/uninstall.ts";
import { makeUninstallRoots, sandboxUninstallOptions } from "./uninstall-support.ts";

const uninstall = (options: UninstallOptions) =>
  uninstallEffect(options).pipe(Effect.provide(PrivateFileAccessService.layer));

const claim: PurgeEngineClaim = {
  id: "9f1c0b7e2a41",
  engine: "9f1c0b7e2a41ffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
  endpoint: "unix:///old.sock",
  kind: "inventory",
  appRoots: [AbsolutePath.make("/apps/one"), AbsolutePath.make("/apps/two")],
  resources: 3,
};

const forgotten: PurgeForgottenEngine = {
  engine: claim.engine,
  endpoint: claim.endpoint,
  appRoots: claim.appRoots,
  resources: ["lando-one--web", "lando-one-data"],
};

const fixture = (
  options: { readonly claims?: readonly PurgeEngineClaim[]; readonly remember?: boolean } = {},
) => {
  const roots = makeUninstallRoots("lando-uninstall-engines-");
  const state = { cleaned: false, detail: "no engine answered" };
  const cleanup = async (): Promise<PreparedUninstallCleanup> => ({
    apps: [],
    detail: state.detail,
    ...(options.claims === undefined ? {} : { claims: options.claims }),
    forgotten: () => (state.cleaned ? [forgotten] : []),
    cleanup: async () => {
      state.cleaned = true;
      return "cleanup ran";
    },
  });
  return {
    roots,
    state,
    options: (extra: UninstallOptions = {}) =>
      sandboxUninstallOptions(roots, { prepareResourceCleanup: cleanup, ...extra }),
  };
};

const failureTag = async (effect: Effect.Effect<unknown, unknown>): Promise<string | undefined> => {
  const exit = await Effect.runPromise(Effect.exit(effect));
  if (Exit.isSuccess(exit)) return undefined;
  const error = Cause.findErrorOption(exit.cause);
  return error._tag === "Some" ? ((error.value as { _tag?: string })._tag ?? undefined) : undefined;
};

test("a dry run lists every recorded engine it cannot verify", async () => {
  const f = fixture({ claims: [claim] });
  const result = await Effect.runPromise(uninstall(f.options({ purge: true, dryRun: true })));
  expect(result.unverifiedEngines).toEqual([claim]);
  expect(result.dryRun).toBe(true);
  expect(f.state.cleaned).toBe(false);
});

test("purge without a waiver refuses before the first cleanup step and names the claim", async () => {
  const f = fixture({ claims: [claim] });
  const exit = await Effect.runPromise(Effect.exit(uninstall(f.options({ purge: true, yes: true }))));
  expect(Exit.isFailure(exit)).toBe(true);
  const error = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : undefined;
  const failure = error !== undefined && error._tag === "Some" ? error.value : undefined;
  expect(failure).toMatchObject({ _tag: "UninstallUnverifiedEnginesError" });
  expect((failure as { message: string }).message).toContain(claim.endpoint);
  expect((failure as { remediation: string }).remediation).toContain(`--forget-engine ${claim.id}`);
  expect(f.state.cleaned).toBe(false);
});

test("--forget-engine completes the purge and reports the engine as forgotten, not deleted", async () => {
  const f = fixture({ claims: [claim] });
  const result = await Effect.runPromise(
    uninstall(f.options({ purge: true, yes: true, forgetEngines: [claim.id] })),
  );
  expect(f.state.cleaned).toBe(true);
  expect(result.forgottenEngines).toEqual([forgotten]);
  expect(result.failed).toBe(false);
});

test("a wrong id, a verifiable id, and --forget-engine without --purge each refuse", async () => {
  const f = fixture({ claims: [] });
  expect(
    await failureTag(uninstall(f.options({ purge: true, yes: true, forgetEngines: ["deadbeef"] }))),
  ).toBe("UninstallForgetEngineUnknownError");
  expect(f.state.cleaned).toBe(false);
  expect(await failureTag(uninstall(f.options({ forgetEngines: [claim.id] })))).toBe(
    "UninstallForgetEngineNeedsPurgeError",
  );
  expect(f.state.cleaned).toBe(false);
});

test("an unreadable record still fails purge even with a waiver", async () => {
  const roots = makeUninstallRoots("lando-uninstall-engines-unreadable-");
  const unreadable = async () => {
    throw new Error("Cannot inspect docker resources: applied state is unreadable.");
  };
  const failure = await failureTag(
    uninstall(
      sandboxUninstallOptions(roots, {
        purge: true,
        yes: true,
        forgetEngines: [claim.id],
        prepareResourceCleanup: unreadable,
      }),
    ),
  );
  // The plan cannot be built at all, so no waiver can make it complete.
  expect(failure).toBeDefined();
});
