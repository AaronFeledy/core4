import type { AppPlan, LandoCommandWarning } from "@lando/sdk/schema";
import { FileSystem } from "@lando/sdk/services";
import { Effect } from "effect";
import { buildAppKind } from "../services/build-app-kind.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { selectDotenvWarnings } from "./dotenv-warning.ts";
import { selectHelperCommandWarnings } from "./helper-command-warning.ts";
import { selectLowPortWarnings } from "./low-port-warning.ts";
import { planHasPhpService, readPhpunitEnv, selectPhpunitEnvWarnings } from "./phpunit-env-shadow.ts";

/** The advisories a plan's services earn when their containers are created. */
export const selectStartWarnings = (plan: AppPlan): readonly LandoCommandWarning[] => [
  ...selectLowPortWarnings(plan),
  ...selectHelperCommandWarnings(plan),
  ...selectDotenvWarnings(plan),
];

/**
 * Every operation that creates or recreates service containers publishes these for the plan it
 * will apply, before its hooks and builds, so a failing build still reports them. A user plan with
 * a PHP service also reads the app's PHPUnit file, which is the one advisory the pure selector
 * cannot decide.
 */
export const publishStartWarnings = Effect.fnUntraced(function* (plan: AppPlan) {
  const fileSystem = yield* FileSystem;
  const phpunit =
    buildAppKind(plan) === "user" && planHasPhpService(plan)
      ? yield* readPhpunitEnv(fileSystem, plan.root)
      : undefined;
  yield* publishCommandWarnings([
    ...selectStartWarnings(plan),
    ...(phpunit === undefined ? [] : selectPhpunitEnvWarnings(plan, phpunit)),
  ]);
});
