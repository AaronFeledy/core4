import { expect, test } from "bun:test";
import { encodeCommandResult } from "@lando/sdk/command-result";
import { DEFAULT_PASSWORD, REDACTED, createRedactor } from "@lando/sdk/secrets";
import { Effect, Schema } from "effect";

test("masks a public default credential whole when redaction would split it", () => {
  const line = Effect.runSync(
    encodeCommandResult({
      command: "test:result",
      resultSchema: Schema.Struct({ password: Schema.String }),
      outcome: { _tag: "success" as const, value: { password: DEFAULT_PASSWORD } },
      redactor: createRedactor("secrets", { values: ["lan"] }),
    }),
  );
  expect(JSON.parse(line)).toMatchObject({ result: { password: REDACTED } });
});
