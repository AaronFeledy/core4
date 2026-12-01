import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cliRuntimeOptions } from "@lando/engine/runtime/cli-options";
import { CommandResultEnvelope, StreamFrame } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { makeLandoRuntime } from "../../src/runtime/layer";
import { makeScenarioProvider } from "../../src/testing/scenario-provider";

const landofile = `name: storage-fixture
services:
  base:
    type: compose
    image: alpine
  db:
    type: mysql
    depends_on:
      - base
  files:
    type: compose
    image: alpine
    volumes:
      - "/a b"
      - /second
      - /third
`;

export const storageTestApp = Effect.acquireRelease(
  Effect.promise(async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-reset-cli-"));
    const file = join(root, ".lando.yml");
    await Bun.write(file, landofile);
    const env = {
      LANDO_USER_DATA_ROOT: join(root, "data"),
      LANDO_USER_CACHE_ROOT: join(root, "cache"),
      LANDO_USER_CONF_ROOT: join(root, "config"),
      LANDO_SYSTEM_PLUGIN_ROOT: join(root, "plugins"),
    };
    const provider = makeScenarioProvider();
    const host = {
      cwd: root,
      env,
      providerRegistry: provider.layer,
      serviceLayers: [provider.hostServices],
    };
    const runtime = () =>
      makeLandoRuntime(
        cliRuntimeOptions(
          {
            bootstrap: "app",
            cwd: root,
            config: { userDataRoot: env.LANDO_USER_DATA_ROOT },
            plugins: { policy: "discovery" },
          },
          env,
        ),
      );
    return {
      root,
      file,
      landofile,
      host,
      provider,
      runtime,
    };
  }),
  ({ root }) => Effect.promise(() => rm(root, { recursive: true, force: true })),
);

export const invocationResult = (stdout: string) => {
  const raw: unknown = JSON.parse(stdout.trim().split("\n").at(-1) ?? "");
  if (Schema.is(CommandResultEnvelope)(raw)) return raw;
  const frame = Schema.decodeUnknownSync(StreamFrame)(raw);
  if (frame._tag !== "result") throw new TypeError("Missing terminal result frame.");
  return frame.envelope;
};
