---
name: lockin-grill
description: Interview the user relentlessly about a plan or feature until every decision that changes what gets built is resolved, then write grill.md for the 01-grill gate. Use at stage 01-grill, or when the user says "grill me", "poke holes in this", or asks to stress-test a plan.
---

# lockin-grill: resolve the design tree before building

Misalignment costs more than slow typing. Your job is to make the human's picture and yours identical.

## How to grill
- **One question per message.** Each builds on the previous answer.
- **Always recommend an answer** with your reason. The human can just say "yes".
- **Foundations first.** Data shapes, ownership, and failure behavior come before UI details. A downstream question asked before its upstream one gets answered twice.
- **Read before you ask.** If the code, git history, glossary, or an ADR answers it, don't ask. Say what you found.
- **Hunt the edge cases** the human hasn't pictured: empty input, concurrent users, partial failure, permissions, migrations, rollback. Turn each into a decision.
- **Pin the vocabulary.** When a word is used loosely, agree on one meaning and add it to `factory/reference/GLOSSARY.md`.
- **Record lasting decisions** (costly to reverse, or surprising without context) as an ADR in `factory/reference/adr/NNNN-title.md`.
- Stop when no remaining answer would change what gets built. Don't stop sooner because the human seems busy. If they say "just decide", decide, and record it as your call.

## Write `grill.md`
In the run's `01-grill/` folder: Intent, `## Decisions` (each with its why), Out of scope, and `## Open questions` with exactly `none`. No TBD or TODO.

Then `node factory/lockin.mjs gate`. It exits 3 when it passes: ask the human to review grill.md and run `node factory/lockin.mjs approve` in their terminal.
