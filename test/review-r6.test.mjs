// Regression tests for the sixth independent code review (one test per finding).
import { spawn } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { _lock, appendEvent, readLedger, verifyChain } from '../src/lib/ledger.mjs';
import { commitDrift, gitSeesBinary, treeFingerprint } from '../src/lib/fingerprint.mjs';
import { builderDispatches } from '../src/lib/factory.mjs';
import { _staged, stagedCheck } from '../src/lib/checks.mjs';
import { runsLockinCheck } from '../src/commands/factory.mjs';
import { SLICES, advanceTo, cli, git, read, repo, runDir, tmpDir, write } from './helpers.mjs';

const gitRepo = () => {
  const dir = tmpDir();
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'lockin test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'config', 'core.autocrlf', 'false');
  return dir;
};
const proven = (dir) => treeFingerprint(dir, undefined, { gitIds: true }).entries;
const writeBytes = (dir, rel, bytes) => fs.writeFileSync(path.join(dir, rel), Buffer.from(bytes, 'latin1'));

test('R6-1: under text=auto, CRLF bytes git calls binary (a lone CR) must be committed as they are', () => {
  const dir = gitRepo();
  write(dir, '.gitattributes', '* text=auto eol=lf\n');
  writeBytes(dir, 'lone.txt', 'a\rb\nc'); // what git would store for a\nc only if it converted a\rb\r\nc
  writeBytes(dir, 'plain.txt', 'a\nb\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'LF forms');
  const sha = git(dir, 'rev-parse', 'HEAD');
  writeBytes(dir, 'lone.txt', 'a\rb\r\nc');
  writeBytes(dir, 'plain.txt', 'a\r\nb\r\n');
  const drift = commitDrift(dir, sha, proven(dir));
  assert.match(drift, /lone\.txt differs from the commit/);
  assert.doesNotMatch(drift, /plain\.txt/);

  // And what git really does with those bytes agrees: it keeps the lone-CR file exactly as is.
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'as git stores them');
  assert.equal(commitDrift(dir, git(dir, 'rev-parse', 'HEAD'), proven(dir)), null);
  const stored = git(dir, 'cat-file', 'blob', 'HEAD:lone.txt');
  assert.ok(stored.includes('\r\n'), 'git kept the CRLF of a file with a lone CR');

  assert.equal(gitSeesBinary(Buffer.from('a\r\nb\r\n')), false);
  assert.equal(gitSeesBinary(Buffer.from('a\rb\r\n')), true);
  assert.equal(gitSeesBinary(Buffer.from('a\0b\r\n')), true);
});

test('R6-2: builders are read from the stage open at the time, and survive a rewind', () => {
  const run = (events) => ({ events });
  const created = { type: 'run_created' };
  const pass = (stage) => ({ type: 'gate_pass', stage });
  const passTo04 = [pass('01-grill'), pass('02-spec'), pass('03-slice')];
  // A stage-less (legacy) builder record logged while 06 was open did not build anything.
  const late = run([created, ...passTo04, pass('04-build'), pass('05-prove'), { type: 'dispatch', role: 'builder', model: 'b' }]);
  assert.deepEqual(builderDispatches(late), []);
  // One logged while 04 was open did.
  const early = run([created, ...passTo04, { type: 'dispatch', role: 'builder', model: 'a' }]);
  assert.deepEqual(builderDispatches(early).map((e) => e.model), ['a']);
  // A rewind to 04 leaves A's code in place: A is still a builder after B reworks one slice.
  const rework = run([created, ...passTo04, { type: 'dispatch', role: 'builder', stage: '04-build', model: 'a' }, pass('04-build'),
    { type: 'rewind', to: '04-build' }, { type: 'dispatch', role: 'builder', stage: '04-build', model: 'b' }]);
  assert.deepEqual(builderDispatches(rework).map((e) => e.model), ['a', 'b']);
});

test('R6-2b: through the gate, a builder from before a rewind cannot verify', async () => {
  const dir = await repo();
  const rd = await advanceTo(dir, '05-prove');
  const id = path.basename(rd);
  const ledger = path.join(dir, rd, 'ledger.ndjson');
  const cfg = JSON.parse(read(dir, 'factory/config.json'));
  cfg.requireDispatchedVerifier = false;
  write(dir, 'factory/config.json', JSON.stringify(cfg, null, 2));
  appendEvent(ledger, { run: id, type: 'dispatch', role: 'builder', stage: '04-build', model: 'acme/first', code: 0 });
  assert.equal((await cli(dir, ['rewind', '04-build', '--why', 'rework'])).code, 0);
  appendEvent(ledger, { run: id, type: 'dispatch', role: 'builder', stage: '04-build', model: 'acme/second', code: 0 });
  write(dir, 'greet.mjs', 'export const greet = () => "";\n');
  await cli(dir, ['verify', '--slice', SLICES.slices[0].id]);
  write(dir, 'greet.mjs', 'export const greet = (n) => `Hello, ${n}!`;\n');
  await cli(dir, ['verify', '--slice', SLICES.slices[0].id]);
  assert.equal((await cli(dir, ['gate'])).code, 0, 'back to 05');
  const hash = (await cli(dir, ['prove'])).out.match(/proof ([0-9a-f]{64})/)[1];
  write(dir, `${rd}/05-prove/proof.md`, '# Proof\n- looked\n');
  write(dir, `${rd}/05-prove/verdict.json`, JSON.stringify({ verdict: 'SHIP', proof: hash, builder_model: 'acme/second', verifier_model: 'acme/first' }));
  assert.match((await cli(dir, ['gate'])).err, /independence: verifier "acme\/first" also built this run/);
});

test('R6-3: a lock is never broken automatically; two dispatches keep separate transcripts', async () => {
  const dir = tmpDir();
  const ledger = path.join(dir, 'ledger.ndjson');
  appendEvent(ledger, { type: 'run_created', run: 'x' });
  fs.writeFileSync(`${ledger}.lock`, '');
  const old = new Date(Date.now() - 10 * 60 * 1000);
  fs.utimesSync(`${ledger}.lock`, old, old); // looks abandoned, but its owner may only be suspended
  const saved = _lock.timeoutMs;
  _lock.timeoutMs = 200;
  try {
    assert.throws(() => appendEvent(ledger, { type: 'note' }), (e) => e.code === 'E_LEDGER_LOCKED' && /delete .*ledger\.ndjson\.lock/.test(e.fix));
  } finally {
    _lock.timeoutMs = saved;
  }
  assert.ok(fs.existsSync(`${ledger}.lock`));
  assert.equal(readLedger(ledger).length, 1);

  const r = await repo();
  const rd = await advanceTo(r, '05-prove');
  assert.equal((await cli(r, ['prove'])).code, 0);
  const before = fs.readdirSync(path.join(r, rd, '05-prove')).filter((f) => f.endsWith('.log')).length;
  const both = await Promise.all([cli(r, ['dispatch', 'verifier']), cli(r, ['dispatch', 'verifier'])]);
  for (const d of both) assert.equal(d.code, 0, d.err);
  assert.equal(fs.readdirSync(path.join(r, rd, '05-prove')).filter((f) => f.endsWith('.log')).length, before + 2);
  assert.equal(verifyChain(readLedger(path.join(r, rd, 'ledger.ndjson'))).ok, true);
});

test('R6-4: check --staged reads the index in bounded batches', async () => {
  const dir = await repo();
  await advanceTo(dir, '06-ship');
  git(dir, 'add', '-A');
  const saved = _staged.batchBytes;
  _staged.batchBytes = 1; // one blob per read
  try {
    const r = stagedCheck().run(dir);
    assert.equal(r.ok, true, r.message);
  } finally {
    _staged.batchBytes = saved;
  }
});

test('R6-5: a staged CURRENT naming a run that is not staged fails, and so does CI', async () => {
  const dir = await repo();
  await advanceTo(dir, '02-spec');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'first run');
  await cli(dir, ['new', 'second']);
  git(dir, 'add', '-u'); // stages CURRENT, leaves the new run folder untracked
  const staged = await cli(dir, ['check', '--staged']);
  assert.equal(staged.code, 1);
  assert.match(staged.out, /as staged: .*CURRENT names run "002-second"/);
  git(dir, 'commit', '-q', '-m', 'only CURRENT');
  const clone = tmpDir();
  git(clone, 'clone', '-q', dir, '.');
  assert.match((await cli(clone, ['check'])).out, /CURRENT names run "002-second", which is not here/);
});

test('R6-6: a hook that runs the check only conditionally is unverified', async () => {
  assert.equal(runsLockinCheck('#!/bin/sh\nif [ "$CI" = true ]; then\nnode factory/lockin.mjs check --staged || exit 1\nfi\n'), false);
  assert.equal(runsLockinCheck('#!/bin/sh\nif [ "$CI" = true ]; then\n  node factory/lockin.mjs check --staged || exit 1\nfi\n'), false);
  assert.equal(runsLockinCheck('#!/bin/sh\nrun() {\nnode factory/lockin.mjs check --staged\n}\n'), false);
  assert.equal(runsLockinCheck('#!/bin/sh\nset -e\nnode factory/lockin.mjs check --staged || exit 1\nnpm test\n'), true);
  const dir = await repo();
  const file = path.join(dir, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(file, '#!/bin/sh\nif [ "$CI" = true ]; then\n  node factory/lockin.mjs check --staged || exit 1\nfi\n');
  fs.chmodSync(file, 0o755);
  const r = await cli(dir, ['hooks', 'install', '--git']);
  assert.equal(r.code, 1);
  assert.match(r.err, /unverified\); left as is/);
  assert.match(read(dir, '.git/hooks/pre-commit'), /if \[ "\$CI" = true \]/, 'the owner hook is kept');
  assert.match((await cli(dir, ['doctor'])).out, /WARN\s+git pre-commit runs lockin check \(your own hook; unverified/);
});

test('R6-7: the manifest requirement follows the 05 pass in effect', async () => {
  const dir = await repo();
  const rd = await advanceTo(dir, '06-ship');
  const id = path.basename(rd);
  const ledger = path.join(dir, rd, 'ledger.ndjson');
  const proof = readLedger(ledger).filter((e) => e.type === 'proof').pop();
  // An edited manifest is caught by the check, not only at 06.
  const mf = path.join(dir, rd, proof.manifest);
  const original = fs.readFileSync(mf);
  fs.writeFileSync(mf, original.toString().replace(']', ' ]'));
  assert.match((await cli(dir, ['check'])).out, /proof manifest .* was edited/);
  fs.writeFileSync(mf, original);
  // After a rewind, a new proof that has not passed 05 is not held to a manifest yet.
  appendEvent(ledger, { run: id, type: 'rewind', to: '05-prove' });
  appendEvent(ledger, { run: id, type: 'proof', ok: true, fingerprint: 'x', manifest: 'proofs/not-yet.json', manifestHash: 'x' });
  assert.doesNotMatch((await cli(dir, ['check'])).out, /not-yet\.json/);
  // A legacy proof (no manifest) that passed 05 and is waiting to ship is reported with the recovery.
  appendEvent(ledger, { run: id, type: 'proof', ok: true, fingerprint: 'x' });
  appendEvent(ledger, { run: id, type: 'gate_pass', stage: '05-prove' });
  const r = await cli(dir, ['check']);
  assert.equal(r.code, 1);
  assert.match(r.out, /predates sealed manifests.*rewind 05-prove/);
});

test('R6-8: linked evidence is refused at the gate and when staged', async (t) => {
  if (process.platform === 'win32') { t.skip('symlinks need privileges on Windows'); return; }
  const dir = await repo();
  await cli(dir, ['new', 'linked']);
  const rd = runDir(dir);
  write(dir, 'docs/grill.md', read(dir, `${rd}/01-grill/grill.md`));
  fs.rmSync(path.join(dir, rd, '01-grill', 'grill.md'), { force: true });
  fs.symlinkSync(path.relative(path.join(dir, rd, '01-grill'), path.join(dir, 'docs/grill.md')), path.join(dir, rd, '01-grill', 'grill.md'));
  assert.match((await cli(dir, ['gate'])).err, /01-grill\/grill\.md must be a regular file/);
  git(dir, 'add', '-A');
  assert.match((await cli(dir, ['check', '--staged'])).out, /grill\.md is staged as a symlink/);
});

test('R6-9: the credential recovery reaches 06, and a customized contract gets its merge hint', async () => {
  const skill = fs.readFileSync(new URL('../skills/lockin-prove/SKILL.md', import.meta.url), 'utf8');
  const order = ['rewind 05-prove', 'dispatch verifier', 'approve 05-prove', 'Commit the proven tree together with the changed `factory/config.json`', '`ship.md` and `gate` again'];
  let at = -1;
  for (const step of order) {
    const i = skill.indexOf(step, at + 1);
    assert.ok(i > at, `"${step}" appears, in order`);
    at = i;
  }
  const dir = await repo();
  const contract = 'factory/stages/05-prove/CONTEXT.md';
  write(dir, contract, `${read(dir, contract)}\nOur own rule.\n`);
  const r = await cli(dir, ['init', '--upgrade']);
  assert.match(r.out, /05-prove\/CONTEXT\.md is customized and was kept; merge by hand from .*What changed: /);
});
