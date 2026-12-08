// Regression tests for the thirty-fifth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { insideRoot } from '../src/lib/core.mjs';
import { runArgv } from '../src/lib/exec.mjs';
import { holdoutDir } from '../src/lib/holdout.mjs';
import { cli, read, repo, runDir, tmpDir, write } from './helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const WIN = process.platform === 'win32';
const POSIX_ONLY = WIN && 'POSIX resolves `..` after links';

const script = (dir, rel, says) => {
  write(dir, rel, `#!/bin/sh\necho ${says}\n`);
  fs.chmodSync(path.join(dir, rel), 0o755);
};

test('R35-1: a context file whose link target has `..` after another link is refused before it is read', { skip: POSIX_ONLY }, async () => {
  const dir = await repo();
  const ext = tmpDir('lockin outside ');
  fs.mkdirSync(path.join(ext, 'real'));
  write(ext, 'secret.md', 'OUTSIDE-SECRET\n');
  write(dir, 'secret.md', 'inside\n'); // where a textual resolution of the target would land
  fs.symlinkSync(path.join(ext, 'real'), path.join(dir, 'lnk'));
  await cli(dir, ['new', 'probe']);
  const contract = path.join(dir, 'factory', 'stages', '01-grill', 'CONTEXT.md');
  fs.rmSync(contract);
  fs.symlinkSync('../../../lnk/../secret.md', contract); // the kernel opens ext/secret.md
  assert.equal(fs.readFileSync(contract, 'utf8'), 'OUTSIDE-SECRET\n', 'the fixture really points outside');
  assert.throws(() => insideRoot(dir, 'factory/stages/01-grill/CONTEXT.md'), /outside the repo root/);
  const r = await cli(dir, ['dispatch', 'griller']);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /outside the repo root/);
  const transcripts = path.join(dir, runDir(dir));
  const all = fs.readdirSync(transcripts, { recursive: true }).map((f) => path.join(transcripts, f)).filter((f) => fs.statSync(f).isFile());
  assert.equal(all.some((f) => fs.readFileSync(f, 'utf8').includes('OUTSIDE-SECRET')), false, 'nothing outside reached a prompt or transcript');
});

test('R35-2: an explicit command path with `..` after a link launches what the kernel opens', { skip: POSIX_ONLY }, async () => {
  const root = tmpDir();
  const ext = tmpDir('lockin releases ');
  fs.mkdirSync(path.join(ext, 'v2'));
  script(ext, 'bin/adapter', 'from-the-link');
  script(root, 'bin/adapter', 'from-the-text');
  fs.symlinkSync(path.join(ext, 'v2'), path.join(root, 'toolchain'));
  assert.equal((await runArgv(['./toolchain/../bin/adapter'], { cwd: root })).stdout.trim(), 'from-the-link');
  assert.equal((await runArgv([`${root}/toolchain/../bin/adapter`], { cwd: root })).stdout.trim(), 'from-the-link');
});

test('R35-3: the R34-1 file comparison uses the kernel resolution on both sides', () => {
  assert.match(read(ROOT, 'test/review-r34.test.mjs'), /fs\.realpathSync\.native\(resolveCommand\('adapter', env, root\)\), fs\.realpathSync\.native\(/);
});

test('R35-4: the holdout setting is the folder exactly as written, trailing space included', (t) => {
  const base = tmpDir();
  const set = `${base}${path.sep}qa `;
  assert.ok(holdoutDir({ LOCKIN_HOLDOUT: set }).endsWith(`qa `), 'the space is kept');
  assert.equal(holdoutDir({ LOCKIN_HOLDOUT: '   ' }), null, 'a blank setting is still no setting');
  if (WIN) return t.skip('Windows strips a trailing space from folder names, so two such folders cannot both exist');
  fs.mkdirSync(path.join(base, 'qa'));
  fs.mkdirSync(path.join(base, 'qa '));
  assert.equal(holdoutDir({ LOCKIN_HOLDOUT: set }), `${base}/qa `);
  assert.notEqual(holdoutDir({ LOCKIN_HOLDOUT: set }), holdoutDir({ LOCKIN_HOLDOUT: `${base}/qa` }));
});

test('R35-5: the verifier skill does not claim the gate cannot pass during its session', () => {
  const skill = read(ROOT, 'skills/lockin-prove/SKILL.md');
  assert.doesNotMatch(skill, /the gate cannot pass from inside your session/);
  assert.match(skill, /Do not run the gate/);
});
