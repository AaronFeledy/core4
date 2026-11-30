import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppPlan, type ServicePlan } from "@lando/sdk/schema";
import { Effect, Layer, Schema } from "effect";
import { CommandWarnings, makeCommandWarnings } from "../../src/landofile/command-warnings.ts";
import { publishStartWarnings } from "../../src/operations/start-warnings.ts";
import { SCRATCH_EXTENSION_KEY } from "../../src/scratch-app/identity.ts";
import { layer as eventServiceLayer } from "../../src/services/event-service.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";

const metadata = { resolvedAt: "2026-11-30T00:00:00Z", source: ".lando.yml", runtime: 4 } as const;

type EncodedServicePlan = Schema.Codec.Encoded<typeof ServicePlan>;

const service = (
  name: string,
  type: string,
  environment: Readonly<Record<string, string>>,
): EncodedServicePlan => ({
  name: name as ServicePlan["name"],
  type,
  provider: "lando" as ServicePlan["provider"],
  primary: name === "appserver",
  environment,
  mounts: [],
  endpoints: [],
  routes: [],
  dependsOn: [],
  hostAliases: [],
  metadata,
  extensions: {},
});

const planWith = (input: {
  readonly root: string;
  readonly kind?: "user" | "scratch" | "global";
  readonly services?: Readonly<Record<string, EncodedServicePlan>>;
}): AppPlan => {
  const kind = input.kind ?? "user";
  return Schema.decodeUnknownSync(AppPlan)({
    valueModel: 1,
    id: kind === "global" ? "global" : "phpunit-app",
    name: kind === "global" ? "global" : "phpunit-app",
    slug: kind === "global" ? "global" : "phpunit-app",
    root: input.root,
    provider: "lando",
    services: input.services ?? {
      appserver: service("appserver", "php:8.3", { DB_CONNECTION: "mysql" }),
    },
    routes: [],
    stores: [],
    fileSync: [],
    metadata,
    extensions: kind === "scratch" ? { [SCRATCH_EXTENSION_KEY]: {} } : {},
  });
};

const publish = (plan: AppPlan) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const warnings = makeCommandWarnings(false);
      yield* publishStartWarnings(plan).pipe(Effect.provideService(CommandWarnings, warnings));
      return yield* warnings.list;
    }).pipe(Effect.provide(Layer.merge(eventServiceLayer, BunFileSystem.layer))),
  );

const withRoot = async <T>(run: (root: string) => Promise<T>): Promise<T> => {
  const root = await mkdtemp(join(tmpdir(), "lando-phpunit-env-"));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const warningFor = (root: string, name = "DB_CONNECTION") => ({
  code: "LANDO_PHPUNIT_ENV_SHADOWED",
  message: `phpunit.xml sets ${name} for tests, but services.appserver sets it in the container environment, where it wins, so tests read the container's value.`,
  remediation: `Move ${name} into services.appserver.dotenv.values, which Lando writes to .env where phpunit.xml overrides it, or remove it from the service's environment.`,
  context: { service: "appserver", name, file: join(root, "phpunit.xml") },
});

test("warns when a PHP service's environment shadows a phpunit.xml env entry", async () => {
  // Given a PHP service that sets DB_CONNECTION and a phpunit.xml that sets it too.
  await withRoot(async (root) => {
    await writeFile(
      join(root, "phpunit.xml"),
      '<phpunit><php><env name="DB_CONNECTION" value="sqlite"/></php></phpunit>',
    );
    // When the start-warning publisher runs for the plan.
    const warnings = await publish(planWith({ root }));
    // Then one warning names the service, the variable, and the file.
    expect(warnings).toEqual([warningFor(root)]);
  });
});

test("falls back to phpunit.xml.dist when phpunit.xml is absent", async () => {
  await withRoot(async (root) => {
    await writeFile(
      join(root, "phpunit.xml.dist"),
      "<phpunit><php><env name='DB_CONNECTION' value='sqlite'/></php></phpunit>",
    );
    const warnings = await publish(planWith({ root }));
    expect(warnings).toEqual([
      {
        ...warningFor(root),
        message:
          "phpunit.xml.dist sets DB_CONNECTION for tests, but services.appserver sets it in the container environment, where it wins, so tests read the container's value.",
        context: { service: "appserver", name: "DB_CONNECTION", file: join(root, "phpunit.xml.dist") },
      },
    ]);
  });
});

test("reads only phpunit.xml when both files exist", async () => {
  // Given phpunit.xml sets DB_CONNECTION and phpunit.xml.dist sets DB_HOST.
  await withRoot(async (root) => {
    await writeFile(join(root, "phpunit.xml"), '<env name="DB_CONNECTION" value="sqlite"/>');
    await writeFile(join(root, "phpunit.xml.dist"), '<env name="DB_HOST" value="test-database"/>');
    const warnings = await publish(
      planWith({
        root,
        services: {
          appserver: service("appserver", "php:8.3", { DB_CONNECTION: "mysql", DB_HOST: "database" }),
        },
      }),
    );
    // Then only the file PHPUnit reads first contributes a warning.
    expect(warnings.map(({ context }) => context?.name)).toEqual(["DB_CONNECTION"]);
  });
});

test.each([
  ['<env name="DB_CONNECTION" value=""/>', "an empty value"],
  ['<!-- <env name="DB_CONNECTION" value="sqlite"/> -->', "a comment"],
])("ignores %s, %s", async (xml) => {
  await withRoot(async (root) => {
    await writeFile(join(root, "phpunit.xml"), `<phpunit>${xml}</phpunit>`);
    expect(await publish(planWith({ root }))).toEqual([]);
  });
});

test("tolerates attribute order and either quote style", async () => {
  await withRoot(async (root) => {
    await writeFile(join(root, "phpunit.xml"), `<env value='sqlite' data-role="test" name='DB_CONNECTION'/>`);
    expect(await publish(planWith({ root }))).toEqual([warningFor(root)]);
  });
});

test("ignores a service whose planned type is not PHP", async () => {
  await withRoot(async (root) => {
    await writeFile(join(root, "phpunit.xml"), '<env name="DB_CONNECTION" value="sqlite"/>');
    const warnings = await publish(
      planWith({
        root,
        services: { web: service("web", "node:22", { DB_CONNECTION: "mysql" }) },
      }),
    );
    expect(warnings).toEqual([]);
  });
});

test("emits no warning without a readable PHPUnit file", async () => {
  await withRoot(async (root) => {
    expect(await publish(planWith({ root }))).toEqual([]);
  });
});

test("earns no warning for the recipe's password-only environment beside a stock Laravel phpunit.xml", async () => {
  // Given the Laravel recipe after DB_* moved to .env: only DB_PASSWORD stays in the environment.
  await withRoot(async (root) => {
    await writeFile(
      join(root, "phpunit.xml"),
      [
        "<phpunit><php>",
        '<env name="APP_ENV" value="testing"/>',
        '<env name="DB_CONNECTION" value="sqlite"/>',
        '<env name="DB_DATABASE" value=":memory:"/>',
        "</php></phpunit>",
      ].join(""),
    );
    const warnings = await publish(
      planWith({
        root,
        services: {
          appserver: service("appserver", "php:8.4", {
            DB_PASSWORD: "{{ services.database.creds.password }}",
          }),
        },
      }),
    );
    // Then the password is not a phpunit.xml name and the test database settings are not in the environment.
    expect(warnings).toEqual([]);
  });
});

test.each(["scratch", "global"] as const)("never reads a %s app's PHPUnit file", async (kind) => {
  await withRoot(async (root) => {
    await writeFile(join(root, "phpunit.xml"), '<env name="DB_CONNECTION" value="sqlite"/>');
    expect(await publish(planWith({ root, kind }))).toEqual([]);
  });
});
