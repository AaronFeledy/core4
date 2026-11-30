import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppPlan, COMMAND_WARNING_CODES, type ServicePlan } from "@lando/sdk/schema";
import { Effect, Layer, Schema } from "effect";
import { publishStartWarnings } from "../../src/operations/start-warnings.ts";
import { SCRATCH_EXTENSION_KEY } from "../../src/scratch-app/identity.ts";
import { CommandWarnings, makeCommandWarnings } from "../../src/services/command-warnings.ts";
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
      const warnings = makeCommandWarnings();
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

test.each([
  {
    name: "phpunit.xml declares the variable",
    file: "phpunit.xml",
    xml: '<phpunit><php><env name="DB_CONNECTION" value="sqlite"/></php></phpunit>',
  },
  {
    name: "only phpunit.xml.dist declares the variable",
    file: "phpunit.xml.dist",
    xml: "<phpunit><php><env name='DB_CONNECTION' value='sqlite'/></php></phpunit>",
  },
  {
    name: "attributes use mixed quotes and appear out of order",
    file: "phpunit.xml",
    xml: `<env value='sqlite' data-role="test" name='DB_CONNECTION'/>`,
  },
])("warns when $name", async ({ file, xml }) => {
  // Given a PHP service and a PHPUnit configuration that both set DB_CONNECTION.
  await withRoot(async (root) => {
    const path = join(root, file);
    await writeFile(path, xml);
    // When the start-warning publisher runs for the plan.
    const warnings = await publish(planWith({ root }));
    // Then one warning names the service, the variable, and the file.
    expect(warnings).toEqual([
      {
        code: "LANDO_PHPUNIT_ENV_SHADOWED",
        message: `${file} sets DB_CONNECTION for tests, but services.appserver sets it in the container environment, where it wins, so tests read the container's value.`,
        remediation:
          "Move DB_CONNECTION into services.appserver.dotenv.values, which Lando writes to .env where phpunit.xml overrides it, or remove it from the service's environment.",
        context: { service: "appserver", name: "DB_CONNECTION", file: path },
      },
    ]);
  });
});

test("the catalog descriptor documents every context key the warning carries", async () => {
  // Given the published warning and its catalog descriptor.
  await withRoot(async (root) => {
    await writeFile(join(root, "phpunit.xml"), '<env name="DB_CONNECTION" value="sqlite"/>');
    const [warning] = await publish(planWith({ root }));
    const descriptor = COMMAND_WARNING_CODES.LANDO_PHPUNIT_ENV_SHADOWED;
    // Then the descriptor documents exactly the keys the warning carries.
    expect(Object.keys(warning?.context ?? {}).sort()).toEqual(Object.keys(descriptor.context).sort());
    expect(descriptor.owner).toBe("@lando/engine");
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

test.each(["scratch", "global"] as const)("emits no PHPUnit shadow warning for a %s app", async (kind) => {
  await withRoot(async (root) => {
    await writeFile(join(root, "phpunit.xml"), '<env name="DB_CONNECTION" value="sqlite"/>');
    expect(await publish(planWith({ root, kind }))).toEqual([]);
  });
});
