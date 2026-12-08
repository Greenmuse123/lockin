// Regression tests for the ninety-sixth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { placeholders } from '../src/lib/core.mjs';
import { proseReason } from '../src/lib/gates.mjs';
import { GRILL, advanceTo, cli, repo, write } from './helpers.mjs';

const grillGate = async (text) => {
  const dir = await repo();
  await cli(dir, ['new', 'greeting']);
  const rd = fs.readdirSync(path.join(dir, 'factory', 'runs')).filter((n) => /^\d/.test(n))[0];
  write(dir, `factory/runs/${rd}/01-grill/grill.md`, text);
  return cli(dir, ['gate']);
};
const retroGate = async (corrections) => {
  const dir = await repo();
  const rd = await advanceTo(dir, '07-retro');
  write(dir, `${rd}/07-retro/retro.md`, `# Retro\n\n## Corrections\n${corrections}\n`);
  return cli(dir, ['gate']);
};
const D1 = GRILL.match(/^- D1:.*$/m)[0];
const CLIP = String.fromCodePoint(0x1f4cb);
const RETRO = /must end in "check: <id>" or "prose: <why it cannot be a check>"/;

test('R96-1: link brackets are dropped from the reason at the same UTF-16 offsets as the scan', async () => {
  const empty = `- Naming prose: ${CLIP} [prose](notes.md):`;
  assert.equal(proseReason(empty), null);
  const g = await retroGate(empty);
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, RETRO);
  const valid = `- Naming -> prose: ${CLIP}[x](notes.md) needs judgment`;
  assert.equal(proseReason(valid), `${CLIP}x needs judgment`);
  const ok = await retroGate(valid);
  assert.equal(ok.code, 0, ok.err);
});

test('R96-2: each mark is read on its own as nothing or as a word boundary', async () => {
  const g = await grillGate(GRILL.replace(D1, '- Status*[OPEN](notes.md): Which database?'));
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, /placeholder/);
  assert.equal(placeholders('- Status*_TODO_').length, 1);
  assert.equal(placeholders('- T**BD** later').length, 1);
  assert.equal(placeholders('- TODO_COUNT stays at zero').length, 0);
  assert.equal(placeholders('- Return TO_DO unchanged').length, 0);
  assert.equal(placeholders('- [OPENED](u): yes').length, 0);
});

test('R96-3: an emphasis mark before a link holding the marker shows nothing; a letter before it still disqualifies', async () => {
  const line = '- Naming *[prose: depends on judgment](notes.md)*';
  assert.equal(proseReason(line), 'depends on judgment'); // R97: the closing emphasis mark shows nothing
  const ok = await retroGate(line);
  assert.equal(ok.code, 0, ok.err);
  assert.equal(proseReason('- Name it x**prose:** judgment'), null);
});
