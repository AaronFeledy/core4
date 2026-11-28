import { describe, expect, test } from "bun:test";
import { AbsolutePath, AppId, type AppPlan, ProviderId } from "@lando/sdk/schema";
import { EventService, RuntimeProvider } from "@lando/sdk/services";
import { DateTime, Effect, Stream } from "effect";

import { makeCrunRootlessExecCheck } from "../src/crun-exec-compatibility.ts";
import { withPing } from "./podman-api-fixtures.ts";
import { makeProviderLayer } from "./provider-fixture.ts";

const CRUN_1_31_BANNER = `crun version 1.31
commit: 0e849780ccb4da009a6241f28d71be20957ba56d
spec: 1.0.0
+SYSTEMD +SELINUX
`;

const badInfo = {
  version: { Version: "6.1.3" },
  host: {
    arch: "amd64",
    security: { rootless: true },
    ociRuntime: { name: "crun", version: CRUN_1_31_BANNER },
  },
};

const fixedInfo = { ...badInfo, version: { Version: "6.2.1" } };

const doctorInput = {
  providerId: "podman",
  platform: "linux" as const,
  env: {},
  userDataRoot: undefined,
  binDir: undefined,
  stateDir: undefined,
};

const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-11-21T00:00:00Z"),
  source: "provider-podman/crun-exec-compatibility.test.ts",
  runtime: 4 as const,
};

const plan: AppPlan = {
  id: AppId.make("crun-warn-app"),
  name: "Crun Warn App",
  slug: "crun-warn-app",
  root: AbsolutePath.make("/tmp/crun-warn-app"),
  provider: ProviderId.make("podman"),
  services: {},
  routes: [],
  stores: [],
  fileSync: [],
  metadata,
  extensions: {},
};

const recordingEvents = () => {
  const published: unknown[] = [];
  return {
    published,
    eventService: EventService.of({
      publish: (event) =>
        Effect.sync(() => {
          published.push(event);
        }),
      subscribe: () => Stream.empty,
      subscribeQueue: Effect.die("unused"),
      waitFor: () => Effect.never,
      subscribeWithHistory: () => Effect.never,
      waitForAny: () => Effect.never,
      query: () => Effect.succeed([]),
    }),
  };
};

describe("crun rootless exec doctor check", () => {
  test("warns for rootless Podman that cannot exec with its crun", async () => {
    const check = makeCrunRootlessExecCheck(() => Effect.succeed(badInfo));

    const reports = await Effect.runPromise(check.run(doctorInput));

    expect(reports).toMatchObject([
      {
        name: "crun-rootless-exec",
        status: "warn",
        severity: "warn",
        context: { providerId: "podman", podmanVersion: "6.1.3", crunVersion: "1.31" },
        solutions: [{ kind: "manual", command: "lando setup --provider=lando" }],
      },
    ]);
  });

  test("passes once Podman includes the exec fix", async () => {
    const check = makeCrunRootlessExecCheck(() => Effect.succeed(fixedInfo));

    expect(await Effect.runPromise(check.run(doctorInput))).toEqual([]);
  });

  test("skips other providers and an unreachable socket", async () => {
    const check = makeCrunRootlessExecCheck(() => Effect.succeed(badInfo));
    const unreachable = makeCrunRootlessExecCheck(() => Effect.fail(new Error("socket missing")));

    expect(await Effect.runPromise(check.run({ ...doctorInput, providerId: "lando" }))).toEqual([]);
    expect(await Effect.runPromise(unreachable.run(doctorInput))).toEqual([]);
  });
});

const makeProvider = (info: unknown, eventService: EventService["Service"]) =>
  Effect.runPromise(
    RuntimeProvider.pipe(
      Effect.provide(
        makeProviderLayer({
          platform: "linux",
          eventService,
          podmanApi: withPing({
            info: Effect.succeed(info),
            request: (request) =>
              Effect.succeed(
                request.method === "GET" && request.path.startsWith("/containers/json?")
                  ? { status: 200, body: "[]" }
                  : { status: 500, body: "unexpected request" },
              ),
          }),
        }),
      ),
    ),
  );

describe("crun rootless exec start warning", () => {
  test("warns once per provider without refusing to apply", async () => {
    const { published, eventService } = recordingEvents();
    const provider = await makeProvider(badInfo, eventService);

    await Effect.runPromise(Effect.scoped(provider.apply(plan, { reconcile: false })));
    await Effect.runPromise(Effect.scoped(provider.apply(plan, { reconcile: false })));

    expect(published).toMatchObject([
      { _tag: "message.warn", body: expect.stringContaining("lando setup --provider=lando") },
    ]);
  });

  test("stays quiet once Podman includes the exec fix", async () => {
    const { published, eventService } = recordingEvents();
    const provider = await makeProvider(fixedInfo, eventService);

    await Effect.runPromise(Effect.scoped(provider.apply(plan, { reconcile: false })));

    expect(published).toEqual([]);
  });
});
