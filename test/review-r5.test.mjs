// Regression tests for the fifth independent code review (one test per finding).
import { spawn } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { appendEvent, readLedger, verifyChain } from '../src/lib/ledger.mjs';
import { commitDrift, treeFingerprint } from '../src/lib/fingerprint.mjs';
import { _platform, planSpawn } from '../src/lib/exec.mjs';
import { advanceTo, cli, git, read, repo, runDir, tmpDir, write } from './helpers.mjs';

const gitRepo = (autocrlf = 'false') => {
  const dir = tmpDir();
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'lockin test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'config', 'core.autocrlf', autocrlf);
  return dir;
};
const commitAll = (dir, msg) => {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', msg);
  return git(dir, 'rev-parse', 'HEAD');
};
const proven = (dir) => treeFingerprint(dir, undefined, { gitIds: true }).entries;

test('R5-1: CRLF bytes match an LF commit only where git itself converts line endings', () => {
  const dir = gitRepo('true');
  write(dir, '.gitattributes', 'fixture.bin -text\n');
  write(dir, 'fixture.bin', 'a\nb\n');
  write(dir, 'notes.txt', 'a\nb\n');
  const sha = commitAll(dir, 'LF in the commit');
  write(dir, 'fixture.bin', 'a\r\nb\r\n'); // -text: git stores these bytes exactly, so LF is different content
  write(dir, 'notes.txt', 'a\r\nb\r\n'); // text: git would store LF
  const drift = commitDrift(dir, sha, proven(dir));
  assert.match(drift, /fixture\.bin differs from the commit/);
  assert.doesNotMatch(drift, /notes\.txt/);
});

test('R5-3: a passed proof whose sealed manifest is missing fails the checks, staged or not', async () => {
  const dir = await repo();
  const rd = await advanceTo(dir, '06-ship');
  const proof = readLedger(path.join(dir, rd, 'ledger.ndjson')).filter((e) => e.type === 'proof').pop();
  const manifest = `${rd}/${proof.manifest}`.replace(/\\/g, '/');
  git(dir, 'add', '-A');
  assert.equal((await cli(dir, ['check', '--staged'])).code, 0);
  git(dir, 'rm', '-q', '--cached', manifest);
  const staged = await cli(dir, ['check', '--staged']);
  assert.equal(staged.code, 1);
  assert.match(staged.out, /as staged: .*proof manifest .* is missing/);
  fs.rmSync(path.join(dir, manifest));
  assert.match((await cli(dir, ['check'])).out, /proof manifest .* is missing/);
});

test('R5-4: check --staged reads the index blobs as stored, without checkout filters', async () => {
  const dir = await repo();
  const rd = await advanceTo(dir, '02-spec');
  // A smudge filter that would rewrite the approved grill on checkout must not affect what is checked.
  write(dir, '.gitattributes', '*.md filter=rewrite\n');
  git(dir, 'config', 'filter.rewrite.smudge', 'sed -e s/greet/GREET/');
  git(dir, 'add', '-A');
  assert.equal((await cli(dir, ['check', '--staged'])).code, 0);
  assert.match(read(dir, `${rd}/01-grill/grill.md`), /greet/);
});

test('R5-5: independence and builder attribution hold against every plausible builder', async () => {
  const dir = await repo();
  const rd = await advanceTo(dir, '05-prove');
  const cfg = JSON.parse(read(dir, 'factory/config.json'));
  cfg.requireDispatchedVerifier = false; // an external verifier, declared in verdict.json only
  write(dir, 'factory/config.json', JSON.stringify(cfg, null, 2));
  const ledger = path.join(dir, rd, 'ledger.ndjson');
  appendEvent(ledger, { run: path.basename(rd), type: 'dispatch', role: 'builder', stage: '04-build', model: 'acme/alpha', code: 0 });
  appendEvent(ledger, { run: path.basename(rd), type: 'dispatch', role: 'builder', model: 'acme/legacy', code: 0 }); // stage-less, no transcript to place it: counts as a build (R7-2)
  const hash = (await cli(dir, ['prove'])).out.match(/proof ([0-9a-f]{64})/)[1];
  write(dir, `${rd}/05-prove/proof.md`, '# Proof\n- looked\n');
  const verdict = (b, v) => write(dir, `${rd}/05-prove/verdict.json`, JSON.stringify({ verdict: 'SHIP', proof: hash, builder_model: b, verifier_model: v }));

  verdict('acme/alpha', 'acme/legacy'); // the external verifier may have built part of it
  assert.match((await cli(dir, ['gate'])).err, /independence: verifier "acme\/legacy" also built this run/);
  verdict('acme/gamma', 'acme/beta'); // never dispatched to build
  assert.match((await cli(dir, ['gate'])).err, /builder_model "acme\/gamma" is not a model that was dispatched to build/);
  verdict('acme/alpha', 'acme/beta'); // honest: names the real 04 builder, not the later legacy record
  const g = await cli(dir, ['gate']);
  assert.equal(g.code, 3, g.err); // only human approval is left
});

test('R5-7: concurrent processes append to one ledger without breaking the chain', async () => {
  const dir = tmpDir();
  const ledger = path.join(dir, 'ledger.ndjson');
  appendEvent(ledger, { type: 'run_created', run: 'x' });
  const lib = pathToFileURL(path.resolve('src/lib/ledger.mjs')).href;
  const script = write(dir, 'append.mjs', `import { appendEvent } from ${JSON.stringify(lib)};\nfor (let i = 0; i < 20; i++) appendEvent(process.argv[2], { type: 'note', who: process.argv[3], i });\n`);
  await Promise.all([1, 2, 3, 4].map((n) => new Promise((resolve, reject) => {
    spawn(process.execPath, [script, ledger, `p${n}`], { stdio: 'ignore' }).on('exit', (c) => (c === 0 ? resolve() : reject(new Error(`exit ${c}`))));
  })));
  const events = readLedger(ledger);
  assert.equal(events.length, 81);
  assert.equal(verifyChain(events).ok, true);
});

test('R5-9: git exec mode follows the owner bit; link target bytes are compared exactly', (t) => {
  if (process.platform === 'win32') { t.skip('POSIX file modes and symlinks'); return; }
  const dir = gitRepo();
  write(dir, 'run.sh', 'echo hi\n');
  fs.chmodSync(path.join(dir, 'run.sh'), 0o755);
  const sha = commitAll(dir, 'executable');
  fs.chmodSync(path.join(dir, 'run.sh'), 0o655); // group/other may execute, the owner may not
  assert.match(commitDrift(dir, sha, proven(dir)), /run\.sh has a different executable bit/);

  const links = gitRepo();
  fs.symlinkSync(Buffer.from([0x61, 0xff]), path.join(links, 'link'));
  const lsha = commitAll(links, 'non-UTF-8 target');
  fs.rmSync(path.join(links, 'link'));
  fs.symlinkSync(Buffer.from([0x61, 0xfe]), path.join(links, 'link')); // both decode to U+FFFD as UTF-8
  assert.match(commitDrift(links, lsha, proven(links)), /link points somewhere else/);
});

test('R5-11: a shim whose PATH node is a wrapper is refused, not silently replaced', () => {
  const dir = tmpDir();
  write(dir, 'node_modules/tool/cli.js', '');
  const head = [
    '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0', '',
    'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"', '  SET PATHEXT=%PATHEXT:;.JS;=;%', ')', '',
  ];
  const shim = write(dir, 'tool.cmd', [...head, 'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\tool\\cli.js" %*', ''].join('\r\n'));
  write(dir, 'vm/node.cmd', '@echo off\r\n');
  const saved = _platform.win32;
  _platform.win32 = true;
  try {
    assert.throws(() => planSpawn([shim], { PATH: path.join(dir, 'vm'), PATHEXT: '.CMD;.EXE' }, dir), /wrapper lockin cannot run without a shell/);
  } finally {
    _platform.win32 = saved;
  }
});

test('R5-12: a check after an unconditional exit, or in a hook git cannot run, is not installed', async (t) => {
  const dir = await repo();
  const file = path.join(dir, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(file, '#!/bin/sh\nexit 0\nnode factory/lockin.mjs check --staged || exit 1\n');
  assert.equal((await cli(dir, ['hooks', 'install', '--git'])).code, 1);
  assert.match((await cli(dir, ['doctor'])).out, /WARN\s+git pre-commit runs lockin check/);
  if (process.platform === 'win32') { t.diagnostic('no executable bit on Windows; skipped that half'); return; }
  fs.writeFileSync(file, '#!/bin/sh\nnode factory/lockin.mjs check --staged || exit 1\n');
  fs.chmodSync(file, 0o644);
  const r = await cli(dir, ['hooks', 'install', '--git']);
  assert.equal(r.code, 1);
  assert.match(r.err, /not executable/);
  assert.match((await cli(dir, ['doctor'])).out, /WARN\s+git pre-commit runs lockin check \(the hook file is not executable/);
});

test('R5-R4-8: a ledger that starts with another run\'s run_created is rejected', async () => {
  const dir = await repo();
  await cli(dir, ['new', 'mine']);
  const rd = runDir(dir);
  fs.rmSync(path.join(dir, rd, 'ledger.ndjson'));
  appendEvent(path.join(dir, rd, 'ledger.ndjson'), { type: 'run_created', run: '999-someone-else', title: 'x' });
  const r = await cli(dir, ['check']);
  assert.equal(r.code, 1);
  assert.match(r.out, /does not begin with this run's run_created event/);
});
