// Regression tests for the seventeenth independent code review (one test per finding).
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

test('R17-1: R16-3 creates its holdout, so its absolute spelling resolves on every platform', () => {
  const src = fs.readFileSync(new URL('review-r16.test.mjs', import.meta.url), 'utf8');
  assert.match(src, /fs\.mkdirSync\(sibling\)/);
});

test('R17-2: a quoted relative path in Bash or PowerShell is one word', () => {
  const { vault, cwd } = layout();
  const block = (tool_name, command) => guardDecision({ tool_name, tool_input: { command } }, { holdout: [vault], cwd }).block;
  assert.equal(block('Bash', 'ls "../QA Vault/scenarios.json"'), true);
  assert.equal(block('Bash', "cat '../QA Vault'/scenarios.json"), true);
  assert.equal(block('PowerShell', 'Get-Item "../QA Vault/scenarios.json"'), true);
  assert.equal(block('PowerShell', 'Get-Content -Path="../QA Vault/scenarios.json"'), true);
  assert.equal(block('Bash', 'ls "../QA Vault-old/notes.md"'), false, 'a sibling stays readable');
  assert.equal(block('PowerShell', 'Get-Item "../QA Vault-old/notes.md"'), false);
});

test('R17-3: a check line inside a here-document is only text: unverified, in install and doctor', async () => {
  const hook = `#!/bin/sh\ncat <<EOF\nRun this before committing:\n${check}\nEOF\n`;
  assert.equal(runsLockinCheck(hook), false);
  assert.equal(runsLockinCheck(`#!/bin/sh\ncat <<-'EOF'\n\t${check}\nEOF\n`), false);
  const dir = await repo();
  const file = path.join(dir, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(file, hook);
  fs.chmodSync(file, 0o755);
  const r = await cli(dir, ['hooks', 'install', '--git']);
  assert.equal(r.code, 1);
  assert.match(r.err, /unverified/);
  assert.match((await cli(dir, ['doctor'])).out, /WARN\s+git pre-commit runs lockin check \(your own hook; unverified/);
});

test('R17-4: `..` in a tool path is resolved as the file system does, not as text', { skip: WIN && 'Windows applies `..` lexically' }, () => {
  const base = tmpDir();
  const work = path.join(base, 'work');
  fs.mkdirSync(path.join(work, 'vault'), { recursive: true });
  fs.mkdirSync(path.join(base, 'releases', 'v1'), { recursive: true });
  fs.mkdirSync(path.join(base, 'releases', 'vault'));
  fs.symlinkSync(path.join(base, 'releases', 'v1'), path.join(work, 'current'));
  const read = (file_path) => guardDecision({ tool_name: 'Read', tool_input: { file_path } }, { holdout: [path.join(work, 'vault')] }).block;
  assert.equal(read(`${work}/current/../vault/notes.md`), false, 'that is releases/vault');
  assert.equal(read(`${work}/vault/notes.md`), true);
  assert.equal(read(`${base}/releases/v1/../../work/vault/notes.md`), true, 'a real path into the holdout');
});

test('R17-4b: the holdout is matched canonically (Windows too)', () => {
  const { base, vault } = layout();
  fs.symlinkSync(vault, path.join(base, 'alias'), 'junction');
  const read = (file_path) => guardDecision({ tool_name: 'Read', tool_input: { file_path } }, { holdout: [vault] }).block;
  assert.equal(read(path.join(base, 'alias', 'scenarios.json')), true, 'another name for the same folder');
});

test('R17-5: Grep search text is not a path; a Glob pattern resolves against its own base', () => {
  const { vault, cwd } = layout();
  const decide = (tool_name, tool_input) => guardDecision({ tool_name, tool_input }, { holdout: [vault], cwd }).block;
  assert.equal(decide('Grep', { pattern: '../QA Vault', path: 'src' }), false, 'search text');
  assert.equal(decide('Grep', { pattern: 'x', path: '../QA Vault' }), true, 'search target');
  assert.equal(decide('Glob', { pattern: '../QA Vault/*.json', path: path.join(cwd, 'src') }), false, 'inside the checkout from src');
  assert.equal(decide('Glob', { pattern: '../QA Vault/*.json' }), true, 'from the working directory');
  assert.equal(decide('Glob', { pattern: '*.json', path: vault }), true);
});

test('R17-6: the README does not promise to repair a guard entry it no longer recognizes', () => {
  const readme = fs.readFileSync(new URL('../docs/REFERENCE.md', import.meta.url), 'utf8');
  assert.doesNotMatch(readme, /and `hooks install` repairs it/);
  assert.match(readme, /remove an obsolete entry yourself/);
});
