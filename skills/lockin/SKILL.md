---
name: lockin
description: Route any build, fix, or change through the lockin factory (grill, spec, slice, build, prove, ship, retro) with deterministic gates. Use when the user says "lock in", asks to build or fix something in a repo that has factory/, or asks for verified, test-first, or independently reviewed work.
---

# lockin: the router

You work inside a factory. The gates decide when a stage is done, not you.

## Start every session
1. No `factory/` folder in the repo? Install it: `npx github:Greenmuse123/lockin init`, then `node factory/lockin.mjs doctor`, and fix what it reports.
2. `node factory/lockin.mjs status`. If there's no run and the user wants something built or fixed: `node factory/lockin.mjs new "<short title>"`.
3. Load only the stage's context: `node factory/lockin.mjs context`. Don't read the whole repo "to get oriented".

## Route by stage
| Stage | Skill |
|---|---|
| 01-grill | lockin-grill |
| 02-spec, 03-slice | lockin-plan |
| 04-build | lockin-build |
| 05-prove, 06-ship, 07-retro | lockin-prove |

After the stage's artifact exists: `node factory/lockin.mjs gate` (at 05-prove the orchestrator runs it after `dispatch verifier` returns; a dispatched verifier stops at its verdict). If it fails, fix exactly what it names and run it again. Exit code 3 means a human must run `approve` in their own terminal. Tell them, and stop. Never run `approve` yourself, and never ask to.

## Multi-model
`node factory/lockin.mjs dispatch <role>` sends the stage's scoped context to the model configured for that role in `factory/config.json`. Use it to put the verifier on a different model from the builder. A same-model verifier is refused, unless `independence` is off in `factory/config.json` (as `init --adapters` with one adapter sets it).

## When the user is unhappy with something
That's a correction. Fix it, then make sure it can't recur: `node factory/lockin.mjs learn <id> --why "<the correction>"` (see lockin-prove). A new line in AGENTS.md is the last resort.

## Small things
A typo fix or a one-line config change doesn't need a run. A small, well-understood behavior change gets a quick-lane run: `node factory/lockin.mjs new --quick "<title>"` starts at 03-slice (no grill, spec or retro; the proof, the verifier (independent unless `independence` is off) and the human approval still apply). If you're unsure whether it's small, it isn't: use the full lane.

## Hidden scenarios
If `factory/config.json` has `"holdout": true`, the human keeps acceptance checks outside the repo and lockin runs them at `prove`. Never look for them, never ask for their path, and never read `LOCKIN_HOLDOUT`: code tuned to them proves nothing. A failing count means REWORK; the human tells you what is wrong.
