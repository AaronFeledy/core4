import type { EnvironmentValue, RoutePlan, ServicePlan } from "@lando/sdk/schema";
import { Predicate } from "effect";
import { primaryConcreteRoute } from "../operations/connection-url.ts";
import { sortRecord } from "../services/draft.ts";

/**
 * Service-plan extension recording the environment variables the planner filled
 * from the service's own route hostname. Planning resolves routes before it
 * publishes a plan, but a scratch app suffixes its hostnames after planning, so
 * the rewrite has to know which values are defaults it may move.
 */
export const ROUTE_HOSTNAME_ENV_EXTENSION_KEY = "@lando/core/route-hostname-env";

const recordedKeys = (extensions: ServicePlan["extensions"]): ReadonlyArray<string> => {
  const extension = extensions[ROUTE_HOSTNAME_ENV_EXTENSION_KEY];
  if (!Predicate.isObject(extension) || !Array.isArray(extension.keys)) return [];
  return extension.keys.filter((key): key is string => typeof key === "string");
};

export interface RouteHostnameEnvInput {
  readonly service: ServicePlan;
  readonly routes: readonly RoutePlan[];
  /** Effective router enablement; a disabled router publishes no hostname. */
  readonly routerEnabled: boolean;
  /** Variables the service's features left for the planner to fill. */
  readonly keys: ReadonlyArray<string>;
}

/**
 * Fill each declared variable with the service's own primary concrete route
 * hostname. An authored value wins, including an empty string, so a variable
 * already in the environment is never touched. Returns the plan unchanged when
 * the router is disabled, no variable is left to fill, or the service has no
 * concrete route, and records the keys it filled for a later hostname rewrite.
 */
export const withRouteHostnameEnv = (input: RouteHostnameEnvInput): ServicePlan => {
  if (!input.routerEnabled || input.keys.length === 0) return input.service;
  const hostname = primaryConcreteRoute(input.routes, input.service.name)?.hostname;
  if (hostname === undefined) return input.service;
  const environment: Record<string, EnvironmentValue> = { ...input.service.environment };
  const filled: string[] = [];
  for (const key of input.keys) {
    if (environment[key] !== undefined) continue;
    environment[key] = hostname;
    filled.push(key);
  }
  if (filled.length === 0) return input.service;
  return {
    ...input.service,
    environment: sortRecord(environment),
    extensions: {
      ...input.service.extensions,
      [ROUTE_HOSTNAME_ENV_EXTENSION_KEY]: { keys: filled },
    },
  };
};

/**
 * Move the recorded defaults after a hostname rewrite, such as a scratch app's
 * suffix. A service that keeps no concrete route loses the variable again, so
 * the value always names the hostname the app actually publishes.
 */
export const refreshRouteHostnameEnv = (input: {
  readonly services: Readonly<Record<string, ServicePlan>>;
  readonly routes: readonly RoutePlan[];
}): Readonly<Record<string, ServicePlan>> => {
  const services: Record<string, ServicePlan> = {};
  for (const [name, service] of Object.entries(input.services)) {
    const keys = recordedKeys(service.extensions);
    if (keys.length === 0) {
      services[name] = service;
      continue;
    }
    const hostname = primaryConcreteRoute(input.routes, name)?.hostname;
    const environment: Record<string, EnvironmentValue> = { ...service.environment };
    for (const key of keys) {
      if (hostname === undefined) delete environment[key];
      else environment[key] = hostname;
    }
    services[name] = { ...service, environment: sortRecord(environment) };
  }
  return services;
};
