import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { _platform, planSpawn, runArgv } from '../src/lib/exec.mjs';
import { tmpDir, write } from './helpers.mjs';

test('runArgv: stdin in, exit code and stdout out, no shell', async () => {
  const dir = tmpDir();
  write(dir, 'echo.mjs', "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{process.stdout.write('got:'+d);process.exit(d.includes('fail')?3:0)})");
  const ok = await runArgv(['node', 'echo.mjs'], { cwd: dir, input: 'hello; rm -rf / && $(whoami)' });
  assert.equal(ok.code, 0);
  assert.equal(ok.fullStdout, 'got:hello; rm -rf / && $(whoami)'); // shell syntax arrived as inert text
  const bad = await runArgv(['node', 'echo.mjs'], { cwd: dir, input: 'fail' });
  assert.equal(bad.code, 3);
});

test('runArgv: args with shell metacharacters are passed literally', async () => {
  const dir = tmpDir();
  write(dir, 'args.mjs', 'process.stdout.write(JSON.stringify(process.argv.slice(2)))');
  const r = await runArgv(['node', 'args.mjs', 'a b', '&', '|', '$HOME', '"q"'], { cwd: dir });
  assert.deepEqual(JSON.parse(r.fullStdout), ['a b', '&', '|', '$HOME', '"q"']);
});

test('runArgv: timeout kills the child', async () => {
  const dir = tmpDir();
  write(dir, 'hang.mjs', 'setInterval(()=>{},1000)');
  const r = await runArgv(['node', 'hang.mjs'], { cwd: dir, timeoutSec: 1 });
  assert.equal(r.timedOut, true);
  assert.notEqual(r.code, 0);
});

test('runArgv: output is bounded', async () => {
  const dir = tmpDir();
  write(dir, 'big.mjs', "process.stdout.write('x'.repeat(50000))");
  const r = await runArgv(['node', 'big.mjs'], { cwd: dir });
  assert.ok(r.stdout.length < 5000);
  assert.match(r.stdout, /elided/);
});

test('planSpawn: missing command and non-array argv are refused', () => {
  assert.throws(() => planSpawn(['definitely-not-a-real-command-xyz']), /not found/);
  assert.throws(() => planSpawn('node --test'), /array/);
  assert.throws(() => planSpawn([]), /array/);
});

test('planSpawn: Windows .cmd shims refuse injection in args and in the shim path', () => {
  const dir = tmpDir();
  const shim = write(dir, 'tool.cmd', '@echo off\n');
  const evilDir = tmpDir('lockin a&b ');
  const evilShim = write(evilDir, 'tool.cmd', '@echo off\n');
  const saved = _platform.win32;
  _platform.win32 = true;
  try {
    for (const bad of ['a&b', 'x|y', '%PATH%', '"q"', 'a^b', 'a b', '!x!', '(x)', '<in', '>out']) {
      assert.throws(() => planSpawn([shim, bad]), /refusing/, `arg ${bad}`);
    }
    assert.throws(() => planSpawn([evilShim, 'ok']), /metacharacters/);
    const plan = planSpawn([shim, 'exec', '-m', 'gpt-x', '-']);
    assert.equal(plan.verbatim, true);
    assert.match(plan.args[3], new RegExp(`^""${path.resolve(shim).replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}" exec -m gpt-x -"$`));
  } finally {
    _platform.win32 = saved;
  }
});

test('relative commands resolve against the repo cwd, not the caller', () => {
  const dir = tmpDir();
  write(dir, 'bin/tool.mjs', '');
  const plan = planSpawn(['./bin/tool.mjs'], process.env, dir);
  // POSIX keeps the spelling (`/./bin/tool.mjs`) so `..` after a link resolves as the kernel does: compare files.
  assert.equal(fs.realpathSync.native(plan.file), fs.realpathSync.native(path.join(dir, 'bin', 'tool.mjs')));
  assert.throws(() => planSpawn(['./bin/tool.mjs'], process.env, tmpDir()), /not found/);
});
