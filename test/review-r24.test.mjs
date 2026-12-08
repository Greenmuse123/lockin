// Regression tests for the twenty-fourth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { guardDecision, runsLockinCheck } from '../src/commands/factory.mjs';
import { cli, repo, tmpDir, write } from './helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const check = 'exec node factory/lockin.mjs check --staged';
const bare = 'node factory/lockin.mjs check --staged';

test('R24-1: a redirection-only command after || is not dropped', async () => {
  const hook = `#!/bin/sh\n${bare} || >.check-failed\n`;
  assert.equal(runsLockinCheck(hook), false);
  assert.equal(runsLockinCheck(`#!/bin/sh\n>/dev/null\n${check}\n`), false, 'a redirection-only line');
  assert.equal(runsLockinCheck(`#!/bin/sh\necho start >/dev/null 2>&1\n${check}\n`), true, 'redirections on a command are fine');
  const dir = await repo();
  const file = path.join(dir, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(file, hook);
  fs.chmodSync(file, 0o755);
  assert.equal((await cli(dir, ['hooks', 'install', '--git'])).code, 1);
});

test('R24-2: aliases and command names from variables are unverified', () => {
  assert.equal(runsLockinCheck(`#!/bin/sh\nalias skip='exit 0'\ntest -n "$CI" || skip\n${check}\n`), false);
  assert.equal(runsLockinCheck(`#!/bin/sh\ntest -n "$CI" || skip\n${check}\n`), true, 'the same hook without the alias');
  assert.equal(runsLockinCheck(`#!/bin/sh\nshopt -s expand_aliases\n${check}\n`), false);
  assert.equal(runsLockinCheck(`#!/bin/sh\nstop=exit\n$stop 0\n${check}\n`), false, 'a command name from a variable');
  assert.equal(runsLockinCheck(`#!/bin/sh\nX=$HOME npm test\n${check}\n`), true, 'a variable in an assignment is fine');
});

test('R24-3: only set options with a known effect are accepted', () => {
  assert.equal(runsLockinCheck(`#!/bin/bash\nset -t\ntrue\n${check}\n`), false);
  assert.equal(runsLockinCheck(`#!/bin/bash\nset -o onecmd\ntrue\n${check}\n`), false);
  assert.equal(runsLockinCheck(`#!/bin/bash\nset -k\n${check}\n`), false);
  assert.equal(runsLockinCheck(`#!/bin/sh\nset -euo pipefail\n${check}\n`), true);
  assert.equal(runsLockinCheck(`#!/bin/sh\nset +n\n${check}\n`), true, 'noexec switched off');
  assert.equal(runsLockinCheck(`#!/bin/sh\nset -o noexec\n${check}\n`), false);
});

test('R24-4: a nested -Command never takes the outer commands after it', () => {
  const base = tmpDir();
  write(base, 'QA Vault/scenarios.json', '{}');
  const vault = path.join(base, 'QA Vault');
  const ps = (command) => guardDecision({ tool_name: 'PowerShell', tool_input: { command } }, { holdout: [vault], cwd: base }).block;
  assert.equal(ps("Get-Item 'QA Vault'"), true);
  assert.equal(ps("pwsh -NoProfile -Command 'Get-Date'; Get-Item 'QA Vault'"), true, 'the outer command keeps its quoting');
  assert.equal(ps("pwsh -Command 'Get-Date' | Out-Null; Get-Item 'QA Vault'"), true);
  assert.equal(guardDecision({ tool_name: 'Bash', tool_input: { command: "sh -c 'date'; cat 'QA Vault/scenarios.json'" } }, { holdout: [vault], cwd: base }).block, true, 'sh -c too');
});

test('R24-5: a nested PowerShell -WorkingDirectory applies to its script only', () => {
  const base = tmpDir();
  write(base, 'src/lib/x.mjs', '');
  write(base, 'lib/y.mjs', '');
  const holdout = [path.join(base, 'src', 'lib')];
  const ps = (command) => guardDecision({ tool_name: 'PowerShell', tool_input: { command } }, { holdout, cwd: base }).block;
  assert.equal(ps("pwsh -WorkingDirectory src -Command 'Get-Item lib'"), true);
  assert.equal(ps("pwsh -wd src -Command 'Get-Item lib/x.mjs'"), true);
  assert.equal(ps("pwsh -WorkingDirectory src -Command 'Get-Date'; Get-Item lib"), false, 'the outer command keeps the outer folder');
});

test('R24-6: bash --rcfile and --init-file take a file name before -c', () => {
  const base = tmpDir();
  write(base, 'vault/scenarios.json', '{}');
  const vault = path.join(base, 'vault');
  const decide = (command) => guardDecision({ tool_name: 'Bash', tool_input: { command } }, { holdout: [vault], cwd: base }).block;
  assert.equal(decide("bash --norc -c 'ls vault'"), true);
  assert.equal(decide("bash --rcfile /dev/null -c 'ls vault'"), true);
  assert.equal(decide("bash --init-file /dev/null -c 'ls vault'"), true);
  assert.equal(decide("bash --rcfile /dev/null -c 'ls docs'"), false);
});

test('R24-7: only exit statuses 1 to 255 count as failures', () => {
  assert.equal(runsLockinCheck(`#!/bin/sh\n${bare} || exit 256\n`), false);
  assert.equal(runsLockinCheck(`#!/bin/sh\n${bare} || exit 255\necho ok\n`), true);
  assert.equal(runsLockinCheck(`#!/bin/sh\nnpm run lint || exit 512\n${check}\n`), false, 'before the check too');
  assert.equal(runsLockinCheck(`#!/bin/sh\nnpm run lint || exit 1\n${check}\n`), true);
});

test('R24-8: the README places the holdout commitment at the 03 gate, not before any code', () => {
  const readme = fs.readFileSync(path.join(ROOT, 'docs', 'REFERENCE.md'), 'utf8');
  assert.doesNotMatch(readme, /before any code exists/);
  assert.match(readme, /before the run can advance to 04-build/);
});
