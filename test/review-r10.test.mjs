// Regression tests for the tenth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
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

test('R10-1: GIT_LITERAL_PATHSPECS in the environment does not hide the staged CRLF', () => {
  const dir = gitRepo();
  bytes(dir, 'fixture.txt', 'a\nb\n');
  const lfCommit = commit(dir, 'LF');
  bytes(dir, 'fixture.txt', 'a\r\nb\r\n');
  commit(dir, 'CRLF committed as is');
  write(dir, '.gitattributes', '* text=auto\n');
  commit(dir, 'text=auto; git keeps CRLF here');
  bytes(dir, 'new.txt', 'x\r\ny\r\n'); // new text: git converts it
  process.env.GIT_LITERAL_PATHSPECS = '1';
  let entries;
  try {
    entries = proven(dir);
  } finally {
    delete process.env.GIT_LITERAL_PATHSPECS;
  }
  assert.match(commitDrift(dir, lfCommit, only(entries, 'fixture.txt')), /fixture\.txt differs from the commit/);
  // git's real classification reached lockin (a lost record would refuse the commit git makes).
  assert.equal(commitDrift(dir, commit(dir, 'add new.txt'), entries), null);
});

test('R10-2: `text=set` is ignored as git ignores it, and core.autocrlf=yes is a true', () => {
  const dir = gitRepo();
  write(dir, '.gitattributes', 'fixture.txt text=set\n');
  bytes(dir, 'fixture.txt', 'a\nb\n');
  const lfCommit = commit(dir, 'LF');
  bytes(dir, 'fixture.txt', 'a\r\nb\r\n');
  const kept = commit(dir, 'git keeps CRLF: text=set is not a rule');
  assert.match(commitDrift(dir, lfCommit, only(proven(dir), 'fixture.txt')), /fixture\.txt differs from the commit/);
  assert.equal(commitDrift(dir, kept, proven(dir)), null);

  const yes = gitRepo();
  git(yes, 'config', 'core.autocrlf', 'yes');
  bytes(yes, 'notes.txt', 'a\r\nb\r\n');
  const converted = commit(yes, 'git normalizes under autocrlf=yes');
  assert.equal(git(yes, 'cat-file', '-p', `${converted}:notes.txt`), 'a\nb');
  assert.equal(commitDrift(yes, converted, proven(yes)), null);
});

test('R10-3: many long file names are classified in calls bounded by command-line length', () => {
  const dir = gitRepo();
  write(dir, '.gitattributes', '* text=auto\n');
  const names = [];
  for (let i = 0; i < 300; i++) {
    const n = `f${String(i).padStart(3, '0')}-${'n'.repeat(120)}.txt`;
    names.push(n);
    bytes(dir, n, 'a\r\nb\r\n');
  }
  bytes(dir, 'plain.txt', 'no crlf\n');
  _lineEndings.queried.length = 0;
  _lineEndings.record = true;
  const entries = proven(dir);
  _lineEndings.record = false;
  assert.ok(_lineEndings.queried.length > 1, 'more than one call');
  for (const chunk of _lineEndings.queried) assert.ok(chunk.reduce((n, p) => n + p.length + 3, 0) <= 6000);
  assert.deepEqual(_lineEndings.queried.flat().sort(), names);
  assert.ok(entries.filter((e) => names.includes(e.path)).every((e) => e.gitIdLf), 'untracked text under text=auto converts');
});

test('R10-4: a holdout reached through an alias of the checkout and a link inside it is refused', () => {
  const root = tmpDir();
  const outside = tmpDir('lockin holdout ');
  write(outside, 'scenarios.json', JSON.stringify({ scenarios: [{ id: 'a', verify: [['node', '-v']] }] }));
  fs.symlinkSync(outside, path.join(root, 'hidden-tests'), 'junction');
  const aliases = tmpDir();
  const alias = path.join(aliases, 'shortcut');
  fs.symlinkSync(root, alias, 'junction'); // the same checkout under another name
  assert.match(loadHoldout(root, { LOCKIN_HOLDOUT: path.join(alias, 'hidden-tests') }).error, /inside the repository/);
  assert.equal(loadHoldout(root, { LOCKIN_HOLDOUT: outside }).error, undefined);
});

test('R10-5: syntax-check mode (set -n, -o noexec) makes a hook unverified, in install and doctor', async () => {
  const check = 'exec node factory/lockin.mjs check --staged';
  for (const set of ['set -n', 'set -en', 'set -o noexec', 'set -eo noexec']) {
    assert.equal(runsLockinCheck(`#!/bin/sh\n${set}\n${check}\n`), false, set);
  }
  assert.equal(runsLockinCheck(`#!/bin/sh\nset +n\n${check}\n`), true);
  const dir = await repo();
  const file = path.join(dir, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(file, `#!/bin/sh\nset -n\n${check}\n`);
  fs.chmodSync(file, 0o755);
  const r = await cli(dir, ['hooks', 'install', '--git']);
  assert.equal(r.code, 1);
  assert.match(r.err, /unverified/);
  assert.match((await cli(dir, ['doctor'])).out, /WARN\s+git pre-commit runs lockin check \(your own hook; unverified/);
});

test('R10-6: a skipped stage folder named as an input is skipped with or without a trailing slash', async () => {
  for (const spelling of ['{run}/02-spec', '{run}/02-spec/', './{run}/02-spec']) {
    const dir = await repo();
    await cli(dir, ['new', '--quick', 'q']);
    write(dir, `${runDir(dir)}/03-slice/slices.json`, JSON.stringify(SLICES, null, 2));
    await cli(dir, ['gate']);
    fs.rmSync(path.join(dir, runDir(dir), '02-spec'), { recursive: true, force: true }); // as after a clone
    const contract = 'factory/stages/04-build/CONTEXT.md';
    write(dir, contract, read(dir, contract).replace('  - {run}/02-spec/spec.md', `  - ${spelling}`));
    const ctx = buildContext(dir, loadConfig(dir), openRun(dir), '04-build');
    assert.ok(typeof ctx === 'string' ? ctx : ctx.text, spelling);
  }
});
