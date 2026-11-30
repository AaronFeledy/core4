import { mapFailures } from "@lando/sdk/command-result";
import { type AppPlan, type ServiceName, StorageResetRequest } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { type ResolvedAppTarget, resolveDesiredAppTarget } from "../landofile/app-resolution.ts";
import { reconcileAppDataIdentity } from "./data-identity-reconcile.ts";
import { validateRequested } from "./service-selection.ts";
import { invalidRequest, selectionChanged } from "./storage-reset-refusals.ts";
import {
  type StorageResetScope,
  type StorageResetSelection,
  selectStorageReset,
} from "./storage-reset-selection.ts";

const select = (plan: AppPlan, services: ReadonlyArray<ServiceName>, scope: StorageResetScope) =>
  validateRequested(plan, services).pipe(
    Effect.flatMap((requested) =>
      Effect.fromResult(selectStorageReset(plan, { services: requested, scope })),
    ),
  );

/** Uses the same selection and read-only data-name reconciliation as locked admission. */
export const previewSelectedStorageReset = Effect.fn("StorageReset.preview")(function* (
  request: { readonly services: ReadonlyArray<ServiceName>; readonly scope: StorageResetScope },
  target?: ResolvedAppTarget,
) {
  const reconciled = yield* reconcileAppDataIdentity(target ?? (yield* resolveDesiredAppTarget));
  const { relaunchPlan: _, ...selection } = yield* select(reconciled.plan, request.services, request.scope);
  return { app: reconciled.plan.name, target: reconciled, ...selection };
});

export type ReviewedStorageReset = Pick<
  Effect.Success<ReturnType<typeof previewSelectedStorageReset>>,
  "target" | "reset" | "holders" | "startScope"
>;

const disclosedMounts = (entries: StorageResetSelection["reset"]): ReadonlyArray<string> =>
  entries
    .flatMap(({ store, mounts }) =>
      mounts.map(({ service, target }) => JSON.stringify([store.name, service, target])),
    )
    .sort();

/** Refuse extra keys even on nested scopes, so malformed input cannot widen a reset. */
export const decodeStorageResetRequest = (plan: AppPlan, request: unknown) =>
  Schema.decodeUnknownEffect(StorageResetRequest)(request, { onExcessProperty: "error" }).pipe(
    mapFailures((cause) => invalidRequest(plan, cause.message)),
  );

export const planReviewedStorageReset = Effect.fnUntraced(function* (
  plan: AppPlan,
  services: ReadonlyArray<ServiceName>,
  request: {
    readonly resetStorage: StorageResetRequest;
    readonly reviewed?: ReviewedStorageReset;
  },
) {
  const { reviewed, resetStorage } = request;
  const selection = select(plan, services, resetStorage.scope);
  const fresh = yield* reviewed === undefined
    ? selection
    : selection.pipe(mapFailures(() => selectionChanged(plan, { stores: [], holders: [] })));
  const approval =
    reviewed === undefined
      ? resetStorage.approved
      : { stores: reviewed.reset.map(({ store }) => store.name), holders: reviewed.holders };
  if (approval === undefined) return fresh;

  const stores = fresh.reset.map(({ store }) => store.name).sort();
  const equal = (left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean =>
    left.length === right.length && left.every((value, index) => value === right[index]);
  const sameDisclosure =
    reviewed === undefined ||
    (reviewed.target.plan.provider === plan.provider &&
      equal(reviewed.startScope.services.toSorted(), fresh.startScope.services.toSorted()) &&
      equal(disclosedMounts(reviewed.reset), disclosedMounts(fresh.reset)));
  if (
    sameDisclosure &&
    equal(approval.stores.toSorted(), stores) &&
    equal(approval.holders.toSorted(), fresh.holders)
  )
    return fresh;
  return yield* selectionChanged(plan, { stores, holders: fresh.holders });
});
