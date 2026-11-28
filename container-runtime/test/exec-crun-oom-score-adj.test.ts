import { describe, expect, test } from "bun:test";
import { ProviderUnavailableError, ServiceExecError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, type AppPlan, ProviderId, ServiceName } from "@lando/sdk/schema";
import type { CommandSpec } from "@lando/sdk/services";
import { DateTime, Effect, Stream } from "effect";

import type { EngineHttpApi, EngineHttpRequest } from "../src/engine-api.ts";
import { exec, execStream } from "../src/podman/exec-transport.ts";
import { ContainerTransportError } from "../src/transport.ts";
import { installNonCompensatingExecUmask } from "./support/exec-umask.ts";

const ctx = { providerId: "podman", remediation: "Run `lando doctor`.", env: {} } as const;
const provider = ProviderId.make("podman");
const app = AppId.make("crun-exec");
const service = ServiceName.make("app");
const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-11-28T00:00:00Z"),
  source: "container-runtime/exec-crun-oom-score-adj.test.ts",
  runtime: 4 as const,
};
const plan: AppPlan = {
  id: app,
  name: "crun-exec",
  slug: "crun-exec",
  root: AbsolutePath.make("/tmp/crun-exec"),
  provider,
  services: {
    [service]: {
      name: service,
      type: "compose",
      provider,
      primary: true,
      artifact: { kind: "ref", ref: "alpine:3.20" },
      environment: {},
      mounts: [],
      endpoints: [],
      routes: [],
      dependsOn: [],
      hostAliases: [],
      metadata,
      extensions: {},
    },
  },
  routes: [],
  stores: [],
  fileSync: [],
  metadata,
  extensions: {},
};
const target = { app, service };

// What rootless Podman 6.0.1 with crun 1.31 writes when the user manager raised its oom_score_adj floor.
const CRUN_DENIAL =
  "Error: crun: write to `/proc/self/oom_score_adj`: Permission denied: OCI permission denied\n";
const ATTACH_RESET = "Error: read unixpacket @->/proc/self/fd/13/attach: read: connection reset by peer\n";

const attachFrame = (stream: 1 | 2, text: string): Uint8Array => {
  const payload = new TextEncoder().encode(text);
  const frame = new Uint8Array(8 + payload.length);
  frame[0] = stream;
  new DataView(frame.buffer).setUint32(4, payload.length);
  frame.set(payload, 8);
  return frame;
};

const execApi = (input: {
  readonly output: readonly Uint8Array[];
  readonly exitCode: number;
  readonly resetAfterOutput?: boolean;
}): EngineHttpApi => {
  const api: EngineHttpApi = {
    request: (request: EngineHttpRequest) =>
      Effect.succeed(
        request.method === "POST"
          ? { status: 201, body: JSON.stringify({ Id: "exec-1" }) }
          : { status: 200, body: JSON.stringify({ Running: false, ExitCode: input.exitCode }) },
      ),
    stream: (request) =>
      Stream.suspend(() => {
        request.onResponseHead?.();
        return Stream.fromIterable(input.output).pipe(
          Stream.concat(
            input.resetAfterOutput === true
              ? Stream.fail(
                  new ProviderUnavailableError({
                    providerId: "podman",
                    operation: "podman-api",
                    message: "attach reset",
                    remediation: "Start Podman and retry.",
                    cause: new ContainerTransportError({
                      kind: "read",
                      operation: "podman-api",
                      message: "attach reset",
                      systemCode: "ECONNRESET",
                    }),
                  }),
                )
              : Stream.empty,
          ),
        );
      }),
  };
  installNonCompensatingExecUmask(api);
  return api;
};

// The provider sets this when its engine is the rootless Podman and crun pair that denies execs.
const deniedEngine = { ctx, crunExecDenied: true } as const;

const run = (
  api: EngineHttpApi,
  command: CommandSpec,
  options: { readonly crunExecDenied?: boolean } = deniedEngine,
) => Effect.runPromise(exec(plan, target, command, { api, ctx, ...options }));

const runFailure = (api: EngineHttpApi, command: CommandSpec) =>
  Effect.runPromise(exec(plan, target, command, { api, ...deniedEngine }).pipe(Effect.flip));

const expectCrunDenial = (error: unknown) => {
  expect(error).toBeInstanceOf(ServiceExecError);
  expect(error).toMatchObject({
    service,
    details: { exitCode: 126, code: "LANDO_CRUN_EXEC_DENIED" },
    remediation: expect.stringContaining("lando setup --provider=lando"),
  });
};

describe("exec when crun cannot lower the exec process's oom_score_adj", () => {
  test("fails with the crun remediation instead of a bare exit 126", async () => {
    const api = execApi({
      output: [attachFrame(2, CRUN_DENIAL), attachFrame(2, ATTACH_RESET)],
      exitCode: 126,
    });

    expectCrunDenial(await runFailure(api, { command: ["echo", "hi"] }));
  });

  test("streams the denial without Podman's attach reset", async () => {
    const api = execApi({
      output: [attachFrame(2, CRUN_DENIAL), attachFrame(2, ATTACH_RESET)],
      exitCode: 126,
    });
    const stderr: string[] = [];

    const error = await Effect.runPromise(
      Stream.runForEach(
        execStream(plan, target, { command: ["echo", "hi"] }, { api, ...deniedEngine }),
        (chunk) =>
          Effect.sync(() => {
            if ("kind" in chunk && chunk.kind === "stderr")
              stderr.push(new TextDecoder().decode(chunk.chunk));
          }),
      ).pipe(Effect.scoped, Effect.flip),
    );

    expectCrunDenial(error);
    expect(stderr).toEqual([CRUN_DENIAL]);
  });

  test("recognizes the denial on a TTY exec", async () => {
    const api = execApi({ output: [new TextEncoder().encode(CRUN_DENIAL)], exitCode: 126 });

    expectCrunDenial(await runFailure(api, { command: ["sh"], tty: true }));
  });

  test("recognizes the denial when the attach socket resets under stdin", async () => {
    const api = execApi({ output: [attachFrame(2, CRUN_DENIAL)], exitCode: 126, resetAfterOutput: true });
    const stdinStream = {
      async *[Symbol.asyncIterator]() {
        yield new Uint8Array([0x61]);
      },
    };

    expectCrunDenial(await runFailure(api, { command: ["cat"], stdinStream }));
  });

  test("leaves a command that prints the same text after it started", async () => {
    const api = execApi({
      output: [attachFrame(1, "starting\n"), attachFrame(2, CRUN_DENIAL)],
      exitCode: 126,
    });

    expect(await run(api, { command: ["sh", "-c", "replay-log"] })).toEqual({
      exitCode: 126,
      stdout: "starting\n",
      stderr: CRUN_DENIAL,
    });
  });

  test("leaves other exit 126 failures as the command's own result", async () => {
    const api = execApi({ output: [attachFrame(2, "sh: /app/run.sh: Permission denied\n")], exitCode: 126 });

    expect(await run(api, { command: ["/app/run.sh"] })).toEqual({
      exitCode: 126,
      stdout: "",
      stderr: "sh: /app/run.sh: Permission denied\n",
    });
  });

  test("preserves command output matching the denial when the exit code is not 126", async () => {
    const api = execApi({ output: [attachFrame(2, CRUN_DENIAL)], exitCode: 1 });

    expect(await run(api, { command: ["sh", "-c", "replay-log"] })).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: CRUN_DENIAL,
    });
  });

  test("leaves the same output alone on an engine not known to deny execs", async () => {
    const api = execApi({
      output: [attachFrame(2, CRUN_DENIAL), attachFrame(2, ATTACH_RESET)],
      exitCode: 126,
    });

    expect(await run(api, { command: ["sh", "-c", "replay-log"] }, {})).toEqual({
      exitCode: 126,
      stdout: "",
      stderr: CRUN_DENIAL + ATTACH_RESET,
    });
  });
});
