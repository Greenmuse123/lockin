# Security

## What lockin runs
- **Verify commands** from a run's `slices.json`, and **checks** in `factory/checks/*.mjs`, are code from your repository. They run with your user's privileges, the same trust as `npm test`. Don't run `lockin verify`, `prove`, `gate`, or `check` on a repository you haven't reviewed.
- The 03-slice gate prints every verify command and locks `slices.json` by hash. Read those commands before you approve a run.
- **Dispatch** runs the command configured for a role in `factory/config.json`, which is a file you own. It runs with no shell. The prompt goes over stdin, never through argv. Adapter commands and args are limited to `[A-Za-z0-9_./:=@,+-]`. On Windows, npm `.cmd` shims are unwrapped and run as `node <script>` directly, so no shell is involved. Any other `.cmd`/`.bat` file can only run through `cmd.exe`, so every arg must match that set and its path must contain no shell metacharacters. Dispatch forwards your environment, because harness CLIs need it for auth, but strips any `LOCKIN_*` variables.

## What lockin does not protect against
- **A determined local user or agent with shell access.** Hooks are not a sandbox: the Claude Code guard pattern-matches commands and file paths, which stops the common routes, not every route. Ledgers are tamper-*evident* (a hash chain), not cryptographically authenticated. Approval needs a TTY, and an escape variable exists for scripted pipelines. Use your own OS sandbox, branch protection, and code review for adversarial settings.
- **Prompt injection in the content agents read.** lockin scopes what each stage loads, and refuses context paths, stage contracts included, that leave the repo through `..` or symlinks. It doesn't sanitize content.

## Reporting a vulnerability
Open a private security advisory on the GitHub repository ("Security" tab, then "Report a vulnerability"). Please don't file public issues for vulnerabilities.
