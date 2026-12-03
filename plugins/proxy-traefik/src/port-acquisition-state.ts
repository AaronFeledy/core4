import type { HostChangeApplier } from "@lando/sdk/services";
import { Effect } from "effect";
import { LOOPBACK_FORWARDER_CHANGE, usesDefaultForwarderPorts } from "./loopback-forwarder-plan.ts";
import { configureLoopbackForwarder } from "./loopback-forwarder-setup.ts";
import {
  type AcquisitionDecision,
  DESIRED_HTTPS_PORT,
  DESIRED_HTTP_PORT,
  type SchemeProbe,
  chooseHelperBindPorts,
  describePortSelection,
  isOurSocketHelperHolder,
} from "./port-acquisition.ts";
import {
  type ProbedAcquisition,
  classifyOrFail,
  fingerprintsEqual,
  pinDiffers,
  pinMismatch,
  preferredEacces,
  probeCurrent,
  resolveTryLists,
  stillOwnPersisted,
} from "./port-acquisition-helpers.ts";
import type { AcquisitionNotice, HelperNotice } from "./port-acquisition-notices.ts";
import {
  ownedRouterPorts,
  reclaimRouterPorts,
  usableHelperHopTargets,
} from "./port-acquisition-ownership.ts";
import {
  type AcquisitionState,
  readAcquisitionState,
  writeAcquisitionState,
} from "./port-acquisition-record.ts";
import type { TraefikProxyDependencies } from "./proxy-types.ts";
import { foreignHelperNotice } from "./socket-proxy-helper.ts";
import {
  classifySocketProxy,
  isSocketProxyInstalled,
  readAnyHelperHopTargets,
} from "./socket-proxy-install.ts";
import { SOCKET_HELPER_CHANGE } from "./socket-proxy-plan.ts";
import { resolveNeedsHelper } from "./socket-proxy-setup.ts";
import { invalidateStaleRoutingMarker, observeTraefikState } from "./status.ts";

export { AcquisitionState, readAcquisitionState, writeAcquisitionState } from "./port-acquisition-record.ts";

const OWNED_HELPER_ELSEWHERE_NOTICE: HelperNotice = {
  kind: "helper",
  reason: "wrong-hops",
  message:
    "Lando's port helper forwards ports 80 and 443 to ports this Lando cannot use, so Lando leaves it running and keeps its fallback ports.",
  remediation: "`lando setup` or `lando doctor --fix` points it here, after asking.",
};

const helperOwnsPreferred = (probed: ProbedAcquisition): boolean =>
  probed.http.bind.kind === "EADDRINUSE" &&
  probed.https.bind.kind === "EADDRINUSE" &&
  isOurSocketHelperHolder(probed.http) &&
  isOurSocketHelperHolder(probed.https);

/** The helper's public listeners are fixed at 80 and 443, so it can serve no other preferred port. */
const helperServes = (path: "http" | "https", port: number): boolean =>
  port === (path === "http" ? DESIRED_HTTP_PORT : DESIRED_HTTPS_PORT);

const helperBlocksPreferred = (
  path: "http" | "https",
  port: number,
  probe: Pick<SchemeProbe, "bind" | "holder" | "holderSystemdUnit">,
): boolean =>
  helperServes(path, port) &&
  (probe.bind.kind === "EACCES" || (probe.bind.kind === "EADDRINUSE" && isOurSocketHelperHolder(probe)));

/**
 * A helper notice is only true when the helper is what kept Lando off its preferred port:
 * the platform refused that privileged bind, or Lando's own helper holds it.
 */
const helperForcesFallback = (
  probed: ProbedAcquisition,
  lists: ReturnType<typeof resolveTryLists>,
  pair: Pick<AcquisitionDecision, "httpPort" | "httpsPort">,
): boolean => {
  const preferredHttp = lists.httpTryList[0] ?? DESIRED_HTTP_PORT;
  const preferredHttps = lists.httpsTryList[0] ?? DESIRED_HTTPS_PORT;
  return (
    (pair.httpPort !== preferredHttp && helperBlocksPreferred("http", preferredHttp, probed.http)) ||
    (pair.httpsPort !== preferredHttps && helperBlocksPreferred("https", preferredHttps, probed.https))
  );
};

const compatibleOwnedPair = (
  previous: AcquisitionState,
  current: ReturnType<typeof resolveTryLists>,
): boolean =>
  previous.fingerprint.bindAddress === current.fingerprint.bindAddress &&
  previous.fingerprint.http[0] === current.fingerprint.http[0] &&
  previous.fingerprint.https[0] === current.fingerprint.https[0] &&
  current.httpTryList.includes(previous.httpPort) &&
  current.httpsTryList.includes(previous.httpsPort);

export const persistPortAcquisition = Effect.fn("TraefikRouter.persistPortAcquisition")(function* (
  dependencies: TraefikProxyDependencies,
  options: { readonly rescan?: boolean; readonly forwarderApproval?: HostChangeApplier } = {},
): Effect.fn.Return<AcquisitionDecision, unknown> {
  const lists = resolveTryLists(dependencies);
  const previous = yield* readAcquisitionState(dependencies.fileSystem, dependencies.paths);
  const applied =
    previous?.appliedFingerprint === undefined ? {} : { appliedFingerprint: previous.appliedFingerprint };
  const pin = dependencies.routerPin;
  const previousPair =
    previous === undefined
      ? undefined
      : {
          ...previous,
          helperInstalled: previous.helperInstalled === true,
          socketsActive: previous.mode === "socket-helper",
        };
  if (pin !== undefined && previousPair !== undefined && pinDiffers(previousPair, pin)) {
    const observation = yield* observeTraefikState(dependencies);
    if (observation !== "stopped") return yield* Effect.fail(pinMismatch(previousPair, pin, observation));
  }
  const persist = (state: AcquisitionState) =>
    invalidateStaleRoutingMarker(dependencies, state).pipe(
      Effect.andThen(writeAcquisitionState(dependencies.fileSystem, dependencies.paths, state)),
    );
  let helperInstalled =
    dependencies.socketProxy === undefined ? false : yield* isSocketProxyInstalled(dependencies.socketProxy);
  const probed = yield* probeCurrent(dependencies, lists);
  const linuxLike = dependencies.paths.platform === "linux" || dependencies.paths.platform === "wsl";
  const canUseHelper = linuxLike && lists.bindAddress === "127.0.0.1";
  if (canUseHelper && helperInstalled && helperOwnsPreferred(probed)) {
    const targets = yield* usableHelperHopTargets(dependencies, probed, lists.bindAddress);
    if (targets !== undefined) {
      const decision = {
        mode: "socket-helper" as const,
        httpPort: DESIRED_HTTP_PORT,
        httpsPort: DESIRED_HTTPS_PORT,
        notices: [],
        fingerprint: lists.fingerprint,
      };
      yield* persist({
        ...decision,
        ...applied,
        helperInstalled: true,
        socketsActive: true,
        bindHttpPort: targets.httpTarget,
        bindHttpsPort: targets.httpsTarget,
      });
      return decision;
    }
  }
  const helperOwnership =
    dependencies.socketProxy === undefined
      ? { kind: "absent" as const }
      : yield* classifySocketProxy(dependencies.socketProxy);
  const helperForeign = helperOwnership.kind === "foreign" || helperOwnership.kind === "unmarked";
  const configureForeign = helperForeign && dependencies.socketProxy?.intent === "configure";
  const helperMarked =
    helperOwnership.kind === "owned" ||
    (helperOwnership.kind === "foreign" && helperOwnership.reason !== "mixed");
  let helperFallbackNotices: readonly AcquisitionNotice[] =
    canUseHelper && helperForeign
      ? [
          foreignHelperNotice(
            helperOwnership,
            dependencies.socketProxy?.intent === "configure" ? "commands" : "brief",
          ),
        ]
      : [];
  const ownedHelperOnOtherHops =
    helperOwnership.kind === "owned" && helperInstalled && helperOwnsPreferred(probed);
  // Only the approved helper change retargets it, in place, so only setup or `lando doctor --fix`
  // with that approval touches it. Anything else, `lando start` above all, leaves it serving and
  // keeps the fallback ports.
  const helperApproved =
    dependencies.socketProxy?.intent === "configure" &&
    dependencies.socketProxy.hostChanges?.approved(SOCKET_HELPER_CHANGE) !== undefined;
  const repairOwnedHelper = ownedHelperOnOtherHops && helperApproved;
  if (canUseHelper && ownedHelperOnOtherHops) {
    helperFallbackNotices = [...helperFallbackNotices, OWNED_HELPER_ELSEWHERE_NOTICE];
  }
  if (
    canUseHelper &&
    (!helperForeign || configureForeign) &&
    (preferredEacces(probed) || repairOwnedHelper || configureForeign) &&
    dependencies.socketProxy !== undefined
  ) {
    const backendOccupied = [...Object.entries(probed.httpBinds), ...Object.entries(probed.httpsBinds)]
      .filter(([, bind]) => bind.kind === "EADDRINUSE")
      .map(([port]) => Number(port));
    const priorTargets = configureForeign
      ? yield* readAnyHelperHopTargets(dependencies.socketProxy)
      : undefined;
    const ownedBackends = yield* ownedRouterPorts(dependencies, [
      ...backendOccupied,
      ...(priorTargets === undefined ? [] : [priorTargets.httpTarget, priorTargets.httpsTarget]),
    ]);
    const hops = yield* Effect.try({
      try: () =>
        chooseHelperBindPorts({
          httpBinds: probed.httpBinds,
          httpsBinds: probed.httpsBinds,
          ownedPorts: ownedBackends,
        }),
      catch: (error) => error,
    }).pipe(Effect.result);
    if (hops._tag === "Success") {
      const resolved = yield* resolveNeedsHelper(dependencies.socketProxy, {
        httpTarget: hops.success.bindHttpPort,
        httpsTarget: hops.success.bindHttpsPort,
      });
      helperInstalled = resolved.helperInstalled;
      if (resolved.decision.mode === "socket-helper" && resolved.socketsActive) {
        const decision = { ...resolved.decision, fingerprint: lists.fingerprint };
        yield* persist({
          ...decision,
          mode: "socket-helper",
          ...applied,
          helperInstalled: true,
          socketsActive: true,
          bindHttpPort: hops.success.bindHttpPort,
          bindHttpsPort: hops.success.bindHttpsPort,
        });
        return decision;
      }
      helperFallbackNotices = resolved.decision.notices;
    }
  }
  const preferredHttp = lists.httpTryList[0] ?? DESIRED_HTTP_PORT;
  const preferredHttps = lists.httpsTryList[0] ?? DESIRED_HTTPS_PORT;
  const selectionProbes = (observed: ProbedAcquisition) => {
    const http = { ...observed.http, bind: observed.httpBinds[preferredHttp] ?? observed.http.bind };
    const https = { ...observed.https, bind: observed.httpsBinds[preferredHttps] ?? observed.https.bind };
    const hasHelperNotice = helperFallbackNotices.length > 0;
    return {
      platform: dependencies.paths.platform,
      http: {
        ...http,
        socketProxyMarked: helperMarked,
        skipPermissionDetail: hasHelperNotice && helperBlocksPreferred("http", preferredHttp, http),
      },
      https: {
        ...https,
        socketProxyMarked: helperMarked,
        skipPermissionDetail: hasHelperNotice && helperBlocksPreferred("https", preferredHttps, https),
      },
    };
  };
  if (
    options.rescan !== true &&
    previous !== undefined &&
    previousPair !== undefined &&
    (previous.mode !== "socket-helper" || (canUseHelper && helperInstalled)) &&
    compatibleOwnedPair(previous, lists) &&
    (yield* stillOwnPersisted(dependencies, previousPair, probed, lists.bindAddress))
  ) {
    const pair = { httpPort: previous.httpPort, httpsPort: previous.httpsPort };
    const selection: AcquisitionDecision =
      previous.mode === "fallback"
        ? describePortSelection(pair, lists.fingerprint, selectionProbes(probed))
        : { ...pair, mode: previous.mode, fingerprint: lists.fingerprint, notices: [] };
    const notices = [
      ...(helperForcesFallback(probed, lists, previous) ? helperFallbackNotices : []),
      ...selection.notices,
    ];
    if (
      !fingerprintsEqual(previous.fingerprint, lists.fingerprint) ||
      previous.helperInstalled !== helperInstalled ||
      selection.fallbackReasons?.http !== previous.fallbackReasons?.http ||
      selection.fallbackReasons?.https !== previous.fallbackReasons?.https
    ) {
      const refreshed = { fingerprint: lists.fingerprint };
      yield* persist(
        previous.mode === "socket-helper"
          ? { ...previous, ...refreshed }
          : selection.mode === "fallback"
            ? { ...previous, ...selection, helperInstalled }
            : { ...previous, ...refreshed, helperInstalled },
      );
    } else yield* invalidateStaleRoutingMarker(dependencies, previous);
    return { ...selection, notices };
  }
  const available = yield* reclaimRouterPorts(dependencies, probed, {
    http: preferredHttp,
    https: preferredHttps,
  });
  const { loopbackForwarder, paths } = dependencies;
  const approval = options.forwarderApproval;
  // Like the socket helper, backend hops are not candidates for advertised fallback ports.
  if (
    paths.platform === "darwin" &&
    paths.userDataRoot !== undefined &&
    loopbackForwarder !== undefined &&
    approval?.approved(LOOPBACK_FORWARDER_CHANGE) !== undefined &&
    usesDefaultForwarderPorts(lists) &&
    ((lists.httpTryList.length === 1 && available.http.bind.kind !== "success") ||
      (lists.httpsTryList.length === 1 && available.https.bind.kind !== "success"))
  ) {
    const decision = yield* configureLoopbackForwarder({
      dependencies,
      host: loopbackForwarder,
      root: paths.userDataRoot,
      approval,
    });
    if (decision !== undefined) return decision;
  }
  const classified = yield* classifyOrFail({
    helperInstalled,
    socketsActive: false,
    ...selectionProbes(available),
    httpBinds: available.httpBinds,
    httpsBinds: available.httpsBinds,
    httpTryList: lists.httpTryList,
    httpsTryList: lists.httpsTryList,
    bindAddress: lists.bindAddress,
  });
  const notices = [
    ...(helperForcesFallback(available, lists, classified) ? helperFallbackNotices : []),
    ...classified.notices,
  ];
  const decision = {
    ...classified,
    notices,
  };
  yield* persist({
    ...decision,
    ...applied,
    helperInstalled,
    socketsActive: false,
  });
  return decision;
});
