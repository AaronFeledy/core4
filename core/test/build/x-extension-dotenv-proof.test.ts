import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { normalizeJsonSchema } from "../../../scripts/schema-compatibility/normalize.ts";
import { dotenvFamilies, evolveHistoricalDotenv } from "./x-extension-dotenv-proof.ts";
import { wireObject } from "./x-extension-wire-proof.ts";

const deltaFile = resolve(import.meta.dirname, "fixtures/x-extension-dotenv.delta.json");
const delta = wireObject(await Bun.file(deltaFile).json());

test("pins the reviewed dotenv delta and the source it froze", async () => {
  const bytes = await Bun.file(deltaFile).bytes();
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(
    "5ed98fbf9c36582b113be88f99112bed1020b93111cdcdb56bb75dff4ea640bb",
  );
  expect(delta.provenance).toEqual({
    commit: "d562bf875acf3c2db901f72147d6e710c34e770b",
    sources: {
      "sdk/src/schema/dotenv.ts": "a4181e4230216e22f9f606592e9f7c5ed7f032657fc69e47cfc7e84835ee8050",
    },
  });
});

expect(dotenvFamilies.length).toBeGreaterThan(0);

for (const [index, family] of dotenvFamilies.entries()) {
  const service = {
    type: "object",
    properties: {
      type: { type: "string" },
      image: { type: "string" },
      ports: {},
      consolePort: family.witness,
    },
    required: ["type"],
    additionalProperties: false,
  };
  const unrelated = { type: "object", properties: { consolePort: family.witness } };

  test(`adds only optional dotenv to reviewed service family ${index}`, () => {
    const historical = { anyOf: [unrelated, service] };
    const before = structuredClone(historical);
    const evolved = evolveHistoricalDotenv(historical);
    expect(evolved).toEqual(
      normalizeJsonSchema({
        anyOf: [unrelated, { ...service, properties: { ...service.properties, dotenv: family.field } }],
      }),
    );
    expect(historical).toEqual(before);
  });

  test(`preserves a tampered dotenv on service family ${index} so the drift stays detectable`, () => {
    const input = { ...service, properties: { ...service.properties, dotenv: { type: "number" } } };
    const evolved = evolveHistoricalDotenv(input);
    expect(evolved).toEqual(normalizeJsonSchema(input));
    expect(evolved).not.toEqual(evolveHistoricalDotenv(service));
  });

  test(`does not change an unreviewed service on family ${index}`, () => {
    const input = { ...service, properties: { ...service.properties, consolePort: { minimum: 7 } } };
    expect(evolveHistoricalDotenv(input)).toEqual(normalizeJsonSchema(input));
  });
}
