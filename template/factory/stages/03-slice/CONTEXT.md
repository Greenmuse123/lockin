---
stage: 03-slice
role: planner
inputs:
  - {run}/02-spec/spec.md
---
# 03-slice: tracer bullets

**Purpose.** Cut the spec into thin **vertical** slices. Each slice runs end to end through every layer it touches, and each ends in a state a command can verify. A horizontal slice ("all the models first") gives you nothing to prove until the end.

## Rules
- The first slice is the thinnest path that proves the architecture works.
- `verify` is a list of **argv arrays**, run with no shell (on Windows, a `.cmd`/`.bat` command other than an npm shim can only run through `cmd.exe`, with restricted arguments: see lockin's SECURITY.md): `["node","--test","test/reset.test.mjs"]`, `["npx","vitest","run","reset"]`. The slice must record a failing (RED) run before its first passing one, and every command must pass on GREEN.
- `blocked_by` names slices that must land first. No cycles. Slices with no blocker between them can be built in parallel.
- `files` lists what the slice may touch, so parallel slices never overlap.

## Output: `slices.json`
```json
{ "slices": [
  { "id": "reset-request", "title": "Request a reset link",
    "blocked_by": [], "files": ["src/reset.js", "test/reset.test.mjs"],
    "acceptance": ["unknown email still returns 202"],
    "verify": [["node", "--test", "test/reset.test.mjs"]] }
] }
```

## Gate
Valid JSON, kebab-case unique ids, known `blocked_by` with no cycles, and at least one acceptance item and one verify command per slice. The gate prints every command and **locks** `slices.json`. If it changes afterward, `verify` and `prove` refuse to run.
