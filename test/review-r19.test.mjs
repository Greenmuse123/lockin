// Regression tests for the nineteenth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { guardDecision, runsLockinCheck } from '../src/commands/factory.mjs';
import { holdoutSpellings } from '../src/lib/holdout.mjs';
import { cli, repo, tmpDir, write } from './helpers.mjs';

const WIN = process.platform === 'win32';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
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

test('R19-1: a check run inside a command substitution (a captured report) is unverified, in install and doctor', async () => {
  const hook = `#!/bin/sh\nreport=$(\n${check}\n)\nprintf '%s\\n' "$report"\n`;
  assert.equal(runsLockinCheck(hook), false);
  assert.equal(runsLockinCheck(`#!/bin/sh\nreport="$(echo start\n${check}\n)"\necho "$report"\n`), false);
  assert.equal(runsLockinCheck(`#!/bin/sh\nreport=$(echo begin\n${check}\n)\necho "$report"\n`), false, 'no quotes, no trailing (');
  assert.equal(runsLockinCheck(`#!/bin/sh\n(echo begin\n${check}\n)\n`), false, 'a subshell');
  assert.equal(runsLockinCheck(`#!/bin/sh\nreport=\`echo start\n${check}\n\`\necho "$report"\n`), false, 'backticks');
  // Since R23 only plain commands count before the check: any command substitution is unverified.
  assert.equal(runsLockinCheck(`#!/bin/sh\nhead=$(git rev-parse HEAD)\n${check}\n`), false, 'a closed substitution: unverified (fail closed)');
  assert.equal(runsLockinCheck(`#!/bin/sh\necho "at $(date) (local)"\n${check}\n`), false, 'nested and quoted: unverified (fail closed)');
  assert.equal(runsLockinCheck(`#!/bin/sh\necho ok # (see notes\n${check}\n`), true, 'a parenthesis in a comment');
  const dir = await repo();
  const file = path.join(dir, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(file, hook);
  fs.chmodSync(file, 0o755);
  const r = await cli(dir, ['hooks', 'install', '--git']);
  assert.equal(r.code, 1);
  assert.match(r.err, /unverified/);
  assert.match((await cli(dir, ['doctor'])).out, /WARN\s+git pre-commit runs lockin check \(your own hook; unverified/);
});

test('R19-2: a local file named by its extended-length spelling is still the holdout (Windows)', { skip: !WIN && 'Windows paths' }, (t) => {
  const { vault, cwd } = layout();
  const seen = watchShare(t);
  const read = (file_path) => guardDecision({ tool_name: 'Read', tool_input: { file_path } }, { holdout: [vault], cwd }).block;
  const file = path.join(vault, 'scenarios.json');
  assert.equal(read(file), true);
  assert.equal(read(path.toNamespacedPath(file)), true, '\\\\?\\C:\\...');
  assert.equal(read(`\\\\.\\${file}`), true, '\\\\.\\C:\\...');
  assert.equal(read(path.toNamespacedPath(path.join(cwd, 'src'))), false, 'the checkout stays readable');
  assert.equal(read('\\\\?\\UNC\\fileserver\\share\\x'), false);
  assert.deepEqual(seen, [], 'the long UNC form is a share too');
});

test('R19-2b: a POSIX path with repeated leading separators is a local path', { skip: WIN && 'POSIX paths' }, () => {
  const { vault, cwd } = layout();
  const read = (file_path) => guardDecision({ tool_name: 'Read', tool_input: { file_path } }, { holdout: [vault], cwd }).block;
  assert.equal(read(`//${vault}/scenarios.json`), true);
  assert.equal(read(`/${vault}/scenarios.json`), true, 'exactly two leading separators');
  assert.equal(read(`///${vault.slice(1)}//scenarios.json`), true);
  assert.equal(read(`//${vault}-old/x`), false);
});

test('R19-3: a share is never looked up: Glob base, configured holdout, holdout spellings (Windows)', { skip: !WIN && 'UNC paths are Windows paths' }, (t) => {
  const { vault, cwd } = layout();
  const seen = watchShare(t);
  const glob = (pattern, p, holdout = [vault]) => guardDecision({ tool_name: 'Glob', tool_input: { pattern, path: p } }, { holdout, cwd }).block;
  assert.equal(glob('docs/*.md', '\\\\fileserver\\share'), false);
  assert.equal(glob('qa/*.json', '\\\\fileserver\\share', ['\\\\fileserver\\share\\qa']), true, 'matched as written');
  const read = (file_path, holdout) => guardDecision({ tool_name: 'Read', tool_input: { file_path } }, { holdout, cwd }).block;
  assert.equal(read(path.join(cwd, 'src', 'x.mjs'), ['\\\\fileserver\\qa']), false);
  assert.ok(holdoutSpellings({ LOCKIN_HOLDOUT: '\\\\fileserver\\qa' }, cwd).includes('\\\\fileserver\\qa'));
  assert.deepEqual(seen, []);
});

test('R19-4: a home-relative Glob base is expanded once, for the base and the pattern', () => {
  const { base, vault } = layout();
  const glob = (pattern, p) => guardDecision({ tool_name: 'Glob', tool_input: { pattern, path: p } }, { holdout: [vault], cwd: path.join(base, 'repo'), home: base }).block;
  assert.equal(glob('QA Vault/*.json', '~'), true, 'base ~');
  assert.equal(glob('QA Vault/*.json', base), true, 'the same base, absolute');
  assert.equal(glob('QA Vault-old/*', '~'), false, 'a sibling stays readable');
});

test('R19-5: an absolute holdout path that only a comment mentions blocks nothing', () => {
  const { vault, cwd } = layout();
  const decide = (tool_name, command) => guardDecision({ tool_name, tool_input: { command } }, { holdout: [vault], cwd }).block;
  assert.equal(decide('Bash', `# scenarios live in ${vault}\necho ready`), false);
  assert.equal(decide('PowerShell', `# scenarios live in ${vault}\nWrite-Output ready`), false);
  assert.equal(decide('PowerShell', `<# ${vault} #> Write-Output ready`), false);
  assert.equal(decide('Bash', `cat "${vault}/scenarios.json"`), true, 'outside a comment');
  assert.equal(decide('PowerShell', `Get-Content "${vault}\\scenarios.json" # read`), true);
});

test('R19-6: the shipped verify instructions name the Windows batch-file exception', () => {
  for (const f of ['template/factory/stages/03-slice/CONTEXT.md', 'skills/lockin-plan/SKILL.md', 'DOCTRINE.md']) {
    const line = fs.readFileSync(path.join(ROOT, f), 'utf8').split('\n').find((l) => /no shell/.test(l));
    assert.ok(line, f);
    assert.match(line, /cmd\.exe/, f);
  }
});
