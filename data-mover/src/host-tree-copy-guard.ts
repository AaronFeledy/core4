import type { DataTransferError } from "@lando/sdk/errors";
import type { DataTransferSpec } from "@lando/sdk/schema";
import { Context, type Effect } from "effect";

export type HostTreeCopyEntry = {
  /** Path under the source root, with POSIX separators. */
  readonly relativePath: string;
  /** Canonical path for a link to an existing target inside the source root. */
  readonly physicalRelativePath: string | undefined;
  readonly kind: "directory" | "file" | "directory-link" | "link" | "special";
};

/** Applies only to the exact transfer that owns the source admission. */
export const HostTreeCopyGuard = Context.Reference<
  | {
      readonly transfer: DataTransferSpec;
      readonly verify: Effect.Effect<void, DataTransferError>;
      /** Return true only when the relative name alone is enough to skip an entry. */
      readonly excludeByName?: (relativePath: string) => boolean;
      readonly filter?: (entry: HostTreeCopyEntry) => boolean;
    }
  | undefined
>("@lando/data-mover/HostTreeCopyGuard", { defaultValue: () => undefined });
