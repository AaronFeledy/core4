import { describe, expect, test } from "bun:test";
import { ServiceName } from "@lando/sdk/schema";
import { makeTestCertificateAuthority } from "@lando/sdk/test";
import { Effect } from "effect";
import { type AcquisitionState, readAcquisitionState } from "../src/port-acquisition-state.ts";
import { makeTraefikRouterService } from "../src/proxy.ts";
import { acquisitionStateFile } from "../src/proxy-paths.ts";
import type { ProxyFileSystem, ProxyPaths } from "../src/proxy-types.ts";
import { makeAckStore } from "./observe-routes-fixture.ts";

const router = {
  httpPort: 46080,
  httpsPort: 46443,
  httpFallbacks: [46081, 46082],
  httpsFallbacks: [46444, 46445],
} as const;
const config = { defaultDomain: "lndo.site", router };
const common = {
  notices: [],
  fingerprint: {
    http: [router.httpPort, ...router.httpFallbacks],
    https: [router.httpsPort, ...router.httpsFallbacks],
    bindAddress: "127.0.0.1",
  },
} as const;
const direct = {
  ...common,
  mode: "direct",
  httpPort: 46080,
  httpsPort: 46443,
} as const satisfies AcquisitionState;
const fallback = {
  ...common,
  mode: "fallback",
  httpPort: 46081,
  httpsPort: 46444,
  fallbackReasons: { http: "occupied", https: "occupied" },
} as const satisfies AcquisitionState;

const fixture = (platform: ProxyPaths["platform"] = "linux") => {
  const paths = { platform, globalAppRoot: "/lando/global" };
  const files = new Map<string, string>();
  const own = new Set<number>();
  const foreign = new Set<number>();
  const ownershipRequests: number[][] = [];
  const applied: AcquisitionState[] = [];
  let ownershipFails = false;
  const fileSystem: ProxyFileSystem = {
    mkdir: () => Effect.void,
    exists: (path) => Effect.succeed(files.has(path)),
    readDir: () => Effect.succeed([]),
    readText: (path) => {
      const content = files.get(path);
      return content === undefined ? Effect.fail(new Error("missing fixture file")) : Effect.succeed(content);
    },
    writeAtomic: (path, content) => Effect.sync(() => void files.set(path, String(content))),
    writeSecretAtomic: (path, content) => Effect.sync(() => void files.set(path, String(content))),
    remove: (path) => Effect.sync(() => void files.delete(path)),
  };
  const service = makeTraefikRouterService({
    stateStore: makeAckStore([]),
    paths,
    fileSystem,
    certificateAuthority: makeTestCertificateAuthority(),
    probeBind: (_host, port) =>
      Effect.succeed(
        foreign.has(port) || (platform !== "win32" && own.has(port))
          ? { kind: "EADDRINUSE" as const, code: "EADDRINUSE" }
          : { kind: "success" as const },
      ),
    probeForward: () => Effect.succeed({ kind: "success" as const }),
    globalApp: {
      occupiedPublishPorts: (ports) =>
        Effect.succeed(ports.filter((port) => own.has(port) || foreign.has(port))),
      ownedPublishPorts: (serviceId, ports) => {
        expect(serviceId).toBe(ServiceName.make("traefik"));
        ownershipRequests.push([...ports]);
        return ownershipFails
          ? Effect.fail(new Error("provider unavailable"))
          : Effect.succeed(ports.filter((port) => own.has(port)));
      },
      ensureRunning: Effect.fnUntraced(function* () {
        const state = yield* readAcquisitionState(fileSystem, paths);
        if (state !== undefined) applied.push(state);
        return [{ name: "traefik", state: "running", endpoints: [] }];
      }),
    },
  });
  return {
    service,
    own,
    foreign,
    applied,
    ownershipRequests,
    failOwnership: () => {
      ownershipFails = true;
    },
    seed: <Persisted extends Pick<AcquisitionState, "httpPort" | "httpsPort">>(record: Persisted) => {
      files.set(acquisitionStateFile(paths), JSON.stringify(record));
      own.add(record.httpPort);
      own.add(record.httpsPort);
    },
    state: () => Effect.runPromise(readAcquisitionState(fileSystem, paths)),
  };
};

describe("router ownership-aware rescans", () => {
  for (const platform of ["linux", "win32"] as const) {
    test(`setup keeps owned HTTPS when HTTP preference changes on ${platform}`, async () => {
      // Given
      const f = fixture(platform);
      f.seed(direct);
      // When
      await Effect.runPromise(
        Effect.scoped(
          f.service.setup(
            {
              ...config,
              router: { ...router, httpPort: 46090 },
            },
            { reacquirePorts: true },
          ),
        ),
      );
      // Then
      expect(await f.state()).toMatchObject({
        mode: "direct",
        httpPort: 46090,
        httpsPort: 46443,
        notices: [],
      });
      expect(f.applied).toMatchObject([{ httpPort: 46090, httpsPort: 46443 }]);
    });

    test(`setup keeps the same direct pair when its own router holds both ports on ${platform}`, async () => {
      // Given
      const f = fixture(platform);
      f.seed(direct);
      // When
      await Effect.runPromise(Effect.scoped(f.service.setup(config, { reacquirePorts: true })));
      // Then
      expect(await f.state()).toMatchObject({
        mode: "direct",
        httpPort: 46080,
        httpsPort: 46443,
        notices: [],
      });
    });
  }

  test("explicit setup reclaims freed preferred ports when an owned fallback pair is still running", async () => {
    // Given
    const f = fixture("win32");
    f.seed(fallback);
    // When
    await Effect.runPromise(Effect.scoped(f.service.setup(config, { reacquirePorts: true })));
    // Then
    expect(await f.state()).toMatchObject(direct);
    expect(f.applied).toMatchObject([direct]);
  });

  test("setup ignores a legacy record and reclaims the owned first fallback pair when preferred ports remain occupied", async () => {
    const f = fixture();
    f.seed({ ...common, mode: "occupied-hop", httpPort: 46081, httpsPort: 46444 });
    f.foreign.add(46080);
    f.foreign.add(46443);
    expect(await f.state()).toBeUndefined();

    await Effect.runPromise(Effect.scoped(f.service.setup(config, { reacquirePorts: true })));

    const expected = {
      mode: "fallback",
      httpPort: 46081,
      httpsPort: 46444,
      fallbackReasons: { http: "occupied", https: "occupied" },
    };
    expect(await f.state()).toMatchObject(expected);
    expect(f.applied).toMatchObject([expected]);
  });

  test("setup reclaims an earlier fallback when the preferred port stays occupied", async () => {
    // Given
    const f = fixture("win32");
    f.seed({ ...fallback, httpPort: 46082, httpsPort: 46445 });
    f.foreign.add(46080);
    // When
    await Effect.runPromise(Effect.scoped(f.service.setup(config, { reacquirePorts: true })));
    // Then
    expect(await f.state()).toMatchObject({
      mode: "fallback",
      httpPort: 46081,
      httpsPort: 46443,
      fallbackReasons: { http: "occupied" },
    });
  });

  test("a foreign HTTP port holder records an HTTP-only fallback reason and notice", async () => {
    // Given
    const f = fixture();
    f.foreign.add(46080);
    // When
    await Effect.runPromise(Effect.scoped(f.service.setup(config, { reacquirePorts: true })));
    // Then
    const state = await f.state();
    expect(state).toMatchObject({
      mode: "fallback",
      httpPort: 46081,
      httpsPort: 46443,
      fallbackReasons: { http: "occupied" },
      notices: [expect.any(String)],
    });
  });

  test("prepare keeps the owned fallback pair and refreshes reasons when preferred ports become free", async () => {
    // Given
    const f = fixture("win32");
    f.seed(fallback);
    if (f.service.prepare === undefined) throw new Error("prepare is unavailable");
    // When
    await Effect.runPromise(f.service.prepare(config));
    // Then
    expect(await f.state()).toMatchObject({
      mode: "fallback",
      httpPort: 46081,
      httpsPort: 46444,
      fallbackReasons: { http: "retained", https: "retained" },
    });
    expect(f.applied).toEqual([]);
  });

  test("prepare rescans changed preferences without discarding the owned HTTPS port", async () => {
    // Given
    const f = fixture();
    f.seed(direct);
    if (f.service.prepare === undefined) throw new Error("prepare is unavailable");
    // When
    await Effect.runPromise(f.service.prepare({ ...config, router: { ...router, httpPort: 46090 } }));
    // Then
    expect(await f.state()).toMatchObject({ mode: "direct", httpPort: 46090, httpsPort: 46443 });
  });

  test("app-start router setup keeps an owned fallback pair when preferences are unchanged", async () => {
    // Given
    const f = fixture("win32");
    f.seed(fallback);
    // When
    await Effect.runPromise(Effect.scoped(f.service.setup(config)));
    // Then
    const expected = {
      mode: "fallback",
      httpPort: 46081,
      httpsPort: 46444,
      fallbackReasons: { http: "retained", https: "retained" },
    };
    expect(await f.state()).toMatchObject(expected);
    expect(f.applied).toMatchObject([expected]);
  });

  for (const platform of ["linux", "win32"] as const) {
    test(`ownership query failure keeps conservative fallback classification on ${platform}`, async () => {
      // Given
      const f = fixture(platform);
      f.seed(direct);
      f.failOwnership();
      // When
      await Effect.runPromise(Effect.scoped(f.service.setup(config, { reacquirePorts: true })));
      // Then
      expect(await f.state()).toMatchObject({
        mode: "fallback",
        httpPort: 46081,
        httpsPort: 46444,
        fallbackReasons: { http: "occupied", https: "occupied" },
      });
    });
  }

  test("first setup on free ports never queries router ownership", async () => {
    // Given
    const f = fixture();
    f.failOwnership();
    // When
    await Effect.runPromise(Effect.scoped(f.service.setup(config, { reacquirePorts: true })));
    // Then
    expect(await f.state()).toMatchObject({ mode: "direct", httpPort: 46080, httpsPort: 46443 });
    expect(f.ownershipRequests).toEqual([]);
  });
});
