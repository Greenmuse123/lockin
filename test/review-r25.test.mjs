// Regression tests for the twenty-fifth independent code review (one test per finding).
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

test('R25-1: a redirection on a command enforcement depends on is unverified', async () => {
  const hook = `#!/bin/sh\n${check} <missing.log\necho finished\n`;
  assert.equal(runsLockinCheck(hook), false, 'a redirected exec check');
  assert.equal(runsLockinCheck(`#!/bin/sh\n${bare} >check.log\n`), false, 'a redirected bare check');
  assert.equal(runsLockinCheck(`#!/bin/sh\nset -e <missing.log\n${bare}\necho finished\n`), false, 'a redirected set -e');
  assert.equal(runsLockinCheck(`#!/bin/sh\n${bare} || exit 1 >/dev/null\necho finished\n`), false, 'a redirected exit');
  assert.equal(runsLockinCheck(`#!/bin/sh\necho start >/dev/null 2>&1\n${check}\n`), true, 'other commands may redirect');
  assert.equal(runsLockinCheck(`#!/bin/sh\nset -e\n${bare}\necho finished\n`), true);
  const dir = await repo();
  const file = path.join(dir, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(file, hook);
  fs.chmodSync(file, 0o755);
  assert.equal((await cli(dir, ['hooks', 'install', '--git'])).code, 1);
});

test('R25-2: zsh option builtins make the hook unverified', () => {
  assert.equal(runsLockinCheck(`#!/bin/zsh\nset -e\nunsetopt errexit\n${bare}\necho finished\n`), false);
  assert.equal(runsLockinCheck(`#!/bin/zsh\nsetopt no_err_exit\n${check}\n`), false);
  assert.equal(runsLockinCheck(`#!/bin/zsh\nemulate sh\n${check}\n`), false);
  assert.equal(runsLockinCheck(`#!/bin/zsh\nset -e\n${bare}\necho finished\n`), true);
});

test('R25-3: a trailing comment keeps the line boundary before the next command', () => {
  const base = tmpDir();
  write(base, 'QA Vault/scenarios.json', '{}');
  const vault = path.join(base, 'QA Vault');
  const ps = (command) => guardDecision({ tool_name: 'PowerShell', tool_input: { command } }, { holdout: [vault], cwd: base }).block;
  assert.equal(ps("pwsh -Command 'Get-Date' # status\nGet-Item 'QA Vault'"), true);
  assert.equal(ps("pwsh -Command 'Get-Date' # status\nGet-Item 'docs'"), false);
  const sh = (command) => guardDecision({ tool_name: 'Bash', tool_input: { command } }, { holdout: [vault], cwd: base }).block;
  assert.equal(sh("sh -c 'date' # status\ncat 'QA Vault/scenarios.json'"), true, 'sh -c too');
});

test('R25-4: an outer redirection target is not part of the nested script', () => {
  const base = tmpDir();
  write(base, 'vault/scenarios.json', '{}');
  write(base, 'src/x.mjs', '');
  const cwd = path.join(base, 'work');
  fs.mkdirSync(cwd);
  const holdout = [path.join(base, 'vault')];
  const ps = (command) => guardDecision({ tool_name: 'PowerShell', tool_input: { command } }, { holdout, cwd }).block;
  assert.equal(ps('Get-Date > ../vault/status.txt'), true);
  assert.equal(ps("pwsh -WorkingDirectory src -Command 'Get-Date' > ../vault/status.txt"), true);
  assert.equal(ps("pwsh -WorkingDirectory src -Command 'Get-Date' 2>&1 > ../vault/status.txt"), true, 'after 2>&1');
  assert.equal(ps("pwsh -WorkingDirectory src -Command 'Get-Date' > ../docs/status.txt"), false);
  assert.equal(ps("pwsh -WorkingDirectory .. -Command 'Get-Item vault'"), true, 'the script still rebases');
});

test('R25-5: a drive-rooted nested path uses the child working directory drive', { skip: process.platform !== 'win32' && 'Windows drives' }, () => {
  const holdout = ['C:\\tests'];
  const ps = (command) => guardDecision({ tool_name: 'PowerShell', tool_input: { command } }, { holdout, cwd: 'Z:\\work' }).block;
  assert.equal(ps("pwsh -WorkingDirectory C:\\sandbox -Command 'Get-Item \\tests'"), true);
  assert.equal(ps("pwsh -WorkingDirectory Z:\\sandbox -Command 'Get-Item \\tests'"), false, 'the child drive is Z:');
  assert.equal(ps("pwsh -WorkingDirectory C:\\sandbox -Command 'Get-Item C:\\tests'"), true);
});

test('R25-7: the README limits the holdout hash to file paths and bytes', () => {
  const readme = fs.readFileSync(path.join(ROOT, 'docs', 'REFERENCE.md'), 'utf8');
  assert.match(readme, /change a file's path or bytes in the folder/);
  assert.match(readme, /empty folders and file modes are not part of the hash/);
});

test('R25-8: the changelog states the set +e rule as implemented', () => {
  const log = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8');
  assert.match(log, /After `set \+e` \(or `set \+o errexit`\), an earlier `set -e` no longer makes a bare check that other commands follow verified\./);
  assert.equal(runsLockinCheck(`#!/bin/sh\nset -e\nset +e\n${check}\n`), true, 'a final exec check still counts');
  assert.equal(runsLockinCheck(`#!/bin/sh\nset -e\nset +e\n${bare}\necho finished\n`), false);
});
