export const makeExclusionMatcher = (patterns: readonly string[]) => {
  const rules = patterns.map((pattern) => {
    const normalized = pattern.replace(/^\.?\//u, "");
    const directoryOnly = normalized.endsWith("/");
    const key = directoryOnly ? normalized.slice(0, -1) : normalized;
    const anchored = normalized !== pattern || key.includes("/");
    const glob = anchored || /[*?[{]/u.test(key) ? new Bun.Glob(key) : undefined;
    return { pattern, key, glob, anchored, directoryOnly };
  });
  return (path: string, directory: boolean): string | undefined => {
    const parts = path.split("/");
    let ancestor = "";
    for (const [index, name] of parts.entries()) {
      ancestor = ancestor === "" ? name : `${ancestor}/${name}`;
      const isDirectory = directory || index < parts.length - 1;
      for (const { pattern, key, glob, anchored, directoryOnly } of rules) {
        // A Git worktree stores .git as a pointer file.
        if (directoryOnly && key === ".git" && name === ".git") return pattern;
        if (directoryOnly && !isDirectory) continue;
        if (glob?.match(anchored ? ancestor : name) ?? name === key) return pattern;
      }
    }
    return undefined;
  };
};
