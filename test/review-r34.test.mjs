// Regression tests for the thirty-fourth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { planSpawn, resolveCommand, runArgv } from '../src/lib/exec.mjs';
import { cli, read, repo, tmpDir, write } from './helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const WIN = process.platform === 'win32';

const script = (dir, rel, says) => {
  write(dir, rel, `#!/bin/sh\necho ${says}\n`);
  fs.chmodSync(path.join(dir, rel), 0o755);
};

test('R34-1: a PATH entry with `..` after a link finds the program the kernel launches', { skip: WIN && 'POSIX applies `..` after links' }, async () => {
  const root = tmpDir();
  const ext = tmpDir('lockin releases ');
  fs.mkdirSync(path.join(ext, 'v2'));
  script(ext, 'bin/adapter', 'from-the-link');
  script(root, 'bin/adapter', 'from-the-text');
  fs.symlinkSync(path.join(ext, 'v2'), path.join(root, 'toolchain'));
  const env = { ...process.env, PATH: `toolchain/../bin:${process.env.PATH}` };
  const r = await runArgv(['adapter'], { cwd: root, env });
  assert.equal(r.stdout.trim(), 'from-the-link');
  assert.equal(fs.realpathSync.native(resolveCommand('adapter', env, root)), fs.realpathSync.native(path.join(ext, 'bin', 'adapter')), 'doctor reports the same file');
});

test('R34-1b: an npm shim finds node through a relative PATH entry from the child folder', { skip: !WIN && 'npm .cmd shims are Windows-only' }, (t) => {
  const root = tmpDir();
  fs.mkdirSync(path.join(root, 'nodebin'));
  try {
    fs.linkSync(process.execPath, path.join(root, 'nodebin', 'node.exe'));
  } catch (e) {
    return t.skip(`cannot link node.exe here (${e.code})`);
  }
  write(root, 'bin/node_modules/tool/cli.js', '');
  write(root, 'bin/tool.cmd', [
    '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0', '',
    'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"', '  SET PATHEXT=%PATHEXT:;.JS;=;%', ')', '',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\tool\\cli.js" %*', '',
  ].join('\r\n'));
  assert.notEqual(path.resolve(process.cwd()), path.resolve(root));
  const plan = planSpawn(['tool'], { PATH: 'bin;nodebin', PATHEXT: '.CMD;.EXE' }, root);
  assert.equal(plan.file.toLowerCase(), path.join(root, 'nodebin', 'node.exe').toLowerCase());
  assert.equal(plan.args[0].toLowerCase(), path.join(root, 'bin', 'node_modules', 'tool', 'cli.js').toLowerCase());
});

test('R34-2: a hooks path that resolves through a folder name that is not UTF-8 is refused', { skip: WIN && 'Windows file names are UTF-16' }, async (t) => {
  const dir = await repo();
  const base = tmpDir('lockin team ');
  const odd = Buffer.concat([Buffer.from(`${base}/`), Buffer.from([0xff])]);
  try {
    fs.mkdirSync(odd);
  } catch (e) {
    if (e.code === 'EILSEQ') return t.skip('this file system (APFS) refuses names that are not UTF-8');
    throw e;
  }
  fs.mkdirSync(Buffer.concat([odd, Buffer.from('/current')]));
  fs.mkdirSync(Buffer.concat([odd, Buffer.from('/hooks')]));
  fs.symlinkSync(Buffer.concat([odd, Buffer.from('/current')]), path.join(dir, 'shared'));
  execFileSync('git', ['config', 'core.hooksPath', 'shared/../hooks'], { cwd: dir });
  const r = await cli(dir, ['hooks', 'install', '--git']);
  assert.equal(r.code, 1);
  assert.match(r.err, /not valid UTF-8/);
  assert.equal(fs.existsSync(path.join(base, '�')), false, 'no folder under the substituted name');
  assert.match((await cli(dir, ['doctor'])).out, /WARN\s+git pre-commit runs lockin check \(git's hooks path "shared\/\.\.\/hooks" leads to a folder whose name is not valid UTF-8/);
});

test('R34-3: a PATH entry this user cannot execute does not hide a later one', { skip: WIN && 'POSIX execute permission' }, async () => {
  const root = tmpDir();
  const later = tmpDir();
  script(root, 'tools/adapter', 'not-runnable');
  fs.chmodSync(path.join(root, 'tools', 'adapter'), 0o644);
  script(later, 'adapter', 'runnable');
  const env = { ...process.env, PATH: `tools:${later}:${process.env.PATH}` };
  assert.equal(resolveCommand('adapter', env, root), `${later}/adapter`);
  assert.equal((await runArgv(['adapter'], { cwd: root, env })).stdout.trim(), 'runnable');
});

test('R34-4: the verifier skill says the comparison needs requireDispatchedVerifier', () => {
  const line = read(ROOT, 'skills/lockin-prove/SKILL.md').split('\n').find((l) => l.startsWith('5. End your output'));
  assert.match(line, /the gate refuses a `verdict\.json` that disagrees \(unless `requireDispatchedVerifier` is `false`/);
});

test('R34-5: a single-adapter quick run never promises an independent model', async () => {
  const dir = tmpDir();
  execFileSync('git', ['init', '-q'], { cwd: dir });
  assert.equal((await cli(dir, ['init', '--adapters', 'claude'])).code, 0);
  assert.equal(JSON.parse(read(dir, 'factory/config.json')).independence, false);
  const r = await cli(dir, ['new', '--quick', 'tiny fix']);
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(r.out, /independent/);
  assert.match(r.out, /proof, verifier, approval/);
  const next = (await import('../src/commands/run.mjs')).NEXT['05-prove'];
  assert.match(next, /a different model unless `independence` is off/);
  assert.doesNotMatch(next, /an independent model/);
});
