import { resolveProxyDefaultDomain } from "@lando/engine/config/proxy-default-domain";
import { resolveRouterConfigForApp } from "@lando/engine/config/router-config";
import type { RouterPortSelection } from "@lando/sdk/schema";
import type { RouterService } from "@lando/sdk/services";
import { Effect } from "effect";

export const fallbackNeedsAttention = ({ http, https }: RouterPortSelection): boolean =>
  [http.fallbackReason, https.fallbackReason].some(
    (reason) => reason !== undefined && reason !== "permission-denied",
  );

export const resolveProxyRepairConfig = Effect.gen(function* () {
  const defaultDomain = yield* resolveProxyDefaultDomain;
  const { router, routerPin } = yield* resolveRouterConfigForApp();
  return { defaultDomain, router, routerPin };
});

export const planDoctorLoopbackForwarder = (
  proxy: typeof RouterService.Service,
  selection: RouterPortSelection | undefined,
) => {
  if (
    selection?.mode !== "fallback" ||
    selection.bindAddress !== "127.0.0.1" ||
    selection.http.preferredPort !== 80 ||
    selection.https.preferredPort !== 443 ||
    fallbackNeedsAttention(selection) ||
    proxy.planHostChanges === undefined
  )
    return Effect.succeed(undefined);

  return resolveProxyRepairConfig.pipe(
    Effect.flatMap(
      (config) =>
        proxy
          .planHostChanges?.(config)
          .pipe(Effect.map((proposals) => (proposals.length === 0 ? undefined : { config, proposals }))) ??
        Effect.succeed(undefined),
    ),
    Effect.catch(() => Effect.succeed(undefined)),
  );
};
