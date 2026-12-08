// Regression tests for the eleventh independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { _lineEndings, commitDrift, treeFingerprint } from '../src/lib/fingerprint.mjs';
import { loadHoldout } from '../src/lib/holdout.mjs';
import { buildContext, runsLockinCheck } from '../src/commands/factory.mjs';
import { loadConfig, openRun } from '../src/lib/factory.mjs';
import { SLICES, cli, git, read, repo, runDir, tmpDir, write } from './helpers.mjs';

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
const only = (entries, p) => entries.filter((e) => e.path === p);

test('R11-1: with core.safecrlf=true, a conversion git would refuse gets no LF id', () => {
  const dir = gitRepo();
  git(dir, 'config', 'core.safecrlf', 'true');
  write(dir, '.gitattributes', '* text=auto eol=lf\n');
  bytes(dir, 'f.txt', 'a\nb\n');
  const lfCommit = commit(dir, 'LF');
  bytes(dir, 'f.txt', 'a\r\nb\n'); // one line changed to CRLF: checkout would not restore it
  assert.throws(() => execFileSync('git', ['add', 'f.txt'], { cwd: dir, stdio: 'ignore' }), 'git itself refuses this add');
  assert.match(commitDrift(dir, lfCommit, only(proven(dir), 'f.txt')), /f\.txt differs from the commit/);

  // A round trip git accepts still matches: CRLF out, no lone LF.
  const ok = gitRepo();
  git(ok, 'config', 'core.safecrlf', 'true');
  write(ok, '.gitattributes', 'g.txt text eol=crlf\n');
  bytes(ok, 'g.txt', 'x\r\ny\r\n');
  const entries = proven(ok);
  assert.equal(commitDrift(ok, commit(ok, 'crlf'), entries), null);
});

test('R11-2: a commit with a file name that is not UTF-8 is not compared by its lossy decoding', () => {
  const dir = gitRepo();
  bytes(dir, 'seed.txt', 'x\n');
  commit(dir, 'seed');
  const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: dir, input: 'same\n' }).toString().trim();
  const record = Buffer.concat([Buffer.from(`100644 blob ${blob}\t`), Buffer.from([0xff]), Buffer.from('.txt'), Buffer.from([0])]);
  const tree = execFileSync('git', ['mktree', '-z'], { cwd: dir, input: record }).toString().trim();
  const sha = execFileSync('git', ['commit-tree', tree, '-m', 'odd name'], { cwd: dir }).toString().trim();
  const entries = [{ path: '�.txt', repo: '', kind: 'file', exec: false, sha: 'x', gitId: blob }];
  assert.match(commitDrift(dir, sha, entries), /not valid UTF-8/);
});

test('R11-3: the interpreter line is read: `#!/bin/sh -n` is unverified, `-e` counts', async () => {
  const exec = 'exec node factory/lockin.mjs check --staged';
  const bare = 'node factory/lockin.mjs check --staged';
  assert.equal(runsLockinCheck(`#!/bin/sh -n\n${exec}\n`), false);
  assert.equal(runsLockinCheck(`#!/usr/bin/python3\n${exec}\n`), false);
  assert.equal(runsLockinCheck(`#!/bin/sh -e\n${bare}\nnpm test\n`), true);
  assert.equal(runsLockinCheck(`#!/usr/bin/env bash\n${exec}\n`), true);
  assert.equal(runsLockinCheck(`#!/bin/sh\n${exec}\n`), true);
  const dir = await repo();
  const file = path.join(dir, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(file, `#!/bin/sh -n\n${exec}\n`);
  fs.chmodSync(file, 0o755);
  const r = await cli(dir, ['hooks', 'install', '--git']);
  assert.equal(r.code, 1);
  assert.match(r.err, /unverified/);
  assert.match((await cli(dir, ['doctor'])).out, /WARN\s+git pre-commit runs lockin check \(your own hook; unverified/);
});

test('R11-4: a shortcut to a link inside the checkout that leads outside is refused', () => {
  const root = tmpDir();
  const vault = tmpDir('lockin holdout ');
  write(vault, 'scenarios.json', JSON.stringify({ scenarios: [{ id: 'a', verify: [['node', '-v']] }] }));
  fs.symlinkSync(vault, path.join(root, 'hidden-tests'), 'junction');
  const shortcuts = tmpDir();
  fs.symlinkSync(path.join(root, 'hidden-tests'), path.join(shortcuts, 'qa'), 'junction');
  assert.match(loadHoldout(root, { LOCKIN_HOLDOUT: path.join(shortcuts, 'qa') }).error, /inside the repository/);
  assert.equal(loadHoldout(root, { LOCKIN_HOLDOUT: vault }).error, undefined);
});

test('R11-5: the paths that reach the git process itself are the CRLF files, and only those', () => {
  const dir = gitRepo();
  write(dir, '.gitattributes', '* text=auto\n');
  bytes(dir, 'a.txt', 'a\r\n');
  bytes(dir, 'b.txt', 'b\n');
  const seen = [];
  const real = _lineEndings.exec;
  _lineEndings.exec = (cmd, argv, opts) => { seen.push(argv.slice(argv.indexOf('--') + 1)); return real(cmd, argv, opts); };
  try {
    proven(dir);
  } finally {
    _lineEndings.exec = real;
  }
  assert.deepEqual(seen, [['a.txt']]);
});

test('R11-6: an absolute spelling of a skipped stage folder is skipped too', async () => {
  const dir = await repo();
  await cli(dir, ['new', '--quick', 'q']);
  write(dir, `${runDir(dir)}/03-slice/slices.json`, JSON.stringify(SLICES, null, 2));
  await cli(dir, ['gate']);
  fs.rmSync(path.join(dir, runDir(dir), '02-spec'), { recursive: true, force: true });
  const contract = 'factory/stages/04-build/CONTEXT.md';
  const absolute = path.join(dir, runDir(dir), '02-spec').replace(/\\/g, '/');
  write(dir, contract, read(dir, contract).replace('  - {run}/02-spec/spec.md', `  - ${absolute}`));
  const ctx = buildContext(dir, loadConfig(dir), openRun(dir), '04-build');
  assert.ok(typeof ctx === 'string' ? ctx : ctx.text);
});

test('R11-7/8: the docs claim no more than the code does', () => {
  const changelog = fs.readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
  assert.doesNotMatch(changelog, /any file size/);
  const readme = fs.readFileSync(new URL('../docs/REFERENCE.md', import.meta.url), 'utf8');
  assert.doesNotMatch(readme, /drift blocks every command until/);
  assert.match(readme, /`status` still reports it/);
});
