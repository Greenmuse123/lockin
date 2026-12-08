// Regression tests for the eighteenth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { guardDecision, runsLockinCheck } from '../src/commands/factory.mjs';
import { cli, repo, tmpDir, write } from './helpers.mjs';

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

test('R18-1: a UNC path a command only prints is never resolved (no lookup on that server)', { skip: !WIN && 'UNC paths are Windows paths' }, (t) => {
  const { vault, cwd } = layout();
  const seen = [];
  const real = fs.realpathSync.native;
  t.after(() => { fs.realpathSync.native = real; });
  // Active for the whole test: a lookup on the share is recorded and never forwarded.
  fs.realpathSync.native = (p, ...rest) => {
    if (/fileserver/i.test(String(p))) { seen.push(String(p)); throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); }
    return real(p, ...rest);
  };
  const decide = (tool_name, command) => guardDecision({ tool_name, tool_input: { command } }, { holdout: [vault], cwd }).block;
  assert.equal(decide('PowerShell', "Write-Output '\\\\fileserver\\share\\manual.txt'"), false);
  assert.equal(decide('Bash', 'echo //fileserver/share/manual.txt'), false);
  // A UNC holdout is still matched as written.
  const share = '\\\\fileserver\\qa';
  assert.equal(guardDecision({ tool_name: 'PowerShell', tool_input: { command: `Get-Item ${share}\\scenarios.json` } }, { holdout: [share], cwd }).block, true);
  assert.deepEqual(seen, []);
});

test('R18-2: a quote left open across lines (a multi-line message) is unverified, in install and doctor', async () => {
  const hook = `#!/bin/sh\nprintf 'Before you commit, run:\n${check}\n'\n`;
  assert.equal(runsLockinCheck(hook), false);
  assert.equal(runsLockinCheck(`#!/bin/sh\necho "start\n${check}\n"\n`), false);
  assert.equal(runsLockinCheck(`#!/bin/sh\necho "it's fine"\n${check}\n`), true, 'a balanced line');
  assert.equal(runsLockinCheck(`#!/bin/sh\necho ok # don't worry\n${check}\n`), true, 'a quote in a comment');
  // Since R23 only plain commands count before the check: a `\` escape is outside the whitelist.
  assert.equal(runsLockinCheck(`#!/bin/sh\necho don\\'t\n${check}\n`), false, 'an escaped quote: unverified (fail closed)');
  const dir = await repo();
  const file = path.join(dir, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(file, hook);
  fs.chmodSync(file, 0o755);
  const r = await cli(dir, ['hooks', 'install', '--git']);
  assert.equal(r.code, 1);
  assert.match(r.err, /unverified/);
  assert.match((await cli(dir, ['doctor'])).out, /WARN\s+git pre-commit runs lockin check \(your own hook; unverified/);
});

test('R18-3: a relative Glob base is resolved against the tool\'s working directory', () => {
  const { base, vault } = layout();
  const glob = (pattern, p) => guardDecision({ tool_name: 'Glob', tool_input: { pattern, path: p } }, { holdout: [vault], cwd: base }).block;
  assert.equal(glob('QA Vault/*.json', '.'), true, 'only the pattern reaches the holdout');
  assert.equal(glob('*.json', 'QA Vault'), true, 'the base is the holdout');
  assert.equal(glob('QA Vault-old/*', '.'), false, 'a sibling stays readable');
  assert.equal(glob('../QA Vault/*.json', 'repo'), true);
});

test('R18-4: shell comments and each shell\'s escape character are understood', () => {
  const { vault, cwd } = layout();
  const decide = (tool_name, command) => guardDecision({ tool_name, tool_input: { command } }, { holdout: [vault], cwd }).block;
  assert.equal(decide('Bash', '# Don\'t change files\nls "../QA Vault/scenarios.json"'), true, 'a quote in a comment');
  assert.equal(decide('Bash', 'ls ../QA\\ Vault/scenarios.json'), true, 'Bash escaped space');
  assert.equal(decide('PowerShell', 'Get-Item ../QA` Vault/scenarios.json'), true, 'PowerShell escaped space');
  assert.equal(decide('PowerShell', '<# a note #> Get-Item "../QA Vault/scenarios.json"'), true, 'after a block comment');
  assert.equal(decide('Bash', 'ls ../QA\\ Vault-old/notes.md'), false, 'a sibling stays readable');
  assert.equal(decide('PowerShell', 'Get-Item ../QA` Vault-old/notes.md'), false);
  assert.equal(decide('Bash', 'echo hi # ../QA Vault'), false, 'only a comment mentions it');
});

test('R18-5: a Windows drive-relative path resolves like Windows resolves it', { skip: !WIN && 'Windows paths' }, () => {
  const { cwd } = layout();
  write(cwd, 'src/cli.mjs', '');
  const holdout = [path.join(cwd, 'src')];
  const read = (file_path) => guardDecision({ tool_name: 'Read', tool_input: { file_path } }, { holdout, cwd }).block;
  const drive = cwd.slice(0, 2);
  assert.equal(read(`${drive}src/cli.mjs`), true, 'drive-relative');
  assert.equal(read(path.join(cwd, 'src', 'cli.mjs')), true, 'absolute');
  assert.equal(read(`${drive}other/cli.mjs`), false);
});
