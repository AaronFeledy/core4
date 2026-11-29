import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "@lando/sdk/digest";
import { Effect } from "effect";
import { authoredSourceDocument } from "../src/authored-literal.ts";
import { lintLandofileSnapshot } from "../src/lint.ts";
import { secretLiteralWarnings } from "../src/lint-secret-literals.ts";
import type { SourceDocument } from "../src/provenance.ts";
import { makeTestLandofilePorts, makeTestLandofileStateStore } from "./support.ts";

const CANARY = "canary-secret-value";
const FIRE_KEYS = [
  "STRIPE_SECRET_KEY",
  "TERMINUS_MACHINE_TOKEN",
  "GITHUB_TOKEN",
  "AWS_SECRET_ACCESS_KEY",
  "DB_PASSWORD",
  "AUTH_KEY",
] as const;
const QUIET_KEYS = [
  "STRIPE_PUBLISHABLE_KEY",
  "PUBLIC_KEY",
  "NEXT_PUBLIC_SITE_URL",
  "NEXT_PUBLIC_API_URL",
  "SSH_KEY",
  "CACHE_KEY",
  "KEY_PREFIX",
  "AWS_ACCESS_KEY_ID",
  "TOKEN_TTL",
  "PASSWORD_MIN_LENGTH",
] as const;

const serviceEnv = (environment: Record<string, string>) => ({
  name: "demo",
  services: { web: { environment } },
});

const warningsFor = async (input: {
  readonly document: Record<string, unknown>;
  readonly layer?: SourceDocument["layer"];
  readonly form?: SourceDocument["form"];
  readonly content?: string;
  readonly file?: string;
  readonly origin?: SourceDocument["origin"];
}) => {
  const file = input.file ?? "/app/.lando.yml";
  const content = input.content ?? "";
  const prepared = await Effect.runPromise(
    authoredSourceDocument({
      file,
      form: input.form ?? "yaml",
      layer: input.layer ?? "canonical",
      document: input.document,
      content,
      digest: sha256Hex(content),
      ...(input.origin === undefined ? {} : { origin: input.origin }),
    }),
  );
  return secretLiteralWarnings(prepared);
};

const secretFindings = (violations: readonly { readonly rule: string }[]) =>
  violations.filter((issue) => issue.rule === "env.committed-secret-literal");

test.each([...FIRE_KEYS])("warns for committed secret-named env key %s", async (key) => {
  const findings = await warningsFor({ document: serviceEnv({ [key]: CANARY }) });
  expect(findings).toHaveLength(1);
  expect(findings[0]).toMatchObject({
    rule: "env.committed-secret-literal",
    severity: "warning",
    scopes: ["effective"],
    path: ["services", "web", "environment", key],
  });
  expect(findings[0]?.message).toContain(key);
  expect(findings[0]?.message).toContain("services.web.environment.");
  expect(findings[0]?.message).toContain("/app/.lando.yml");
  expect(findings[0]?.message).toContain("canonical layer");
  expect(findings[0]?.message).not.toContain(CANARY);
  expect(findings[0]?.suggestion).toContain(`\${secret:${key}}`);
  expect(findings[0]?.suggestion).toContain(".lando.local.yml");
  expect(findings[0]?.suggestion).toContain("env file");
  expect(findings[0]?.suggestion).toContain("https://docs.lando.dev/guides/config/secret-stores");
  expect(findings[0]?.suggestion).not.toContain(CANARY);
});

test.each([...QUIET_KEYS])("stays quiet for non-structural env key %s", async (key) => {
  const findings = await warningsFor({ document: serviceEnv({ [key]: CANARY }) });
  expect(findings).toEqual([]);
});

test.each(["NEXT_PUBLIC_API_TOKEN", "VITE_PUBLIC_API_TOKEN", "STRIPE_PUBLISHABLE_TOKEN"] as const)(
  "stays quiet for public or publishable env key %s",
  async (key) => {
    const findings = await warningsFor({ document: serviceEnv({ [key]: CANARY }) });
    expect(findings).toEqual([]);
  },
);

test("stays quiet for remote or cached include sources", async () => {
  expect(
    await warningsFor({
      document: serviceEnv({ STRIPE_SECRET_KEY: CANARY }),
      origin: "remote",
    }),
  ).toEqual([]);
});

test.each(["base", "dist", "upstream", "canonical"] as const)(
  "warns for eligible committed YAML layer %s",
  async (layer) => {
    const findings = await warningsFor({
      document: serviceEnv({ STRIPE_SECRET_KEY: CANARY }),
      layer,
      file: `/app/.lando.${layer === "canonical" ? "" : `${layer}.`}yml`.replace("..yml", ".yml"),
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.message).toContain(`${layer} layer`);
  },
);

test.each(["local", "user"] as const)("stays quiet for %s override layer", async (layer) => {
  const findings = await warningsFor({
    document: serviceEnv({ STRIPE_SECRET_KEY: CANARY }),
    layer,
  });
  expect(findings).toEqual([]);
});

test("stays quiet for TypeScript and template-rendered sources", async () => {
  expect(
    await warningsFor({
      document: serviceEnv({ STRIPE_SECRET_KEY: CANARY }),
      form: "typescript",
    }),
  ).toEqual([]);
  expect(
    await warningsFor({
      document: serviceEnv({ STRIPE_SECRET_KEY: CANARY }),
      content: "template: test\n",
    }),
  ).toEqual([]);
});

test("warns at every ${secret:} env binding site except creds", async () => {
  const findings = await warningsFor({
    document: {
      name: "demo",
      services: { web: { environment: { STRIPE_SECRET_KEY: CANARY } } },
      tooling: {
        deploy: {
          env: { GITHUB_TOKEN: CANARY },
          cmds: [{ env: { TERMINUS_MACHINE_TOKEN: CANARY } }],
          vars: { token: { env: { AUTH_KEY: CANARY } } },
        },
      },
      toolingDefaults: { env: { AWS_SECRET_ACCESS_KEY: CANARY } },
      events: { "post-start": [{ env: { DB_PASSWORD: CANARY } }] },
    },
  });
  expect(findings.map((finding) => finding.path)).toEqual([
    ["services", "web", "environment", "STRIPE_SECRET_KEY"],
    ["tooling", "deploy", "env", "GITHUB_TOKEN"],
    ["tooling", "deploy", "cmds", 0, "env", "TERMINUS_MACHINE_TOKEN"],
    ["tooling", "deploy", "vars", "token", "env", "AUTH_KEY"],
    ["toolingDefaults", "env", "AWS_SECRET_ACCESS_KEY"],
    ["events", "post-start", 0, "env", "DB_PASSWORD"],
  ]);
});

test("stays quiet for creds, global serviceDefaults, labels, and hostEvents", async () => {
  const findings = await warningsFor({
    document: {
      name: "demo",
      serviceDefaults: { environment: { STRIPE_SECRET_KEY: CANARY } },
      services: {
        db: {
          creds: { password: CANARY, rootPassword: CANARY },
          environment: { PUBLIC_URL: CANARY },
          labels: { "api.secret": CANARY },
        },
      },
      hostEvents: { "pre-start": [{ env: { GITHUB_TOKEN: CANARY } }] },
    },
  });
  expect(findings).toEqual([]);
});

test("stays quiet for ${ and {{ values", async () => {
  expect(
    await warningsFor({
      document: serviceEnv({ STRIPE_SECRET_KEY: "${secret:STRIPE_SECRET_KEY}" }),
    }),
  ).toEqual([]);
  expect(
    await warningsFor({
      document: serviceEnv({ STRIPE_SECRET_KEY: "{{ env.STRIPE_SECRET_KEY }}" }),
    }),
  ).toEqual([]);
});

test("stays quiet for public default credentials, identity-equal passwords, and empty values", async () => {
  expect(await warningsFor({ document: serviceEnv({ DB_PASSWORD: "lando" }) })).toEqual([]);
  expect(await warningsFor({ document: serviceEnv({ DB_PASSWORD: "landolando" }) })).toEqual([]);
  expect(await warningsFor({ document: serviceEnv({ DB_PASSWORD: "Landolando1" }) })).toEqual([]);
  expect(
    await warningsFor({
      document: serviceEnv({ MYSQL_USER: "app", MYSQL_PASSWORD: "app" }),
    }),
  ).toEqual([]);
  expect(await warningsFor({ document: serviceEnv({ STRIPE_SECRET_KEY: "" }) })).toEqual([]);
  expect(await warningsFor({ document: serviceEnv({ STRIPE_SECRET_KEY: "   " }) })).toEqual([]);
});

test("warns for list-form environment entries without putting the value in the message", async () => {
  const findings = await warningsFor({
    document: {
      name: "demo",
      services: { web: { environment: [`STRIPE_SECRET_KEY=${CANARY}`] } },
    },
  });
  expect(findings).toHaveLength(1);
  expect(findings[0]?.path).toEqual(["services", "web", "environment", 0]);
  expect(findings[0]?.message).toContain("STRIPE_SECRET_KEY");
  expect(findings[0]?.message).not.toContain(CANARY);
});

describe("app config lint wiring", () => {
  let root = "";
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "lint-secret-literal-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const write = (file: string, body: string) => writeFile(join(root, file), body);
  const lint = () =>
    Effect.runPromise(
      lintLandofileSnapshot(
        { cwd: root },
        {
          ports: makeTestLandofilePorts(root),
          stateStore: makeTestLandofileStateStore(),
          templates: { modules: [] },
        },
      ),
    );

  test("warnings leave lint valid and never print the value", async () => {
    await write(
      ".lando.yml",
      `name: secret-lint\nservices:\n  web:\n    type: compose\n    image: alpine\n    home: false\n    environment:\n      STRIPE_SECRET_KEY: ${CANARY}\n`,
    );
    const { result } = await lint();
    expect(result.valid).toBe(true);
    expect(secretFindings(result.violations)).toEqual([
      expect.objectContaining({
        rule: "env.committed-secret-literal",
        severity: "warning",
        path: ["services", "web", "environment", "STRIPE_SECRET_KEY"],
        source: {
          file: join(root, ".lando.yml"),
          layer: "canonical",
          path: ["services", "web", "environment", "STRIPE_SECRET_KEY"],
        },
      }),
    ]);
    expect(JSON.stringify(result.violations)).not.toContain(CANARY);
  });

  test("stays quiet when a committed literal is overridden by .lando.local.yml", async () => {
    await write(
      ".lando.yml",
      `name: secret-lint\nservices:\n  web:\n    type: compose\n    image: alpine\n    home: false\n    environment:\n      STRIPE_SECRET_KEY: ${CANARY}\n`,
    );
    await write(
      ".lando.local.yml",
      "services:\n  web:\n    environment:\n      STRIPE_SECRET_KEY: '${secret:STRIPE_SECRET_KEY}'\n",
    );
    const { result } = await lint();
    expect(result.valid).toBe(true);
    expect(secretFindings(result.violations)).toEqual([]);
  });

  test("stays quiet when the literal lives only in .lando.local.yml", async () => {
    await write(
      ".lando.yml",
      "name: secret-lint\nservices:\n  web:\n    type: compose\n    image: alpine\n    home: false\n",
    );
    await write(
      ".lando.local.yml",
      `services:\n  web:\n    environment:\n      STRIPE_SECRET_KEY: ${CANARY}\n`,
    );
    const { result } = await lint();
    expect(result.valid).toBe(true);
    expect(secretFindings(result.violations)).toEqual([]);
  });

  test("stays quiet for env-file values and creds passwords", async () => {
    await write(
      ".lando.yml",
      `name: secret-lint\nservices:\n  web:\n    type: compose\n    image: alpine\n    home: false\n    env_file: secrets.env\n    creds:\n      password: ${CANARY}\n`,
    );
    await write("secrets.env", `STRIPE_SECRET_KEY=${CANARY}\n`);
    const { result } = await lint();
    expect(result.valid).toBe(true);
    expect(secretFindings(result.violations)).toEqual([]);
  });
});
