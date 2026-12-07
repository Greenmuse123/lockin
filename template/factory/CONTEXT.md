# Factory router (L1)

Pick the row for the task. Load the files it names and nothing else.

| Task | Go to | Skill |
|---|---|---|
| New feature, bug, or change | `node factory/lockin.mjs new "<title>"`, then 01-grill | lockin |
| Resolve what we're building | `stages/01-grill/CONTEXT.md` | lockin-grill |
| Write the spec / cut slices | `stages/02-spec/`, `stages/03-slice/` | lockin-plan |
| Build a slice | `stages/04-build/CONTEXT.md` | lockin-build |
| Verify, ship, retro | `stages/05-prove/` → `07-retro/` | lockin-prove |
| Look up a term or past decision | `reference/GLOSSARY.md`, `reference/adr/` | none |
| Turn a correction into a check | `node factory/lockin.mjs learn <id> --why "..."` | lockin-prove |

Layers: L0 `AGENTS.md` (rules) · L1 this file (routing) · L2 stage contracts · L3 `reference/` (stable) · L4 `runs/` (per-run artifacts and ledger).
State lives in files. A fresh agent with only `status` and the run folder can take over at any time.
