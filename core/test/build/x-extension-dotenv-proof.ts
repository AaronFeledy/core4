import { resolve } from "node:path";

import {
  type JsonSchema,
  type JsonValue,
  isJsonObject,
  jsonEquals,
} from "../../../scripts/schema-compatibility/model.ts";
import { normalizeJsonSchema } from "../../../scripts/schema-compatibility/normalize.ts";
import { wireObject } from "./x-extension-wire-proof.ts";

// The reviewed projection of `services.<name>.dotenv`, frozen once per published
// service-family shape (encoded, authoring, and the directive-capable wire form).
// Nothing here imports the live ServiceConfig, so a later schema change leaves the
// historical artifact unmatched until someone re-reviews and re-freezes this delta.
const captured = wireObject(
  await Bun.file(resolve(import.meta.dirname, "fixtures/x-extension-dotenv.delta.json")).json(),
);

export const dotenvFamilies: ReadonlyArray<{
  readonly witness: JsonSchema;
  readonly field: JsonSchema;
}> = (() => {
  const families = captured.families;
  if (!Array.isArray(families)) throw new Error("dotenv delta must carry a families array");
  return families.map((family) => {
    if (!isJsonObject(family) || !isJsonObject(family.witness) || !isJsonObject(family.field))
      throw new Error("each dotenv family must carry a witness and a field");
    return { witness: family.witness, field: family.field };
  });
})();

/** Replay the reviewed optional dotenv field onto every matching service object. */
export const evolveHistoricalDotenv = (historical: JsonSchema): JsonSchema => {
  const visit = (value: JsonValue): JsonValue => {
    if (Array.isArray(value)) return value.map(visit);
    if (!isJsonObject(value)) return value;
    const next = Object.fromEntries(Object.entries(value).map(([key, child]) => [key, visit(child)]));
    const fields = next.properties;
    if (
      value.type !== "object" ||
      !isJsonObject(fields) ||
      fields.type === undefined ||
      fields.image === undefined ||
      fields.ports === undefined ||
      fields.dotenv !== undefined
    )
      return next;
    const family = dotenvFamilies.find(({ witness }) => jsonEquals(fields.consolePort, witness));
    return family === undefined
      ? next
      : { ...next, properties: { ...fields, dotenv: structuredClone(family.field) } };
  };
  return normalizeJsonSchema(wireObject(visit(historical)));
};
