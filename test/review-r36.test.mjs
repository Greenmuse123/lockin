// Regression tests for the thirty-sixth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { insideRoot } from '../src/lib/core.mjs';
import { holdoutDir, loadHoldout } from '../src/lib/holdout.mjs';
import { cli, repo, tmpDir, write } from './helpers.mjs';

const WIN = process.platform === 'win32';
const suite = (id) => JSON.stringify({ scenarios: [{ id, verify: [['node', '-v']] }] });

test('R36-1: a link into a case-distinct sibling folder is outside the repo', { skip: !WIN && 'Windows per-folder case sensitivity' }, (t) => {
  const work = tmpDir('lockin case ');
  try {
    execFileSync('fsutil.exe', ['file', 'setCaseSensitiveInfo', work, 'enable'], { stdio: 'ignore' });
  } catch {
    return t.skip('per-folder case sensitivity is not available here (needs the Windows Subsystem for Linux feature)');
  }
  const repoDir = path.join(work, 'Project');
  const sibling = path.join(work, 'project');
  fs.mkdirSync(repoDir);
  fs.mkdirSync(sibling);
  write(sibling, 'notes.md', 'SIBLING-SECRET\n');
  try {
    fs.symlinkSync(sibling, path.join(repoDir, 'ref'), 'junction');
  } catch (e) {
    return t.skip(`cannot link here (${e.code})`);
  }
  assert.equal(path.win32.relative(repoDir, path.join(sibling, 'notes.md')), 'notes.md', 'text comparison alone would accept it');
  assert.throws(() => insideRoot(repoDir, 'ref/notes.md'), /outside the repo root/);
});

test('R36-2: a declared input with `..` after a link reads the file the kernel opens', { skip: WIN && 'POSIX applies `..` after links' }, async () => {
  const dir = await repo();
  fs.mkdirSync(path.join(dir, 'releases', 'v2'), { recursive: true });
  write(dir, 'releases/design.md', 'KERNEL-DESIGN\n');
  fs.mkdirSync(path.join(dir, 'reference'));
  write(dir, 'reference/design.md', 'TEXTUAL-DESIGN\n');
  fs.symlinkSync('../releases/v2', path.join(dir, 'reference', 'current'));
  assert.equal(fs.readFileSync(`${dir}/reference/current/../design.md`, 'utf8'), 'KERNEL-DESIGN\n', 'the kernel opens the release file');
  assert.equal(fs.readFileSync(insideRoot(dir, 'reference/current/../design.md'), 'utf8'), 'KERNEL-DESIGN\n');
  await cli(dir, ['new', 'probe']);
  const contract = path.join(dir, 'factory', 'stages', '01-grill', 'CONTEXT.md');
  const text = fs.readFileSync(contract, 'utf8').replace('inputs:\n', 'inputs:\n  - reference/current/../design.md\n');
  assert.match(text, /- reference\/current\/\.\.\/design\.md/, 'the fixture declares the input');
  fs.writeFileSync(contract, text);
  // Keep the prompt the model sees: the stub echoes only part of it.
  write(dir, 'keep-prompt.mjs', "import fs from 'node:fs'; let d = ''; process.stdin.on('data', (c) => (d += c)).on('end', () => fs.writeFileSync('prompt.txt', d));\n");
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'factory/config.json'), 'utf8'));
  cfg.adapters.keep = { cmd: 'node', args: ['keep-prompt.mjs'], model: 'acme/alpha' };
  cfg.roles.griller = 'keep';
  write(dir, 'factory/config.json', JSON.stringify(cfg, null, 2));
  assert.equal((await cli(dir, ['dispatch', 'griller'])).code, 0);
  const prompt = fs.readFileSync(path.join(dir, 'prompt.txt'), 'utf8');
  assert.match(prompt, /===== reference\/current\/\.\.\/design\.md =====\nKERNEL-DESIGN/);
  assert.doesNotMatch(prompt, /TEXTUAL-DESIGN/);
});

test('R36-3: the exact LOCKIN_HOLDOUT wins over an inherited lower-case variable', () => {
  const base = tmpDir();
  write(base, 'old-suite/scenarios.json', suite('old'));
  write(base, 'selected-suite/scenarios.json', suite('selected'));
  const env = { lockin_holdout: path.join(base, 'old-suite'), LOCKIN_HOLDOUT: path.join(base, 'selected-suite') };
  assert.ok(Object.keys(env)[0] === 'lockin_holdout', 'the inherited spelling comes first');
  assert.equal(holdoutDir(env), path.join(base, 'selected-suite'));
  const root = tmpDir();
  const h = loadHoldout(root, env);
  assert.deepEqual(h.scenarios.map((s) => s.id), ['selected']);
  if (!WIN) assert.equal(holdoutDir({ lockin_holdout: path.join(base, 'old-suite') }), null, 'POSIX: another variable');
});
