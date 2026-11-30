import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { COMMAND_WARNING_CODES } from "@lando/sdk/schema";
import ts from "@typescript/typescript6";
import { ALL_PACKAGE_SOURCE_ROOTS } from "../../../scripts/boundary/workspace-roots.ts";

const repoRoot = resolve(import.meta.dir, "../../..");
const rawEventOwners = new Set([
  "renderer/src/runtime.ts",
  "plugins/renderer-lando/src/renderer-service.ts",
  "engine/src/services/republish-command-warnings.ts", // Forwards third-party warnings with external codes.
]);

// Existing publishers that still emit uncoded warnings.
const uncodedPublishers = new Set([
  "container-runtime/src/podman/exec-transport.ts",
  "container-runtime/src/resource-cleanup.ts",
  "core/src/cli/command-specs/meta/setup-service-steps.ts",
  "core/src/cli/commands/shutdown-summary.ts",
  "core/src/cli/host-changes/approve.ts",
  "engine/src/lifecycle/route-withdrawal.ts",
  "engine/src/lifecycle/routes.ts",
  "engine/src/lifecycle/service-certificate-paths.ts",
  "engine/src/operations/events.ts",
  "engine/src/operations/global-retained-plan.ts",
  "engine/src/operations/landofile-events.ts",
  "engine/src/operations/orphan-teardown.ts",
  "engine/src/operations/post-start-scan.ts",
  "engine/src/operations/start-ssh-agent.ts",
  "engine/src/operations/stop-realizations.ts",
  "engine/src/operations/stop-selection.ts",
  "engine/src/operations/superseded-realizations.ts",
  "engine/src/operations/upgrade-volume-capture.ts",
  "engine/src/operations/volume-transition-notice.ts",
  "engine/src/scratch-app/acquisition.ts",
  "engine/src/scratch-app/destroy.ts",
  "engine/src/scratch-app/mount-isolation.ts",
  "http-client/src/downloader-event-builders.ts",
  "plugins/provider-lando/src/setup.ts",
  "plugins/proxy-traefik/src/proxy-setup.ts",
]);

const scanWarnings = (file: string, text: string) => {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  const raw: number[] = [];
  const codes = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isTypeNode(node)) return;
    if (ts.isStringLiteralLike(node) && node.text.startsWith("LANDO_")) codes.add(node.text);
    if (
      (ts.isPropertyAssignment(node) &&
        (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) &&
        node.name.text === "_tag" &&
        ts.isStringLiteralLike(node.initializer) &&
        node.initializer.text === "message.warn") ||
      (ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "make" &&
        (ts.isPropertyAccessExpression(node.expression.expression)
          ? node.expression.expression.name
          : node.expression.expression
        ).getText(source) === "MessageWarnEvent")
    ) {
      raw.push(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { raw, codes };
};

test("new publishers use the typed warning API and every catalog code has a shipped use", async () => {
  const unused = new Set(Object.keys(COMMAND_WARNING_CODES));
  const staleExemptions = new Set(uncodedPublishers);
  const unexpected: string[] = [];
  for (const root of ALL_PACKAGE_SOURCE_ROOTS) {
    if (root === "docs/src") continue;
    for await (const path of new Bun.Glob(`${root}/**/*.{ts,tsx,js}`).scan({ cwd: repoRoot })) {
      const file = path.replaceAll("\\", "/");
      if (file === "sdk/src/schema/command-warning-codes.ts" || file.endsWith(".d.ts")) continue;
      const text = await Bun.file(resolve(repoRoot, path)).text();
      if (!/LANDO_|MessageWarnEvent|message\.warn/u.test(text)) continue;
      const { raw, codes } = scanWarnings(file, text);
      for (const code of codes) unused.delete(code);
      if (raw.length === 0) continue;
      if (uncodedPublishers.has(file)) staleExemptions.delete(file);
      else if (!file.startsWith("sdk/src/events/") && !rawEventOwners.has(file)) {
        for (const line of raw) unexpected.push(`${file}:${line}`);
      }
    }
  }
  expect({
    rawPublishers: unexpected.sort(),
    staleExemptions: [...staleExemptions].sort(),
    unusedCodes: [...unused].sort(),
  }).toEqual({ rawPublishers: [], staleExemptions: [], unusedCodes: [] });
});

test("only constructed raw events and runtime code literals count", () => {
  const { raw, codes } = scanWarnings(
    "sample.ts",
    [
      "// MessageWarnEvent.make({}); LANDO_IN_COMMENT",
      'type Warning = { _tag: "message.warn"; code: "LANDO_IN_TYPE" };',
      'commandWarningEvent({ code: "LANDO_TYPED", message }, timestamp);',
      "events.publish(Events.MessageWarnEvent.make({ body, timestamp }));",
      "events.publish({ '_tag': 'message.warn', body, timestamp });",
      "MessageWarnEvent.make({ body, timestamp });",
    ].join("\n"),
  );
  expect(raw).toEqual([4, 5, 6]);
  expect([...codes]).toEqual(["LANDO_TYPED"]);
});
