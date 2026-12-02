import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyHostTree } from "../src/host-tree-copy.ts";

export const withTree = async (
  body: (source: string, destination: string, root: string) => Promise<void>,
) => {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "lando-tree-copy-")));
  try {
    const source = join(root, "source");
    await fs.mkdir(source);
    await body(source, join(root, "destination"), root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
};

type CopySpec = Omit<Parameters<typeof copyHostTree>[0], "overwrite"> & { readonly overwrite?: boolean };
export const copy = (spec: CopySpec) => copyHostTree({ overwrite: false, ...spec });
