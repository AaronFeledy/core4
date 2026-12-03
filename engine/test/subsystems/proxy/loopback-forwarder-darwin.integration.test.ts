import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Forward,
  launchdCandidate,
  logLaunchdHost,
  waitForNcChildren,
  wildcardCandidate,
} from "./fixtures/loopback-forwarder-candidates.ts";
import {
  echoEof,
  exchange,
  httpBody,
  httpRequest,
  loopback,
  startEchoBackend,
  startHttpBackend,
  withOpenEcho,
} from "./fixtures/loopback-forwarder-sockets.ts";

const candidates = [
  { shape: "L", make: launchdCandidate, lanOutcomes: ["refused"], afterConnections: waitForNcChildren },
  { shape: "W", make: wildcardCandidate, lanOutcomes: ["eof", "reset"] },
] as const;

async function assertHttp(port: number, property: string): Promise<void> {
  const result = await exchange({ host: loopback, port }, { bytes: httpRequest });
  expect(result.kind, property).toBe("eof");
  const [headers, body] = result.body.split("\r\n\r\n");
  expect(headers, property).toMatch(/^HTTP\/1\.[01] 200\b/);
  expect(body, property).toBe(httpBody);
}

async function assertHalfClose(port: number, property: string): Promise<void> {
  const bytes = "half-close echo\n";
  const result = await exchange({ host: loopback, port }, { bytes, halfClose: true });
  expect(result, property).toEqual({ kind: "eof", body: bytes + echoEof });
}

const nativeTest = process.platform === "darwin" ? test.serial : test.skip;
for (const spec of candidates) {
  const { shape } = spec;
  nativeTest(
    `${shape}: unprivileged loopback forwarding on macOS ports 80 and 443`,
    async () => {
      const uid = process.getuid?.() ?? 0;
      expect(uid, `${shape} no-sudo bind must run as a non-root user`).toBeGreaterThan(0);
      if (shape === "L") await logLaunchdHost();
      await using http = await startHttpBackend();
      await using echo = await startEchoBackend();
      const forwards = [
        { port: 80, backendPort: http.port },
        { port: 443, backendPort: echo.port },
      ] as const satisfies readonly Forward[];
      const directory = await mkdtemp(join(tmpdir(), "lando-loopback-forwarder-"));
      const candidate = spec.make(directory, uid);
      const failures: Error[] = [];
      const probe = async (property: string, check: (label: string) => Promise<void>) => {
        const label = `${shape} ${property}`;
        try {
          await check(label);
          console.info(`${label}: PASS`);
          return true;
        } catch (cause) {
          if (!(cause instanceof Error)) throw cause;
          failures.push(new Error(`${label}: ${cause.message}`, { cause }));
          console.error(`${label}: FAIL`, cause);
          return false;
        }
      };

      try {
        for (const generation of ["initial", "reload"] as const) {
          const bound = new Set<number>();
          try {
            for (const forward of forwards) {
              if (
                await probe(`${generation} unprivileged bind :${forward.port}`, () =>
                  candidate.start(forward),
                )
              ) {
                bound.add(forward.port);
              }
            }
            if (generation === "initial") {
              const lan = Object.values(networkInterfaces())
                .flatMap((entries) => entries ?? [])
                .find(({ family, internal }) => family === "IPv4" && !internal)?.address;
              if (lan === undefined) {
                console.warn(`${shape} LAN isolation: SKIP (runner has no non-loopback IPv4)`);
              } else {
                for (const [forward, backend] of [
                  [forwards[0], http],
                  [forwards[1], echo],
                ] as const) {
                  if (!bound.has(forward.port)) continue;
                  await probe(`LAN isolation :${forward.port}`, async (label) => {
                    const before = backend.connections;
                    const result = await exchange(
                      { host: lan, localAddress: lan, port: forward.port },
                      { bytes: forward.port === 80 ? httpRequest : "LAN echo probe\n" },
                    );
                    expect(spec.lanOutcomes, label).toContain(result.kind);
                    expect(result.body, label).toBe("");
                    if (shape === "W") {
                      // The worker must process this second connection after it denied the LAN peer.
                      if (forward.port === 80) {
                        await assertHttp(forward.port, label);
                      } else {
                        await withOpenEcho(forward.port, async (ping) => {
                          expect(await ping("s"), label).toBe("s");
                        });
                      }
                      expect(backend.connections - before, label).toBe(1);
                    }
                  });
                }
              }
            }
            if (bound.has(80)) {
              await probe(`${generation} HTTP forwarding and server EOF :80`, (label) =>
                assertHttp(80, label),
              );
            }
            if (bound.has(443)) {
              await probe(`${generation} TCP echo and client half-close :443`, (label) =>
                assertHalfClose(443, label),
              );
            }
            if (generation === "initial" && bound.size === forwards.length) {
              await probe("20 parallel HTTP requests with a long-lived echo", async (label) => {
                await withOpenEcho(443, async (ping) => {
                  expect(await ping("a"), label).toBe("a");
                  const requests = await Promise.allSettled(
                    Array.from({ length: 20 }, () => assertHttp(80, label)),
                  );
                  expect(await ping("b"), label).toBe("b");
                  expect(
                    requests.filter((result) => result.status === "rejected"),
                    label,
                  ).toEqual([]);
                });
              });
            }
            if ("afterConnections" in spec && bound.size > 0) {
              await probe(`${generation} nc child cleanup within 5s`, () => spec.afterConnections(forwards));
            }
          } finally {
            for (const forward of forwards) {
              await probe(`${generation} teardown :${forward.port}`, async (label) => {
                await candidate.stop(forward);
                if (bound.has(forward.port)) {
                  const result = await exchange({ host: loopback, port: forward.port });
                  expect(result.kind, label).toBe("refused");
                }
              });
            }
          }
          if (bound.size === 0) break;
        }
      } finally {
        await rm(directory, { recursive: true, force: true });
      }

      if (failures.length > 0)
        throw new AggregateError(failures, failures.map(({ message }) => message).join("\n"));
    },
    { timeout: 180_000 },
  );
}
