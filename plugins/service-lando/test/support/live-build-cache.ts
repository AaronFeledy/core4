import type { EngineHttpRequest, ProviderErrorContext } from "@lando/container-runtime/engine-api";
import { listContainerArtifacts } from "@lando/container-runtime/image-list";
import { removeContainerArtifact } from "@lando/container-runtime/image-remove";
import { type PodmanApiClient, makePodmanApiClient } from "@lando/provider-lando";
import { ProviderId } from "@lando/sdk/schema";
import { Effect } from "effect";
import { afterTestProcess } from "../../../../scripts/test-preload-teardown.ts";

const cacheRunLabel = "dev.lando.test-build-run";
const cacheRun = crypto.randomUUID();
const selector = { labels: { [cacheRunLabel]: cacheRun } };
const providerId = ProviderId.make("lando");
const context: ProviderErrorContext = {
  providerId,
  env: process.env,
  remediation: "Check that the live test Podman socket is still answering.",
};
const clients = new Map<string, PodmanApiClient>();

const markBuildLayers = (request: EngineHttpRequest): EngineHttpRequest => {
  const prefix = "/build?";
  if (request.method !== "POST" || !request.path.startsWith(prefix)) return request;
  const params = new URLSearchParams(request.path.slice(prefix.length));
  params.append("layerLabel", `${cacheRunLabel}=${cacheRun}`);
  return { ...request, path: `/build?${params}` };
};

export const liveBuildLabels = () => ({
  "dev.lando.test": crypto.randomUUID(),
  ...selector.labels,
});

export const makeLiveBuildApi = (socketPath: string): PodmanApiClient => {
  const existing = clients.get(socketPath);
  if (existing !== undefined) return existing;
  const api = makePodmanApiClient(socketPath);
  const { request, stream } = api;
  const buildApi: PodmanApiClient = {
    ...api,
    ...(request === undefined ? {} : { request: (input) => request(markBuildLayers(input)) }),
    ...(stream === undefined ? {} : { stream: (input) => stream(markBuildLayers(input)) }),
  };
  clients.set(socketPath, buildApi);
  afterTestProcess(async () => {
    // A cache hit can belong to another run. Only enumerate this run's labelled
    // images, including untagged layers, and never prune someone else's parents.
    const images = await Effect.runPromise(listContainerArtifacts(api, selector, context, { all: true }));
    const failures: unknown[] = [];
    for (const image of images) {
      const ref = image.id.replace(/^sha256:/u, "");
      const result = await Effect.runPromise(
        Effect.result(removeContainerArtifact(api, { providerId, ref, pruneParents: false }, context)),
      );
      if (result._tag === "Failure") failures.push(result.failure);
      else if (result.success.kind === "in-use") failures.push(result.success);
    }
    if (failures.length > 0)
      throw new AggregateError(failures, `Failed to retire image build run ${cacheRun}`);
  });
  return buildApi;
};
