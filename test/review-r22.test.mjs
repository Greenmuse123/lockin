// Regression tests for the twenty-second independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { guardDecision, runsLockinCheck } from '../src/commands/factory.mjs';
import { cli, repo, tmpDir, write } from './helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const check = 'exec node factory/lockin.mjs check --staged';

test('R22-1: a brace group with a command on its opening line is unverified, in install and doctor', async () => {
  const hook = `#!/bin/sh\ntest -n "$CI" && { echo "running CI checks"\n${check}\n}\necho done\n`;
  assert.equal(runsLockinCheck(hook), false);
  assert.equal(runsLockinCheck(`#!/bin/sh\n[ -n "$CI" ] || { echo skip; exit 0; }\n${check}\n`), false, 'a group that exits');
  assert.equal(runsLockinCheck(`#!/bin/sh\necho "{ quoted }"\n${check}\n`), true, 'braces in a string');
  assert.equal(runsLockinCheck(`#!/bin/sh\necho "\${HOME}"\n${check}\n`), true, 'a parameter expansion');
  const dir = await repo();
  const file = path.join(dir, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(file, hook);
  fs.chmodSync(file, 0o755);
  const r = await cli(dir, ['hooks', 'install', '--git']);
  assert.equal(r.code, 1);
  assert.match(r.err, /unverified/);
  assert.match((await cli(dir, ['doctor'])).out, /WARN\s+git pre-commit runs lockin check \(your own hook; unverified/);
});

// base/review,fixtures is the holdout; base/review and base/fixtures are ordinary folders.
const commaLayout = () => {
  const base = tmpDir();
  write(base, 'review,fixtures/scenarios.json', '{}');
  write(base, 'review/a.json', '{}');
  write(base, 'fixtures/b.json', '{}');
  return { base, vault: path.join(base, 'review,fixtures') };
};

test('R22-2: an unquoted comma argument to a native program is checked whole, cmdlet arrays per element', () => {
  const { base, vault } = commaLayout();
  const ps = (command) => guardDecision({ tool_name: 'PowerShell', tool_input: { command } }, { holdout: [vault], cwd: base }).block;
  assert.equal(ps('node scripts/read.mjs review,fixtures/scenarios.json'), true, 'native: one argument');
  assert.equal(ps(`node scripts/read.mjs "${vault}/scenarios.json"`), true, 'native, absolute');
  assert.equal(ps("Get-Item -LiteralPath:'review/a.json','fixtures/b.json'"), false, 'two other paths');
  const holdout2 = [path.join(base, 'fixtures')];
  assert.equal(guardDecision({ tool_name: 'PowerShell', tool_input: { command: "Get-Item 'review/a.json','fixtures/b.json'" } }, { holdout: holdout2, cwd: base }).block, true, 'a cmdlet array element');
});

test('R22-3: a command string handed to another shell is split by that shell', () => {
  const base = tmpDir();
  write(base, 'vault/scenarios.json', '{}');
  write(base, 'docs/readme.md', '');
  const vault = path.join(base, 'vault');
  const v = vault.replace(/\\/g, '/');
  const decide = (tool_name, command) => guardDecision({ tool_name, tool_input: { command } }, { holdout: [vault], cwd: base }).block;
  assert.equal(decide('Bash', `ls "${v}" docs`), true, 'direct');
  assert.equal(decide('Bash', `sh -c 'ls "${v}" docs'`), true);
  assert.equal(decide('Bash', `bash -lc "cat vault/scenarios.json docs/readme.md"`), true, 'relative, in a login shell');
  assert.equal(decide('PowerShell', `pwsh -Command 'Get-Item vault/scenarios.json, docs/readme.md'`), true);
  assert.equal(decide('Bash', `sh -c 'ls docs'`), false);
});

test('R22-4: a quoted absolute sibling ending in a comma suffix stays readable', () => {
  const base = tmpDir();
  write(base, 'QA Vault/scenarios.json', '{}');
  write(base, 'QA Vault,old/notes.md', '');
  const vault = path.join(base, 'QA Vault');
  const ps = (command) => guardDecision({ tool_name: 'PowerShell', tool_input: { command } }, { holdout: [vault], cwd: base }).block;
  assert.equal(ps(`Get-Item -LiteralPath '${vault},old'`), false);
  assert.equal(ps(`Get-Item -LiteralPath '${path.join(`${vault},old`, 'notes.md')}'`), false);
  assert.equal(ps(`Get-Item -LiteralPath '${vault}'`), true);
  assert.equal(ps(`Get-ChildItem '${vault}*'`), true, 'a wildcard after the name');
});

test('R22-5: an inline comment after the check line does not hide the check', () => {
  assert.equal(runsLockinCheck(`#!/bin/sh\n${check} # staged snapshot\n`), true);
  assert.equal(runsLockinCheck(`#!/bin/sh\nnode factory/lockin.mjs check --staged || exit 1 # gate\necho ok\n`), true);
  assert.equal(runsLockinCheck(`#!/bin/sh\necho ok # exit 0 here would be bad\n${check}\n`), true, 'exit in a comment is not code');
  assert.equal(runsLockinCheck(`#!/bin/sh\n  ${check} # indented\n`), false, 'indentation still counts');
  assert.match(fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8'), /judged without their comments/);
});
