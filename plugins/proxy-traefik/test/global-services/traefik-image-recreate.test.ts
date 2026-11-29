import { expect, test } from "bun:test";
import { commonContainerLabels } from "@lando/container-runtime/plan";
import { bringUpRecreateReasons } from "@lando/container-runtime/podman/bring-up-recreate";
import * as PluginRegistryLayer from "@lando/engine/plugins/registry";
import * as AppPlannerLayer from "@lando/engine/services/planner";
import { loadAuthoredDocuments } from "@lando/landofile/root-compile";
import { makeLandoPaths } from "@lando/paths";
import { ServiceConfig, ServiceName } from "@lando/sdk/schema";
import { AppPlanner, PathsService } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { Effect, Layer, Schema } from "effect";
import diagnostics from "../../src/global-services/diagnostics.ts";
import { TRAEFIK_IMAGE, buildTraefikServiceConfig } from "../../src/global-services/traefik.ts";

const PREVIOUS_TRAEFIK_IMAGE = "traefik:v3.3";

test("next start recreates a router still on traefik:v3.3", async () => {
  const config = buildTraefikServiceConfig({ http: 38080, https: 38443 });
  const diagnosticConfig = await Effect.runPromise(diagnostics);
  const root = process.cwd();
  const encode = Schema.encodeSync(ServiceConfig);
  const compiled = await Effect.runPromise(
    loadAuthoredDocuments(
      [
        {
          file: `${root}/.lando.yml`,
          value: {
            name: "traefik-image-recreate",
            services: { traefik: encode(config), "traefik-diagnostics": encode(diagnosticConfig) },
          },
        },
      ],
      { appRoot: root, file: `${root}/.lando.yml` },
    ),
  );
  const plan = await Effect.runPromise(
    Effect.flatMap(AppPlanner, (planner) => planner.plan(compiled, TestRuntimeProvider.capabilities)).pipe(
      Effect.provide(
        AppPlannerLayer.layer.pipe(Layer.provide(Layer.succeed(PathsService, makeLandoPaths()))),
      ),
      Effect.provide(PluginRegistryLayer.layer),
    ),
  );
  const current = plan.services[ServiceName.make("traefik")];
  expect(current).toBeDefined();
  if (current === undefined) throw new Error("Missing planned Traefik service");
  expect(current.artifact).toEqual({ kind: "ref", ref: TRAEFIK_IMAGE });
  expect(TRAEFIK_IMAGE).not.toBe(PREVIOUS_TRAEFIK_IMAGE);

  const previous = { ...current, artifact: { kind: "ref" as const, ref: PREVIOUS_TRAEFIK_IMAGE } };
  expect(
    bringUpRecreateReasons(plan, current, {
      labels: commonContainerLabels(plan, previous),
    }),
  ).toEqual(["config"]);
});
