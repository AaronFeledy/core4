import { Result, Schema } from "effect";
import { RecipeDecomposeError, RecipeSecretDispositionError } from "../errors/recipe.ts";
import { ConfigTranslateSecretReference } from "../schema/config-translate.ts";
import type { RecipeManifest, RecipeSecretDisposition } from "../schema/recipe.ts";
import type { RecipeDecomposeInput } from "../schema/recipe-decompose.ts";

/** Validate secret references. Recipe sources have no executable secret sinks. */
export const validateRecipeSecretPrompts = (
  manifest: RecipeManifest,
): Result.Result<
  ReadonlyArray<{ readonly promptName: string; readonly disposition: RecipeSecretDisposition }>,
  RecipeSecretDispositionError
> => {
  const prompts = (manifest.prompts ?? []).filter((prompt) => prompt.type === "secret");
  const result: { promptName: string; disposition: RecipeSecretDisposition }[] = [];
  for (const prompt of prompts) {
    const fail = (reason: RecipeSecretDispositionError["reason"]) =>
      Result.fail(
        new RecipeSecretDispositionError({
          recipeId: manifest.id,
          promptName: prompt.name,
          reason,
          message: `Invalid secret prompt disposition (${reason}).`,
          remediation:
            "Use a secret-store reference without a default. Runtime secret sinks belong to templates.",
        }),
      );
    if (prompt.disposition === undefined) return fail("missing");
    if (prompts.filter((candidate) => candidate.name === prompt.name).length > 1) return fail("multiple");
    if (Object.hasOwn(prompt, "default")) return fail("default-value");
    const disposition = prompt.disposition;
    switch (disposition.kind) {
      case "secret-store":
        if (disposition.field.trim().length === 0) return fail("sink-unresolved");
        break;
      default:
        return fail("sink-unresolved");
    }
    result.push({ promptName: prompt.name, disposition });
  }
  return Result.succeed(result);
};

/**
 * Re-decode only approved reference/sink envelopes at the decomposer boundary.
 * Unknown fields are rejected rather than stripped so raw bytes cannot hitchhike
 * alongside an approved discriminator. Parse errors are never echoed to callers.
 */
export const approvedSecretReferencesOnly = (
  input: RecipeDecomposeInput,
): Result.Result<RecipeDecomposeInput, RecipeDecomposeError> => {
  const secrets = Schema.decodeUnknownResult(Schema.Record(Schema.String, ConfigTranslateSecretReference))(
    input.secrets,
    { onExcessProperty: "error" },
  );
  if (Result.isFailure(secrets))
    return Result.fail(
      new RecipeDecomposeError({
        recipeId: input.producer.recipeId,
        reason: "invalid-secret-reference",
        path: "secrets",
        message: "Recipe secrets must contain only approved stored-secret references.",
        remediation: "Resolve secret answers to approved stored-secret references before decomposition.",
      }),
    );
  return Result.succeed({ ...input, secrets: secrets.success });
};
