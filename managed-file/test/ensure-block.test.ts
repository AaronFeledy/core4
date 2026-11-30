import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ManagedFileError } from "@lando/sdk/errors";
import { type ManagedFile, PortablePath } from "@lando/sdk/schema";
import type { LandoEvent, ManagedFileService } from "@lando/sdk/services";
import { Cause, type Context, Effect, Exit, Option } from "effect";
import { planLedgerStateWrite } from "../src/ledger.ts";
import { composeBlock } from "../src/marker.ts";
import type { LedgerEntry, ManagedFileBackend } from "../src/service.ts";
import { makeDiskBackend, makeManagedFileService } from "../src/service.ts";

interface MemoryStore {
  readonly service: Context.Service.Shape<typeof ManagedFileService>;
  readonly files: Map<string, string>;
  readonly writes: () => number;
  readonly events: () => ReadonlyArray<LandoEvent>;
  readonly modes: () => ReadonlyArray<number | undefined>;
  readonly ledger: () => ReadonlyArray<LedgerEntry>;
}

const makeMemoryStore = (
  options: {
    readonly mode?: number;
    readonly beforeWrite?: (abs: string, files: Map<string, string>) => void;
    readonly beforeRead?: (abs: string, files: Map<string, string>) => void;
    readonly invalidUtf8?: ReadonlySet<string>;
    readonly ioReads?: ReadonlySet<string>;
  } = {},
): MemoryStore => {
  const base = "/lando-memfs/app";
  const files = new Map<string, string>();
  const published: Array<LandoEvent> = [];
  const modes: Array<number | undefined> = [];
  let entries: ReadonlyArray<LedgerEntry> = [];
  let writes = 0;
  const contain = (root: string, relPath: string) => {
    const target = join(root, relPath);
    if (!target.startsWith(`${root}/`) && target !== root) throw new Error(`escapes ${root}`);
    return target;
  };
  const read = (abs: string): string | null => {
    options.beforeRead?.(abs, files);
    if (options.invalidUtf8?.has(abs) === true) throw new InvalidUtf8(abs);
    return files.get(abs) ?? null;
  };
  const backend: ManagedFileBackend = {
    resolveBase: (override) => Effect.succeed(override ?? base),
    resolveTarget: (root, relPath) => Effect.succeed(contain(root, relPath)),
    readMaybe: (abs) => Effect.sync(() => read(abs)),
    readRawMaybe: (abs) =>
      Effect.try({
        try: () => {
          if (options.ioReads?.has(abs) === true) throw new SeedIoError(abs);
          return read(abs);
        },
        catch: (cause) =>
          cause instanceof SeedIoError
            ? new ManagedFileError({
                reason: "io",
                operation: "apply",
                path: abs,
                cause,
                remediation: `Open ${abs} and try again.`,
              })
            : new ManagedFileError({
                reason: "decode",
                operation: "apply",
                path: abs,
                cause,
                remediation: `${abs} is not valid UTF-8 text; Lando only edits UTF-8 dotenv files.`,
              }),
      }),
    modeOf: () => Effect.succeed(options.mode),
    writeAtomic: (abs, content, _operation, mode) =>
      Effect.sync(() => {
        writes += 1;
        modes.push(mode);
        options.beforeWrite?.(abs, files);
        files.set(abs, content);
      }),
    removeFile: (abs) => Effect.sync(() => void files.delete(abs)),
    peekLedger: () => Effect.succeed(entries),
    mutateLedger: (_operation, mutate) =>
      mutate(entries).pipe(
        Effect.map((outcome) => {
          const write = planLedgerStateWrite(entries, outcome);
          if (write._tag === "Set") entries = write.value.entries;
          return write.result;
        }),
      ),
  };
  const service = Effect.runSync(
    makeManagedFileService(backend, {
      redactText: (text) => text,
      publish: (event) => Effect.sync(() => void published.push(event)),
    }),
  );
  return {
    service,
    files,
    writes: () => writes,
    events: () => published,
    modes: () => modes,
    ledger: () => entries,
  };
};

class InvalidUtf8 extends Error {}
class SeedIoError extends Error {}

const notice = "Lando rewrites this block from the app's Landofile on every start.";
const body = "DB_HOST=database";
const block = composeBlock("#", "dotenv", `${"#"} ${notice}\n${body}\n`);
const entry = (overrides: Partial<ManagedFile> = {}): ManagedFile => ({
  id: "lando:dotenv:.env",
  owner: "lando:dotenv",
  path: PortablePath.make(".env"),
  mode: "block",
  format: "env",
  marker: "dotenv",
  content: { kind: "structured", data: { DB_HOST: "database" } },
  onConflict: "overwrite",
  ensureBlock: { notice },
  ...overrides,
});

const applyEffect = (store: MemoryStore, file: ManagedFile = entry()) =>
  Effect.scoped(store.service.apply([file]));
const apply = (store: MemoryStore, file: ManagedFile = entry()) =>
  Effect.runPromise(applyEffect(store, file));
const plan = (store: MemoryStore, file: ManagedFile = entry()) =>
  Effect.runPromise(store.service.plan([file]));

const failure = async (effect: Effect.Effect<unknown, ManagedFileError>): Promise<ManagedFileError> => {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isFailure(exit)) {
    const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
    if (error instanceof ManagedFileError) return error;
  }
  throw new Error("expected a ManagedFileError failure");
};

const seedStore = (seed: string | null) => {
  const store = makeMemoryStore();
  if (seed !== null) store.files.set("/lando-memfs/app/.env.example", seed);
  return store;
};

describe("ensured block writes", () => {
  test("creates a missing file from the seed plus the block", async () => {
    const store = seedStore("APP_NAME=Laravel\n");
    const result = await apply(
      store,
      entry({ ensureBlock: { seed: PortablePath.make(".env.example"), notice } }),
    );
    expect(result.entries[0]?.action).toBe("create");
    expect(store.files.get("/lando-memfs/app/.env")).toBe(`APP_NAME=Laravel\n\n${block}\n`);
  });

  test("creates a missing file with only the block when no seed is declared", async () => {
    const store = makeMemoryStore();
    await apply(store);
    expect(store.files.get("/lando-memfs/app/.env")).toBe(`${block}\n`);
  });

  test("appends the block after existing user content without changing it", async () => {
    const store = makeMemoryStore();
    store.files.set("/lando-memfs/app/.env", "APP_KEY=base64:user\n");
    await apply(store);
    expect(store.files.get("/lando-memfs/app/.env")).toBe(`APP_KEY=base64:user\n\n${block}\n`);
  });

  test("appends again when the fences were removed, even for an adopted ledger entry", async () => {
    const store = seedStore(null);
    store.files.set("/lando-memfs/app/.env", "APP_KEY=base64:user\n");
    await apply(store);
    store.files.set("/lando-memfs/app/.env", "APP_KEY=base64:user\n");
    const result = await apply(store);
    expect(result.entries[0]?.action).toBe("update");
    expect(store.files.get("/lando-memfs/app/.env")).toBe(`APP_KEY=base64:user\n\n${block}\n`);
    expect(store.ledger()[0]?.state).toBe("managed");
  });

  test("splices a changed block and copies every outside byte verbatim", async () => {
    const store = makeMemoryStore();
    const stale = composeBlock("#", "dotenv", "# a previous notice\nDB_HOST=old");
    store.files.set("/lando-memfs/app/.env", `USER=1\r\n# before\r\n${stale}\r\n# after\r\n`);
    const result = await apply(store);
    expect(result.entries[0]?.action).toBe("update");
    expect(store.files.get("/lando-memfs/app/.env")).toBe(`USER=1\r\n# before\r\n${block}\n# after\r\n`);
  });

  test("reports a stale ledger baseline as an advisory conflict and still writes", async () => {
    const store = makeMemoryStore();
    store.files.set("/lando-memfs/app/.env", "USER=1\n");
    await apply(store);
    store.files.set(
      "/lando-memfs/app/.env",
      `USER=1\n\n${composeBlock("#", "dotenv", "# edited inside the block")}\n`,
    );
    await apply(store);
    expect(
      store
        .events()
        .filter((event) => event._tag === "managed-file-conflict-detected")
        .map((event) => event.action),
    ).toEqual(["update"]);
  });

  test("does not report a conflict when only the rendered value changed", async () => {
    const store = makeMemoryStore();
    await apply(store);
    store.events().length;
    const before = store.events().length;
    // The Landofile value changed; the user never touched the block.
    await apply(store, entry({ content: { kind: "structured", data: { DB_HOST: "changed" } } }));
    expect(store.files.get("/lando-memfs/app/.env")).toContain("DB_HOST=changed");
    expect(
      store
        .events()
        .slice(before)
        .filter((event) => event._tag === "managed-file-conflict-detected"),
    ).toEqual([]);
  });

  test.each([
    ["a fence-containing seed", "fence"],
    ["an invalid UTF-8 seed", "invalid"],
    ["an unreadable seed", "io"],
  ] as const)("skips a correct block even with %s", async (_label, kind) => {
    const seedPath = "/lando-memfs/app/.env.example";
    const store = makeMemoryStore({
      ...(kind === "invalid" ? { invalidUtf8: new Set([seedPath]) } : {}),
      ...(kind === "io" ? { ioReads: new Set([seedPath]) } : {}),
    });
    store.files.set(seedPath, kind === "fence" ? "# >>> lando:dotenv >>>\n" : "APP_NAME=Laravel\n");
    store.files.set("/lando-memfs/app/.env", `${block}\n`);
    const result = await apply(
      store,
      entry({ ensureBlock: { seed: PortablePath.make(".env.example"), notice } }),
    );
    expect(result.entries[0]?.action).toBe("skip-unchanged");
    expect(store.writes()).toBe(0);
    expect(store.files.get("/lando-memfs/app/.env")).toBe(`${block}\n`);
  });

  test.each([
    ["a fence-containing seed", "# >>> lando:dotenv >>>\n"],
    ["an invalid UTF-8 seed", "APP_NAME=Laravel\n"],
  ] as const)("appends after user content even with %s", async (_label, seedText) => {
    const store = makeMemoryStore({
      ...(_label === "an invalid UTF-8 seed"
        ? { invalidUtf8: new Set(["/lando-memfs/app/.env.example"]) }
        : {}),
    });
    store.files.set("/lando-memfs/app/.env.example", seedText);
    store.files.set("/lando-memfs/app/.env", "USER=1\n");
    const result = await apply(
      store,
      entry({ ensureBlock: { seed: PortablePath.make(".env.example"), notice } }),
    );
    expect(result.entries[0]?.action).toBe("update");
    expect(store.files.get("/lando-memfs/app/.env")).toBe(`USER=1\n\n${block}\n`);
  });

  test("upgrades a matching block-only file when the seed is usable", async () => {
    const store = seedStore("APP_NAME=Laravel\n");
    store.files.set("/lando-memfs/app/.env", `${block}\n`);
    const result = await apply(
      store,
      entry({ ensureBlock: { seed: PortablePath.make(".env.example"), notice } }),
    );
    expect(result.entries[0]?.action).toBe("update");
    expect(result.entries[0]?.seedApplied).toBe(true);
    expect(store.files.get("/lando-memfs/app/.env")).toBe(`APP_NAME=Laravel\n\n${block}\n`);
  });

  test("skips a BOM-prefixed block that already matches", async () => {
    const store = makeMemoryStore();
    const file = `\uFEFF${block}\n`;
    store.files.set("/lando-memfs/app/.env", file);
    const result = await apply(store);
    expect(result.entries[0]?.action).toBe("skip-unchanged");
    expect(store.writes()).toBe(0);
    expect(store.files.get("/lando-memfs/app/.env")).toBe(file);
  });

  test("preserves a leading BOM when it rewrites a changed block", async () => {
    const store = makeMemoryStore();
    store.files.set(
      "/lando-memfs/app/.env",
      `\uFEFF${composeBlock("#", "dotenv", "DB_HOST=old")}\nAFTER=1\n`,
    );
    const result = await apply(store);
    expect(result.entries[0]?.action).toBe("update");
    expect(store.files.get("/lando-memfs/app/.env")).toBe(`\uFEFF${block}\nAFTER=1\n`);
  });

  test.each([
    ["a stale block", `${composeBlock("#", "dotenv", "DB_HOST=old")}\n`],
    ["a matching block", `${block}\n`],
  ])("keeps a leading BOM when upgrading %s with a seed", async (_label, blockBytes) => {
    const store = seedStore("APP_NAME=Laravel\n");
    store.files.set("/lando-memfs/app/.env", `\uFEFF${blockBytes}`);
    const result = await apply(
      store,
      entry({ ensureBlock: { seed: PortablePath.make(".env.example"), notice } }),
    );
    expect(result.entries[0]?.action).toBe("update");
    expect(store.files.get("/lando-memfs/app/.env")).toBe(`\uFEFFAPP_NAME=Laravel\n\n${block}\n`);
  });

  test("reports a hand edit inside the block without writing a backup", async () => {
    const store = makeMemoryStore();
    await apply(store);
    const path = "/lando-memfs/app/.env";
    const edited = (store.files.get(path) ?? "").replace("DB_HOST=database", "DB_HOST=hand-edited");
    store.files.set(path, edited);
    const before = store.events().length;
    const result = await apply(store);
    expect(result.entries[0]?.action).toBe("update");
    expect(store.files.get(path)).toContain("DB_HOST=database");
    expect(store.files.get(path)).not.toContain("hand-edited");
    expect(
      store
        .events()
        .slice(before)
        .filter((event) => event._tag === "managed-file-conflict-detected")
        .map((event) => event.action),
    ).toEqual(["update"]);
    expect([...store.files.keys()].filter((candidate) => candidate.includes(".lando-backup-"))).toEqual([]);
  });

  test("treats a CRLF block holding the desired content as unchanged", async () => {
    const store = makeMemoryStore();
    const crlf = `${block.replace(/\n/gu, "\r\n")}\r\n`;
    store.files.set("/lando-memfs/app/.env", `USER=1\r\n\r\n${crlf}`);
    const result = await apply(store);
    expect(result.entries[0]?.action).toBe("skip-unchanged");
    expect(store.writes()).toBe(0);
    expect(store.files.get("/lando-memfs/app/.env")).toBe(`USER=1\r\n\r\n${crlf}`);
  });

  test("leaves a seedless block-only stub with one blank line alone", async () => {
    const store = makeMemoryStore();
    const stub = `${block}\n\n`;
    store.files.set("/lando-memfs/app/.env", stub);
    const result = await apply(store);
    expect(result.entries[0]?.action).toBe("skip-unchanged");
    expect(store.writes()).toBe(0);
    expect(store.files.get("/lando-memfs/app/.env")).toBe(stub);
  });

  test("splices a changed CRLF block without disturbing the outside bytes", async () => {
    const store = makeMemoryStore();
    const stale = composeBlock("#", "dotenv", "# old\nDB_HOST=old").replace(/\n/gu, "\r\n");
    store.files.set("/lando-memfs/app/.env", `USER=1\r\n${stale}\r\nAFTER=1\r\n`);
    const result = await apply(store);
    expect(result.entries[0]?.action).toBe("update");
    expect(store.files.get("/lando-memfs/app/.env")).toBe(`USER=1\r\n${block}\nAFTER=1\r\n`);
  });

  test("refuses a seed that contains a reserved fence line", async () => {
    const store = seedStore("APP_NAME=Laravel\n# >>> lando:dotenv >>>\n");
    const error = await failure(
      applyEffect(store, entry({ ensureBlock: { seed: PortablePath.make(".env.example"), notice } })),
    );
    expect(error.reason).toBe("conflict");
    expect(error.remediation).toContain(".env.example");
    expect(error.remediation).toContain("contains a Lando block fence");
    expect(store.files.get("/lando-memfs/app/.env")).toBeUndefined();
  });

  test("fails io when a declared seed cannot be read", async () => {
    const store = makeMemoryStore({ ioReads: new Set(["/lando-memfs/app/.env.example"]) });
    store.files.set("/lando-memfs/app/.env.example", "APP_NAME=Laravel\n");
    const error = await failure(
      applyEffect(store, entry({ ensureBlock: { seed: PortablePath.make(".env.example"), notice } })),
    );
    expect(error.reason).toBe("io");
    expect(store.files.get("/lando-memfs/app/.env")).toBeUndefined();
  });

  test("reports seedApplied only when the seed bytes were copied", async () => {
    const withSeed = seedStore("APP_NAME=Laravel\n");
    const created = await apply(
      withSeed,
      entry({ ensureBlock: { seed: PortablePath.make(".env.example"), notice } }),
    );
    expect(created.entries[0]?.seedApplied).toBe(true);

    const withoutSeed = makeMemoryStore();
    const plain = await apply(withoutSeed);
    expect(plain.entries[0]?.seedApplied).toBeUndefined();

    const missingSeed = makeMemoryStore();
    const missing = await apply(
      missingSeed,
      entry({ ensureBlock: { seed: PortablePath.make(".env.example"), notice } }),
    );
    expect(missing.entries[0]?.seedApplied).toBeUndefined();
  });

  test("does not rewrite the ledger entry of a current block", async () => {
    const store = makeMemoryStore();
    await apply(store);
    const before = structuredClone(store.ledger());
    await apply(store);
    expect(store.ledger()).toEqual(before);
  });

  test("skips when the block already matches and bytes exist outside it", async () => {
    const store = makeMemoryStore();
    store.files.set("/lando-memfs/app/.env", `USER=1\n${block}\n`);
    const first = await apply(store);
    expect(first.entries[0]?.action).toBe("skip-unchanged");
    expect(store.writes()).toBe(0);
    expect(store.files.get("/lando-memfs/app/.env")).toBe(`USER=1\n${block}\n`);
  });

  test("rebuilds a block-only file from a seed that now exists", async () => {
    const store = seedStore("APP_KEY=\n");
    store.files.set("/lando-memfs/app/.env", `${composeBlock("#", "dotenv", "DB_HOST=old")}\n`);
    const result = await apply(
      store,
      entry({ ensureBlock: { seed: PortablePath.make(".env.example"), notice } }),
    );
    expect(result.entries[0]?.action).toBe("update");
    expect(store.files.get("/lando-memfs/app/.env")).toBe(`APP_KEY=\n\n${block}\n`);
  });

  test.each([{ notice }, { seed: PortablePath.make(".env.example"), notice }])(
    "skips a block-only file that already matches (%j)",
    async (ensureBlock) => {
      const store = seedStore("");
      store.files.set("/lando-memfs/app/.env", `${block}\n`);
      const result = await apply(store, entry({ ensureBlock }));
      expect(result.entries[0]?.action).toBe("skip-unchanged");
      expect(store.writes()).toBe(0);
    },
  );

  test.each([
    ["an opening fence only", "USER=1\n# >>> lando:dotenv >>>\n"],
    ["fences reversed", "USER=1\n# <<< lando:dotenv <<<\n# >>> lando:dotenv >>>\n"],
    ["two opening fences", "# >>> lando:dotenv >>>\n# >>> lando:dotenv >>>\n# <<< lando:dotenv <<<\n"],
  ])("fails a conflict for %s and writes nothing", async (_label, content) => {
    const store = makeMemoryStore();
    store.files.set("/lando-memfs/app/.env", content);
    expect((await failure(applyEffect(store))).reason).toBe("conflict");
    expect(store.writes()).toBe(0);
    expect(store.files.get("/lando-memfs/app/.env")).toBe(content);
  });

  test("adds exactly two newlines when the existing file has no trailing newline", async () => {
    const store = makeMemoryStore();
    store.files.set("/lando-memfs/app/.env", "USER=1");
    await apply(store);
    expect(store.files.get("/lando-memfs/app/.env")).toBe(`USER=1\n\n${block}\n`);
  });

  test("performs no file write and publishes a skip on a second apply", async () => {
    const store = makeMemoryStore();
    await apply(store);
    const writes = store.writes();
    await apply(store);
    expect(store.writes()).toBe(writes);
    expect(store.events().filter((event) => event._tag === "managed-file-skipped")).toHaveLength(1);
  });

  test("never writes a backup beside the target", async () => {
    const store = makeMemoryStore();
    store.files.set("/lando-memfs/app/.env", `${composeBlock("#", "dotenv", "DB_HOST=old")}\n`);
    await apply(store);
    expect([...store.files.keys()].filter((path) => path.includes(".lando-backup-"))).toEqual([]);
  });

  test("rejects a notice carrying a line break", async () => {
    const store = makeMemoryStore();
    expect((await failure(applyEffect(store, entry({ ensureBlock: { notice: "one\ntwo" } })))).reason).toBe(
      "format",
    );
    expect(store.writes()).toBe(0);
  });

  test("rejects a target that is not valid UTF-8 without mutating it", async () => {
    const store = makeMemoryStore({ invalidUtf8: new Set(["/lando-memfs/app/.env"]) });
    store.files.set("/lando-memfs/app/.env", "USER=1\n");
    expect((await failure(applyEffect(store))).reason).toBe("decode");
    expect(store.files.get("/lando-memfs/app/.env")).toBe("USER=1\n");
  });

  test("re-reads and recomputes once when the file changes before the write", async () => {
    let reads = 0;
    const store = makeMemoryStore({
      beforeRead: (abs, files) => {
        reads += 1;
        if (reads === 2) files.set(abs, "USER=1\nAPP_KEY=base64:generated\n");
      },
    });
    store.files.set("/lando-memfs/app/.env", "USER=1\n");
    await apply(store);
    expect(store.files.get("/lando-memfs/app/.env")).toBe(`USER=1\nAPP_KEY=base64:generated\n\n${block}\n`);
  });

  test("fails a conflict when the file changes again during the retry", async () => {
    let reads = 0;
    const store = makeMemoryStore({
      beforeRead: (abs, files) => {
        reads += 1;
        if (reads > 1) files.set(abs, `USER=${reads}\n`);
      },
    });
    store.files.set("/lando-memfs/app/.env", "USER=0\n");
    const error = await failure(applyEffect(store));
    expect(error.reason).toBe("conflict");
    expect(error.remediation).toContain("changed while Lando was updating it");
    expect(store.files.get("/lando-memfs/app/.env")).toBe("USER=3\n");
  });

  test("passes the existing file mode through to the atomic write", async () => {
    const store = makeMemoryStore({ mode: 0o600 });
    store.files.set("/lando-memfs/app/.env", "USER=1\n");
    await apply(store);
    expect(store.modes().at(-1)).toBe(0o600);
  });

  test.each([
    ["missing target", null],
    ["existing user file", "USER=1\n"],
    ["matching block", "USER=1\n${block}\n"],
  ])("plans the same action it applies for %s", async (_label, content) => {
    const planned = makeMemoryStore();
    if (content !== null) planned.files.set("/lando-memfs/app/.env", content.replace("${block}", block));
    const applied = makeMemoryStore();
    if (content !== null) applied.files.set("/lando-memfs/app/.env", content.replace("${block}", block));
    const plannedAction = (await plan(planned)).entries[0]?.action;
    const appliedAction = (await apply(applied)).entries[0]?.action;
    expect(plannedAction).toBe(appliedAction);
  });
});

describe("ensured block on disk", () => {
  test("keeps an existing 0600 mode and rejects invalid UTF-8 bytes", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-dotenv-"));
    try {
      const privateFileAccess = { enforce: async () => {}, verify: async () => {} };
      const backend = Effect.runSync(
        makeDiskBackend({
          defaultBase: () => root,
          ledgerRoot: () => join(root, "ledger"),
          privateFileAccess,
        }),
      );
      const service = Effect.runSync(
        makeManagedFileService(backend, undefined, { defaultBase: root, ledgerBase: root }),
      );
      const target = join(root, ".env");
      await writeFile(target, "USER=1\n", { mode: 0o600 });
      await Effect.runPromise(Effect.scoped(service.apply([entry()])));
      expect((await stat(target)).mode & 0o777).toBe(0o600);
      expect(await readFile(target, "utf8")).toBe(`USER=1\n\n${block}\n`);

      await mkdir(root, { recursive: true });
      await writeFile(target, Buffer.from([0x55, 0x3d, 0xff, 0x0a]));
      const error = await failure(Effect.scoped(service.apply([entry()])));
      expect(error.reason).toBe("decode");
      // The package is format-generic; the dotenv wording belongs to the engine.
      expect(error.remediation).toBe(`${target} is not valid UTF-8 text; Lando only edits UTF-8 text files.`);
      expect([...(await readFile(target))]).toEqual([0x55, 0x3d, 0xff, 0x0a]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("keeps a UTF-8 byte-order mark on an updated file", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-dotenv-bom-"));
    try {
      const privateFileAccess = { enforce: async () => {}, verify: async () => {} };
      const backend = Effect.runSync(
        makeDiskBackend({
          defaultBase: () => root,
          ledgerRoot: () => join(root, "ledger"),
          privateFileAccess,
        }),
      );
      const service = Effect.runSync(
        makeManagedFileService(backend, undefined, { defaultBase: root, ledgerBase: root }),
      );
      const target = join(root, ".env");
      await writeFile(target, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("USER=1\n")]));
      await Effect.runPromise(Effect.scoped(service.apply([entry()])));
      const bytes = await readFile(target);
      expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
      expect(bytes.toString("utf8")).toBe(`\uFEFFUSER=1\n\n${block}\n`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
