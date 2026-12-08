// Regression tests for the fourth independent code review (one test per finding).
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { sha256 } from '../src/lib/core.mjs';
import { builderDispatches } from '../src/lib/factory.mjs';
import { commitDrift, treeFingerprint } from '../src/lib/fingerprint.mjs';
import { _platform, planSpawn } from '../src/lib/exec.mjs';
import { guardDecision } from '../src/commands/factory.mjs';
import { APPROVE_ENV, TEST_SRC, advanceTo, before31, cli, git, read, repo, runDir, tmpDir, write } from './helpers.mjs';

const gitRepo = () => {
  const dir = tmpDir();
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'lockin test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'config', 'core.autocrlf', 'false');
  return dir;
};
const commitAll = (dir, msg) => {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', msg);
  return git(dir, 'rev-parse', 'HEAD');
};
/** git's own blob id for exact bytes, with no filters. */
const hashOf = (dir, text) => execFileSync('git', ['hash-object', '--no-filters', '--stdin'], { cwd: dir, input: text }).toString().trim();
const proven = (dir, exclude) => treeFingerprint(dir, exclude, { gitIds: true }).entries;

test('R4-1: each file is read once; its content hash and blob ids come from the same bytes', () => {
  const dir = gitRepo();
  write(dir, 'a.txt', 'a\n');
  write(dir, 'crlf.txt', 'one\r\ntwo\r\n');
  git(dir, 'config', 'core.autocrlf', 'true');
  const reads = new Map();
  const real = fs.readFileSync;
  // Swap a.txt on disk right after its one read: any later reader (a git subprocess) would see "B".
  fs.readFileSync = (p, ...rest) => {
    reads.set(String(p), (reads.get(String(p)) || 0) + 1);
    const out = real(p, ...rest);
    if (String(p) === path.join(dir, 'a.txt')) fs.writeFileSync(p, 'B swapped in\n');
    return out;
  };
  let entries;
  try {
    entries = proven(dir);
  } finally {
    fs.readFileSync = real;
  }
  for (const f of ['a.txt', 'crlf.txt']) assert.equal(reads.get(path.join(dir, f)), 1, `${f} read once`);
  const a = entries.find((e) => e.path === 'a.txt');
  assert.equal(a.sha, sha256(Buffer.from('a\n')), 'the content hash is of the original bytes');
  assert.equal(a.gitId, hashOf(dir, 'a\n'), 'the blob id is of the same original bytes');
  // Committed with line-ending conversion, the CRLF file still matches the proof through gitIdLf.
  write(dir, 'a.txt', 'a\n');
  assert.equal(commitDrift(dir, commitAll(dir, 'x'), entries), null);
});

test('R4-2: prove refuses a tree that verification itself changed', async () => {
  const dir = await repo();
  const rd = await advanceTo(dir, '05-prove');
  // The slice's test now writes into the tree every time it runs, like a build step would.
  write(dir, 'greet.test.mjs', `${TEST_SRC}import fs from 'node:fs';\nfs.appendFileSync('generated.txt', 'x');\n`);
  const r = await cli(dir, ['prove']);
  assert.equal(r.code, 1);
  assert.match(r.out, /FAILED/);
  assert.match(r.err, /changed the tree while it was being proven: generated\.txt/);
  assert.ok(read(dir, `${rd}/ledger.ndjson`).includes('changedDuringProof'));
});

test('R4-3: a git filter that changes content is not certified as the proven content', () => {
  const dir = gitRepo();
  write(dir, '.gitattributes', 'notes.txt filter=strip\n');
  git(dir, 'config', 'filter.strip.clean', 'sed -e s/OUTPUT//');
  write(dir, 'notes.txt', 'cell\nOUTPUT\n');
  const entries = proven(dir);
  const sha = commitAll(dir, 'filtered');
  assert.match(commitDrift(dir, sha, entries), /notes\.txt differs from the commit/);
});

test('R4-4: POSIX executable bits and symlink target bytes are compared as they are on disk', (t) => {
  if (process.platform === 'win32') { t.skip('POSIX file modes and symlinks'); return; }
  const dir = gitRepo();
  git(dir, 'config', 'core.fileMode', 'false');
  write(dir, 'run.sh', 'echo hi\n');
  const sha = commitAll(dir, 'not executable in git');
  fs.chmodSync(path.join(dir, 'run.sh'), 0o755);
  assert.match(commitDrift(dir, sha, proven(dir)), /run\.sh has a different executable bit/);

  const links = gitRepo();
  fs.symlinkSync('a\\b', path.join(links, 'link'));
  const lsha = commitAll(links, 'backslash target');
  fs.rmSync(path.join(links, 'link'));
  fs.symlinkSync('a/b', path.join(links, 'link'));
  assert.match(commitDrift(links, lsha, proven(links)), /link points somewhere else/);
});

test('R4-5: check --staged fails when a passed artifact was never staged', async () => {
  const dir = await repo();
  const rd = await advanceTo(dir, '02-spec');
  git(dir, 'add', '-A');
  git(dir, 'rm', '-q', '--cached', `${rd}/01-grill/grill.md`.replace(/\\/g, '/'));
  const r = await cli(dir, ['check', '--staged']);
  assert.equal(r.code, 1);
  assert.match(r.out, /as staged: .*01-grill/);
  git(dir, 'add', '-A');
  assert.equal((await cli(dir, ['check', '--staged'])).code, 0);
});

test('R4-6: builder dispatches recorded without a stage still count for independence', () => {
  const events = [
    { type: 'run_created' },
    ...['01-grill', '02-spec', '03-slice'].map((stage) => ({ type: 'gate_pass', stage })),
    { type: 'dispatch', role: 'builder', model: 'acme/old' }, // written before dispatches carried a stage, while 04 was open
    { type: 'dispatch', role: 'builder', stage: '04-build', model: 'acme/alpha' },
    { type: 'dispatch', role: 'builder', stage: '06-ship', model: 'acme/later' },
  ];
  const run = { events };
  assert.deepEqual(builderDispatches(run).map((e) => e.model), ['acme/old', 'acme/alpha']);
});

const OLD_05_LINE = '1. `node factory/lockin.mjs prove` re-runs every slice and fingerprints the tree. Note the proof hash it prints.';

// The 05 contract as those versions shipped it: the old first rule, and the gate sentence before it gained
// a note on single-adapter mode (R29-6).
const asShipped = (current) => before31(current)
  .replace(' (unless `independence` is off in `factory/config.json`, as `init --adapters` with one adapter sets it)', '')
  .replace(/^1\. .*$/m, OLD_05_LINE);

test('R4-7: init --upgrade migrates unchanged generated defaults and keeps customizations', async () => {
  const dir = await repo();
  const contract = 'factory/stages/05-prove/CONTEXT.md';
  const current = read(dir, contract);
  const old = asShipped(current);
  assert.ok(old !== current);
  write(dir, contract, old);
  const cfg = JSON.parse(read(dir, 'factory/config.json'));
  cfg.fingerprintExclude = ['.git/', 'node_modules/', 'factory/runs/', '.next/', '.turbo/', '.cache/', 'coverage/'];
  write(dir, 'factory/config.json', JSON.stringify(cfg, null, 2));
  let r = await cli(dir, ['init', '--upgrade']);
  assert.equal(r.code, 0, r.err);
  assert.equal(read(dir, contract), current, 'the unchanged generated contract is replaced');
  assert.ok(JSON.parse(read(dir, 'factory/config.json')).fingerprintExclude.includes('.env'));

  write(dir, contract, `${old}\nOur own rule.\n`);
  r = await cli(dir, ['init', '--upgrade']);
  assert.match(read(dir, contract), /Our own rule/);
  assert.match(r.out, /05-prove\/CONTEXT\.md is customized and was kept/);
});

test('R4-7b: the old contract text is one lockin actually shipped', () => {
  // Guards R4-7 against testing a made-up file: this is the hash recorded for the c642608 template.
  const current = fs.readFileSync(new URL('../template/factory/stages/05-prove/CONTEXT.md', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const old = asShipped(current);
  assert.ok(['0fccc7dd97ae7fcbe24e93630bf1eb8f8d74462725006ac277be6d3f73f49627', 'c8f695efa10efafa73faf938dfc6cb40a9c6156f86489b378418310d8be52514'].includes(sha256(old)));
});

test('R4-8: an emptied ledger is erased evidence, not a clean run', async () => {
  const dir = await repo();
  await cli(dir, ['new', 'gone']);
  write(dir, `${runDir(dir)}/ledger.ndjson`, '');
  const r = await cli(dir, ['check']);
  assert.equal(r.code, 1);
  assert.match(r.out, /ledgers-intact.*missing or empty/);
});

test('R4-9: exclusions mean the same thing when proving and when comparing a commit', () => {
  const dir = tmpDir();
  write(dir, 'dist/a.js', 'a\n');
  assert.ok(treeFingerprint(dir, ['dist']).entries.some((e) => e.path === 'dist/a.js'), 'an exact entry never prunes a folder');

  const src = gitRepo();
  write(src, 'lib.txt', 'v1\n');
  commitAll(src, 'v1');
  const top = gitRepo();
  write(top, 'main.txt', 'm\n');
  git(top, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', src, 'vendor');
  const sha = commitAll(top, 'with vendor');
  assert.equal(commitDrift(top, sha, proven(top, ['vendor/']), ['vendor/']), null);
});

test('R4-10: a verifier that re-proves during its own dispatch cannot certify the new proof', async () => {
  const dir = await repo();
  // A verifier that runs prove itself, then declares SHIP for the proof it just made.
  write(dir, 'reprover.mjs', `import { execFileSync } from 'node:child_process';
process.stdin.resume();
process.stdin.on('end', () => {
  const out = execFileSync(process.execPath, ['factory/lockin.mjs', 'prove']).toString();
  const hash = out.match(/proof ([0-9a-f]{64})/)[1];
  process.stdout.write('LOCKIN_VERDICT ' + JSON.stringify({ verdict: 'SHIP', proof: hash }) + '\\n');
});
`);
  const cfg = JSON.parse(read(dir, 'factory/config.json'));
  cfg.adapters.reprover = { cmd: 'node', args: ['reprover.mjs'], model: 'acme/reprover' };
  cfg.roles.verifier = 'reprover';
  write(dir, 'factory/config.json', JSON.stringify(cfg, null, 2));
  const rd = await advanceTo(dir, '05-prove').catch(() => runDir(dir)); // advanceTo's own verdict is for P1
  await cli(dir, ['prove']); // P1
  assert.equal((await cli(dir, ['dispatch', 'verifier'])).code, 0); // creates P2 mid-dispatch, says SHIP for P2
  const p2 = JSON.parse(`[${read(dir, `${rd}/ledger.ndjson`).trim().split(/\r?\n/).join(',')}]`).filter((e) => e.type === 'proof').pop().hash;
  write(dir, `${rd}/05-prove/proof.md`, '# Proof\n- looked\n');
  write(dir, `${rd}/05-prove/verdict.json`, JSON.stringify({ verdict: 'SHIP', proof: p2, builder_model: 'acme/alpha', verifier_model: 'acme/reprover' }));
  const g = await cli(dir, ['gate'], { env: APPROVE_ENV });
  assert.notEqual(g.code, 0);
  assert.match(g.err, /latest verifier dispatch was not for the latest proof/);
});

test('R4-11: a shim without its own node.exe runs the node on PATH, as the shim would', () => {
  const dir = tmpDir();
  write(dir, 'node_modules/tool/cli.js', '');
  const head = [
    '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0', '',
    'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"', '  SET PATHEXT=%PATHEXT:;.JS;=;%', ')', '',
  ];
  const shim = write(dir, 'bin/tool.cmd', [...head, 'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\..\\node_modules\\tool\\cli.js" %*', ''].join('\r\n'));
  const pathNode = write(dir, 'other-node/node.exe', '');
  const env = { PATH: path.join(dir, 'other-node'), PATHEXT: '.EXE;.CMD' };
  const saved = _platform.win32;
  _platform.win32 = true;
  try {
    assert.equal(planSpawn([shim, 'x'], env, dir).file, pathNode, 'PATH node, not the launcher');
    const own = write(dir, 'bin/node.exe', '');
    assert.equal(planSpawn([shim, 'x'], env, dir).file, own, 'the shim\'s own node.exe wins');
  } finally {
    _platform.win32 = saved;
  }
});

test('R4-12: a commented-out check is not an installed check', async () => {
  const dir = await repo();
  const file = path.join(dir, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(file, '#!/bin/sh\n# node factory/lockin.mjs check --staged || exit 1\nnpm test\n');
  const r = await cli(dir, ['hooks', 'install', '--git']);
  assert.equal(r.code, 1);
  assert.match((await cli(dir, ['doctor'])).out, /WARN\s+git pre-commit runs lockin check/);
});

test('R4-13: a hooks folder outside the repo is protected too', async () => {
  const outside = tmpDir().replace(/\\/g, '/');
  const w = (file_path) => ({ tool_name: 'Write', tool_input: { file_path } });
  assert.equal(guardDecision(w(`${outside}/pre-commit`), { hooksDir: outside }).block, true);
  const dir = await repo();
  git(dir, 'config', 'core.hooksPath', outside);
  const r = await cli(dir, ['guard'], { stdin: JSON.stringify({ ...w(`${outside}/pre-commit`), cwd: dir }) });
  assert.equal(r.code, 2);
});

test('R4-14: a file name with a line break is proven and compared like any other', (t) => {
  if (process.platform === 'win32') { t.skip('line breaks are not allowed in Windows file names'); return; }
  const dir = gitRepo();
  write(dir, 'a\nb.txt', 'nl\n');
  write(dir, 'c\td.txt', 'tab\n');
  const sha = commitAll(dir, 'odd names');
  assert.equal(commitDrift(dir, sha, proven(dir)), null);
});
