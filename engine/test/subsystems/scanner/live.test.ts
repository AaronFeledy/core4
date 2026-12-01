import { describe, expect, test } from "bun:test";
import { AbsolutePath, type AppPlan, ProviderId, type ScanPlan, ServiceName } from "@lando/sdk/schema";
import { DateTime, Effect } from "effect";

import * as liveModule from "../../../src/subsystems/scanner/live.ts";
import {
  appId,
  drive,
  endpointsOf,
  httpStatus,
  marker,
  publishedEndpoint,
  requestSequence,
  secret,
  withFakeRedaction,
} from "./support.ts";

const { makeUrlScanner } = liveModule;

const web = ServiceName.make("web");
const db = ServiceName.make("db");

const planWithScanner = (scanner: ScanPlan): AppPlan => ({
  id: appId,
  name: "myapp",
  slug: "myapp",
  root: AbsolutePath.make("/tmp/myapp"),
  provider: ProviderId.make("test"),
  routes: [],
  stores: [],
  fileSync: [],
  metadata: { resolvedAt: DateTime.makeUnsafe(0), source: "test", runtime: 4 },
  extensions: {},
  services: {
    [web]: {
      name: web,
      type: "web",
      provider: ProviderId.make("test"),
      primary: true,
      environment: {},
      mounts: [],
      endpoints: [],
      routes: [],
      dependsOn: [],
      hostAliases: [],
      metadata: { resolvedAt: DateTime.makeUnsafe(0), source: "test", runtime: 4 },
      extensions: {},
      scanner,
    },
  },
});

describe("makeUrlScanner", () => {
  test("plan path and okCodes override defaults for that service only", async () => {
    // Given two HTTP services, only one with resolved scan settings.
    const http = requestSequence([httpStatus(418)]);
    const source = endpointsOf([publishedEndpoint(web, "http", 8080), publishedEndpoint(db, "http", 8081)]);
    const scanner = makeUrlScanner(
      { http: http.http, listEndpoints: source.listEndpoints },
      { retry: 1, path: "/default", okCodes: [404] },
    );
    const plan = planWithScanner({
      enabled: true,
      path: "/ready",
      okCodes: [418],
      retries: 0,
      timeoutMs: 1000,
    });
    // When scanning the plan.
    const result = await drive(scanner.scan(appId, { plan }));
    // Then overrides do not leak to the service absent from the plan.
    expect(result.endpoints.map(({ url, outcome }) => ({ url, outcome }))).toEqual([
      { url: "http://localhost:8080/ready", outcome: "green" },
      { url: "http://localhost:8081/default", outcome: "yellow" },
    ]);
    expect(http.requests.map(({ url }) => url)).toEqual(result.endpoints.map(({ url }) => url));
  });

  test("plan-disabled service is skipped entirely", async () => {
    // Given a disabled service alongside an unconfigured service.
    const http = requestSequence([httpStatus(200)]);
    const source = endpointsOf([publishedEndpoint(web, "http", 8080), publishedEndpoint(db, "http", 8081)]);
    const scanner = makeUrlScanner({ http: http.http, listEndpoints: source.listEndpoints });
    const plan = planWithScanner({
      enabled: false,
      path: "/ready",
      okCodes: [],
      retries: 0,
      timeoutMs: 1000,
    });
    // When scanning the plan.
    const result = await drive(scanner.scan(appId, { plan }));
    // Then the disabled service produces neither requests nor results.
    expect(http.requests.map(({ url }) => url)).toEqual(["http://localhost:8081/"]);
    expect(result.endpoints.map(({ service }) => service)).toEqual([db]);
  });

  test("scan without options keeps app-wide settings", async () => {
    // Given app-wide non-default settings and two services.
    const http = requestSequence([httpStatus(418)]);
    const source = endpointsOf([publishedEndpoint(web, "http", 8080), publishedEndpoint(db, "http", 8081)]);
    const scanner = makeUrlScanner(
      { http: http.http, listEndpoints: source.listEndpoints },
      { retry: 1, path: "/global", okCodes: [418] },
    );
    // When no plan is supplied.
    const result = await drive(scanner.scan(appId));
    // Then both services use the same settings.
    expect(result.endpoints.map(({ url, outcome }) => ({ url, outcome }))).toEqual([
      { url: "http://localhost:8080/global", outcome: "green" },
      { url: "http://localhost:8081/global", outcome: "green" },
    ]);
  });

  test("scans http endpoints through the HttpClient chokepoint and resolves green", async () => {
    const http = requestSequence([httpStatus(200)]);
    const source = endpointsOf([publishedEndpoint(web, "http", 8080)]);
    const scanner = makeUrlScanner({ http: http.http, listEndpoints: source.listEndpoints });

    expect(scanner.id).toBe("http-probe");

    const result = await drive(scanner.scan(appId));

    expect(result).toEqual({
      appId,
      endpoints: [
        {
          service: web,
          url: "http://localhost:8080/",
          reachable: true,
          verdict: "ready",
          statusCode: 200,
          outcome: "green",
        },
      ],
    });
    expect(http.requests).toHaveLength(1);
    expect(http.requests[0]?.method).toBe("GET");
    expect(http.requests[0]?.redirect).toBe("manual");
    expect(http.requests[0]?.callerId).toBe("url-scanner");
  });

  test("maxRedirects and path map onto the outbound request", async () => {
    const http = requestSequence([httpStatus(204)]);
    const source = endpointsOf([publishedEndpoint(web, "https", 8443)]);
    const scanner = makeUrlScanner(
      { http: http.http, listEndpoints: source.listEndpoints },
      { maxRedirects: 3, path: "/healthz", timeoutSeconds: 2 },
    );

    const result = await drive(scanner.scan(appId));

    expect(result.endpoints[0]?.url).toBe("https://localhost:8443/healthz");
    expect(result.endpoints[0]?.outcome).toBe("green");
    expect(http.requests[0]?.redirect).toBe("follow");
    expect(http.requests[0]?.method).toBe("GET");
  });

  test("skips published non-http endpoints", async () => {
    const http = requestSequence([httpStatus(200)]);
    const source = endpointsOf([publishedEndpoint(db, "tcp", 5432), publishedEndpoint(web, "http", 8080)]);
    const scanner = makeUrlScanner({ http: http.http, listEndpoints: source.listEndpoints });

    const result = await drive(scanner.scan(appId));

    expect(result.endpoints).toHaveLength(1);
    expect(result.endpoints[0]?.service).toBe(web);
    expect(http.requests).toHaveLength(1);
  });

  test("supplied urls skip non-HTTP protocols without provider discovery", async () => {
    // Given: start already knows the host-facing URLs, including router authorities.
    const http = requestSequence([httpStatus(200)]);
    const source = endpointsOf([publishedEndpoint(web, "http", 8080)]);
    const scanner = makeUrlScanner({ http: http.http, listEndpoints: source.listEndpoints });
    const plan = planWithScanner({
      enabled: true,
      path: "/ready",
      okCodes: [],
      retries: 0,
      timeoutMs: 1000,
    });

    // When
    const result = await drive(
      scanner.scan(appId, {
        plan,
        urls: [
          ...["tcp", "udp", "redis", "valkey", "postgresql", "memcached"].map((protocol) => ({
            service: db,
            url: `${protocol}://localhost:9080/`,
          })),
          { service: web, url: "https://web.demo.lndo.site:4443/ready" },
          { service: web, url: "http://localhost:8080/ready" },
        ],
      }),
    );

    // Then: the captured provider is not consulted.
    expect(source.calls).toHaveLength(0);
    expect(result.endpoints.map(({ url, outcome }) => ({ url, outcome }))).toEqual([
      { url: "https://web.demo.lndo.site:4443/ready", outcome: "green" },
      { url: "http://localhost:8080/ready", outcome: "green" },
    ]);
    expect(http.requests.map(({ url }) => url)).toEqual([
      "https://web.demo.lndo.site:4443/ready",
      "http://localhost:8080/ready",
    ]);
  });

  test("skips supplied wildcard hostnames but scans a concrete hostname with a star in the path", async () => {
    const http = requestSequence([httpStatus(200)]);
    const source = endpointsOf([]);
    const scanner = makeUrlScanner({ http: http.http, listEndpoints: source.listEndpoints });

    const result = await drive(
      scanner.scan(appId, {
        urls: [
          { service: web, url: "http://*.x.test/" },
          { service: web, url: "http://x.test/a*b" },
        ],
      }),
    );

    expect(http.requests.map(({ url }) => url)).toEqual(["http://x.test/a*b"]);
    expect(result.endpoints.map(({ url, outcome }) => ({ url, outcome }))).toEqual([
      { url: "http://x.test/a*b", outcome: "green" },
    ]);
  });

  test("does not rediscover endpoints when every supplied URL is non-HTTP", async () => {
    // Given an explicit TCP-only list and a discoverable HTTP endpoint.
    const http = requestSequence([httpStatus(200)]);
    const source = endpointsOf([publishedEndpoint(web, "http", 8080)]);
    const scanner = makeUrlScanner({ http: http.http, listEndpoints: source.listEndpoints });

    // When scanning the explicit list.
    const result = await drive(
      scanner.scan(appId, { urls: [{ service: db, url: "tcp://localhost:9080/" }] }),
    );

    // Then neither the TCP endpoint nor an unrelated HTTP endpoint is probed.
    expect(result.endpoints).toEqual([]);
    expect(http.requests).toEqual([]);
    expect(source.calls).toEqual([]);
  });

  test("reports malformed supplied URLs instead of silently skipping them", async () => {
    const http = requestSequence([httpStatus(200)]);
    const source = endpointsOf([]);
    const scanner = makeUrlScanner({ http: http.http, listEndpoints: source.listEndpoints }, { retry: 1 });

    const result = await drive(scanner.scan(appId, { urls: [{ service: web, url: "http://[broken" }] }));

    expect(result.endpoints).toEqual([
      {
        service: web,
        url: "http://[broken",
        reachable: false,
        verdict: "lando-error",
        outcome: "red",
        detail: "InvalidUrl error (GET http://[broken)",
      },
    ]);
    expect(http.requests).toEqual([]);
  });

  test("settles an unrequestable discovered route without probing", async () => {
    // Given a recorded route whose hostname no URL parser accepts.
    const http = requestSequence([httpStatus(200)]);
    const scanner = makeUrlScanner({
      http: http.http,
      listEndpoints: () =>
        Effect.succeed([
          {
            service: web,
            connections: [],
            routes: [
              {
                host: "web.123",
                hostMatch: "exact",
                protocol: "http",
                port: 8000,
                pathPrefix: "",
                url: "http://web.123:8000",
                endpoint: { port: 8000, transport: "tcp", names: [], primary: false },
                binding: "assigned",
                state: "active",
              },
            ],
          },
        ]),
    });
    // When the scanner discovers it.
    const result = await drive(scanner.scan(appId));
    // Then the address is named instead of probed.
    expect(http.requests).toEqual([]);
    expect(result.endpoints).toMatchObject([
      {
        service: web,
        url: "http://web.123:8000/",
        reachable: false,
        verdict: "lando-error",
        outcome: "red",
      },
    ]);
    expect(result.endpoints[0]?.detail).toContain("http://web.123:8000/");
    expect(result.endpoints[0]?.cause).toBeUndefined();
  });

  test("redacts an unrequestable discovered address before returning it", async () => {
    // Given a recorded route no URL parser accepts and a scan path that carries a secret.
    const http = requestSequence([httpStatus(200)]);
    const service = planWithScanner({
      enabled: true,
      path: "/health?token=s3cr3t-token",
      okCodes: [],
      retries: 0,
      timeoutMs: 1000,
    }).services[web];
    if (service === undefined) throw new Error("expected a planned service");
    const scanner = makeUrlScanner({
      http: http.http,
      listEndpoints: () =>
        Effect.succeed([
          {
            service: web,
            connections: [],
            routes: [
              {
                host: "web.123",
                hostMatch: "exact",
                protocol: "http",
                port: 8000,
                pathPrefix: "",
                url: "http://web.123:8000",
                endpoint: { port: 8000, transport: "tcp", names: [], primary: false },
                binding: "assigned",
                state: "active",
              },
            ],
            servicePlan: service,
          },
        ]),
    });
    // When the scanner discovers it.
    const result = await drive(withFakeRedaction(scanner.scan(appId)));
    // Then the address it names is redacted like any other scanner detail.
    expect(http.requests).toEqual([]);
    expect(result.endpoints[0]?.detail).not.toContain(secret);
    expect(result.endpoints[0]?.url).not.toContain(secret);
    expect(result.endpoints[0]?.detail).toContain(marker);
  });

  test("enabled false short-circuits without probing", async () => {
    const http = requestSequence([httpStatus(200)]);
    const source = endpointsOf([publishedEndpoint(web, "http", 8080)]);
    const scanner = makeUrlScanner(
      { http: http.http, listEndpoints: source.listEndpoints },
      { enabled: false },
    );

    const result = await drive(scanner.scan(appId));

    expect(result).toEqual({ appId, endpoints: [] });
    expect(source.calls).toHaveLength(0);
    expect(http.requests).toHaveLength(0);
  });
});
