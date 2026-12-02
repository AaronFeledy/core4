import { expect, test } from "bun:test";
import { Effect } from "effect";
import { recipeInspectionOptions } from "../../src/cli/commands/recipe-ts-authorization";

test("recipe inspection ignores trust flags from non-CLI callers", async () => {
  const options = await Effect.runPromise(recipeInspectionOptions({ flags: { trust: true } }));
  expect(options.authorizeRecipeTs).toBeUndefined();
});

test("recipe inspection accepts explicit trust at the native CLI boundary", async () => {
  const options = await Effect.runPromise(recipeInspectionOptions({ hostIo: "cli", flags: { trust: true } }));
  expect(options.authorizeRecipeTs).toBeDefined();
  if (options.authorizeRecipeTs !== undefined) {
    expect(await Effect.runPromise(options.authorizeRecipeTs("/local/recipe.ts"))).toBe(true);
  }
});
