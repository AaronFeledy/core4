import { describe, expect, test } from "bun:test";
import { PortablePath, type ServicePlan } from "@lando/sdk/schema";
import { containerHostConfigFragment } from "../src/plan.ts";
import { renderCompose } from "../src/podman/compose.ts";
import { ctx, service, withService } from "./fixtures/environment-values.ts";

const bindCases = [
  { label: "colon in source", source: "/host/my:site", target: "/app" },
  { label: "colon in target", source: "/host/site", target: "/app:v1" },
  { label: "colons in both", source: "/host/my:site", target: "/app:v1" },
  { label: "newline in source", source: "/host/my\nsite", target: "/app" },
  { label: "newline in target", source: "/host/site", target: "/app\r\nv1" },
  { label: "colon after drive prefix", source: "C:\\dev\\my:site", target: "/app" },
  {
    label: "Windows drive source",
    source: "C:\\dev\\site",
    target: "/app",
    short: "C:\\dev\\site:/app:ro",
  },
  { label: "ordinary path", source: "/host/site", target: "/app", short: "/host/site:/app:ro" },
  { label: "comma in source", source: "/host/my,site", target: "/app", short: "/host/my,site:/app:ro" },
];

const bindService = ({ source, target }: (typeof bindCases)[number]): ServicePlan => ({
  ...service,
  mounts: [
    { type: "bind", source, target: PortablePath.make(target), readOnly: true, realization: "passthrough" },
  ],
});

describe("bind path encoding (#2959)", () => {
  test.each(bindCases)("container create preserves $label", (entry) => {
    const mounted = bindService(entry);

    const { Binds, Mounts } = containerHostConfigFragment(withService(mounted), mounted);

    expect({ Binds, Mounts }).toEqual(
      entry.short === undefined
        ? {
            Binds: undefined,
            Mounts: [{ Type: "bind", Source: entry.source, Target: entry.target, ReadOnly: true }],
          }
        : { Binds: [entry.short], Mounts: undefined },
    );
  });

  test.each(bindCases)("Compose preserves $label", (entry) => {
    const plan = withService(bindService(entry));

    const document: unknown = Bun.YAML.parse(renderCompose(plan, ctx));

    expect(document).toHaveProperty("services.web.volumes", [
      entry.short ?? { type: "bind", source: entry.source, target: entry.target, read_only: true },
    ]);
  });
});
