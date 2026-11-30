import { describe, expect, test } from "bun:test";

import { displayWidth, stripAnsi } from "@lando/renderer/console-layout";
import type { RebuildAppResult, StorageResetAppResult } from "@lando/sdk/app";
import { renderRebuildAppResult } from "../../src/cli/commands/rebuild.ts";
import type { RenderContext } from "../../src/cli/renderer-boundary.ts";
import { connections, routeRow } from "./connection-fixtures";

const result: RebuildAppResult = {
  app: "windows-cms-final",
  servicesRebuilt: ["appserver", "database"],
  servicesStarted: [
    {
      name: "appserver",
      state: "running",
      connections: connections(["http://appserver:80"], "app"),
      routes: [
        routeRow({
          hostMatch: "exact",
          host: "windows-cms-final.lndo.site",
          protocol: "https",
          port: 444,
          pathPrefix: "",
          url: "https://windows-cms-final.lndo.site:444",
        }),
        routeRow({
          hostMatch: "exact",
          host: "windows-cms-final.lndo.site",
          protocol: "http",
          port: 8080,
          pathPrefix: "",
          url: "http://windows-cms-final.lndo.site:8080",
        }),
      ],
    },
    {
      name: "database",
      state: "running",
      connections: connections(["tcp://database:3306"], "app"),
      routes: [],
    },
  ],
};

const decorated: RenderContext = { mode: "lando", format: "text", columns: 80, isTTY: true, noColor: false };

const staleStorage: StorageResetAppResult["storage"] = {
  reset: [
    {
      store: "db-data",
      scope: "service",
      role: "data",
      mounts: [{ service: "database", target: "/var/lib/mysql" }],
      previous: "removed",
      fresh: "created",
    },
  ],
  kept: [],
};
const staleResult = { ...result, [["storage", "Reset"].join("")]: staleStorage };

describe("rebuild result rendering", () => {
  test("uses the start-style quiet summary with a Rebuilt heading in a narrow terminal", () => {
    const output = renderRebuildAppResult(result, decorated);
    const visible = stripAnsi(output);
    expect(visible).toContain("\nRebuilt\n  windows-cms-final is ready");
    expect(visible).toContain("Host\n");
    expect(visible).toContain("https://windows-cms-final.lndo.site:444");
    expect(visible).toContain(
      "Services\n  appserver  running\n    App Network : http://appserver:80\n  database  running\n    App Network : tcp://database:3306",
    );
    expect(visible).toContain("Next\n  lando info");
    expect(visible).not.toContain("no endpoints");
    for (const line of output.split("\n")) expect(displayWidth(line)).toBeLessThanOrEqual(80);
  });

  test("preserves plain text for non-TTY output", () => {
    expect(renderRebuildAppResult(result)).toBe(
      "rebuilt: windows-cms-final - appserver (running) Host: https://windows-cms-final.lndo.site:444, http://windows-cms-final.lndo.site:8080 App Network: http://appserver:80; database (running) App Network: tcp://database:3306",
    );
  });

  test("does not render a Storage section even if an untyped caller supplied stale reset data", () => {
    for (const ctx of [undefined, decorated]) {
      expect(renderRebuildAppResult(staleResult, ctx)).toBe(renderRebuildAppResult(result, ctx));
    }
  });
});
