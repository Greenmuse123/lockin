---
stage: 04-build
role: builder
inputs:
  - {run}/02-spec/spec.md
  - factory/reference/GLOSSARY.md
---
# 04-build: red, green, refactor, one slice at a time

`node factory/lockin.mjs context --slice <id>` adds the slice itself.

## Loop (per slice, in blocked_by order)
1. Write the test that expresses the slice's acceptance. Test behavior, not implementation.
2. `node factory/lockin.mjs verify --slice <id>`: it must be **RED**. If it's already green, the test proves nothing. Fix the test, and since that GREEN is already recorded (gate 04 wants a RED before the first GREEN), run `node factory/lockin.mjs rewind 03-slice`, pass that gate again, and record fresh RED then GREEN for every slice.
3. Make the smallest change that turns it green. Touch only the slice's `files`.
4. `verify --slice <id>` again: **GREEN**.
5. Refactor while it stays green. Prefer deleting code to adding layers. Prefer deep modules (a simple interface over real behavior) to shallow wrappers.

## Don'ts
- Don't widen scope. New ideas go in a note for the retro.
- Don't comment to justify a shortcut. Remove the shortcut, or record it as a correction.
- Don't edit `slices.json` (it's locked).

## Gate
Every slice has a RED verify recorded before its first GREEN, and every slice's verify passes when the gate re-runs it.
