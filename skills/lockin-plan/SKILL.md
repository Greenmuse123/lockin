---
name: lockin-plan
description: Turn a resolved grill into spec.md (testable acceptance criteria) and slices.json (thin vertical tracer-bullet slices, each with argv verify commands). Use at stages 02-spec and 03-slice, or when asked to write a PRD/spec or break work into tickets.
---

# lockin-plan: destination, then tracer bullets

## spec.md (02-spec)
- Sections: `## Problem`, `## Goals`, `## Non-goals`, `## Acceptance criteria`.
- Each criterion is an observable behavior as a checkbox: `- [ ] an expired link shows "link expired" and offers a new one`. If you can't imagine a command or a click that checks it, rewrite it.
- Every grill decision lands somewhere. Use glossary terms exactly.
- Gate, then go on.

## slices.json (03-slice)
- **Vertical, not horizontal.** Each slice cuts through every layer needed for one visible behavior. The first slice is the thinnest end-to-end path, and proves the architecture before anything else gets built on it.
- **Small.** About one focused session each. If a slice needs "and", it's two slices.
- **verify** is a list of argv arrays, run with no shell (on Windows, a `.cmd`/`.bat` command other than an npm shim can only run through `cmd.exe`, with restricted arguments: see lockin's SECURITY.md): `[["node","--test","test/reset.test.mjs"]]`, `[["npx","vitest","run","reset"]]`, `[["npx","playwright","test","reset.spec.ts"]]`. The slice must record a failing (RED) run before its first passing one, and every command must pass once the slice is built (RED stops at the first failing command, so it is evidence for the slice, not for each command). Prefer the narrowest command that proves the slice. Verify commands must leave the tree as they found it (no builds, no generated files outside `fingerprintExclude`): `prove` fails a tree its own verification changed.
- **blocked_by** only where a real dependency exists. Independent slices can be built in parallel by separate agents; give them disjoint **files**.
- Gate. It prints every command and locks the file. The human should skim the commands: they run with the user's privileges.

Shape: `{ "slices": [ { "id", "title", "blocked_by": [], "files": [], "acceptance": [], "verify": [[...]] } ] }`
