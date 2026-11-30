import {
  type LandoCommandWarning,
  type ValidationIssue,
  formatValidationIssueLine,
  formatValidationIssuePath,
} from "@lando/sdk/schema";

/** The warning that a config file still holds issues the edit left in place. */
export const preexistingConfigIssuesWarning = (
  file: string,
  issues: readonly ValidationIssue[],
): LandoCommandWarning => ({
  code: "LANDO_CONFIG_PREEXISTING_ISSUES",
  message: `Pre-existing issues remain in ${file}:\n${issues.map((issue) => formatValidationIssueLine({ ...issue, suggestion: issue.suggestion ?? `Fix or unset ${formatValidationIssuePath(issue.path)} in ${file}.` })).join("\n")}`,
  remediation: `Fix the remaining issues in ${file} with set/unset, or edit the file.`,
});
