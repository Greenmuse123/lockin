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
- The 05 gate requires a real verifier dispatch after the latest proof (`requireDispatchedVerifier`).
- The 06 gate verifies the named commit exists and holds the proven tree.
- Claude Code hooks in exec form with `onFailure: block`; the guard covers PowerShell.
