// Regression tests for the one-hundredth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import { listItemText, trimBlanks } from '../src/lib/core.mjs';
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
const BS = String.fromCharCode(92);
const NBSP = String.fromCharCode(0xa0);

test('R100-1: a second marker needs the marker boundary and the six contiguous characters', async () => {
  const a = '- Naming prose: document MicroProse: the original publisher';
  const b = `- Naming prose: preserve the literal ${BT}prose :${BT} spelling`;
  for (const item of [a, b]) {
    const g = await retroGate(item);
    assert.equal(g.code, 0, g.err);
  }
  assert.equal(proseReason(a), 'document MicroProse: the original publisher');
  assert.equal(proseReason(b), 'preserve the literal prose : spelling');
  const bad = await retroGate(`- Fix prose: keep ${BT}x${BT} and ${BT}prose:${BT} y`);
  assert.equal(bad.code, 1, bad.err);
  assert.match(bad.err, RETRO);
});

test('R100-2: trimming blanks is linear on a long internal run of spaces', () => {
  assert.equal(trimBlanks(' \t a  b \t '), 'a  b');
  assert.equal(trimBlanks(`${NBSP}a${NBSP}`), `${NBSP}a${NBSP}`);
  const item = '- Fix prose: a' + ' '.repeat(200000) + 'b';
  const t = Date.now();
  assert.equal(listItemText(item).length, item.length - 2);
  assert.equal(proseReason(item).length, 200002);
  assert.ok(Date.now() - t < 1000, `took ${Date.now() - t} ms`);
});

test('R100-3: only a recognized autolink address carries a forbidden marker, never an autolink-shaped code span', async () => {
  const ok = await retroGate(`- Naming prose: preserve the literal ${BT}<urn:check:status>${BT} in the guide`);
  assert.equal(ok.code, 0, ok.err);
  const bad = await retroGate('- Naming <urn:check:status> prose: why');
  assert.equal(bad.code, 1, bad.err);
  assert.match(bad.err, /marker inside a link address/);
});

test('R100-4: a nonbreaking space in a plain link destination does not end the destination', async () => {
  const ok = await retroGate(`- Naming prose: see [the guide](guide${NBSP}notes)`);
  assert.equal(ok.code, 0, ok.err);
});
