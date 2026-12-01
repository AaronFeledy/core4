import { type ServiceRunStatus, isIdleRunStatus } from "@lando/sdk/schema";
import { Effect } from "effect";

import {
  ROUTE_FILE_PREFIX,
  ROUTE_FILE_SUFFIX,
  dynamicConfigDir,
  joinFor,
  routingStateFile,
} from "./proxy-paths.ts";
import type { TraefikProxyDependencies } from "./proxy-types.ts";
import { isOwnerRouteFileName, parseRouteFileMetadata } from "./route-file-metadata.ts";
import { DEFAULT_AUTHORITY_PORTS, authorityPortsFrom, persistedAuthorities } from "./routing.ts";

const isConcurrentRemoval = (cause: unknown): boolean =>
  typeof cause === "object" && cause !== null && "_tag" in cause && cause._tag === "FileNotFoundError";

/** Only a container that provably holds no runtime resources is `stopped`; a restarting or paused one may still own its ports. */
export const traefikStateFromRun = (status: ServiceRunStatus): "running" | "stopped" | "unknown" =>
  status === "running" ? "running" : isIdleRunStatus(status) ? "stopped" : "unknown";

export const observeTraefikState = Effect.fn("TraefikRouter.observeState")(function* (
  dependencies: Pick<TraefikProxyDependencies, "readTraefikState">,
) {
  const read = dependencies.readTraefikState;
  if (read === undefined) return "unknown" as const;
  return yield* Effect.suspend(read).pipe(Effect.catch(() => Effect.succeed("unknown" as const)));
});

export const persistedStatus = Effect.fnUntraced(function* (dependencies: TraefikProxyDependencies) {
  const directory = dynamicConfigDir(dependencies.paths);
  const statePath = routingStateFile(dependencies.paths);
  if (!(yield* dependencies.fileSystem.exists(directory))) {
    return { state: "stopped" as const, authorities: [], configuredApps: [] };
  }

  const marker = yield* dependencies.fileSystem.exists(statePath);
  const runtime = marker ? yield* observeTraefikState(dependencies) : "unknown";
  const markerText =
    marker && runtime === "running"
      ? yield* dependencies.fileSystem
          .readText(statePath)
          .pipe(
            Effect.catch((cause) =>
              isConcurrentRemoval(cause) ? Effect.succeed(undefined) : Effect.fail(cause),
            ),
          )
      : undefined;
  const running = markerText !== undefined;
  const ports =
    markerText !== undefined ? authorityPortsFrom(markerText.split("\n")) : DEFAULT_AUTHORITY_PORTS;
  const routeFiles = (yield* dependencies.fileSystem.readDir(directory)).filter(
    (file) => file.startsWith(ROUTE_FILE_PREFIX) && file.endsWith(ROUTE_FILE_SUFFIX),
  );
  const entries = yield* Effect.forEach(routeFiles, (file) =>
    dependencies.fileSystem.readText(joinFor(dependencies.paths)(directory, file)).pipe(
      Effect.map((content) => {
        if (!isOwnerRouteFileName(file)) return undefined;
        const metadata = parseRouteFileMetadata(content);
        if (metadata === undefined) return undefined;
        return {
          app: metadata.app,
          authorities: persistedAuthorities(content, ports),
        };
      }),
      Effect.catch((cause) => (isConcurrentRemoval(cause) ? Effect.succeed(undefined) : Effect.fail(cause))),
    ),
  );
  const presentEntries = entries.filter((entry) => entry !== undefined);
  return {
    state: running ? ("running" as const) : ("stopped" as const),
    ...(running ? { ports } : {}),
    authorities: presentEntries.flatMap((entry) => entry.authorities),
    configuredApps: presentEntries.map((entry) => entry.app),
  };
});
