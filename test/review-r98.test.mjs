// Regression tests for the ninety-eighth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { proseReason } from '../src/lib/gates.mjs';
import { advanceTo, cli, repo, write } from './helpers.mjs';

const retroGate = async (corrections) => {
  const dir = await repo();
  const rd = await advanceTo(dir, '07-retro');
  write(dir, `${rd}/07-retro/retro.md`, `# Retro\n\n## Corrections\n${corrections}\n`);
  return cli(dir, ['gate']);
};
const BT = String.fromCharCode(96);
const RETRO = /must end in "check: <id>" or "prose: <why it cannot be a check>"/;

test('R98-1: emphasis pairs by flanking, so a spaced asterisk never closes and a closed pair before the marker shows nothing', async () => {
  const bad = await retroGate('- Naming *prose: use cost * weight');
  assert.equal(bad.code, 1, bad.err);
  assert.match(bad.err, RETRO);
  assert.equal(proseReason('- Naming *prose: use cost * weight'), null);
  const ok = await retroGate('- Naming *[context ](u)*[prose: judgment](v)');
  assert.equal(ok.code, 0, ok.err);
  assert.equal(proseReason('- Naming *[context ](u)*[prose: judgment](v)'), 'judgment');
  assert.equal(proseReason('- x**prose:** why'), null);
  assert.equal(proseReason('- Fix __prose:__ why'), 'why');
  assert.equal(proseReason('- Fix prose: why [a *b](u) c*'), 'why a *b c*');
  assert.equal(proseReason('- Fix prose: snake_case c_'), 'snake_case c_');
});

test('R98-2: only the matched closing mark is dropped from the reason, never literal punctuation', () => {
  assert.equal(proseReason(`- Naming *prose:* match the literal ${BT}glob*${BT}`), 'match the literal glob*');
  assert.equal(proseReason('- Fix prose: a_b*c'), 'a_b*c');
  assert.equal(proseReason('- Naming *prose: needs judgment*'), 'needs judgment');
});
