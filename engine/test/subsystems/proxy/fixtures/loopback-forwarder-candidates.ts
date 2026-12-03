import { join } from "node:path";

const commandTimeout = 4_000;
export type Forward = { readonly port: 80 | 443; readonly backendPort: number };
export type Candidate = {
  readonly start: (forward: Forward) => Promise<void>;
  readonly stop: (forward: Forward) => Promise<void>;
};

class NativeCommandFailure extends Error {
  override readonly name = "NativeCommandFailure";

  constructor(readonly result: Awaited<ReturnType<typeof run>>) {
    super(`${result.argv.join(" ")} exited ${result.code}: ${result.output}`);
  }
}

async function run(argv: readonly string[]) {
  const child = Bun.spawn([...argv], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: commandTimeout,
    killSignal: "SIGKILL",
  });
  const [code, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
  return { argv, code, output: `${stdout}\n${stderr}`.trim() };
}

export async function logLaunchdHost(): Promise<void> {
  const macOS = await run(["/usr/bin/sw_vers", "-productVersion"]);
  const nc = await Bun.file("/usr/bin/nc").exists();
  const version = nc ? await run(["/usr/bin/nc", "--version"]) : undefined;
  console.info("L host diagnostics", {
    macOS: macOS.output,
    arch: process.arch,
    ncPresent: nc,
    ncVersion: version?.code === 0 ? version.output : "unreported by nc --version",
    ncVersionOutput: version?.code === 0 ? undefined : version?.output,
  });
}

export function launchdCandidate(directory: string, uid: number): Candidate {
  const domain = `gui/${uid}`;
  const prefix = `dev.lando.test.forwarder.${crypto.randomUUID()}`;
  const loaded = new Set<Forward["port"]>();
  const attempted = new Set<Forward["port"]>();

  return {
    async start({ port, backendPort }) {
      const label = `${prefix}.${port}`;
      const plist = join(directory, `${label}.plist`);
      await Bun.write(
        plist,
        `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key>
  <array><string>/usr/bin/nc</string><string>127.0.0.1</string><string>${backendPort}</string></array>
  <key>inetdCompatibility</key><dict><key>Wait</key><false/></dict>
  <key>Sockets</key>
  <dict><key>Listener</key><dict>
    <key>SockNodeName</key><string>127.0.0.1</string>
    <key>SockServiceName</key><string>${port}</string>
    <key>SockType</key><string>stream</string>
    <key>SockFamily</key><string>IPv4</string>
  </dict></dict>
</dict>
</plist>
`,
      );
      attempted.add(port);
      const bootstrap = await run(["/bin/launchctl", "bootstrap", domain, plist]);
      if (bootstrap.code !== 0) throw new NativeCommandFailure(bootstrap);
      loaded.add(port);
      const print = await run(["/bin/launchctl", "print", `${domain}/${label}`]);
      if (print.code !== 0) throw new NativeCommandFailure(print);
    },
    async stop({ port }) {
      if (!attempted.has(port)) return;
      const target = `${domain}/${prefix}.${port}`;
      const bootout = await run(["/bin/launchctl", "bootout", target]);
      if (bootout.code !== 0) {
        // A failed bootstrap can leave no job to remove.
        const print = await run(["/bin/launchctl", "print", target]);
        if (loaded.has(port) || print.code === 0) throw new NativeCommandFailure(bootout);
      }
      attempted.delete(port);
      loaded.delete(port);
    },
  };
}

export function wildcardCandidate(): Candidate {
  const workers = new Map<Forward["port"], Bun.Subprocess>();
  return {
    async start({ port, backendPort }) {
      const ready = Promise.withResolvers<unknown>();
      const child = Bun.spawn(
        [
          process.execPath,
          join(import.meta.dir, "loopback-wildcard-worker.ts"),
          String(port),
          String(backendPort),
        ],
        { stdout: "inherit", stderr: "inherit", ipc: (message: unknown) => ready.resolve(message) },
      );
      workers.set(port, child);
      const timer = setTimeout(() => ready.resolve("worker timed out before listening"), commandTimeout);
      try {
        const result = await Promise.race([
          ready.promise,
          child.exited.then((code) => `worker exited ${code} before listening`),
        ]);
        if (result !== "listening") throw new TypeError(String(result));
      } finally {
        clearTimeout(timer);
      }
    },
    async stop({ port }) {
      const child = workers.get(port);
      if (child === undefined) return;
      child.kill("SIGKILL");
      await child.exited;
      workers.delete(port);
    },
  };
}

export async function waitForNcChildren(forwards: readonly Forward[]): Promise<void> {
  const deadline = performance.now() + 5_000;
  while (true) {
    const children = await Promise.all(
      forwards.map(async ({ backendPort }) => {
        const result = await run([
          "/usr/bin/pgrep",
          "-f",
          `nc 127[.]0[.]0[.]1 ${backendPort}([[:space:]]|$)`,
        ]);
        if (result.code > 1) throw new NativeCommandFailure(result);
        return result.output;
      }),
    );
    if (children.every((pids) => pids === "")) return;
    if (performance.now() >= deadline) {
      throw new TypeError(`nc children still present (PIDs: ${children.filter(Boolean).join(", ")})`);
    }
    await Bun.sleep(50);
  }
}
