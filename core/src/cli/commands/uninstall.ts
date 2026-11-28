import type { UninstallResult, UninstallStepStatus } from "@lando/engine/operations/uninstall";
import { type SummaryDocument, type SummaryTone, formatSummary } from "@lando/renderer/summary";
import { type RenderContext, summaryPaintOptions } from "../renderer-boundary";

const statusLabel = (status: UninstallStepStatus): string => {
  switch (status) {
    case "owned":
      return "owned by Lando";
    case "user-owned":
      return "user-owned";
    case "manual":
      return "manual remediation";
    case "skipped":
      return "skipped";
  }
};

const uninstallStepTone = (step: UninstallResult["steps"][number]): SummaryTone => {
  if (step.outcome === "failed") return "error";
  if (step.outcome === "completed") return "ok";
  if (step.status === "skipped") return "skipped";
  if (step.status === "manual" || step.status === "user-owned") return "warn";
  return "warn";
};

const uninstallSubtitle = (result: UninstallResult): string => {
  if (result.refused) return `refused · ${result.mode}`;
  if (result.dryRun) return `dry-run · ${result.mode}`;
  if (result.failed) return `incomplete · ${result.mode}`;
  return `complete · ${result.mode}`;
};

const forgottenLines = (result: UninstallResult): ReadonlyArray<string> =>
  (result.forgottenEngines ?? []).map((engine) => {
    const roots = engine.appRoots.length === 0 ? "" : ` for ${engine.appRoots.join(", ")}`;
    const left =
      engine.resources.length === 0
        ? "Lando removed nothing from that engine."
        : `Lando removed nothing from that engine; these resources may remain: ${engine.resources.join(", ")}.`;
    return `forgot Lando's records of ${engine.endpoint} (${engine.engine.slice(0, 12)})${roots}. ${left}`;
  });

const claimLines = (result: UninstallResult): ReadonlyArray<string> =>
  (result.unverifiedEngines ?? []).map((claim) => {
    const roots = claim.appRoots.length === 0 ? "" : ` for ${claim.appRoots.join(", ")}`;
    return `engine ${claim.id} at ${claim.endpoint} (${claim.kind}${roots}): ${claim.resources} recorded resource${claim.resources === 1 ? "" : "s"} cannot be verified from here.`;
  });

const uninstallNextSteps = (result: UninstallResult): ReadonlyArray<string> => {
  if (result.refused) return ["Rerun `lando uninstall --yes` after reviewing this plan."];
  if (result.dryRun)
    return result.unverifiedEngines === undefined || result.unverifiedEngines.length === 0
      ? ["No changes were made."]
      : [
          "No changes were made.",
          `Reconnect to ${[...new Set(result.unverifiedEngines.map((claim) => claim.endpoint))].join(", ")} and retry, or forget those records with \`lando uninstall --purge --yes ${[...new Set(result.unverifiedEngines.map((claim) => claim.id))].map((id) => `--forget-engine ${id}`).join(" ")}\`.`,
        ];
  if (result.failed)
    return [
      `Partial failure report: ${result.reportPath ?? "unavailable"}. Rerun the same uninstall command after remediation.`,
    ];
  return ["Removed allowed Lando-owned uninstall targets."];
};

export const buildUninstallSummary = (result: UninstallResult): SummaryDocument => ({
  title: "UNINSTALL PLAN",
  tone: result.refused || result.failed ? "error" : result.dryRun ? "warn" : "ok",
  subtitle: uninstallSubtitle(result),
  sections: [
    {
      title: "targets",
      rows: result.steps.map((step) => {
        const outcome = step.outcome === undefined ? "" : ` [${step.outcome}]`;
        const detail = step.error === undefined ? step.detail : `${step.detail} Error: ${step.error}.`;
        return {
          label: step.label,
          tone: uninstallStepTone(step),
          value: `${statusLabel(step.status)}${outcome}`,
          detail,
          fields: [{ label: "target", value: step.target }],
        };
      }),
    },
  ],
  ...(result.unverifiedEngines === undefined || result.unverifiedEngines.length === 0
    ? {}
    : {
        sections: [
          {
            title: "targets",
            rows: result.steps.map((step) => {
              const outcome = step.outcome === undefined ? "" : ` [${step.outcome}]`;
              const detail = step.error === undefined ? step.detail : `${step.detail} Error: ${step.error}.`;
              return {
                label: step.label,
                tone: uninstallStepTone(step),
                value: `${statusLabel(step.status)}${outcome}`,
                detail,
                fields: [{ label: "target", value: step.target }],
              };
            }),
          },
          {
            title: "unverified engines",
            rows: (result.unverifiedEngines ?? []).map((claim) => ({
              label: claim.id,
              tone: "warn" as const,
              value: claim.endpoint,
              detail: `${claim.kind}${claim.appRoots.length === 0 ? "" : ` for ${claim.appRoots.join(", ")}`}: ${claim.resources} recorded resource${claim.resources === 1 ? "" : "s"} cannot be verified from here.`,
            })),
          },
        ],
      }),
  nextSteps: [...uninstallNextSteps(result)],
  footer: `${result.steps.length} targets · mode ${result.mode}`,
});

export const formatUninstallResult = (result: UninstallResult): string => {
  const heading = result.refused
    ? "uninstall refused: destructive execution requires --yes\nuninstall plan"
    : result.dryRun
      ? `uninstall plan (dry-run)\nmode: ${result.mode}`
      : result.failed
        ? `uninstall incomplete\nmode: ${result.mode}`
        : `uninstall complete\nmode: ${result.mode}`;
  const lines = result.steps.map((step) => {
    const action = step.destructive ? "destructive" : "non-destructive";
    const outcome = step.outcome === undefined ? "" : ` [${step.outcome}]`;
    const error = step.error === undefined ? "" : ` Error: ${step.error}.`;
    return `- ${step.label}: ${statusLabel(step.status)}${outcome} (${action}) — ${step.target}. ${step.detail}${error}`;
  });
  const trailer = result.refused
    ? ["Rerun `lando uninstall --yes` after reviewing this plan."]
    : result.dryRun
      ? ["No changes were made."]
      : result.failed
        ? [
            `Partial failure report: ${result.reportPath ?? "unavailable"}. Rerun the same uninstall command after remediation.`,
          ]
        : ["removed allowed Lando-owned uninstall targets."];
  return [heading, ...lines, ...trailer].join("\n");
};

export const renderUninstallResult = (
  result: UninstallResult,
  ctx?: RenderContext,
  setExitCode: (code: number) => void = (code) => {
    process.exitCode = code;
  },
): string => {
  if (result.refused || result.failed) setExitCode(1);
  return ctx?.mode === "lando" && ctx.isTTY === true
    ? formatSummary(buildUninstallSummary(result), summaryPaintOptions(ctx))
    : formatUninstallResult(result);
};
