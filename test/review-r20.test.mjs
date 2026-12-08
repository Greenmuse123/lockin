// Regression tests for the twentieth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { guardDecision, runsLockinCheck } from '../src/commands/factory.mjs';
import { cli, read, repo, tmpDir, write } from './helpers.mjs';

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

/** Lookups of fileserver paths are recorded and never forwarded, for the whole test. */
const watchShare = (t) => {
  const seen = [];
  const real = fs.realpathSync.native;
  t.after(() => { fs.realpathSync.native = real; });
  fs.realpathSync.native = (p, ...rest) => {
    if (/fileserver/i.test(String(p))) { seen.push(String(p)); throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); }
    return real(p, ...rest);
  };
  return seen;
};

test('R20-1: a case pattern inside an open substitution is unverified, in install and doctor', async () => {
  const hook = `#!/bin/sh\nreport=$(case "$format" in text) echo header ;; esac\n${check}\n)\nprintf '%s\\n' "$report"\n`;
  assert.equal(runsLockinCheck(hook), false);
  assert.equal(runsLockinCheck(`#!/bin/sh\n(case x in a) true ;; esac\n${check}\n)\n`), false, 'a subshell');
  assert.equal(runsLockinCheck(`#!/bin/sh\nkind=$(case "$1" in a) echo a ;; esac)\n${check}\n`), false, 'fails closed on one line too');
  assert.equal(runsLockinCheck(`#!/bin/sh\necho "the case (closed)"\n${check}\n`), true, 'the word in text');
  assert.equal(runsLockinCheck(`#!/bin/sh\nhead=$(git rev-parse HEAD)\n${check}\n`), false, 'since R23 any substitution is unverified');
  const dir = await repo();
  const file = path.join(dir, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(file, hook);
  fs.chmodSync(file, 0o755);
  const r = await cli(dir, ['hooks', 'install', '--git']);
  assert.equal(r.code, 1);
  assert.match(r.err, /unverified/);
  assert.match((await cli(dir, ['doctor'])).out, /WARN\s+git pre-commit runs lockin check \(your own hook; unverified/);
});

test('R20-2: three leading separators are a local path on Windows, compared canonically', { skip: !WIN && 'Windows paths' }, (t) => {
  const { vault, cwd } = layout();
  const seen = watchShare(t);
  const readTool = (file_path) => guardDecision({ tool_name: 'Read', tool_input: { file_path } }, { holdout: [vault], cwd }).block;
  const file = path.join(vault, 'scenarios.json');
  const rootRelative = file.slice(2); // \Users\...\QA Vault\scenarios.json, on the current drive
  assert.equal(readTool(`\\\\${rootRelative}`), true, '\\\\\\ + root-relative');
  assert.equal(readTool(`//${rootRelative.replace(/\\/g, '/')}`), true, '/// + root-relative');
  assert.equal(readTool(`\\\\${path.join(cwd, 'src').slice(2)}`), false, 'the checkout stays readable');
  assert.equal(readTool('\\\\fileserver\\share\\x'), false);
  assert.deepEqual(seen, []);
});

test('R20-2b: a POSIX path with repeated leading separators is compared canonically (through a link)', { skip: WIN && 'POSIX symlinks' }, () => {
  const { base, vault, cwd } = layout();
  fs.symlinkSync(vault, path.join(base, 'alias'));
  const readTool = (file_path) => guardDecision({ tool_name: 'Read', tool_input: { file_path } }, { holdout: [vault], cwd }).block;
  assert.equal(readTool(`//${base}/alias/scenarios.json`), true);
  assert.equal(readTool(`/${base}/alias/scenarios.json`), true, 'exactly two leading separators');
  assert.equal(readTool(`//${base}/QA Vault-old/x`), false);
});

test('R20-3: a PowerShell -Param:value names its path, shares included', (t) => {
  const { base, vault } = layout();
  const ps = (command, holdout = [vault], cwd = base) => guardDecision({ tool_name: 'PowerShell', tool_input: { command } }, { holdout, cwd }).block;
  assert.equal(ps("Get-Content -LiteralPath:'QA Vault/scenarios.json'"), true, 'relative value after the colon');
  assert.equal(ps("Get-Content -LiteralPath:'QA Vault-old/x'"), false);
  if (!WIN) return;
  const seen = watchShare(t);
  const share = ['\\\\fileserver\\share\\qa'];
  assert.equal(ps("Get-Content -LiteralPath '\\\\fileserver\\share\\qa\\scenarios.json'", share), true);
  assert.equal(ps("Get-Content -LiteralPath:'\\\\fileserver\\share\\qa\\scenarios.json'", share), true);
  assert.equal(ps("Get-Content -LiteralPath:'\\\\fileserver\\share\\qa-old\\x'", share), false);
  assert.deepEqual(seen, []);
});

test('R20-4: two separate arguments never make one holdout path', () => {
  const { base, vault, cwd } = layout();
  const decide = (tool_name, command) => guardDecision({ tool_name, tool_input: { command } }, { holdout: [vault], cwd }).block;
  const head = path.join(base, 'QA');
  assert.equal(decide('PowerShell', `Write-Output '${head}' 'Vault'`), false);
  assert.equal(decide('Bash', `printf '%s\\n' '${head}' 'Vault'`), false);
  assert.equal(decide('PowerShell', `Write-Output '${vault}'`), true, 'one argument');
  assert.equal(decide('Bash', `cat '${vault}'/scenarios.json`), true, 'one word in two quoted parts');
});

test('R20-5: init --upgrade replaces an unchanged 03-slice contract from before the batch-file note', async () => {
  const dir = await repo();
  const rel = 'factory/stages/03-slice/CONTEXT.md';
  const current = read(dir, rel).replace(/\r\n/g, '\n');
  const note = " (on Windows, a `.cmd`/`.bat` command other than an npm shim can only run through `cmd.exe`, with restricted arguments: see lockin's SECURITY.md)";
  assert.ok(current.includes(note));
  const red = 'The slice must record a failing (RED) run before its first passing one, and every command must pass on GREEN.';
  const before = current.replace(note, '').replace(red, 'Each must fail before the slice is built and pass after.'); // R91: the contract wording that version shipped
  write(dir, rel, before);
  const r = await cli(dir, ['init', '--upgrade']);
  assert.equal(r.code, 0, r.err);
  assert.equal(read(dir, rel).replace(/\r\n/g, '\n'), current);
  write(dir, rel, `${current.replace(note, '')}\nOur own rule.\n`);
  assert.match((await cli(dir, ['init', '--upgrade'])).out, /03-slice\/CONTEXT\.md is customized and was kept; merge by hand from .*What changed: .*cmd\.exe/);
});
