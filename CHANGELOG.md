# Changelog

## 0.1.0 (2026-12-07)
First public release.
- Seven-stage factory (grill, spec, slice, build, prove, ship, retro) with deterministic gates.
- Hash-chained run ledger. Stage position comes from the ledger.
- RED-before-GREEN enforcement per slice; verify commands locked by hash.
- `prove` with a content fingerprint of the tree; stale proof is rejected; the verdict must cite the proof.
- Multi-model `dispatch` over stdin with an independence rule; `doctor --smoke` for real harnesses.
- `learn` and self-tested checks; the retro gate maps every correction to a check (prose capped).
- Guard hook for Claude Code; git pre-commit hook; Claude Code plugin; 5 Agent Skills.
- Non-destructive `init` with rollback, `--upgrade`, and `--ci` (a workflow that runs every check).
- Drift detection: a passed stage's artifacts are hashed; edits block until restored or `rewind <stage>`.
- The 05 gate requires a verifier dispatch after the latest proof whose `LOCKIN_VERDICT` output line matches `verdict.json` (`requireDispatchedVerifier`).
- Evidence is scoped by `rewind`: old proofs, dispatches, RED/GREEN records, and approvals stop counting.
- The `artifacts-intact` built-in check, and `context`, refuse drifted artifacts.
- The 06 gate verifies the named commit (SHA-1 or SHA-256) holds exactly the proven manifest; PR-only ships are recorded as unverified.
- Fingerprints cover executable bits, symlink targets, and submodule commits; unreadable folders fail the proof.
- Claude Code hooks in exec form with `onFailure: block`; the guard covers PowerShell.
- The proof manifest is stored and sealed at proof time; 06-ship reads git objects only and covers files inside submodules. Linked worktrees work.
- The verifier is bound to the proof it was dispatched for; a verifier that runs `prove` itself cannot certify the newer proof.
- `fingerprintExclude`: a trailing `/` marks a folder, anything else an exact path; `.env` is excluded by default.
- Artifact hashes ignore CRLF vs LF; records from earlier formats still verify.
- `check --staged` (used by the pre-commit hook) refuses staged run evidence that differs from what was checked. `hooks install` keeps your own pre-commit hook.
- `prove` fingerprints the tree before and after verification and fails if the slices left it changed (net changes only; verify commands should be read-only). Blob ids are computed in-process from the bytes that were hashed; only line-ending conversion is accepted as a git filter.
- Executable bits come from the file system wherever it has them (the owner bit, as git reads it); symlink targets are compared byte for byte. CRLF content matches an LF commit only where git's attributes or `core.autocrlf` say git converts it.
- Ledger appends are serialized across processes with a lock file; each dispatch writes its own transcript. A passed proof's sealed manifest must be present (`artifacts-intact`), and `check --staged` reads raw index blobs.
- A verdict's builder may be any model dispatched to build the run; independence is checked against all of them, external verifiers included.
- `check --staged` checks the ledgers and artifacts exactly as the index holds them. An emptied ledger fails `ledgers-intact`.
- Independence holds against every model that may have built the run, legacy records included.
- `init --upgrade` replaces generated files that are still unchanged (the 05 contract, the default `fingerprintExclude`) and names the customized ones to merge by hand.
- The guard protects the hooks folder git actually uses (`core.hooksPath`, inside the repo or not). A commented-out check is not counted as installed. Only the exact npm cmd-shim is unwrapped, and its own `node.exe` is honored.
- CRLF content matches an LF commit only when git would convert those exact bytes: under automatic detection (`text=auto`, `core.autocrlf`) a file git calls binary (a lone CR, a NUL) must be committed as is.
- Builders are every model dispatched while 04-build was open, across rewinds; legacy records get the stage that was open when they were logged.
- A ledger lock is never broken automatically; a lock left by a crash is named so a person can remove it.
- `check --staged` reads the index in bounded batches, refuses staged symlinks as evidence, and (like CI) fails when `CURRENT` names a run that is not there. Gates refuse artifacts that are symlinks.
- `artifacts-intact` follows the 05 pass in effect, and names the recovery for a passed proof that predates sealed manifests.
- A pre-commit hook that runs the check only conditionally is reported as unverified and left as is.
