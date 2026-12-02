---
name: lando-spec-compliance
description: >
  Review a Lando change (branch, commit, or working tree) against the
  specification tree: the code against the spec, the spec and roadmap edits
  the change makes or owes, and any guides it touches. Rules each disagreement
  "fix code" or "amend spec" with exact replacement wording. Use when asked to
  check spec compliance or to review a change against the spec before handoff.
  Read-only: do not use it to write or restructure the specification, or as a
  general code review.
---

# Check a change against the spec

The change must comply with the spec. Where deviating makes a better product, the spec is amended instead and the maintainer is told. So every disagreement gets a ruling, not just a flag.

## How to run it

- Read-only: no edits, tests, builds, or codegen. Use read-only git and file reads. Whoever asked for the review applies the findings.
- Independent: run it in a context that did not write the change, a subagent where your tool has them, otherwise a new session.
- The request should name the worktree, the diff range or commit, a short summary of the change, any issue or plan to read, and whether another agent is editing the worktree.

## What the spec is

- The specification tree is the `spec` directory at the worktree root: an index `README.md`, numbered part files, plugin plans, and `ROADMAP.md`. The parts state the intended design, not what is built; `ROADMAP.md` is the canonical record of build status. Code that differs is wrong unless the code is the better product. If the tree is absent, say so and stop.
- Start at the index. Its topic lookup maps public surfaces and policies to their parts and sections. Section-sign numbers are independent of part file numbers, so resolve a section through the index and cite `file:line`, never a section number alone.
- The index conventions bind you: MUST, MUST NOT, SHOULD, and MAY carry RFC 2119 weight, and "deferred" or "not yet implemented" means specified and in scope. Only the non-goal sections put work out of scope. A release stage or roadmap status never excuses a deviation.
- Only files inside the tree may cite it. The `spec-reference` boundary gate rejects literal spec paths and section-sign citations in the files it scans; flag what it cannot see, such as a changed file that sends readers to "the spec" or names a part by title. Never recommend adding a citation: a fix to code, tests, or docs states the rule itself.
- No public Lando v4 release has shipped. Do not ask for shims or dual paths just to preserve an unreleased interface. Published compatibility guarantees and the readers and migrations a persisted artifact needs still apply.

## Method

1. Pin the target. Work in the worktree the request names and use its range or commit. Without one, diff against `git merge-base HEAD origin/main` and add untracked files from `git status --short`. If another agent is editing the worktree, review a commit. When you review a commit, read code and spec at that revision with `git show <sha>:<path> | nl -ba`, not from the working tree. Record the revision you reviewed.
2. Read the diff itself. The request and the commit messages state intent, not behavior. List every surface the change touches: commands and flags, schemas and result fields, tagged errors and their remediation, events, persisted state and its versions, provider capabilities, lifecycle ordering, defaults, and claims made in guides.
3. Search the whole specification tree for each surface by identifier (error tag, schema name, flag, command id, config key), or for a private helper by the config keys and concepts it serves, then read the governing sections in full. The edited parts and the parts the request names are only a starting point. Most real findings are stale statements in parts nobody edited: catalog tables, error families, persistence tables, cross-references, and the topic lookup.
4. Check three things.
   - Code against spec: every requirement governing a touched surface, with evidence on both sides.
   - Spec upkeep: the change's own spec edits are accurate to the code, consistent with untouched parts, written in the tree's terse normative style, stated in one home with cross-references elsewhere, and cover every public contract and invariant the change adds or alters, without restating mechanics that belong in code. Any design the change needed that the spec lacked is authored in the owning part, and every spec edit keeps the index current. A public surface the change adds, alters, or removes gets every step of the index's surface change checklist, such as its canonical registry entry and topic lookup row. A change that moves a capability tracked in `ROADMAP.md`, judged by that file's status definitions, updates its row.
   - Guides and recipe or template READMEs in the diff, plus the home guide (`scripts/guides/home-guides.ts`) of each feature whose behavior changed: each claim matches code and spec, the home guide has a scenario for the changed behavior, and nothing works around Lando behavior. Load `lando-write-docs` (`.agents/skills/lando-write-docs/SKILL.md`) for its editorial contract when you review any of them.
5. Rule on each disagreement.
   - `fix code`: the spec states the better design. Name the concrete change.
   - `amend spec`: the code is the better product for users, developers, and agents (reliability, speed, structured output, actionable remediation), judged against the mission and tenets in the first part, or the change left spec or roadmap text stale. Give the exact replacement text and where it goes.
   - `spec silent`: nothing governs the behavior. Propose wording only if a contract is needed.
6. Separate what the change introduced from drift that predates it. Older drift is a note or a follow-up issue, not a blocker.

Anchor every claim to a file you opened. Silence in the spec is not a prohibition. Leave out style preferences and anything a lint or type gate already enforces. If the request lists questions or flagged decisions, answer each in its order.

## Report

Verdict first. Stay under 60 lines unless the request sets a length.

- **Verdict**: complies, complies after the listed fixes, or hold, in one or two sentences.
- **Findings**, ordered blocking, should-fix, note. Each carries its ruling, the spec `file:line`, the code `file:line`, and the change. For `amend spec`, quote the replacement text.
- **Spec amendments to relay**: one line per deliberate deviation the maintainer must hear about, with why the product is better. Omit when there are none.
- **Checked and consistent**: one line naming the surfaces you verified, so the caller does not re-check them.
- **Not verified**: what a static read could not establish.

## Re-review

When asked to re-review after fixes, check each earlier finding against the current diff and mark it resolved or remaining. Look for regressions the fixes introduced. Raise nothing new unless it blocks. Then sign off explicitly, or withhold with the exact code path or counterexample that violates the spec.
