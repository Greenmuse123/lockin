---
stage: 07-retro
role: builder
inputs:
  - {run}/01-grill/grill.md
  - {run}/05-prove/proof.md
---
# 07-retro: the factory gets stricter

A correction that lives only in a prompt gets forgotten. A correction encoded as a check can't recur.

## Process
1. List every correction from this run: human pushback, a REWORK verdict, a failed gate, a mistake you caught yourself.
2. For each, ask whether a script can detect it. If so, run `node factory/lockin.mjs learn <id> --why "<the correction>"`, then implement `run()` and both examples (`fail` must be caught, `pass` must pass) until `node factory/lockin.mjs check --self-test` passes.
3. Only a lesson that truly needs judgment stays prose. Say why it can't be a check.

## Output: `retro.md`
```
# Retro: <title>
## Corrections
- Agent added default exports again -> check: no-default-exports
- Naming the business concept needs taste -> prose: depends on domain judgment, added to GLOSSARY
```
Write `none` if the run had no corrections.

## Gate
Every item ends in `check: <id>` (the check exists and passes self-test) or `prose: <why>`. Prose-only lessons are capped per run (`maxProseLessonsPerRun`). A marker starts the text or follows a space.

- Plain Markdown only: flat lists after a blank line or a heading, text on each marker line, and plain `[text](address)` links. No block quotes, indented code, inline HTML, images, link titles or nested links. Show an example in a fence at the left margin, a tag in a code span. The gate names any line it refuses.
