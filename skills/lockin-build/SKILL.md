---
name: lockin-build
description: Build one slice at a time with recorded red-green-refactor, keeping code small, deep, and inside the slice's files. Use at stage 04-build, or whenever implementing a planned slice or ticket test-first.
---

# lockin-build: RED, GREEN, refactor, and the factory records it

For each slice, in `blocked_by` order (`node factory/lockin.mjs status` lists them):

1. `node factory/lockin.mjs context --slice <id>`. Load that, plus the files the slice names.
2. **Name the data shape first.** Types, structures, and what flows across each boundary.
3. **Write the test** that expresses the acceptance criterion, through the public interface. Test behavior, not internals; a refactor should never break it.
4. `node factory/lockin.mjs verify --slice <id>` must be **RED**. If it passes already, the test is wrong: fix it, then, because that GREEN is already recorded, run `node factory/lockin.mjs rewind 03-slice`, pass that gate again, and record fresh RED then GREEN for every slice.
5. **Make it pass** with the smallest change. No speculative options, layers, or "while I'm here" edits.
6. `verify --slice <id>` again: **GREEN**.
7. **Refactor** while green. Delete before you add. Collapse one-caller wrappers. Prefer a deep module (a small interface hiding real work) over many shallow ones.

## Hard lines
- No comment that justifies a shortcut. Fix it, or note it for the retro.
- Don't edit `slices.json`, run ledgers, `factory/config.json`, or `factory/tool/`.
- A failing hook gets fixed, not bypassed. Never use `--no-verify`.
- Copying a pattern from the codebase? Check that it isn't an anti-pattern first. Agents amplify whatever is already there.
- Parallel work: slices with no blocker between them and disjoint `files` can go to separate agents (`node factory/lockin.mjs dispatch builder --slice <id>`).

When every slice is RED→GREEN: `node factory/lockin.mjs gate`. It re-runs every verify command itself.
