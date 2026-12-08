# Doctrine: every principle, where it comes from, and what enforces it

A principle without enforcement is a wish. Each row names the mechanism and the test that proves it. "Advisory" means the factory tells the agent but cannot stop it.

**Sources.** ICM = Interpretable Context Methodology (Van Clief & McDermott, arXiv:2603.16021). MP = Matt Pocock's skills. PT = pstack (Lauren Tan / poteto).

| # | Principle | Source | Mechanism in lockin | Status | Test |
|---|---|---|---|---|---|
| 1 | The folder structure is the orchestration | ICM | numbered `factory/stages/`; the stage position comes from the run ledger | Enforced | e2e: full run |
| 2 | Layered context (L0 identity, L1 routing, L2 contract, L3 reference, L4 artifacts) | ICM | `AGENTS.md`, `factory/CONTEXT.md`, stage contracts, `reference/`, `runs/` | Structural | init tests |
| 3 | Load only what the stage needs | ICM, PT (guard the context window) | `context` emits a short header (run, stage, output folder), the contract and its declared inputs; a quick-lane run adds a note with the run title (standing in for the skipped grill and spec), and `--slice` adds that slice's locked record; all under a hard byte budget | Enforced | context test |
| 4 | Every output is an edit surface; state lives in files | ICM | all artifacts are plain md/json in the run folder; a fresh agent resumes from `status`. Editing a passed stage's artifact is detected as drift; `rewind` reopens it explicitly | Enforced | status, drift/rewind tests |
| 5 | Humans review at stage boundaries | ICM | `approve` at 01 and 05; needs a TTY; bound to the artifact's hash | Enforced (bypassable by a determined local user) | approval tests |
| 6 | Grill until the design tree is resolved | MP | the 01 gate needs zero open questions, at least one decision, no placeholders | Enforced (form) | grill tests |
| 7 | Shared language and recorded decisions | MP | `GLOSSARY.md` and `adr/` are 01/02 inputs; the grill skill maintains them | Advisory | none |
| 8 | Testable specs | MP | the 02 gate needs checkbox acceptance criteria | Enforced (form) | spec test |
| 9 | Tracer bullets: thin vertical slices with dependencies | MP | `slices.json` schema, `blocked_by` cycle check, verify per slice | Enforced | slice tests |
| 10 | Red, green, refactor | MP | RED must be recorded before GREEN per slice; the gate re-runs verify | Enforced (that a failing run happened) | build tests |
| 11 | Deep modules, small steps | MP, PT (laziness protocol) | build skill guidance | Advisory | none |
| 12 | Prove it works on the real artifact | PT | `prove` re-runs everything and fingerprints the whole tree (ignored build output, modes, symlinks, submodule commits); stale proof is rejected; a shipped commit SHA must hold the proven tree | Enforced for a commit SHA; a pull request URL is accepted and recorded as unverified (`shipVerified: false`) | prove, ship, and R2 tests |
| 13 | Never grade your own work; use different models for different roles | PT, ICM | the independence rule in `dispatch` and the 05 gate; the verifier's own LOCKIN_VERDICT line, recorded from its dispatch after the latest proof, must match `verdict.json`; verdict models must match the dispatched ones | Enforced (the verdict came from the dispatch, unless `requireDispatchedVerifier` is `false`); advisory (model identity can't be attested) | dispatch, prove, R2-3 tests |
| 14 | Encode lessons in structure, not prose | PT | `learn` scaffolds a failing check; self-test needs fail-on-bad and pass-on-good; the retro gate caps prose | Enforced | learn/retro tests |
| 15 | Prose is the weakest layer | PT | the `AGENTS.md` and contract byte budgets are themselves checks | Enforced | check test |
| 16 | Environment over prompts: hooks and checks, not reminders | PT | the pre-commit hook and `init --ci` workflow run every check; the Claude guard hook (Bash, PowerShell, file tools) blocks approvals, hook bypasses, force-push, and evidence edits | Enforced in git and CI; best-effort in Claude Code (pattern matching, not a sandbox); advisory elsewhere | hooks/guard tests |
| 17 | Sequence verifiable units | PT | each slice ends green before the gate; each stage gates the next | Enforced | e2e |
| 18 | Evidence over claims | PT | hash-chained ledger; verify commands locked by hash | Tamper-evident | ledger tests |
| 19 | Commands are code; untrusted text is data | all three | argv only, no shell (except a Windows batch file, which only `cmd.exe` can run: restricted args); prompt over stdin; npm `.cmd` shims run as node + script; context paths can't escape the repo, symlinks included | Enforced | exec and core tests |

## Where the doctrines disagree, and how lockin settles it
- **Prose versus structure.** ICM and MP add markdown (contracts, glossary, ADRs). PT calls prose the weakest layer. lockin keeps prose for *routing and judgment*, and moves every *rule* that can be checked into `factory/checks/`. Prose that only restates a check is deleted, and prose budgets are checked.
- **One agent versus many.** ICM's paper describes one agent reading the right files at each stage. PT runs many agents in parallel. lockin treats parallelism as an optimization *inside* a stage (independent slices with disjoint `files`), never as a way around a gate.
