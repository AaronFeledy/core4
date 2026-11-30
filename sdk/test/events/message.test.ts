import { describe, expect, test } from "bun:test";

import { LandoEvent } from "@lando/sdk/events";
import { DateTime, Result, Schema } from "effect";

const timestamp = "2026-11-29T00:00:00.000Z";

const decode = (fields: Record<string, unknown>) =>
  Schema.decodeUnknownResult(LandoEvent)(
    { _tag: "message.warn", body: "Quota is nearly used.", timestamp, ...fields },
    { onExcessProperty: "error" },
  );

describe("message.warn", () => {
  test("carries a coded warning's code, remediation, and string context", () => {
    const fields = {
      code: "FIXTURE_QUOTA_LOW",
      remediation: "Run `lando quota:raise`.",
      context: { used: "95" },
    };
    const event = Result.getOrThrow(decode(fields));
    expect(event).toMatchObject(fields);
    expect(Schema.encodeSync(LandoEvent)(event)).toMatchObject({ ...fields, timestamp });
  });

  test("stays valid without a code, remediation, or context", () => {
    const event = Result.getOrThrow(decode({}));
    expect(event).toEqual({
      _tag: "message.warn",
      body: "Quota is nearly used.",
      timestamp: DateTime.makeUnsafe(timestamp),
    });
    expect(Schema.encodeSync(LandoEvent)(event)).toEqual({
      _tag: "message.warn",
      body: "Quota is nearly used.",
      timestamp,
    });
  });

  test("rejects a context value that is not a string", () => {
    expect(Result.isSuccess(decode({ context: { used: "95" } }))).toBe(true);
    expect(Result.isFailure(decode({ context: { used: 95 } }))).toBe(true);
  });

  test("rejects a message.warn carrying an undeclared field", () => {
    const declared = {
      code: "FIXTURE_QUOTA_LOW",
      remediation: "Run `lando quota:raise`.",
      context: { used: "95" },
    };
    expect(Result.isSuccess(decode(declared))).toBe(true);
    expect(Result.isFailure(decode({ ...declared, severity: "warn" }))).toBe(true);
  });
});
