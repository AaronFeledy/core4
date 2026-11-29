import { describe, expect, test } from "bun:test";
import { runHealthcheckProbe } from "@lando/container-runtime/healthcheck-probe";
import { containerHelperTestOptions } from "@lando/container-runtime/testing/exec-supervision";
import { resolveLiveProviderSocket } from "@lando/core/testing";
import { bringDown, bringUp, exec, inspect, makePodmanApiClient, pullImage } from "@lando/provider-lando";
import { TRAEFIK_DYNAMIC_CONFIG_DIR, TRAEFIK_IMAGE, globalServices } from "@lando/proxy-traefik";
import {
  AbsolutePath,
  AppId,
  type CurrentExecutableAppPlan,
  HealthcheckPlan,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { NGINX_DEFAULT_IMAGE } from "@lando/service-lando/services/default-images";
import { DateTime, Effect, Schema } from "effect";
import { currentTestPlan } from "../_support/value-contracts.ts";

const providerId = ProviderId.make("lando");
// Host ports are per run: a fixed port collides with any other runtime on a shared loopback.
const freeHostPort = (): number => {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port;
  probe.stop(true);
  if (port === undefined) throw new Error("No free loopback port was assigned.");
  return port;
};
const TRAEFIK_WEB_PORT = freeHostPort();
// The real global app owns `lando-global-*`; this synthetic router is a separate app that still joins the
// shared cross-app network, so it must never claim (or tear down) the reserved "global" identity.
const TRAEFIK_APP_SLUG = `traefik-live-${crypto.randomUUID().slice(0, 8)}`;
const SHOP_BACKEND_PORT = freeHostPort();
const SHOP_HOSTNAME = "web.shop.lndo.site";
const SHOP_BACKEND = `web.shop.internal:${SHOP_BACKEND_PORT}`;

const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-05-30T00:00:00Z"),
  source: "global-traefik-live.integration.test",
  runtime: 4 as const,
};

const appPlan = (slug: string, service: ServicePlan): CurrentExecutableAppPlan =>
  currentTestPlan({
    id: AppId.make(slug),
    name: slug,
    slug,
    root: AbsolutePath.make(`/tmp/lando-${slug}`),
    provider: providerId,
    services: { [service.name]: service },
    routes: [],
    stores: [],
    fileSync: [],
    metadata,
    extensions: {},
  });

const nginxStartScript = [
  "cat > /etc/nginx/conf.d/default.conf <<'LANDO_NGINX_CONF'",
  "server {",
  `  listen ${SHOP_BACKEND_PORT};`,
  "  location / {",
  "    root /usr/share/nginx/html;",
  "    index index.html index.htm;",
  "  }",
  "}",
  "LANDO_NGINX_CONF",
  "exec nginx -g 'daemon off;'",
].join("\n");

const nginxService = (): ServicePlan => ({
  name: ServiceName.make("web"),
  type: "compose",
  provider: providerId,
  primary: true,
  artifact: { kind: "ref", ref: NGINX_DEFAULT_IMAGE },
  command: ["sh", "-c", nginxStartScript],
  environment: {},
  mounts: [],
  endpoints: [
    {
      kind: "published",
      port: SHOP_BACKEND_PORT,
      protocol: "http",
      name: "web",
      publication: { hostPort: SHOP_BACKEND_PORT },
    },
  ],
  routes: [],
  dependsOn: [],
  hostAliases: [],
  metadata,
  extensions: {},
});

const dynamicRouteConfig = [
  "http:",
  "  routers:",
  "    shop:",
  `      rule: "Host(\`${SHOP_HOSTNAME}\`)"`,
  "      service: shop",
  "      entryPoints:",
  "        - web",
  "  services:",
  "    shop:",
  "      loadBalancer:",
  "        servers:",
  `          - url: "http://${SHOP_BACKEND}"`,
  "",
].join("\n");

const PREVIOUS_TRAEFIK_IMAGE = "traefik:v3.3";

const traefikStartScript = (webPort: number): string =>
  [
    `mkdir -p ${TRAEFIK_DYNAMIC_CONFIG_DIR}`,
    `cat > ${TRAEFIK_DYNAMIC_CONFIG_DIR}/shop.yml <<'LANDO_TRAEFIK_SHOP'`,
    dynamicRouteConfig.trimEnd(),
    "LANDO_TRAEFIK_SHOP",
    [
      "exec traefik",
      "--log.level=INFO",
      "--api.dashboard=true",
      "--api.insecure=true",
      `--entrypoints.web.address=:${webPort}`,
      "--entrypoints.traefik.address=:8080",
      "--ping=true",
      "--ping.entrypoint=traefik",
      `--providers.file.directory=${TRAEFIK_DYNAMIC_CONFIG_DIR}`,
      "--providers.file.watch=true",
    ].join(" "),
  ].join("\n");

const traefikService = (
  readiness: HealthcheckPlan,
  options: { readonly image?: string; readonly webPort?: number } = {},
): ServicePlan => {
  const image = options.image ?? TRAEFIK_IMAGE;
  const webPort = options.webPort ?? TRAEFIK_WEB_PORT;
  return {
    name: ServiceName.make("traefik"),
    type: "compose",
    provider: providerId,
    primary: true,
    artifact: { kind: "ref", ref: image },
    command: ["sh", "-c", traefikStartScript(webPort)],
    readiness,
    environment: {},
    mounts: [],
    endpoints: [
      {
        kind: "published",
        port: webPort,
        protocol: "http",
        name: "web",
        publication: { hostPort: webPort },
      },
    ],
    routes: [],
    dependsOn: [],
    hostAliases: [],
    metadata,
    extensions: {},
  };
};

const waitUntilReady = async (
  plan: CurrentExecutableAppPlan,
  api: ReturnType<typeof makePodmanApiClient>,
  readiness: HealthcheckPlan,
  id: string,
): Promise<void> => {
  const probeCommand = readiness.command;
  if (probeCommand === undefined || typeof probeCommand === "string")
    throw new Error("Traefik readiness requires an argv command");
  const ready = await Effect.runPromise(
    runHealthcheckProbe(
      { id, plan: readiness },
      exec(
        plan,
        { app: plan.id, service: ServiceName.make("traefik") },
        { command: probeCommand },
        { api, raw: true },
      ).pipe(Effect.map((result) => (result.exitCode === 0 ? ("green" as const) : ("red" as const)))),
      Effect.succeed("red" as const),
    ),
  );
  expect(ready.outcome).toBe("green");
};

const traefikVersion = async (
  plan: CurrentExecutableAppPlan,
  api: ReturnType<typeof makePodmanApiClient>,
): Promise<string> => {
  const result = await Effect.runPromise(
    exec(
      plan,
      { app: plan.id, service: ServiceName.make("traefik") },
      { command: ["traefik", "version"] },
      { api, raw: true },
    ),
  );
  expect(result.exitCode).toBe(0);
  return `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
};

const fetchThroughTraefik = async (timeoutMs: number): Promise<Response> => {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${TRAEFIK_WEB_PORT}/`, {
        headers: { Host: SHOP_HOSTNAME },
      });
      if (response.ok) return response;
      lastError = new Error(`HTTP ${response.status}`);
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Traefik did not route to nginx within ${timeoutMs}ms: ${String(lastError)}`);
};

describe("global Traefik routing — live integration", () => {
  test.skipIf(resolveLiveProviderSocket() === undefined)(
    "routes a per-app service through Traefik by Host header over the shared cross-app network",
    async () => {
      const socketPath = resolveLiveProviderSocket()?.socketPath ?? "";
      expect(socketPath).toBeTruthy();

      const api = makePodmanApiClient(socketPath);
      const helperOptions = await Effect.runPromise(containerHelperTestOptions(api));
      const shopPlan = appPlan("shop", nginxService());
      const contribution = globalServices.get("traefik");
      if (contribution === undefined) throw new Error("Missing bundled Traefik service");
      const config = await Effect.runPromise(contribution);
      const readiness = Schema.decodeUnknownSync(HealthcheckPlan)(config.readiness);
      const traefikPlan = appPlan(TRAEFIK_APP_SLUG, traefikService(readiness));

      await Effect.runPromise(Effect.result(bringDown(traefikPlan, { api })));
      await Effect.runPromise(Effect.result(bringDown(shopPlan, { api })));

      try {
        const shopApplied = await Effect.runPromise(bringUp(shopPlan, { api, ...helperOptions }));
        expect(shopApplied.changed).toBe(true);

        const traefikApplied = await Effect.runPromise(bringUp(traefikPlan, { api, ...helperOptions }));
        expect(traefikApplied.changed).toBe(true);
        await waitUntilReady(traefikPlan, api, readiness, "traefik-live:readiness");

        const response = await fetchThroughTraefik(120_000);
        expect(response.status).toBe(200);
        expect(await response.text()).toContain("nginx");

        expect(await traefikVersion(traefikPlan, api)).toMatch(/Version:\s+v?3\.8\.\d+/);
      } finally {
        await Effect.runPromise(Effect.result(bringDown(traefikPlan, { api })));
        await Effect.runPromise(Effect.result(bringDown(shopPlan, { api })));
      }
    },
    240_000,
  );

  test.skipIf(resolveLiveProviderSocket() === undefined)(
    "recreates an existing traefik:v3.3 router onto the bundled image on the next start",
    async () => {
      const socketPath = resolveLiveProviderSocket()?.socketPath ?? "";
      expect(socketPath).toBeTruthy();
      expect(TRAEFIK_IMAGE).not.toBe(PREVIOUS_TRAEFIK_IMAGE);

      const api = makePodmanApiClient(socketPath);
      const helperOptions = await Effect.runPromise(containerHelperTestOptions(api));
      const contribution = globalServices.get("traefik");
      if (contribution === undefined) throw new Error("Missing bundled Traefik service");
      const config = await Effect.runPromise(contribution);
      const readiness = Schema.decodeUnknownSync(HealthcheckPlan)(config.readiness);
      const webPort = freeHostPort();
      const slug = `traefik-recreate-${crypto.randomUUID().slice(0, 8)}`;
      const previousPlan = appPlan(
        slug,
        traefikService(readiness, { image: PREVIOUS_TRAEFIK_IMAGE, webPort }),
      );
      const currentPlan = appPlan(slug, traefikService(readiness, { webPort }));

      await Effect.runPromise(Effect.result(bringDown(previousPlan, { api })));

      try {
        // CI pre-pulls only the bundled image. This leftover pin is not on that list.
        await Effect.runPromise(pullImage(api, PREVIOUS_TRAEFIK_IMAGE, { policy: "missing" }));
        const previousApplied = await Effect.runPromise(bringUp(previousPlan, { api, ...helperOptions }));
        expect(previousApplied.changed).toBe(true);
        await waitUntilReady(previousPlan, api, readiness, "traefik-recreate:previous");
        expect(await traefikVersion(previousPlan, api)).toMatch(/Version:\s+v?3\.3\.\d+/);

        const before = await Effect.runPromise(
          inspect(previousPlan, { app: previousPlan.id, service: ServiceName.make("traefik") }, { api }),
        );
        expect(before.status).toBe("running");
        expect(before.containerId).toBeDefined();

        const currentApplied = await Effect.runPromise(bringUp(currentPlan, { api, ...helperOptions }));
        expect(currentApplied.changed).toBe(true);
        await waitUntilReady(currentPlan, api, readiness, "traefik-recreate:current");

        const after = await Effect.runPromise(
          inspect(currentPlan, { app: currentPlan.id, service: ServiceName.make("traefik") }, { api }),
        );
        expect(after.status).toBe("running");
        expect(after.containerId).toBeDefined();
        expect(after.containerId).not.toBe(before.containerId);
        expect(after.imageIdentity).not.toBe(before.imageIdentity);
        expect(await traefikVersion(currentPlan, api)).toMatch(/Version:\s+v?3\.8\.\d+/);
      } finally {
        await Effect.runPromise(Effect.result(bringDown(currentPlan, { api })));
      }
    },
    240_000,
  );
});
