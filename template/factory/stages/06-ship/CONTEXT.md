---
stage: 06-ship
role: builder
inputs:
  - {run}/05-prove/proof.md
---
# 06-ship: land it

1. Commit (normal hooks; never `--no-verify`), or open the PR. Put the proof summary in the PR body.
2. Write `ship.md`: the commit SHA or PR URL, plus one line on what shipped.

## Gate
`ship.md` names a SHA or URL. Every factory check passes (`node factory/lockin.mjs check`).
