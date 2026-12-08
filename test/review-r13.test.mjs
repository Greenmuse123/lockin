// Regression tests for the thirteenth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { commitDrift, treeFingerprint } from '../src/lib/fingerprint.mjs';
import { loadHoldout, spellings } from '../src/lib/holdout.mjs';
import { runsLockinCheck } from '../src/commands/factory.mjs';
import { cli, git, repo, tmpDir, write } from './helpers.mjs';

const WIN = process.platform === 'win32';
const suite = (id) => JSON.stringify({ scenarios: [{ id, verify: [['node', '-v']] }] });

test('R13-1: a holdout path that resolves through a name that is not UTF-8 is refused', { skip: WIN && 'Windows file names are UTF-16' }, (t) => {
  const root = tmpDir();
  const base = tmpDir('lockin holdout ');
  const odd = Buffer.concat([Buffer.from(`${base}/`), Buffer.from([0xff])]);
  try {
    fs.mkdirSync(odd);
  } catch (e) {
    if (e.code === 'EILSEQ') return t.skip('this file system (APFS) refuses names that are not UTF-8');
    throw e;
  }
  fs.writeFileSync(Buffer.concat([odd, Buffer.from('/scenarios.json')]), suite('real'));
  write(base, '�/scenarios.json', suite('sibling')); // what a lossy decoding would open instead
  const links = tmpDir();
  fs.symlinkSync(odd, path.join(links, 'qa'));
  assert.match(loadHoldout(root, { LOCKIN_HOLDOUT: path.join(links, 'qa') }).error, /not valid UTF-8/);
});

test('R13-2: `..` in a link target is applied after the links before it, as the kernel does', { skip: WIN && 'needs POSIX symlinks with relative targets' }, () => {
  const repoDir = tmpDir();
  const vault = tmpDir('lockin holdout ');
  write(vault, 'scenarios.json', suite('a'));
  fs.mkdirSync(path.join(repoDir, 'releases'));
  fs.symlinkSync(vault, path.join(repoDir, 'hidden'));
  const work = tmpDir();
  fs.symlinkSync(path.join(repoDir, 'releases'), path.join(work, 'current'));
  fs.symlinkSync(`${work}/current/../hidden`, path.join(work, 'qa'));
  assert.equal(fs.realpathSync.native(path.join(work, 'qa')), fs.realpathSync.native(vault), 'the kernel reaches the vault through the repo');
  assert.ok(spellings(path.join(work, 'qa')).some((p) => fs.existsSync(p) && fs.realpathSync.native(p) === fs.realpathSync.native(vault) && fs.lstatSync(p).isSymbolicLink() && p.startsWith(fs.realpathSync.native(repoDir))), 'the walk visits the link inside the repo');
  assert.match(loadHoldout(repoDir, { LOCKIN_HOLDOUT: path.join(work, 'qa') }).error, /inside the repository/);
  // The same `..` written in the configured path.
  assert.match(loadHoldout(repoDir, { LOCKIN_HOLDOUT: `${work}/current/../hidden` }).error, /inside the repository/);
  assert.equal(loadHoldout(repoDir, { LOCKIN_HOLDOUT: vault }).error, undefined);
});

test('R13-2b: a link chain with a folder below it is still refused with junctions (Windows too)', () => {
  const root = tmpDir();
  const vault = tmpDir('lockin holdout ');
  write(vault, 'deep/suite/scenarios.json', suite('a'));
  fs.symlinkSync(vault, path.join(root, 'hidden-tests'), 'junction');
  const shortcuts = tmpDir();
  fs.symlinkSync(path.join(root, 'hidden-tests'), path.join(shortcuts, 'qa'), 'junction');
  assert.match(loadHoldout(root, { LOCKIN_HOLDOUT: path.join(shortcuts, 'qa', 'deep', 'suite') }).error, /inside the repository/);
  assert.equal(loadHoldout(root, { LOCKIN_HOLDOUT: path.join(vault, 'deep', 'suite') }).error, undefined);
});

test('R13-3: a condition continued onto the check line (`&&` at the end of a line) is unverified', async () => {
  const check = 'exec node factory/lockin.mjs check --staged';
  for (const op of ['&&', '||', '|', '&& # optional']) {
    assert.equal(runsLockinCheck(`#!/bin/sh\n[ -f .enable-checks ] ${op}\n  ${check.trim()}\nexit 0\n`), false, op);
    assert.equal(runsLockinCheck(`#!/bin/sh\n[ -f .enable-checks ] ${op}\n${check}\n`), false, `${op} unindented`);
  }
  assert.equal(runsLockinCheck(`#!/bin/sh\necho start && echo ok\n${check}\n`), true, 'a finished && line is fine');
  const dir = await repo();
  const file = path.join(dir, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(file, `#!/bin/sh\n[ -f .enable-checks ] &&\n${check}\nexit 0\n`);
  fs.chmodSync(file, 0o755);
  const r = await cli(dir, ['hooks', 'install', '--git']);
  assert.equal(r.code, 1);
  assert.match(r.err, /unverified/);
  assert.match((await cli(dir, ['doctor'])).out, /WARN\s+git pre-commit runs lockin check \(your own hook; unverified/);
});

test('R13-4: the not-UTF-8 fixtures skip only where the file system refuses the name', () => {
  for (const f of ['review-r12.test.mjs', 'review-r13.test.mjs']) {
    const src = fs.readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.match(src, /e\.code === 'EILSEQ'\) return t\.skip/, f);
  }
});

test('R13-5: core.eol=native written out is the platform ending too', () => {
  const dir = tmpDir();
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'lockin test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'config', 'core.autocrlf', 'false');
  git(dir, 'config', 'core.safecrlf', 'true');
  git(dir, 'config', 'core.eol', 'native');
  write(dir, '.gitattributes', 'g.txt text\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'attributes');
  fs.writeFileSync(path.join(dir, 'g.txt'), 'x\r\ny\r\n');
  const entries = treeFingerprint(dir, undefined, { gitIds: true }).entries;
  if (WIN) {
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'CRLF in, LF stored');
    assert.equal(commitDrift(dir, git(dir, 'rev-parse', 'HEAD'), entries), null);
  } else {
    assert.equal(entries.find((e) => e.path === 'g.txt').gitIdLf, undefined);
  }
});
