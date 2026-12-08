// Regression tests for the twenty-first independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { guardDecision, runsLockinCheck } from '../src/commands/factory.mjs';
import { SLICES, cli, repo, runDir, tmpDir, write } from './helpers.mjs';

const WIN = process.platform === 'win32';
const check = 'exec node factory/lockin.mjs check --staged';

// A holdout folder with a space beside a checkout: base/QA Vault and base/repo.
const layout = () => {
  const base = tmpDir();
  write(base, 'QA Vault/scenarios.json', '{}');
  fs.mkdirSync(path.join(base, 'QA Vault-old'));
  fs.mkdirSync(path.join(base, 'repo', 'src'), { recursive: true });
  return { base, vault: path.join(base, 'QA Vault'), cwd: path.join(base, 'repo') };
};

test('R21-1: a conditional group opened before a comment is unverified, in install and doctor', async () => {
  const hook = `#!/bin/sh\ntest -n "$CI" && { # CI-only checks\n${check}\n}\necho "pre-commit done"\n`;
  assert.equal(runsLockinCheck(hook), false);
  assert.equal(runsLockinCheck(`#!/bin/sh\nmain() { # entry\n${check}\n}\nmain\n`), false, 'a function body');
  assert.equal(runsLockinCheck(`#!/bin/sh\necho "{ # not a group"\n${check}\n`), true, 'braces in a string');
  assert.equal(runsLockinCheck(`#!/bin/sh\necho ok # see { notes\n${check}\n`), true, 'a brace in a comment');
  const dir = await repo();
  const file = path.join(dir, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(file, hook);
  fs.chmodSync(file, 0o755);
  const r = await cli(dir, ['hooks', 'install', '--git']);
  assert.equal(r.code, 1);
  assert.match(r.err, /unverified/);
  assert.match((await cli(dir, ['doctor'])).out, /WARN\s+git pre-commit runs lockin check \(your own hook; unverified/);
});

test('R21-2: a Windows path with a root but no drive is on the tool\'s drive', { skip: !WIN && 'Windows paths' }, () => {
  // The tool works on Z: while this process runs on another drive; nothing on Z: needs to exist.
  const holdout = ['Z:\\vault'];
  const readTool = (file_path) => guardDecision({ tool_name: 'Read', tool_input: { file_path } }, { holdout, cwd: 'Z:\\repo' }).block;
  assert.equal(readTool('Z:\\vault\\x.json'), true);
  assert.equal(readTool('\\vault\\x.json'), true, 'root-relative');
  assert.equal(readTool('///vault/x.json'), true, 'three separators');
  assert.equal(readTool('\\vault-old\\x.json'), false);
  const glob = guardDecision({ tool_name: 'Glob', tool_input: { pattern: '*.json', path: '\\vault' } }, { holdout, cwd: 'Z:\\repo' }).block;
  assert.equal(glob, true, 'a root-relative Glob base');
});

test('R21-3: every element of a PowerShell path array is a path; quoted commas stay in the name', () => {
  const { base, vault } = layout();
  const ps = (command) => guardDecision({ tool_name: 'PowerShell', tool_input: { command } }, { holdout: [vault], cwd: base }).block;
  assert.equal(ps("Get-Item -LiteralPath:'repo/src','QA Vault/scenarios.json'"), true);
  assert.equal(ps("Get-Item -LiteralPath 'repo/src', 'QA Vault/scenarios.json'"), true);
  assert.equal(ps('Get-Item repo/src,"QA Vault"'), true);
  assert.equal(ps("Get-Item 'repo/src','QA Vault-old'"), false);
  fs.mkdirSync(path.join(base, 'QA Vault,old'));
  assert.equal(ps("Get-Item 'QA Vault,old'"), false, 'a comma inside quotes is part of the name');
});

test('R21-4: gate 03 refuses a blank or non-string acceptance criterion (quick lane)', async () => {
  const dir = await repo();
  await cli(dir, ['new', '--quick', 'blank']);
  const rd = runDir(dir);
  for (const bad of ['', '   ', null, 7]) {
    const slices = JSON.parse(JSON.stringify(SLICES));
    slices.slices[0].acceptance = [bad];
    write(dir, `${rd}/03-slice/slices.json`, JSON.stringify(slices));
    const r = await cli(dir, ['gate']);
    assert.equal(r.code, 1, `acceptance ${JSON.stringify(bad)}`);
    assert.match(r.err, /acceptance\[0\] must be a nonblank sentence/);
  }
  write(dir, `${rd}/03-slice/slices.json`, JSON.stringify(SLICES));
  assert.equal((await cli(dir, ['gate'])).code, 0);
});

test('R21-5: a quoted sibling whose name extends the holdout with a space stays readable', () => {
  const base = tmpDir();
  write(base, 'factory/x.json', '{}');
  write(base, 'factory notes/todo.md', '');
  const holdout = [path.join(base, 'factory')];
  const decide = (tool_name, command) => guardDecision({ tool_name, tool_input: { command } }, { holdout, cwd: base }).block;
  const sibling = path.join(base, 'factory notes', 'todo.md');
  assert.equal(decide('Bash', `cat "${sibling}"`), false);
  assert.equal(decide('PowerShell', `Get-Content '${sibling}'`), false);
  assert.equal(decide('Bash', `cat "${path.join(base, 'factory', 'x.json')}"`), true);
  assert.equal(decide('Bash', `cat "file:${path.join(base, 'factory')}"`), true, 'an embedded spelling still matches');
});
