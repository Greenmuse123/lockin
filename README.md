# lockin

**A software factory for coding agents that checks its own work.** Grill the plan until nothing is ambiguous. Build in thin slices, tests first, with the RED and GREEN recorded. Have a *different* model verify the real result. Then turn every correction into a check, so the same mistake can't ship twice.

Works with Claude Code, Codex, Gemini CLI, or anything that reads `AGENTS.md`. Zero dependencies. Node 20+. MIT.

```
 01-grill ──▶ 02-spec ──▶ 03-slice ──▶ 04-build ──▶ 05-prove ──▶ 06-ship ──▶ 07-retro
  human ✔                              RED→GREEN    other model                 lessons
  approves                             recorded     + human ✔                   become checks
```

Every arrow is a **gate**: a deterministic script that reads the stage's artifact and its hash-chained ledger, and refuses to advance until the work meets the contract. The agent doesn't decide it's done. The gate does.

---

## Why this exists

Coding agents are fast and confidently wrong. Three people have worked out three different parts of the fix:

| Doctrine | Core idea | What lockin takes from it |
|---|---|---|
| **Interpretable Context Methodology**, Jake Van Clief & David McDermott ([paper](https://arxiv.org/abs/2603.16021), [code](https://github.com/RinDig/Interpretable-Context-Methodology)) | Folder structure is the orchestration. Numbered stages, layered context (L0 to L4), one contract per stage, humans at the boundaries. | The skeleton: `factory/stages/NN-*/CONTEXT.md` contracts, scoped context per stage, state kept in files. |
| **Matt Pocock's skills** ([mattpocock/skills](https://github.com/mattpocock/skills)) | Alignment before code: grill the human, keep a shared glossary and ADRs, cut work into tracer-bullet vertical slices, red-green-refactor, deep modules. | The front half: `grill`, `spec`, `slice`, `build`. |
| **pstack**, Lauren Tan / poteto ([cursor/plugins/pstack](https://github.com/cursor/plugins/tree/main/pstack)) | Trust comes from the environment, not from prompts. Prove it on the real artifact. Encode every lesson in structure (lints, checks), not more instructions. Different models for different roles. | The back half: `prove` with an independent verifier, `learn` and the retro gate, guard hooks, prose budgets. |

lockin is not affiliated with or endorsed by any of them. See [DOCTRINE.md](DOCTRINE.md) for how each principle is enforced, and [CREDITS.md](CREDITS.md).

---

## Quickstart (about 10 minutes)

```bash
cd your-repo
npx github:Greenmuse123/lockin init                      # installs AGENTS.md + factory/ (never overwrites your files)
node factory/lockin.mjs doctor                    # checks node, config, models on PATH, hooks
node factory/lockin.mjs hooks install             # git pre-commit (check --staged) + Claude Code guard hooks
node factory/lockin.mjs doctor --smoke            # optional: pings each configured model for real
```

Then tell your agent what you want. With the skills installed, saying "lock in and add password reset" is enough. Without them, the agent reads `AGENTS.md` and runs:

```bash
node factory/lockin.mjs new "password reset"      # run 001 starts at 01-grill
node factory/lockin.mjs status                    # where am I, what's next
node factory/lockin.mjs context                   # only the files this stage needs
node factory/lockin.mjs gate                      # check the stage; advance if it passes
```

You step in twice, in your own terminal:

```bash
node factory/lockin.mjs approve                   # after the grill, and after the independent verifier says SHIP
```

[`examples/hello-run/TRANSCRIPT.md`](examples/hello-run/TRANSCRIPT.md) is a complete run through all seven gates, with the real command output.

### Install options

| How | Command | You get |
|---|---|---|
| Into a repo (any harness) | `npx github:Greenmuse123/lockin init` | `AGENTS.md`, `factory/` with the vendored CLI, `CLAUDE.md` import |
| Claude Code plugin | `/plugin marketplace add Greenmuse123/lockin` then `/plugin install lockin@lockin` | the 5 skills, the guard hook, and the session brief, in every project |
| Skills only (Codex, Cursor, Gemini, others) | `npx skills add Greenmuse123/lockin` | the 5 skills in `skills/*/SKILL.md` |
| Offline | `git clone https://github.com/Greenmuse123/lockin && node lockin/bin/lockin.mjs init --dir your-repo` | same as the first |

Add `--gemini` to `init` to write a `GEMINI.md` import, and `--ci` to add `.github/workflows/lockin.yml`, which runs every check on each push and pull request. Upgrade the vendored CLI later with `npx github:Greenmuse123/lockin init --upgrade` (the vendored copy can run everything except `init`).

---

## The seven gates

| Stage | Artifact | The gate refuses to pass until |
|---|---|---|
| **01-grill** | `grill.md` | there's at least one decision, **zero open questions**, no TBD/TODO, and a **human has approved** this exact text (line endings normalized: CRLF reads as LF, so a Windows checkout keeps the approval; any other edit voids it) |
| **02-spec** | `spec.md` | Problem, Goals, Non-goals, and Acceptance criteria exist, and every criterion is an unchecked `- [ ]` box (plain bullets and pre-ticked boxes are refused) |
| **03-slice** | `slices.json` | every slice has acceptance items and **argv verify commands**, ids are unique, and `blocked_by` has no cycles. The gate prints every command and **locks the file**: change it afterward and `verify`/`prove` refuse to run |
| **04-build** | your code | every slice has a recorded **RED before its first GREEN** (test-first is enforced, not suggested), and the gate re-runs every verify command itself |
| **05-prove** | `proof.md`, `verdict.json` | `prove` passed **on the current tree** (any edit since, ignored build output included, makes it stale), the verifier was **actually dispatched** after that proof and its own `LOCKIN_VERDICT` output line said SHIP for that proof (unless `requireDispatchedVerifier` is `false`), `verdict.json` agrees and cites the proof's hash, the **verifier's model differs from the builder's** (unless `independence` is off, as `init --adapters` with one adapter sets it) and matches the dispatched one, and a human approved both files |
| **06-ship** | `ship.md` | the tree still matches the proof, it names a commit that **exists in this repo and holds exactly the proven tree** (same files, ignored build output included, same executable bits, symlink targets, and submodule commits; SHA-1 or SHA-256 repos), and **every check passes**. A PR URL alone passes but is printed and recorded as **unverified** |
| **07-retro** | `retro.md` | `## Corrections` is a non-empty list or exactly `none` (any case, optional period), and every item ends in `check: <id>` (a check that exists **and passes its self-test**) or `prose: <why>`. Prose-only lessons are capped per run |

**Governed documents** (`grill.md`, `spec.md`, `retro.md`) use plain Markdown only: flat lists after a blank line or a heading, text on each marker line, and plain `[text](address)` links. Block quotes, indented code, inline HTML, images, link titles and nested links are refused, each with the line and the reason, so what the gate reads is what a reader sees. Show an example in a fence at the left margin, a tag in a code span. The placeholder check (TBD, TODO, FIXME, XXX, `OPEN:`) is fail closed: each possible emphasis mark (an asterisk, or an underscore not inside a word) and each link bracket is read both ways, as nothing and as a word break, and code-span content joins its neighbors as written (``T`BD` `` reads TBD). So reword an identifier such as ``TO_`DO` `` rather than format around it.

**Quick lane:** `new --quick` runs only 03, 04, 05 and 06 (see [Two lanes](#two-lanes)).

**Changing your mind.** Every passed gate records a hash of its artifacts. Edit one afterward and every command that works on or advances that run stops with `artifacts changed after their gate passed` (`status` still reports it, so you can see what drifted). Restore the file, or reopen that stage on purpose:

```bash
node factory/lockin.mjs rewind 01-grill --why "the decision on empty names changed"
```

That stage and every later gate must pass again with **new** evidence: proofs, verifier dispatches, RED/GREEN records, and approvals from before the rewind no longer count. The rewind is recorded in the ledger. A gate pass, an approval, a verify result and the start of a prove are recorded only if the ledger is still exactly what the command read; if a rewind or any other lockin command wrote in between, nothing is recorded and the command says to run it again. Gate passes and approvals also recheck the stage files they validated (an approval signs the files as they were when it began), and a prove start rechecks `slices.json`. The `context` command and the `artifacts-intact` check (pre-commit and CI) refuse drifted artifacts too.

## Two lanes

Not every change deserves a grill. `new --quick` starts a **quick-lane** run for a small, well-understood change:

```bash
node factory/lockin.mjs new --quick "fix the off-by-one in pagination"   # starts at 03-slice
```

It skips 01-grill, 02-spec, and 07-retro. It keeps everything that makes the result trustworthy: locked verify commands, RED before GREEN, the proof, the verifier (independent unless `independence` is off), your approval at 05, and the ship check. The lane is written into the run's first ledger event, so it can't be switched later. If you're unsure whether a change is small, it isn't: use the full lane.

## Hidden scenarios (holdout)

A builder that sees every test can write code that passes those tests and nothing else. Hidden scenarios are acceptance checks the builder never reads. You keep them **outside the repo** and turn them on:

```json
"holdout": true
```

```bash
export LOCKIN_HOLDOUT=~/holdout/my-app      # a folder with scenarios.json (and any scripts it runs)
```

`scenarios.json` has the same shape as slices: `{ "scenarios": [ { "id": "rejects-expired-links", "verify": [["node", "{holdout}/expired.mjs"]] } ] }`. Commands run from the repo root; `{holdout}` is the folder's path. A commitment made by a lockin older than exact-byte hashing must be redone with `rewind 03-slice`.

- The 03-slice gate **commits to a hash of the exact bytes of the whole folder** before the run can advance to 04-build, and never prints the commands. Links in the folder are refused, and so is a folder that resolves (through links or junctions) into the repository.
- `prove` runs them against the candidate and reports **only a count** (`hidden scenarios: 2/3 pass`), in its output and in the ledger. Change a scenario after the commitment, or let one change a file's path or bytes in the folder for the next scenario or the end of the run, and the proof fails (a change one scenario makes and undoes within its own commands is not seen; empty folders and file modes are not part of the hash). A scenario that can't even start counts as failed.
- The 05 gate refuses a proof that didn't run them, and, while `holdout` is on, a run whose 03 gate committed none (rewind 03-slice).
- `LOCKIN_*` variables are removed from every dispatched model's and every verify command's environment, and the Claude Code guard (which also sees Read, Grep and Glob) refuses tool calls that name the folder or the variable. The guard knows the folder only where `LOCKIN_HOLDOUT` is set: in a dispatched session the variable is removed, so the guard there blocks the variable's name but not the path, and the model was never told the path.

When a hidden scenario fails, you run it yourself to see which one, and turn that into REWORK feedback in your own words.

## The self-improving loop

```bash
node factory/lockin.mjs learn no-default-exports --why "agents kept adding default exports"
```

That creates `factory/checks/no-default-exports.mjs`, a stub that **fails until you implement it**. A check has a `run(root)` plus two examples: `fail` (the mistake) and `pass` (the fix). `check --self-test` proves the check catches the mistake and accepts the fix, so a check that catches nothing can't count as a lesson. From then on, the pre-commit hook, the ship gate, and CI all run it. The factory gets stricter with every run, and `AGENTS.md` stays short: its size is itself a checked budget.

## Multi-model

`factory/config.json` maps roles to adapters. The defaults:

```json
"roles":    { "griller": "claude", "planner": "claude", "builder": "claude", "verifier": "codex" },
"adapters": {
  "claude": { "cmd": "claude", "args": ["-p"],        "model": "anthropic/claude" },
  "codex":  { "cmd": "codex",  "args": ["exec", "-"], "model": "openai/codex" },
  "gemini": { "cmd": "gemini", "args": [],            "model": "google/gemini" }
}
```

`node factory/lockin.mjs dispatch <role> [--slice id]` builds the stage's scoped prompt, sends it **over stdin** (never through a shell) to that role's command, saves the transcript into the run, and records the model in the ledger. With `"independence": true` (the default), a verifier on the builder's model is refused. With `"requireDispatchedVerifier": true` (the default), the 05 gate also needs a `dispatch verifier` after the latest proof whose output contains a `LOCKIN_VERDICT {"verdict":"SHIP","proof":"<hash>"}` line, and `verdict.json` must agree with it, so a hand-written verdict can't stand in for the independent review. The prompt tells the verifier the proof hash and the format. Set it to `false` only if your verifier runs outside lockin, and say so in `proof.md`. Any CLI that reads a prompt from stdin works: add an adapter, and pin a specific model through its args (for example `["exec", "-m", "<model>", "-"]`).

## What is enforced, and what isn't

lockin's whole point is not overclaiming, so here is the line:

| Claim | Status | How |
|---|---|---|
| Stages run in order; gates are deterministic | **Enforced** | stage position is derived from the ledger; tests in `test/e2e.test.mjs` |
| Test-first (RED before GREEN) per slice | **Enforced** (that a failing run happened) | recorded verify events; it can't judge whether the test is *good* |
| Proof matches the code that ships | **Enforced** | fingerprint of every file in the tree (content, executable bit, symlink target, submodule commit), git-ignored files included, minus `fingerprintExclude` (`.git`, `node_modules/`, `factory/runs/`, common caches, `.env`; an entry ending in `/` is a folder, any other entry is an exact path); files inside submodules are covered too; an unreadable folder fails the proof, and so does a FIFO, socket or device that is not excluded; the tree is fingerprinted before and after the slices run, and a proof whose verification left the tree changed fails (a net change only: a verify step that rebuilds a file and restores it is not caught, so keep verify commands read-only); each file's content hash and blob ids are computed from one read of its bytes; the manifest is stored and sealed at proof time, and the 06 gate compares the named commit to it using git objects only, recursing into submodules. Git's line-ending conversion is the only filter accepted, and only for paths git would convert (git reports its attribute decision for each file holding a CRLF; else `core.autocrlf`; never for `-text`); a file another filter changes (Git LFS, a clean filter) does not match, so ship that work with a PR URL, recorded as unverified |
| Passed stages stay passed only while their artifacts are unchanged | **Enforced** | artifact hashes per gate; drift blocks every command that works on or advances the run (`status` only reports it) until restored or `rewind` |
| Verify commands can't be swapped after review | **Enforced** | `slices.json` hash locked at the 03 gate |
| Ledgers aren't silently edited | **Tamper-evident** | sha256 hash chain; anyone with write access *can* recompute it, which is why humans approve |
| The verdict is the verifier's, not the builder's | **Enforced** (that the dispatched process said it), unless `requireDispatchedVerifier` is `false` for a verifier outside lockin | the decision is parsed from the verifier dispatch transcript and recorded in the ledger; `verdict.json` must match it |
| Builder and verifier are different models | **Advisory** | compares declared and dispatched model names; a backend can't attest which model really answered |
| Agents can't approve, bypass hooks, or edit evidence | **Best-effort in Claude Code; advisory elsewhere** | the PreToolUse guard (Bash, PowerShell, and file tools; exec form, blocks on failure, needs Claude Code 2.1.295+) catches the common routes: `approve`, `--no-verify`, `-n`, `core.hooksPath`, force-push, and writes to ledgers, config, the vendored tool, its launcher `factory/lockin.mjs`, hook settings, and git hooks (including the folder `core.hooksPath` points to, inside the repo or not). `doctor` flags an edited guard entry (any changed or extra key) and `hooks install` replaces an edited copy it still recognizes as lockin's; an entry whose command or arguments no longer identify it as lockin's (a mistyped launcher path) is left in place, so remove an obsolete entry yourself. It pattern-matches commands, so a determined agent can find a way around it. Approve also needs a TTY. A hook is not an OS sandbox |
| The builder never sees hidden scenarios | **Best-effort** | they live outside the repo; the commitment hash is in the ledger; only counts are printed or logged; `LOCKIN_*` is stripped from models and verify commands; the guard blocks tool calls naming the folder (where it knows it) or `LOCKIN_HOLDOUT`. An in-session agent with unrestricted shell access could still find them |
| Artifacts are *correct* | **Not claimed** | gates check form and evidence; the grill and prove approvals are where humans judge truth |
| Context budgets | **Enforced** (bytes) | `context` fails over `budgets.contextBytes`; token counts shown are estimates (chars/4) |

Multi-model was smoke-tested against real `claude` and `codex` CLIs before release (`doctor --smoke`). CI can't log in to them, so CI tests dispatch against stub adapters, and the recorded example uses two clearly labeled stub "models". Gemini's adapter is untested.

## Commands

`init · new · status · context · gate · approve · rewind · verify · prove · check · learn · dispatch · doctor · hooks`. Run `node factory/lockin.mjs --help`. Every command exits non-zero on failure and prints the fix.

## Layout it installs

```
AGENTS.md                 L0: iron rules (byte-budgeted)
CLAUDE.md                 @AGENTS.md
factory/
  CONTEXT.md              L1: router
  config.json             roles, adapters, budgets (human-owned)
  stages/NN-*/CONTEXT.md  L2: stage contracts
  reference/              L3: GLOSSARY.md, adr/
  checks/                 lessons encoded as code
  runs/NNN-*/             L4: per-run artifacts + hash-chained ledger
  lockin.mjs, tool/       the vendored CLI (same version in every harness and in CI)
```

Commit `factory/runs/`. The audit trail is the point.

## Security

Verify commands and checks are code from your repo, and they run with your privileges, just like `npm test`. Read [SECURITY.md](SECURITY.md) before running lockin on a repo you don't trust.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). New behavior needs a test; new rules should be checks, not prose.

## License

MIT. See [LICENSE](LICENSE).
