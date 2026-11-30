import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AppPlan,
  CLONED_SERVICE_PROVENANCE_KEY,
  COMMAND_WARNING_CODES,
  type ServicePlan,
} from "@lando/sdk/schema";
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
  environment: EncodedServicePlan["environment"],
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

const phpunit = (body: string): string => `<phpunit><php>${body}</php></phpunit>`;

const expectedWarning = (input: {
  readonly root: string;
  readonly file: string;
  readonly name: string;
  readonly forced?: boolean;
  readonly remediation?: string;
}) => ({
  code: "LANDO_PHPUNIT_ENV_SHADOWED",
  message:
    input.forced === true
      ? `${input.file} forces ${input.name} for tests, but services.appserver also sets it in the container environment, and PHP keeps the container's value in $_SERVER, which Laravel and other frameworks read before getenv().`
      : `${input.file} sets ${input.name} for tests, but services.appserver sets it in the container environment, where it wins, so tests read the container's value.`,
  remediation:
    input.remediation ??
    `Move ${input.name} into services.appserver.dotenv.values, which Lando writes to .env where ${input.file} overrides it, or remove it from the service's environment.`,
  context: { service: "appserver", name: input.name, file: join(input.root, input.file) },
});

test.each([
  {
    name: "phpunit.xml declares the variable",
    file: "phpunit.xml",
    xml: phpunit('<env name="DB_CONNECTION" value="sqlite"/>'),
  },
  {
    name: "only phpunit.xml.dist declares the variable",
    file: "phpunit.xml.dist",
    xml: phpunit("<env name='DB_CONNECTION' value='sqlite'/>"),
  },
  {
    name: "attributes use mixed quotes and appear out of order",
    file: "phpunit.xml",
    xml: phpunit(`<env value='sqlite>memory/x' data-role="test" name='DB_CONNECTION'/>`),
  },
])("warns when $name", async ({ file, xml }) => {
  // Given a PHP service and a PHPUnit configuration that both set DB_CONNECTION.
  await withRoot(async (root) => {
    await writeFile(join(root, file), xml);
    // When the start-warning publisher runs for the plan.
    const warnings = await publish(planWith({ root }));
    // Then one warning names the service, the variable, and the file.
    expect(warnings).toEqual([expectedWarning({ root, file, name: "DB_CONNECTION" })]);
  });
});

test.each([
  ["the entry is forced", '<env name="DB_CONNECTION" value="sqlite" force="true"/>', true],
  ["the entry is not forced", '<env name="DB_CONNECTION" value="sqlite" force="false"/>', false],
])("uses the accurate message when $name", async (_label, xml, forced) => {
  await withRoot(async (root) => {
    await writeFile(join(root, "phpunit.xml"), phpunit(xml));
    expect(await publish(planWith({ root }))).toEqual([
      expectedWarning({ root, file: "phpunit.xml", name: "DB_CONNECTION", forced }),
    ]);
  });
});

test("the catalog descriptor documents every context key the warning carries", async () => {
  // Given the published warning and its catalog descriptor.
  await withRoot(async (root) => {
    await writeFile(join(root, "phpunit.xml"), phpunit('<env name="DB_CONNECTION" value="sqlite"/>'));
    const [warning] = await publish(planWith({ root }));
    const descriptor = COMMAND_WARNING_CODES.LANDO_PHPUNIT_ENV_SHADOWED;
    // Then the descriptor documents exactly the keys the warning carries.
    expect(Object.keys(warning?.context ?? {}).sort()).toEqual(Object.keys(descriptor.context).sort());
    expect(descriptor.owner).toBe("@lando/engine");
  });
});

test.each([
  ["a commented-out declaration", phpunit('<!-- <env name="DB_CONNECTION" value="sqlite"/> -->')],
  ["a CDATA declaration", phpunit('<![CDATA[<env name="DB_CONNECTION" value="sqlite"/>]]>')],
  ["an env element outside <php>", '<phpunit><env name="DB_CONNECTION" value="sqlite"/></phpunit>'],
  [
    "an env element nested below <php>",
    '<phpunit><php><env name="APP_ENV" value="testing"/><settings><env name="DB_CONNECTION" value="sqlite"/></settings></php></phpunit>',
  ],
])("ignores %s", async (_label, xml) => {
  await withRoot(async (root) => {
    await writeFile(join(root, "phpunit.xml"), xml);
    expect(await publish(planWith({ root }))).toEqual([]);
  });
});

test("ignores an empty placeholder value", async () => {
  // Given Drupal's convention: the file declares the name but the environment supplies the value.
  await withRoot(async (root) => {
    await writeFile(join(root, "phpunit.xml"), phpunit('<env name="SIMPLETEST_DB" value=""/>'));
    const warnings = await publish(
      planWith({
        root,
        services: {
          appserver: service("appserver", "php:8.3", { SIMPLETEST_DB: "mysql://lando@database/test" }),
        },
      }),
    );
    expect(warnings).toEqual([]);
  });
});

test("reads only phpunit.xml when both files exist", async () => {
  // Given phpunit.xml sets DB_CONNECTION and phpunit.xml.dist sets DB_HOST.
  await withRoot(async (root) => {
    await writeFile(join(root, "phpunit.xml"), phpunit('<env name="DB_CONNECTION" value="sqlite"/>'));
    await writeFile(join(root, "phpunit.xml.dist"), phpunit('<env name="DB_HOST" value="test-database"/>'));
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
  ["invalid XML", '<phpunit><php><env name="DB_CONNECTION" value="sqlite"></php></phpunit>'],
  ["an oversized file", " ".repeat(1_048_577)],
])("does not fall back when the selected phpunit.xml is %s", async (_label, primary) => {
  // Given a valid fallback that PHPUnit would not read because phpunit.xml exists.
  await withRoot(async (root) => {
    await writeFile(join(root, "phpunit.xml"), primary);
    await writeFile(join(root, "phpunit.xml.dist"), phpunit('<env name="DB_CONNECTION" value="sqlite"/>'));
    expect(await publish(planWith({ root }))).toEqual([]);
  });
});

test("does not fall back when phpunit.xml is not a regular file", async () => {
  await withRoot(async (root) => {
    await mkdir(join(root, "phpunit.xml"));
    await writeFile(join(root, "phpunit.xml.dist"), phpunit('<env name="DB_CONNECTION" value="sqlite"/>'));
    expect(await publish(planWith({ root }))).toEqual([]);
  });
});

test("uses the secret remediation when the environment holds a secret reference", async () => {
  await withRoot(async (root) => {
    await writeFile(join(root, "phpunit.xml"), phpunit('<env name="DB_CONNECTION" value="sqlite"/>'));
    const warnings = await publish(
      planWith({
        root,
        services: {
          appserver: service("appserver", "php:8.3", {
            DB_CONNECTION: { _tag: "SecretRef", reference: "DB_CONNECTION" },
          }),
        },
      }),
    );
    expect(warnings).toEqual([
      expectedWarning({
        root,
        file: "phpunit.xml",
        name: "DB_CONNECTION",
        remediation:
          "Remove DB_CONNECTION from services.appserver.environment, or stop declaring it in phpunit.xml; Lando can't write a secret value into .env.",
      }),
    ]);
  });
});

test("uses the secret remediation when the environment holds bound secret text", async () => {
  await withRoot(async (root) => {
    await writeFile(join(root, "phpunit.xml"), phpunit('<env name="DB_CONNECTION" value="sqlite"/>'));
    const warnings = await publish(
      planWith({
        root,
        services: {
          appserver: service("appserver", "php:8.3", {
            DB_CONNECTION: {
              _tag: "BoundText",
              parts: ["mysql://", { reference: "DB_PASSWORD", encoding: "raw" }, "@database/app"],
            },
          }),
        },
      }),
    );
    expect(warnings).toEqual([
      expectedWarning({
        root,
        file: "phpunit.xml",
        name: "DB_CONNECTION",
        remediation:
          "Remove DB_CONNECTION from services.appserver.environment, or stop declaring it in phpunit.xml; Lando can't write a secret value into .env.",
      }),
    ]);
  });
});

test("uses the non-secret remediation for a route binding", async () => {
  await withRoot(async (root) => {
    await writeFile(join(root, "phpunit.xml"), phpunit('<env name="APP_URL" value="http://localhost"/>'));
    const warnings = await publish(
      planWith({
        root,
        services: {
          appserver: service("appserver", "php:8.3", {
            APP_URL: {
              _tag: "RouteText",
              parts: [{ service: "appserver", member: "origin", encoding: "raw" }],
            },
          }),
        },
      }),
    );
    expect(warnings).toEqual([
      expectedWarning({
        root,
        file: "phpunit.xml",
        name: "APP_URL",
        remediation:
          "Remove APP_URL from services.appserver.environment, or stop declaring it in phpunit.xml; Lando can't write that value into .env.",
      }),
    ]);
  });
});

test("ignores a service whose planned type is not PHP", async () => {
  await withRoot(async (root) => {
    await writeFile(join(root, "phpunit.xml"), phpunit('<env name="DB_CONNECTION" value="sqlite"/>'));
    const warnings = await publish(
      planWith({
        root,
        services: { web: service("web", "node:22", { DB_CONNECTION: "mysql" }) },
      }),
    );
    expect(warnings).toEqual([]);
  });
});

test("warns once for the authored service, not for its planner-made companions", async () => {
  // Given a PHP service that shadows phpunit.xml and a schedule companion cloned from it.
  await withRoot(async (root) => {
    await writeFile(join(root, "phpunit.xml"), phpunit('<env name="DB_CONNECTION" value="sqlite"/>'));
    const companion = {
      ...service("appserver-schedule-www-data", "php:8.3", { DB_CONNECTION: "mysql" }),
      provenance: { [CLONED_SERVICE_PROVENANCE_KEY]: { feature: "schedule", from: "appserver" } },
    };
    // When start warnings are published for the plan.
    const warnings = await publish(
      planWith({
        root,
        services: {
          appserver: service("appserver", "php:8.3", { DB_CONNECTION: "mysql" }),
          "appserver-schedule-www-data": companion,
        },
      }),
    );
    // Then only the authored service is named.
    expect(warnings).toEqual([expectedWarning({ root, file: "phpunit.xml", name: "DB_CONNECTION" })]);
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
      phpunit(
        [
          '<env name="APP_ENV" value="testing"/>',
          '<env name="DB_CONNECTION" value="sqlite"/>',
          '<env name="DB_DATABASE" value=":memory:"/>',
        ].join(""),
      ),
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
    await writeFile(join(root, "phpunit.xml"), phpunit('<env name="DB_CONNECTION" value="sqlite"/>'));
    expect(await publish(planWith({ root, kind }))).toEqual([]);
  });
});
