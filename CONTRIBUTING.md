# Contributing

1. `node --test` must pass (Node 20+, any OS). There are no dependencies to install.
2. **New behavior needs a test.** README claims must map to a test or be labeled advisory. See the table in DOCTRINE.md.
3. **New rules are checks, not prose.** If a rule can be detected by a script, it belongs in code (`src/lib/gates.mjs`, `src/lib/checks.mjs`) with a test, not in a skill or `AGENTS.md`.
4. Keep the runtime zero-dependency. Cross-platform means argv arrays, no shell, and CRLF-safe parsing.
5. Keep skills short. Each one points at the CLI for anything deterministic.
6. Commit messages: imperative, one topic each.
