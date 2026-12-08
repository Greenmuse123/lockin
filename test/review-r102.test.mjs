// Regression tests for the one-hundred-second independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { underlineLines } from '../src/lib/core.mjs';
import { loadConfig, openRun } from '../src/lib/factory.mjs';
import { validateStage } from '../src/lib/gates.mjs';
import { advanceTo, repo, write } from './helpers.mjs';

test('R102-1: a long spaces-only line around a correction keeps the retro gate linear', async () => {
  const dir = await repo();
  const rd = await advanceTo(dir, '07-retro');
  write(dir, `${rd}/07-retro/retro.md`, `# Retro\n\n## Corrections\n${' '.repeat(200000)}\n- Fix prose: one\n${' '.repeat(200000)}\n`);
  const t = Date.now();
  const r = await validateStage(dir, loadConfig(dir), openRun(dir));
  const ms = Date.now() - t;
  assert.equal(r.ok, true, JSON.stringify(r.failures));
  assert.ok(ms < 2000, `took ${ms} ms`);
  // The scanner reads the same lines the expression did.
  assert.deepEqual(underlineLines('a\n- - ---\nb\n> 1. ===\nc\n- foo -\nd\n--\ne\n  -  \nf\n- -x\ng\n1.---\nh\n*=='), [1, 3, 7, 9]);
});

test('R102-2: the recorder derives the shown install command from the argv it ran', (t) => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lockin-rec-'));
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));
  const out = path.join(outDir, 'T.md');
  const env = { ...process.env, LOCKIN_RECORD_OUT: out };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/record-example.mjs', import.meta.url))], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const fresh = fs.readFileSync(out, 'utf8');
  const committed = fs.readFileSync(new URL('../examples/hello-run/TRANSCRIPT.md', import.meta.url), 'utf8');
  const commands = (t) => t.split('\n').filter((l) => l.startsWith('$ '));
  for (const t of [fresh, committed]) {
    assert.equal(commands(t)[0], '$ node <lockin-checkout>/bin/lockin.mjs init');
    assert.ok(commands(t).every((l) => l.startsWith('$ node ')), commands(t).join('\n'));
  }
  assert.deepEqual(commands(fresh), commands(committed));
});
