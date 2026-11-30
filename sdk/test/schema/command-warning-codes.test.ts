import { expect, test } from "bun:test";
import { COMMAND_WARNING_CODES, type LandoCommandWarning, getJsonSchema } from "@lando/sdk/schema";

test("the warning code schema describes every catalog entry", () => {
  const alternatives = getJsonSchema("CommandWarningCode").anyOf;
  const entries = Object.entries(COMMAND_WARNING_CODES);
  expect(alternatives).toHaveLength(entries.length);
  expect(alternatives).toEqual(
    expect.arrayContaining(
      entries.map(([code, { summary }]) => expect.objectContaining({ enum: [code], description: summary })),
    ),
  );
});

test("registered warning codes use Lando's prefix and document their condition, remedy, owner and context", () => {
  for (const [code, { summary, remediation, owner, context }] of Object.entries(COMMAND_WARNING_CODES)) {
    expect(code).toStartWith("LANDO_");
    for (const text of [summary, remediation, owner, ...Object.keys(context), ...Object.values(context)]) {
      expect(text.trim(), code).not.toBe("");
    }
  }
});

// Compile-time contract: these are producer literals, not third-party wire inputs.
[
  // @ts-expect-error Lando publishers cannot invent codes.
  { code: "LANDO_TYPO", message: "notice" },
  // @ts-expect-error Only declared context keys are allowed.
  { code: "LANDO_SERVICE_NOT_RESUMED", message: "notice", context: { service: "db", typo: "db" } },
  // @ts-expect-error This warning uses message identity and has no context.
  { code: "LANDO_MESSAGE_WARN", message: "notice", context: {} },
  // @ts-expect-error Without the service two independent failures could collapse into one.
  { code: "LANDO_SERVICE_NOT_RESUMED", message: "notice", context: {} },
  // @ts-expect-error Only the result boundary reports omissions.
  { code: "LANDO_WARNINGS_OMITTED", message: "notice" },
  // @ts-expect-error Only the event-output boundary reports dropped frames.
  { code: "LANDO_EVENT_FRAMES_DROPPED", message: "notice" },
] satisfies readonly LandoCommandWarning[];
