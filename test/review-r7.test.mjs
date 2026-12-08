// Regression tests for the seventh independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { appendEvent, readLedger } from '../src/lib/ledger.mjs';
import { commitDrift, treeFingerprint } from '../src/lib/fingerprint.mjs';
import { _staged, stagedCheck } from '../src/lib/checks.mjs';
import { runsLockinCheck } from '../src/commands/factory.mjs';
import { GRILL, advanceTo, cli, git, read, repo, runDir, tmpDir, write } from './helpers.mjs';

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

test('R7-1: when the staged blob already has CRLF, git keeps CRLF, so an LF commit is different content', () => {
  const dir = gitRepo();
  bytes(dir, 'fixture.txt', 'a\nb\n');
  const lfCommit = commit(dir, 'LF, before any attributes');
  bytes(dir, 'fixture.txt', 'a\r\nb\r\n');
  commit(dir, 'CRLF committed as is'); // no conversion rule yet: the index now holds CRLF
  write(dir, '.gitattributes', '* text=auto\n');
  commit(dir, 'turn on text=auto'); // git add keeps CRLF for fixture.txt: its staged blob has CR
  assert.match(commitDrift(dir, lfCommit, proven(dir).filter((e) => e.path === 'fixture.txt')), /fixture\.txt differs from the commit/);
  // The commit git really makes from these bytes still matches.
  assert.equal(commitDrift(dir, git(dir, 'rev-parse', 'HEAD'), proven(dir)), null);
});

test('R7-1b: the LF blob id is git\'s own, for any bytes', () => {
  const dir = gitRepo();
  write(dir, '.gitattributes', '* text\n');
  bytes(dir, 'mixed.txt', '\r\n\r\nx\r\r\ny\r\n'); // leading, doubled and lone CRs
  const sha = commit(dir, 'converted by git');
  assert.equal(commitDrift(dir, sha, proven(dir)), null);
});

test('R7-2: a legacy builder logged after 04 passed is still a builder, through gate 05', async () => {
  const dir = await repo();
  const rd = await advanceTo(dir, '05-prove');
  const ledger = path.join(dir, rd, 'ledger.ndjson');
  const cfg = JSON.parse(read(dir, 'factory/config.json'));
  cfg.requireDispatchedVerifier = false;
  write(dir, 'factory/config.json', JSON.stringify(cfg, null, 2));
  // An old dispatcher wrote its transcript into 04-build when it started, and logged the record (with no
  // stage) only when the model exited, after it had already passed gate 04.
  write(dir, `${rd}/04-build/dispatch-01-builder.log`, 'built it\n');
  appendEvent(ledger, { run: path.basename(rd), type: 'dispatch', role: 'builder', model: 'acme/alpha', code: 0, stage: '04-build' });
  appendEvent(ledger, { run: path.basename(rd), type: 'dispatch', role: 'builder', model: 'acme/legacy', code: 0, transcript: 'dispatch-01-builder.log' });
  const hash = (await cli(dir, ['prove'])).out.match(/proof ([0-9a-f]{64})/)[1];
  write(dir, `${rd}/05-prove/proof.md`, '# Proof\n- looked\n');
  // The declared builder is the other one; only the late legacy record makes acme/legacy a builder.
  write(dir, `${rd}/05-prove/verdict.json`, JSON.stringify({ verdict: 'SHIP', proof: hash, builder_model: 'acme/alpha', verifier_model: 'acme/legacy' }));
  assert.match((await cli(dir, ['gate'])).err, /independence: verifier "acme\/legacy" also built this run/);
  write(dir, `${rd}/05-prove/verdict.json`, JSON.stringify({ verdict: 'SHIP', proof: hash, builder_model: 'acme/legacy', verifier_model: 'acme/beta' }));
  assert.equal((await cli(dir, ['gate'])).code, 3, 'the legacy builder is accepted as the builder');
});

test('R7-3: a hook that can exit successfully before the check is unverified, in install and doctor', async () => {
  const check = 'node factory/lockin.mjs check --staged || exit 1';
  assert.equal(runsLockinCheck(`#!/bin/sh\ntest -f .enable-local-checks || exit 0\n${check}\n`), false);
  assert.equal(runsLockinCheck(`#!/bin/sh\n[ -n "$SKIP" ] && exit\n${check}\n`), false);
  assert.equal(runsLockinCheck('#!/bin/sh\nnode factory/lockin.mjs check --staged || true\n'), false);
  assert.equal(runsLockinCheck('#!/bin/sh\nnode factory/lockin.mjs check --staged\nnpm test\n'), false, 'a bare check followed by more commands does not stop the commit');
  assert.equal(runsLockinCheck('#!/bin/sh\nset -eu\nnode factory/lockin.mjs check --staged\nnpm test\n'), true);
  assert.equal(runsLockinCheck(`#!/bin/sh\nnpm run lint || exit 1\n${check}\n`), true, 'failing early still blocks the commit');
  const dir = await repo();
  const file = path.join(dir, '.git', 'hooks', 'pre-commit');
  const hook = `#!/bin/sh\ntest -f .enable-local-checks || exit 0\n${check}\n`;
  fs.writeFileSync(file, hook);
  fs.chmodSync(file, 0o755);
  const r = await cli(dir, ['hooks', 'install', '--git']);
  assert.equal(r.code, 1);
  assert.match(r.err, /unverified/);
  assert.equal(fs.readFileSync(file, 'utf8'), hook);
  assert.match((await cli(dir, ['doctor'])).out, /WARN\s+git pre-commit runs lockin check \(your own hook; unverified/);
});

test('R7-5: check --staged reads evidence in bounded batches, streams big blobs, and skips transcripts', async () => {
  const dir = await repo();
  const rd = await advanceTo(dir, '06-ship');
  write(dir, `${rd}/05-prove/dispatch-99-verifier-huge.log`, 'x'.repeat(200_000)); // a large transcript
  git(dir, 'add', '-A');
  const saved = _staged.batchBytes;
  _staged.batchBytes = 300;
  _staged.reads.length = 0;
  _staged.fetched.length = 0;
  _staged.record = true;
  try {
    const r = stagedCheck().run(dir);
    assert.equal(r.ok, true, r.message);
  } finally {
    _staged.batchBytes = saved;
    _staged.record = false;
  }
  assert.ok(_staged.reads.length > 1, 'more than one read');
  assert.ok(_staged.reads.every((n) => n <= 300), `every batch within the bound: ${_staged.reads}`);
  assert.ok(_staged.reads.includes(0), 'a blob over the bound (the proof manifest) was streamed to disk');
  const total = _staged.reads.reduce((a, b) => a + b, 0);
  assert.ok(total < 200_000, 'the transcript was never read');
  assert.ok(_staged.fetched.length && _staged.fetched.every((p) => !p.endsWith('.log')), 'no transcript fetched, batched or streamed');
});

test('R7-7: a blank CURRENT fails, staged and in CI', async () => {
  const dir = await repo();
  await cli(dir, ['new', 'x']);
  write(dir, 'factory/runs/CURRENT', '\n');
  assert.match((await cli(dir, ['check'])).out, /CURRENT is empty/);
  git(dir, 'add', '-A');
  assert.match((await cli(dir, ['check', '--staged'])).out, /as staged: .*CURRENT is empty/);
});

test('R7-9: a stage folder that is a symlink is refused at the gate, before the validator', async (t) => {
  if (process.platform === 'win32') { t.skip('symlinks need privileges on Windows'); return; }
  const dir = await repo();
  await cli(dir, ['new', 'linked']);
  const rd = runDir(dir);
  write(dir, 'docs/grill/grill.md', GRILL);
  fs.rmSync(path.join(dir, rd, '01-grill'), { recursive: true, force: true });
  fs.symlinkSync(path.join(dir, 'docs/grill'), path.join(dir, rd, '01-grill'));
  const g = await cli(dir, ['gate']);
  assert.equal(g.code, 1);
  assert.match(g.err, /01-grill is a symlink/);
  assert.equal(readLedger(path.join(dir, rd, 'ledger.ndjson')).filter((e) => e.type === 'gate_pass').length, 0);
  git(dir, 'add', '-A');
  assert.match((await cli(dir, ['check', '--staged'])).out, /01-grill is staged as a symlink/);
});
