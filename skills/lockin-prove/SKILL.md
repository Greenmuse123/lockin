---
name: lockin-prove
description: Independently verify a build against the real artifact, write proof.md and verdict.json, ship with evidence, and turn every correction into a self-tested check. Use at stages 05-prove, 06-ship, 07-retro, when asked to review or verify work, or when the user corrects the agent.
---

# lockin-prove: trust comes from evidence, and lessons become structure

## 05-prove (you are the verifier, not the builder)
The orchestrator runs `node factory/lockin.mjs prove` (it re-runs every slice and fingerprints the tree), then `node factory/lockin.mjs dispatch verifier` on a different model from the builder (with `independence` off, a single adapter, it may be the same model: judge the work as a stranger's).
1. As the verifier, use the proof hash in your prompt. Do **not** run `prove` yourself: a newer proof makes your verdict count for nothing.
2. For every acceptance criterion, check the **real thing**: run the CLI, hit the endpoint, open the page, read the actual output. A passing test is necessary, not sufficient.
3. Hunt for what nobody tested: error paths, empty and huge inputs, criteria with no slice.
4. If anything is wrong, the verdict is REWORK with specifics. Don't patch it yourself; any edit makes the proof stale.
5. End your output with one line: `LOCKIN_VERDICT {"verdict":"SHIP","proof":"<hash>"}` (or REWORK). lockin records it from the dispatch transcript, and the gate refuses a `verdict.json` that disagrees (unless `requireDispatchedVerifier` is `false` in `factory/config.json`, for a verifier outside lockin: then nothing compares them).
6. Write `proof.md` (criterion → how checked → what you saw) and `verdict.json`: `{"verdict":"SHIP|REWORK","proof":"<hash>","builder_model":"...","verifier_model":"...","notes":"..."}`.
7. Stop there: emit the verdict line and write the two files. Do not run the gate: lockin records your dispatch only after you return, and the orchestrator gates then.

The orchestrator, after `dispatch verifier` returns, runs `node factory/lockin.mjs gate`. Exit 1 means the gate failed (a REWORK verdict, a stale proof, a missing dispatch): act on the reported failures, do not ask for approval. Exit 3 means it is waiting for approval: the human reviews `proof.md` and `verdict.json` and runs `node factory/lockin.mjs approve`, then the orchestrator runs `gate` again, which advances the run to 06-ship.

## 06-ship
Commit everything that was proven (git-ignored build output the proof covered included, or exclude it with `fingerprintExclude` before proving). **Never commit credentials:** `.env`, `.env.local`, key files and secret folders belong in `fingerprintExclude` (in `factory/config.json`, owned by the human) before `prove`; if one shows up as "proven but not in the commit", stop. The human adds it to `fingerprintExclude`, then, in order:
1. `node factory/lockin.mjs rewind 05-prove --why "exclude credentials"`, then `prove` and `dispatch verifier`.
2. Update `proof.md` and `verdict.json` for the new proof hash, `approve 05-prove` (the human), and `gate`: this passes 05.
3. Commit the proven tree together with the changed `factory/config.json`, credentials left out.
4. Put the new commit SHA in `ship.md` and `gate` again: this checks 06.

Otherwise write `ship.md` with the commit SHA; the gate checks that commit holds exactly the proven tree. A PR URL alone passes but is recorded as unverified. Gate.

## 07-retro: make the factory stricter
List every correction from the run: pushback, REWORK, failed gates, your own repeated slips. For each one:
- **Checkable?** `node factory/lockin.mjs learn <id> --why "<correction>"`. Implement `run(root)`, an `examples.fail` it catches, and an `examples.pass` it accepts. Delete the stub marker. `node factory/lockin.mjs check --self-test` must pass.
- **Needs judgment?** `prose: <why it can't be a check>`. This is capped per run, on purpose.

`retro.md` → `## Corrections` → one item per line ending in `check: <id>` or `prose: <why>`, or `none`. Gate. The run is done.
