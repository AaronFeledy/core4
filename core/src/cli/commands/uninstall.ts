import { describeEngineClaim, groupClaimsByEngine } from "@lando/container-runtime/purge-placement";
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

const forgetNextStep = (result: UninstallResult): string | undefined => {
  const groups = groupClaimsByEngine(result.unverifiedEngines ?? []);
  if (groups.length === 0) return undefined;
  const endpoints = [...new Set(groups.map((group) => group.endpoint))].join(", ");
  const ids = groups.map((group) => `--forget-engine ${group.id}`).join(" ");
  return `Reconnect to ${endpoints} and retry, or forget those records with \`lando uninstall --purge --yes ${ids}\`; Lando then removes nothing from that engine.`;
};

/** The command that executes this plan: its mode, and the waivers the plan was reviewed without. */
const executeCommand = (result: UninstallResult): string => {
  const mode = result.mode === "purge" ? "--purge" : "--keep-data";
  const waivers =
    result.mode === "purge"
      ? (result.unverifiedEngines ?? [])
          .map((claim) => claim.id)
          .filter((id, index, all) => all.indexOf(id) === index)
          .map((id) => ` --forget-engine ${id}`)
          .join("")
      : "";
  return `lando uninstall ${mode} --yes${waivers}`;
};

const uninstallNextSteps = (result: UninstallResult): ReadonlyArray<string> => {
  if (result.refused)
    return [
      `Rerun \`${executeCommand(result)}\` after reviewing this plan.`,
      ...(forgetNextStep(result) === undefined ? [] : [forgetNextStep(result) as string]),
    ];
  if (result.dryRun) {
    const forget = forgetNextStep(result);
    return forget === undefined ? ["No changes were made."] : ["No changes were made.", forget];
  }
  if (result.failed)
    return [
      ...(forgetNextStep(result) === undefined ? [] : [forgetNextStep(result) as string]),
      `Partial failure report: ${result.reportPath ?? "unavailable"}. Rerun the same uninstall command after remediation.`,
    ];
  return ["removed allowed Lando-owned uninstall targets."];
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
        const detail =
          step.error === undefined ? step.detail : `${step.detail} Error: ${step.error.replace(/\.$/u, "")}.`;
        return {
          label: step.label,
          tone: uninstallStepTone(step),
          value: `${statusLabel(step.status)}${outcome}`,
          detail,
          fields: [{ label: "target", value: step.target }],
        };
      }),
    },
    ...(result.unverifiedEngines === undefined || result.unverifiedEngines.length === 0
      ? []
      : [
          {
            title: "unverified engines",
            rows: groupClaimsByEngine(result.unverifiedEngines).map((group) => ({
              label: group.id,
              tone: "warn" as const,
              value: group.endpoint,
              detail: `${describeEngineClaim(group)}. Lando leaves those records untouched.`,
            })),
          },
        ]),
  ],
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
    const error = step.error === undefined ? "" : ` Error: ${step.error.replace(/\.$/u, "")}.`;
    return `- ${step.label}: ${statusLabel(step.status)}${outcome} (${action}) — ${step.target}. ${step.detail}${error}`;
  });
  const engines = groupClaimsByEngine(result.unverifiedEngines ?? []).map(
    (group) => `- ${describeEngineClaim(group)}. Lando leaves those records untouched.`,
  );
  return [heading, ...lines, ...engines, ...uninstallNextSteps(result)].join("\n");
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
