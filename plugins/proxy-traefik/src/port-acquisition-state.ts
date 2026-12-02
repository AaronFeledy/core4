import { Effect } from "effect";
import { occupiedHopNotices } from "./occupied-port-warning.ts";
import {
  type AcquisitionDecision,
  DESIRED_HTTPS_PORT,
  DESIRED_HTTP_PORT,
  type SchemeProbe,
  chooseHelperBindPorts,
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
import {
  type AcquisitionNotice,
  type HelperNotice,
  noticesForPersistence,
} from "./port-acquisition-notices.ts";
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
import { routingStateFile } from "./proxy-paths.ts";
import type { TraefikProxyDependencies } from "./proxy-types.ts";
import { foreignHelperNotice } from "./socket-proxy-helper.ts";
import {
  classifySocketProxy,
  isSocketProxyInstalled,
  readAnyHelperHopTargets,
} from "./socket-proxy-install.ts";
import { SOCKET_HELPER_CHANGE } from "./socket-proxy-plan.ts";
import { resolveNeedsHelper } from "./socket-proxy-setup.ts";
import { observeTraefikState } from "./status.ts";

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
  options: { readonly rescan?: boolean } = {},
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
  if (
    pin !== undefined &&
    previousPair !== undefined &&
    pinDiffers(previousPair, pin) &&
    (yield* dependencies.fileSystem.exists(routingStateFile(dependencies.paths))) &&
    (yield* observeTraefikState(dependencies)) !== "stopped"
  ) {
    return yield* Effect.fail(pinMismatch(previousPair, pin));
  }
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
      yield* writeAcquisitionState(dependencies.fileSystem, dependencies.paths, {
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
        yield* writeAcquisitionState(dependencies.fileSystem, dependencies.paths, {
          ...decision,
          mode: "socket-helper",
          ...applied,
          notices: [...noticesForPersistence(decision.notices)],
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
  if (
    options.rescan !== true &&
    previous !== undefined &&
    previousPair !== undefined &&
    (previous.mode !== "socket-helper" || (canUseHelper && helperInstalled)) &&
    compatibleOwnedPair(previous, lists) &&
    (yield* stillOwnPersisted(dependencies, previousPair, probed, lists.bindAddress))
  ) {
    const notices = [
      ...(helperForcesFallback(probed, lists, previous) ? helperFallbackNotices : []),
      ...(previous.mode === "occupied-hop"
        ? occupiedHopNotices({
            preferredHttp: lists.httpTryList[0] ?? previous.httpPort,
            preferredHttps: lists.httpsTryList[0] ?? previous.httpsPort,
            httpPort: previous.httpPort,
            httpsPort: previous.httpsPort,
            http: {
              ...probed.http,
              occupied:
                (probed.httpBinds[lists.httpTryList[0] ?? previous.httpPort] ?? probed.http.bind).kind ===
                "EADDRINUSE",
              socketProxyMarked: helperMarked,
            },
            https: {
              ...probed.https,
              occupied:
                (probed.httpsBinds[lists.httpsTryList[0] ?? previous.httpsPort] ?? probed.https.bind).kind ===
                "EADDRINUSE",
              socketProxyMarked: helperMarked,
            },
          })
        : []),
    ];
    const persistedNotices = noticesForPersistence(notices);
    if (
      !fingerprintsEqual(previous.fingerprint, lists.fingerprint) ||
      previous.helperInstalled !== helperInstalled ||
      JSON.stringify(previous.notices) !== JSON.stringify(persistedNotices)
    ) {
      const refreshed = {
        fingerprint: lists.fingerprint,
        notices: persistedNotices,
      };
      yield* writeAcquisitionState(
        dependencies.fileSystem,
        dependencies.paths,
        previous.mode === "socket-helper"
          ? { ...previous, ...refreshed }
          : { ...previous, ...refreshed, helperInstalled },
      );
    }
    return {
      mode: previous.mode,
      httpPort: previous.httpPort,
      httpsPort: previous.httpsPort,
      notices,
      fingerprint: lists.fingerprint,
    };
  }
  const available = yield* reclaimRouterPorts(dependencies, probed, {
    http: lists.httpTryList[0] ?? DESIRED_HTTP_PORT,
    https: lists.httpsTryList[0] ?? DESIRED_HTTPS_PORT,
  });
  const classified = yield* classifyOrFail({
    platform: dependencies.paths.platform,
    helperInstalled,
    socketsActive: false,
    http: { ...available.http, socketProxyMarked: helperMarked },
    https: { ...available.https, socketProxyMarked: helperMarked },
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
  yield* writeAcquisitionState(dependencies.fileSystem, dependencies.paths, {
    ...decision,
    ...applied,
    notices: [...noticesForPersistence(notices)],
    helperInstalled,
    socketsActive: false,
  });
  return decision;
});
