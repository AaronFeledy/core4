import { describe, expect, test } from "bun:test";
import { layer as makeProviderLayer } from "@lando/provider-podman";
import { RuntimeProvider } from "@lando/sdk/services";
import { Effect } from "effect";

import { withPing } from "./podman-api-fixtures.ts";

const libpodInfo = (podman: string) => ({
  version: { Version: podman },
  host: {
    arch: "amd64",
    security: { rootless: true },
    ociRuntime: {
      name: "crun",
      version: "crun version 1.31\ncommit: a84965e1278d08d6c75d5b8a41a3e72a7a11fa5b\n",
    },
  },
});

const advisoriesFor = (info: unknown) =>
  Effect.runPromise(
    RuntimeProvider.pipe(
      Effect.provide(
        makeProviderLayer({
          platform: "linux",
          podmanApi: withPing({
            info: Effect.succeed(info),
            request: () => Effect.succeed({ status: 500, body: "unused" }),
          }),
        }),
      ),
      Effect.map((provider) => provider.advisories),
    ),
  );

describe("provider-podman crun exec advisory", () => {
  test("advises rootless Podman that cannot exec with its crun", async () => {
    expect(await advisoriesFor(libpodInfo("6.1.3"))).toMatchObject([
      {
        code: "LANDO_CRUN_EXEC_DENIED",
        remediation: expect.stringContaining("lando setup --provider=lando"),
        context: { podmanVersion: "6.1.3", crunVersion: "1.31" },
      },
    ]);
  });

  test("has no advisory once Podman includes the exec fix", async () => {
    expect(await advisoriesFor(libpodInfo("6.2.1"))).toBeUndefined();
  });
});
