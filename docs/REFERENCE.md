# lockin reference

The full rules: what every gate checks, the two lanes, hidden scenarios, the learning loop, multi-model setup, and exactly what is enforced. New here? Start with the [README](../README.md).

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
| Proof matches the code that ships | **Enforced** | fingerprint of every file in the tree (content, executable bit, symlink target, submodule commit), git-ignored files included, minus `fingerprintExclude` (`.git`, `node_modules/`, `factory/runs/`, common caches, `.env`; an entry ending in `/` is a folder, any other entry is an exact path, and a `*` in it is literal; globs go in `fingerprintExcludeGlobs`, where `*` matches inside one path segment and a segment that is exactly `**` matches any number of folders, as in `episodes/*/frames/` or `**/__pycache__/`, and a glob ending in a `**` segment is refused); files inside submodules are covered too; an unreadable folder fails the proof, and so does a FIFO, socket or device that is not excluded; the tree is fingerprinted before and after the slices run, and a proof whose verification left the tree changed fails (a net change only: a verify step that rebuilds a file and restores it is not caught, so keep verify commands read-only); each file's content hash and blob ids are computed from one read of its bytes; the manifest is stored and sealed at proof time, and the 06 gate compares the named commit to it using git objects only, recursing into submodules. Two git filters are accepted. Line-ending conversion, only for paths git would convert (git reports its attribute decision for each file holding a CRLF; else `core.autocrlf`; never for `-text`). Git LFS: a file matches when the commit stores exactly the canonical LFS pointer to the proven bytes (its blob id is checked, no object is read) and that commit alone makes the path an LFS file a checkout hydrates: its own `.gitattributes` blobs give the path `filter=lfs` with `text` unset (the rule `git lfs track` writes, or the `binary` macro) and neither `ident` nor `working-tree-encoding` (`eol` and `crlf` are moot once `text` is unset). git itself resolves this: `git check-attr --source <commit>` runs in a scratch repository that borrows the objects, with no local, user or system attribute file or configuration, once with and once without `core.ignoreCase`, and both answers must agree, or the path is undecided, which never counts as LFS. It needs git 2.40 or newer; with an older git, or a missing attributes blob (a partial clone), every LFS file is undecided. Every file in the folder of a non-empty attributes file under another spelling (`.GitAttributes`, or one in a folder whose name collides in case with another) is undecided, LFS in use or not: git's lookup in the commit skips it, but a case-insensitive checkout may read it as written to disk, and lockin does not model that, so name it `.gitattributes`. Also undecided: an attributes file with a value spelled like a state (`text=unset`), an attribute name starting with `builtin_` or a line of 2000 bytes or more (git versions read these differently), a committed `.lfsconfig` that sets anything but a plain `url` or `pushurl` value, attributes that give `.lfsconfig` any filter driver or `ident`/`working-tree-encoding`, a variant name such as `.LFSCONFIG`, or another path of the commit or its submodules (proven or excluded) that differs only in case; a commit with any non-ASCII path, a path component with a tilde and a digit (a possible 8.3 short name), or one ending in a period or space leaves every LFS file undecided. File systems alias names in more ways than these (other normalization or folding rules); lockin does not model them beyond this, so keep media names plain ASCII. A proof that excludes a submodule leaves every LFS file undecided, since lockin never lists that submodule's names. On a path the commit makes (or may make) LFS, a file that matches only after git's CRLF conversion is refused, because a checkout writes LFS files without it. A file whose blob the commit holds exactly still gets this check where the commit makes it LFS, since a checkout conversion would change it. Known limit (all submodule files, not only LFS): lockin compares a submodule the proof saw initialized, and does not read `.gitmodules` settings such as `update = none` that make a fresh recursive clone skip it. A proof taken on unhydrated pointer text (a checkout that skipped the LFS smudge; any file whose first 1024 bytes name an LFS spec URL counts) is refused where the commit would or might hydrate it. The pointer pins the content by sha256; whether your LFS server holds the object is not checked. An empty file is never a pointer, and a manifest from before sizes were recorded never matches one. Replacement refs are never followed. Known limit: for a file whose blob already equals the proven bytes, lockin does not evaluate other checkout conversions the commit's attributes may request (`working-tree-encoding`, `ident`, an `eol` rule), so keep such rules off files you ship this way. A file any other filter changes (a clean filter) does not match, so ship that work with a PR URL, recorded as unverified |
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

