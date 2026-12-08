# Working in this repo: the lockin factory

This repo builds software through a seven-stage factory in `factory/`. Every stage ends in a deterministic gate. You don't decide when work is done. The gate decides, and a human signs off at the two boundaries that matter.

## Iron rules
1. **Find your place first.** Run `node factory/lockin.mjs status`. Work only on the current stage of the current run.
2. **Load only what the stage lists.** Use `node factory/lockin.mjs context`, not the whole repo.
3. **No code before the plan passes.** Questions get answered before anything gets built: the grill (and spec) on a full run, the 03-slice gate on a quick run (`status` says which lane).
4. **Tests first, one slice at a time.** Record RED (`verify --slice <id>` fails) before GREEN.
5. **Prove it on the real artifact.** "It compiles" and "I checked" are not evidence. `prove` is.
6. **Never grade your own work.** The verifier is a different model from the builder (unless `independence` is off, as with a single adapter: then judge the work as a stranger's).
7. **Corrections become checks.** When you're corrected, or catch a repeat mistake, run `node factory/lockin.mjs learn <id> --why "..."` and encode it. Don't add another line here.
8. **Human-owned, hands off:** approvals, `factory/config.json`, `factory/tool/`, run ledgers, hook settings. Never use `--no-verify` or force-push.

## The loop
| Stage | You produce | Gate needs |
|---|---|---|
| 01-grill | `grill.md` | decisions listed, zero open questions, **human approve** |
| 02-spec | `spec.md` | Problem, Goals, Non-goals, checkbox acceptance criteria |
| 03-slice | `slices.json` | vertical slices, each with argv `verify` commands, no cycles |
| 04-build | code + tests | every slice RED then GREEN, and green right now |
| 05-prove | `proof.md`, `verdict.json` | fresh `prove`, SHIP verdict from an independent model (unless `independence` is off, as with a single adapter), **human approve** |
| 06-ship | `ship.md` | commit SHA or PR URL, all checks pass |
| 07-retro | `retro.md` | each correction maps to a passing check (or one justified prose lesson) |

After each stage: `node factory/lockin.mjs gate`. If it fails, fix what it names and run it again. At 05-prove the orchestrator gates after `dispatch verifier` returns; a dispatched verifier stops at its verdict.

## Map
- `factory/CONTEXT.md` routes tasks. `factory/stages/*/CONTEXT.md` are the stage contracts.
- `factory/reference/` holds the stable knowledge: `GLOSSARY.md` and `adr/`. Use the glossary's terms.
- `factory/checks/` holds lessons encoded as code. `factory/runs/` holds each run's artifacts and hash-chained ledger.
