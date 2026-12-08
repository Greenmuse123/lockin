// Regression tests for the fifteenth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadHoldout } from '../src/lib/holdout.mjs';
import { guardDecision, runsLockinCheck } from '../src/commands/factory.mjs';
import { cli, repo, tmpDir, write } from './helpers.mjs';

const WIN = process.platform === 'win32';
const suite = JSON.stringify({ scenarios: [{ id: 'a', verify: [['node', '-v']] }] });

test('R15-1: the guard command refuses the holdout by the spelling the variable holds', async () => {
  const dir = await repo();
  const base = tmpDir('lockin holdout ');
  write(base, 'qa/hidden/scenarios.json', suite);
  fs.mkdirSync(path.join(base, 'qa', 'staging'));
  fs.mkdirSync(path.join(base, 'qa', 'hidden-docs'));
  const configured = [base, 'qa', 'staging', '..', 'hidden'].join(path.sep);
  const env = { LOCKIN_HOLDOUT: configured };
  const read = async (p) => (await cli(dir, ['guard'], { env, stdin: JSON.stringify({ tool_name: 'Read', tool_input: { file_path: p } }) })).code;
  assert.equal(await read(`${configured}${path.sep}scenarios.json`), 2, 'as written in the variable');
  assert.equal(await read(path.join(fs.realpathSync.native(base), 'qa', 'hidden', 'scenarios.json')), 2, 'canonical');
  assert.equal(await read(path.join(base, 'qa', 'hidden-docs', 'notes.md')), 0, 'a sibling that shares the prefix');
});

test('R15-2: exec behind an assignment or a command prefix is unverified, in install and doctor', async () => {
  const check = 'exec node factory/lockin.mjs check --staged';
  for (const pre of ['HOOK_STAGE=pre-commit exec ./shared-hook', 'A=1 B=2 exec ./shared-hook', 'MSG="a b" exec ./shared-hook', 'command exec ./shared-hook', 'X=1 . ./shared.sh', 'true && STAGE=x exec ./shared-hook']) {
    assert.equal(runsLockinCheck(`#!/bin/sh\n${pre}\n${check}\n`), false, pre);
  }
  assert.equal(runsLockinCheck(`#!/bin/sh\nHOOK_STAGE=pre-commit\nexport HOOK_STAGE\n${check}\n`), true, 'a plain assignment is fine');
  for (const pre of ['HOOK_STAGE=pre-commit exec ./shared-hook', 'command exec ./shared-hook']) {
    const dir = await repo();
    const file = path.join(dir, '.git', 'hooks', 'pre-commit');
    fs.writeFileSync(file, `#!/bin/sh\n${pre}\n${check}\n`);
    fs.chmodSync(file, 0o755);
    const r = await cli(dir, ['hooks', 'install', '--git']);
    assert.equal(r.code, 1, pre);
    assert.match(r.err, /unverified/);
    assert.match((await cli(dir, ['doctor'])).out, /WARN\s+git pre-commit runs lockin check \(your own hook; unverified/);
  }
});

test('R15-3: the guard matches the holdout at a path-component boundary', () => {
  const vault = tmpDir('lockin holdout ');
  const v = vault.replace(/\\/g, '/');
  const block = (tool_name, tool_input) => guardDecision({ tool_name, tool_input }, { holdout: [vault] }).block;
  assert.equal(block('Read', { file_path: `${vault}-docs/readme.md` }), false, 'a sibling sharing the prefix');
  assert.equal(block('Bash', { command: `cat "${v}-docs/readme.md"` }), false);
  assert.equal(block('Read', { file_path: path.join(vault, 'scenarios.json') }), true);
  assert.equal(block('Glob', { pattern: '*.json', path: vault }), true, 'the folder itself');
  assert.equal(block('Bash', { command: `cat "${v}/scenarios.json"` }), true);
  assert.equal(block('Bash', { command: `ls "${v}"` }), true);
});

test('R15-4: an outside holdout whose spelling looks like the checkout lexically is accepted', { skip: WIN && 'Windows applies `..` lexically' }, () => {
  const work = tmpDir();
  const checkout = path.join(work, 'repo');
  fs.mkdirSync(checkout);
  const vault = tmpDir('lockin holdout ');
  write(vault, 'repo/scenarios.json', suite);
  fs.mkdirSync(path.join(vault, 'releases'));
  fs.symlinkSync(path.join(vault, 'releases'), path.join(work, 'current'));
  const r = loadHoldout(checkout, { LOCKIN_HOLDOUT: `${work}/current/../repo` });
  assert.equal(r.error, undefined, r.error);
  assert.equal(r.dir, fs.realpathSync.native(path.join(vault, 'repo')));
});

test('R15-5: a walk that stops early is refused even when the folder resolves', (t) => {
  const root = tmpDir();
  const vault = tmpDir('lockin holdout ');
  write(vault, 'scenarios.json', suite);
  // The folder as written and as resolved: macOS temp folders sit behind a symlink (/var -> /private/var).
  const targets = new Set([path.resolve(vault), fs.realpathSync(vault)]);
  const lstat = fs.lstatSync;
  // A folder on the way the walk can't inspect (as a permission error would).
  t.after(() => { fs.lstatSync = lstat; });
  fs.lstatSync = (p, ...rest) => {
    if (targets.has(path.resolve(String(p)))) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    return lstat(p, ...rest);
  };
  const r = loadHoldout(root, { LOCKIN_HOLDOUT: vault });
  fs.lstatSync = lstat;
  assert.match(r.error, /checked all the way/);
  assert.equal(loadHoldout(root, { LOCKIN_HOLDOUT: vault }).error, undefined);
});
