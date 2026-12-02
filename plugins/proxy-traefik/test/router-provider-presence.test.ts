import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeGlobalLifecycleFixture } from "@lando/engine/testing/global-lifecycle";
import { CertificateAuthority, RouterService } from "@lando/sdk/services";
import { makeTestCertificateAuthority } from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import { layer } from "../src/proxy.ts";
import { dynamicConfigDir, routingStateFile } from "../src/proxy-paths.ts";
import { makeApplyRuntime } from "./apply-runtime-fixture.ts";
import { makeAckStore } from "./observe-routes-fixture.ts";

test.each(["unavailable", "no-applied-router"] as const)(
  "startup revalidation distinguishes an unavailable provider from absence (%s)",
  async (scenario) => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "lando-router-provider-")));
    try {
      const global = makeGlobalLifecycleFixture(base);
      if (scenario === "unavailable") {
        global.setApplied(global.planFor(["traefik"]));
        global.setOnline(false);
      }
      const paths = { globalAppRoot: global.root, platform: "linux" } as const;
      const marker = routingStateFile(paths);
      const previous = "http://127.0.0.1:8080\nhttps://127.0.0.1:8443";
      await mkdir(dynamicConfigDir(paths), { recursive: true });
      await writeFile(marker, previous);

      const router = layer(makeAckStore([])).pipe(
        Layer.provide(
          Layer.mergeAll(
            global.layer,
            Layer.succeed(CertificateAuthority, makeTestCertificateAuthority()),
            Layer.succeed(HttpClient.HttpClient, makeApplyRuntime(new Map()).httpClient),
          ),
        ),
      );
      await Effect.runPromise(
        RouterService.use((service) => service.revalidateStartup).pipe(Effect.provide(router)),
      );

      if (scenario === "unavailable") expect(await Bun.file(marker).text()).toBe(previous);
      else expect(await Bun.file(marker).exists()).toBe(false);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  },
);
