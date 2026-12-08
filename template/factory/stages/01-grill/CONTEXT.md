---
stage: 01-grill
role: griller
inputs:
  - factory/reference/GLOSSARY.md
  - factory/reference/adr/?
  - {run}/run.json
---
# 01-grill: resolve the design before anything is built

**Purpose.** Most failed agent work was aligned to the wrong goal. Interview the human until you share one picture of what gets built and why.

## Process
1. Restate the request in your own words: what, for whom, and why.
2. Walk the design tree one question at a time, foundational decisions first. For every question, give your recommended answer and the reason.
3. Never ask what the code can answer. Read the code instead.
4. When a term is fuzzy, pin it down and add it to `factory/reference/GLOSSARY.md`. A decision that's hard to reverse becomes an ADR in `factory/reference/adr/`.
5. Stop only when no question remains whose answer would change what gets built.

## Output: `grill.md`
```
# Grill: <title>
## Intent
<what, for whom, why; success in one line>
## Decisions
- D1: <decision>. Why: <reason>
## Out of scope
- <explicit non-goals>
## Open questions
none
```

## Gate
- At least one item under `## Decisions`.
- `## Open questions` is empty or says `none`.
- No TBD/TODO/FIXME/`OPEN:` markers.
- Plain Markdown only: flat lists after a blank line or a heading, text on each marker line, and plain `[text](address)` links. No block quotes, indented code, inline HTML, images, link titles or nested links. Show an example in a fence at the left margin, a tag in a code span. The gate names any line it refuses.
- **Human approval:** the human runs `node factory/lockin.mjs approve` in their own terminal.
