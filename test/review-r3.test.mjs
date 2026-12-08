// Regression tests for the third independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readLedger } from '../src/lib/ledger.mjs';
import { DEFAULT_CONFIG, bundleHash, lastBuilderDispatch, recordedHashMatches, stageById } from '../src/lib/factory.mjs';
import { commitDrift, treeFingerprint } from '../src/lib/fingerprint.mjs';
import { unwrapNpmShim } from '../src/lib/exec.mjs';
import { GUARD_HOOK, guardDecision } from '../src/commands/factory.mjs';
import { APPROVE_ENV, GRILL, advanceTo, cli, git, read, repo, runDir, tmpDir, write } from './helpers.mjs';

const gitRepo = () => {
  const dir = tmpDir();
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'lockin test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  return dir;
};
const commitAll = (dir, msg) => {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', msg);
  return git(dir, 'rev-parse', 'HEAD');
};
const ledger = (dir) => readLedger(path.join(dir, runDir(dir), 'ledger.ndjson'));

test('R3-1: a dirty file inside a submodule at the pinned HEAD is not "the commit"', () => {
  const src = gitRepo();
  write(src, 'lib.txt', 'v1\n');
  commitAll(src, 'v1');
  const dir = gitRepo();
  git(dir, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', src, 'sub');
  const sha = commitAll(dir, 'pin sub');
  write(dir, 'sub/lib.txt', 'v2, never committed\n'); // same submodule HEAD, different bytes
  const proof = treeFingerprint(dir, undefined, { gitIds: true });
  assert.ok(proof.entries.some((e) => e.path === 'sub/lib.txt'), 'submodule files are part of the proof');
  assert.match(commitDrift(dir, sha, proof.entries), /sub\/lib\.txt differs from the commit/);
});

test('R3-2: 06-ship compares the commit with the manifest stored at proof time, and that manifest is sealed', async () => {
  const dir = await repo();
  const rd = await advanceTo(dir, '06-ship');
  const proof = ledger(dir).filter((e) => e.type === 'proof').pop();
  assert.ok(proof.manifest && proof.manifestHash, 'the proof event names its manifest');
  const file = path.join(dir, rd, proof.manifest);
  const entries = JSON.parse(fs.readFileSync(file, 'utf8'));
  const sha = commitAll(dir, 'greet');
  fs.writeFileSync(file, JSON.stringify(entries.slice(1)));
  write(dir, `${rd}/06-ship/ship.md`, `# Ship\n${sha}\n`);
  assert.match((await cli(dir, ['gate'])).err, /stored proof manifest was edited/);
});

test('R3-4: a linked worktree (.git is a file) is fingerprinted and shipped like a checkout', () => {
  const dir = gitRepo();
  write(dir, 'a.txt', 'a\n');
  commitAll(dir, 'a');
  const wt = path.join(tmpDir(), 'wt');
  git(dir, 'worktree', 'add', '-q', wt);
  const fp = treeFingerprint(wt, undefined, { gitIds: true });
  assert.deepEqual(fp.entries.map((e) => e.path), ['a.txt'], 'the .git file is not part of the proof');
  assert.equal(commitDrift(wt, git(wt, 'rev-parse', 'HEAD'), fp.entries), null);
});

test('R3-5: .env is excluded by default as an exact path; a folder entry still needs its slash', () => {
  const dir = tmpDir();
  write(dir, '.env', 'SECRET=1\n');
  write(dir, 'dist', 'a file named dist\n');
  write(dir, 'distx/a.txt', 'x\n');
  const paths = treeFingerprint(dir, DEFAULT_CONFIG.fingerprintExclude).entries.map((e) => e.path);
  assert.ok(!paths.includes('.env'));
  const custom = treeFingerprint(dir, ['dist']).entries.map((e) => e.path);
  assert.ok(!custom.includes('dist'), 'an exact entry excludes that path');
  assert.ok(custom.includes('distx/a.txt'), 'an exact entry is not a prefix');
});

test('R3-6: a verifier that runs prove itself does not certify the newer proof', async () => {
  const dir = await repo();
  const rd = await advanceTo(dir, '05-prove');
  await cli(dir, ['prove']);
  assert.equal((await cli(dir, ['dispatch', 'verifier'])).code, 0);
  const second = (await cli(dir, ['prove'])).out.match(/proof ([0-9a-f]{64})/)[1]; // as if the verifier re-proved
  write(dir, `${rd}/05-prove/proof.md`, '# Proof\n- looked\n');
  write(dir, `${rd}/05-prove/verdict.json`, JSON.stringify({ verdict: 'SHIP', proof: second, builder_model: 'acme/alpha', verifier_model: 'acme/beta' }));
  assert.match((await cli(dir, ['gate'], { env: APPROVE_ENV })).err, /not for the latest proof|no successful verifier dispatch after the latest proof/);
});

test('R3-7: only builder dispatches at 04-build count as the build for independence', () => {
  const events = [
    { type: 'dispatch', role: 'builder', stage: '04-build', model: 'acme/alpha' },
    { type: 'dispatch', role: 'builder', stage: '06-ship', model: 'acme/beta' },
  ];
  const run = { events };
  assert.equal(lastBuilderDispatch(run).model, 'acme/alpha');
});

test('R3-8: hashes recorded by earlier versions (format 2, unversioned) still verify', async () => {
  const dir = await repo();
  await cli(dir, ['new', 'old']);
  const rd = path.join(dir, runDir(dir));
  const stage = stageById('01-grill');
  write(rd, '01-grill/grill.md', GRILL.replace(/\n/g, '\r\n'));
  const raw = bundleHash(rd, stage, { raw: true });
  assert.equal(recordedHashMatches(rd, stage, { hashFormat: 2, artifactHash: raw }), true);
  assert.equal(recordedHashMatches(rd, stage, { artifactHash: raw }), true);
  assert.equal(recordedHashMatches(rd, stage, { hashFormat: 2, artifactHash: bundleHash(rd, stage) }), false);
  assert.equal(recordedHashMatches(rd, stage, { hashFormat: 99, artifactHash: raw }), false);
});

test('R3-9: a run that cannot be opened fails artifacts-intact', async () => {
  const dir = await repo();
  await cli(dir, ['new', 'broken']);
  write(dir, `${runDir(dir)}/run.json`, '{ not json');
  const r = await cli(dir, ['check']);
  assert.equal(r.code, 1);
  assert.match(r.out, /cannot be inspected/);
});

test('R3-10: check --staged refuses run evidence staged differently from what was checked', async () => {
  const dir = await repo();
  await cli(dir, ['new', 'staged']);
  const rd = runDir(dir);
  write(dir, `${rd}/01-grill/grill.md`, GRILL);
  git(dir, 'add', '-A');
  assert.equal((await cli(dir, ['check', '--staged'])).code, 0);
  write(dir, `${rd}/01-grill/grill.md`, `${GRILL}\nedited after staging\n`);
  const r = await cli(dir, ['check', '--staged']);
  assert.equal(r.code, 1);
  assert.match(r.out, /staged run files differ from the working tree/);
});

test('R3-10b: an approval survives a CRLF checkout of the same text', async () => {
  const dir = await repo();
  const rd = await advanceTo(dir, '02-spec');
  write(dir, `${rd}/01-grill/grill.md`, GRILL.replace(/\n/g, '\r\n'));
  assert.equal((await cli(dir, ['check'])).code, 0);
  write(dir, `${rd}/01-grill/grill.md`, `${GRILL}changed\n`);
  assert.equal((await cli(dir, ['check'])).code, 1);
});

const SHIM_HEAD = [
  '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0', '',
  'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"', '  SET PATHEXT=%PATHEXT:;.JS;=;%', ')', '',
];
const SHIM_RUN = 'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\tool\\cli.js" %*';

test('R3-11: only the complete npm shim is unwrapped, and its own node.exe is honored', () => {
  const dir = tmpDir();
  write(dir, 'node_modules/tool/cli.js', '');
  const extra = write(dir, 'env.cmd', [...SHIM_HEAD, 'SET NODE_OPTIONS=--require evil.js', SHIM_RUN, ''].join('\r\n'));
  assert.equal(unwrapNpmShim(extra), null, 'an extra environment line keeps cmd.exe semantics');
  const real = write(dir, 'tool.cmd', [...SHIM_HEAD, SHIM_RUN, ''].join('\r\n'));
  assert.equal(unwrapNpmShim(real).node, null);
  write(dir, 'node.exe', '');
  assert.equal(unwrapNpmShim(real).node, path.join(dir, 'node.exe'));
});

test('R3-12: a guard hook with extra keys (async) is not "installed" and is repaired', async () => {
  const dir = await repo();
  write(dir, '.claude/settings.json', JSON.stringify({
    hooks: { PreToolUse: [{ matcher: 'Bash|PowerShell|Edit|Write|MultiEdit|NotebookEdit|Read|Grep|Glob', hooks: [{ ...GUARD_HOOK, async: true }] }] },
  }));
  assert.match((await cli(dir, ['doctor'])).out, /WARN\s+Claude Code guard hook/);
  assert.equal((await cli(dir, ['hooks', 'install', '--claude'])).code, 0);
  const s = JSON.parse(read(dir, '.claude/settings.json'));
  const ours = s.hooks.PreToolUse.flatMap((e) => e.hooks).filter((h) => h.command === 'node');
  assert.deepEqual(ours, [GUARD_HOOK]);
  assert.match((await cli(dir, ['doctor'])).out, /OK\s+Claude Code guard hook/);
});

test('R3-13: hooks install keeps the owner\'s pre-commit, replaces only hooks lockin wrote', async () => {
  const dir = await repo();
  const file = path.join(dir, '.git', 'hooks', 'pre-commit');
  const mine = '#!/bin/sh\nnpm run lint || exit 1\nnode factory/lockin.mjs check --staged || exit 1\n';
  fs.writeFileSync(file, mine);
  fs.chmodSync(file, 0o755); // git skips a hook without the exec bit on POSIX, and lockin says so
  let r = await cli(dir, ['hooks', 'install', '--git']);
  assert.equal(r.code, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), mine, 'the owner hook is untouched');
  fs.writeFileSync(file, '#!/bin/sh\n# mentions lockin but runs something else\nnpm test\n');
  fs.chmodSync(file, 0o755);
  r = await cli(dir, ['hooks', 'install', '--git']);
  assert.equal(r.code, 1);
  assert.match(r.err, /check --staged \|\| exit 1/);
  fs.writeFileSync(file, '#!/bin/sh\n# lockin: every commit must pass the factory checks (built-in + learned).\nexec node factory/lockin.mjs check\n');
  assert.equal((await cli(dir, ['hooks', 'install', '--git'])).code, 0);
  assert.match(fs.readFileSync(file, 'utf8'), /check --staged/, 'an older lockin hook is upgraded');
});

test('R3-14: the guard protects the hooks folder git actually uses', async () => {
  const p = (file_path) => ({ tool_name: 'Write', tool_input: { file_path } });
  assert.equal(guardDecision(p('.githooks/pre-commit')).block, false, 'unknown without the resolved folder');
  assert.equal(guardDecision(p('.githooks/pre-commit'), { hooksDir: '.githooks' }).block, true);
  assert.equal(guardDecision({ tool_name: 'Bash', tool_input: { command: 'echo exit 0 > .githooks/pre-commit' } }, { hooksDir: '.githooks' }).block, true);
  assert.equal(guardDecision(p('src/githooks.mjs'), { hooksDir: '.githooks' }).block, false);

  const dir = await repo();
  git(dir, 'config', 'core.hooksPath', '.githooks');
  const r = await cli(dir, ['guard'], { stdin: JSON.stringify({ ...p(path.join(dir, '.githooks', 'pre-commit')), cwd: dir }) });
  assert.equal(r.code, 2, 'the end-to-end hook resolves core.hooksPath');
});

test('R3-15: a file name with a tab is compared correctly with the commit', (t) => {
  if (process.platform === 'win32') { t.skip('tabs are not allowed in Windows file names'); return; }
  const dir = gitRepo();
  write(dir, 'a\tb.txt', 'tab\n');
  const sha = commitAll(dir, 'tab');
  assert.equal(commitDrift(dir, sha, treeFingerprint(dir, undefined, { gitIds: true }).entries), null);
});
