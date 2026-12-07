---
stage: 02-spec
role: planner
inputs:
  - {run}/01-grill/grill.md
  - factory/reference/GLOSSARY.md
---
# 02-spec: the destination, testable

**Purpose.** Turn the resolved grill into a spec whose acceptance criteria a script or a human can check without asking you anything.

## Process
1. Use glossary terms exactly.
2. Write acceptance criteria as observable behavior ("`POST /reset` with an unknown email returns 202"), never as implementation.
3. Every decision in the grill shows up as a goal, a non-goal, or a criterion.

## Output: `spec.md`
```
# Spec: <title>
## Problem
## Goals
## Non-goals
## Acceptance criteria
- [ ] <observable behavior>
```

## Gate
All four sections are present and non-empty. At least one `- [ ]` criterion. No placeholders.
