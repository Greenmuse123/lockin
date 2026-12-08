// Regression tests for the twelfth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { commitDrift, treeFingerprint } from '../src/lib/fingerprint.mjs';
import { loadHoldout } from '../src/lib/holdout.mjs';
import { runsLockinCheck } from '../src/commands/factory.mjs';
import { SLICES, cli, git, repo, runDir, tmpDir, write } from './helpers.mjs';

const WIN = process.platform === 'win32';
const gitRepo = () => {
  const dir = tmpDir();
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'lockin test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'config', 'core.autocrlf', 'false');
  return dir;
};
const bytes = (dir, rel, s) => fs.writeFileSync(path.join(dir, rel), Buffer.from(s, 'latin1'));
const proven = (dir) => treeFingerprint(dir, undefined, { gitIds: true }).entries;
const commit = (dir, msg) => { git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', msg); return git(dir, 'rev-parse', 'HEAD'); };

test('R12-1: a leading U+FEFF in a committed name is kept, so a renamed file does not match', () => {
  const dir = gitRepo();
  const bom = '﻿notes.txt';
  fs.writeFileSync(path.join(dir, bom), 'same\n');
  const sha = commit(dir, 'name with a BOM');
  assert.equal(commitDrift(dir, sha, proven(dir)), null, 'the original name matches');
  fs.renameSync(path.join(dir, bom), path.join(dir, 'notes.txt'));
  assert.ok(commitDrift(dir, sha, proven(dir)), 'the renamed file does not');
});

test('R12-2: a working-tree name that is not UTF-8 stops the proof', { skip: WIN && 'Windows file names are UTF-16' }, (t) => {
  const dir = tmpDir();
  try {
    fs.writeFileSync(Buffer.concat([Buffer.from(`${dir}/`), Buffer.from([0xff]), Buffer.from('.txt')]), 'hidden\n');
  } catch (e) {
    if (e.code === 'EILSEQ') return t.skip('this file system (APFS) refuses names that are not UTF-8');
    throw e;
  }
  fs.writeFileSync(path.join(dir, '�.txt'), 'shown\n');
  assert.throws(() => treeFingerprint(dir), /not valid UTF-8/);
});

test('R12-3: core.safecrlf=true with a bare `text` attribute follows the platform checkout ending', () => {
  const dir = gitRepo();
  git(dir, 'config', 'core.safecrlf', 'true');
  write(dir, '.gitattributes', 'g.txt text\n');
  commit(dir, 'attributes');
  bytes(dir, 'g.txt', 'x\r\ny\r\n');
  const entries = proven(dir);
  if (WIN) {
    // git for Windows checks out CRLF (native), so it accepts this file and stores LF.
    const sha = commit(dir, 'CRLF in, LF stored');
    assert.equal(git(dir, 'cat-file', '-p', `${sha}:g.txt`), 'x\ny');
    assert.equal(commitDrift(dir, sha, entries), null);
  } else {
    // native is LF: git refuses the conversion, and lockin offers no LF id.
    assert.throws(() => execFileSync('git', ['add', 'g.txt'], { cwd: dir, stdio: 'ignore' }));
    assert.equal(entries.find((e) => e.path === 'g.txt').gitIdLf, undefined);
  }
});

test('R12-4: a folder below a chain of links that passes through the checkout is refused', () => {
  const root = tmpDir();
  const vault = tmpDir('lockin holdout ');
  write(vault, 'suite/scenarios.json', JSON.stringify({ scenarios: [{ id: 'a', verify: [['node', '-v']] }] }));
  fs.symlinkSync(vault, path.join(root, 'hidden-tests'), 'junction');
  const shortcuts = tmpDir();
  fs.symlinkSync(path.join(root, 'hidden-tests'), path.join(shortcuts, 'qa'), 'junction');
  assert.match(loadHoldout(root, { LOCKIN_HOLDOUT: path.join(shortcuts, 'qa', 'suite') }).error, /inside the repository/);
  assert.equal(loadHoldout(root, { LOCKIN_HOLDOUT: path.join(vault, 'suite') }).error, undefined);
});

test('R12-5: `#!/bin/sh -s` reads stdin instead of the hook, so it is unverified', async () => {
  const exec = 'exec node factory/lockin.mjs check --staged';
  for (const sb of ['#!/bin/sh -s', '#!/bin/sh -es', '#!/bin/bash -c', '#!/bin/sh -i', '#!/bin/bash -l']) {
    assert.equal(runsLockinCheck(`${sb}\n${exec}\n`), false, sb);
  }
  assert.equal(runsLockinCheck(`#!/bin/sh -ex\n${exec}\n`), true);
  const dir = await repo();
  const file = path.join(dir, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(file, `#!/bin/sh -s\n${exec}\n`);
  fs.chmodSync(file, 0o755);
  const r = await cli(dir, ['hooks', 'install', '--git']);
  assert.equal(r.code, 1);
  assert.match(r.err, /unverified/);
  assert.match((await cli(dir, ['doctor'])).out, /WARN\s+git pre-commit runs lockin check \(your own hook; unverified/);
});

test('R12-6: status --json reports drift', async () => {
  const dir = await repo();
  await cli(dir, ['new', '--quick', 'q']);
  write(dir, `${runDir(dir)}/03-slice/slices.json`, JSON.stringify(SLICES, null, 2));
  assert.equal((await cli(dir, ['gate'])).code, 0);
  assert.deepEqual(JSON.parse((await cli(dir, ['status', '--json'])).out).drift, []);
  write(dir, `${runDir(dir)}/03-slice/slices.json`, JSON.stringify(SLICES));
  assert.deepEqual(JSON.parse((await cli(dir, ['status', '--json'])).out).drift, ['03-slice']);
});

test('R12-7: the changelog does not say 06-ship reads git objects only', () => {
  const changelog = fs.readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
  assert.doesNotMatch(changelog, /06-ship reads git objects only/);
  assert.doesNotMatch(changelog, /follows every hop of a chain of links/);
});
