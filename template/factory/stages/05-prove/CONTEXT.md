---
stage: 05-prove
role: verifier
inputs:
  - {run}/02-spec/spec.md
  - {run}/03-slice/slices.json
  - {run}/05-prove/?
---
# 05-prove: a verifier proves it works

You are not the builder: a different model, unless `independence` is off in `factory/config.json` (a single adapter), in which case judge the work as a stranger's. Assume nothing the builder said is true.

## Process
1. `prove` already ran before you were dispatched; the proof hash is in your prompt. Do not run `prove` yourself: your verdict counts only for the proof you were dispatched for.
2. Check each acceptance criterion against the **real artifact**: run the program, call the endpoint, read the actual output. A test passing is necessary, not sufficient.
3. Look for what the slices missed: unhandled inputs, error paths, criteria nobody tested.
4. Any code change makes the proof stale. Send it back (REWORK); don't fix it yourself.
5. End your reply with one line: `LOCKIN_VERDICT` then JSON with your decision and the proof hash. lockin records that line from your output; `verdict.json` must say the same.

## Outputs
`proof.md`: each criterion, how you checked it, and what you observed (commands and output excerpts).
`verdict.json`:
```json
{ "verdict": "SHIP", "proof": "<hash from prove>",
  "builder_model": "anthropic/claude", "verifier_model": "openai/codex",
  "notes": "one line" }
```

## Gate
The latest proof passed and matches the current tree. The verifier was dispatched after it and its LOCKIN_VERDICT line said SHIP for that proof (unless `requireDispatchedVerifier` is `false` in `factory/config.json`, for a verifier outside lockin). `verdict.json` agrees. The two models differ (unless `independence` is off in `factory/config.json`, as `init --adapters` with one adapter sets it). **Human approval.**
