// Regression tests for the ninety-seventh independent code review (one test per finding).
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
const BT = String.fromCharCode(96);
const ACK = String.fromCharCode(6);
const RETRO = /must end in "check: <id>" or "prose: <why it cannot be a check>"/;

test('R97-1: an unmatched asterisk before the marker is visible, so the marker does not follow a space', async () => {
  const g = await retroGate('- Naming *prose: judgment');
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, RETRO);
  assert.equal(proseReason('- Naming *prose: judgment'), null);
  assert.equal(proseReason('- Naming _prose: judgment'), null);
  assert.equal(proseReason('- Naming *[prose: depends on judgment](notes.md)*'), 'depends on judgment');
  assert.equal(proseReason('- Naming *prose: needs judgment*'), 'needs judgment');
});

test('R97-2: a literal control character in a code span is never read as a markup mark', async () => {
  const d = `- Send ${BT}TO${ACK}DO${BT} as the protocol sample.`;
  assert.equal(placeholders(d).length, 0);
  const ok = await grillGate(GRILL.replace(D1, `- D1: ${d.slice(2)} Why: the device expects it.`));
  assert.doesNotMatch(ok.err, /placeholder/);
  assert.equal(placeholders('- Status*_TODO_').length, 1);
});

test('R97-3: the README describes code-span edges as joining, and the marks as read both ways', () => {
  const readme = fs.readFileSync(new URL('../docs/REFERENCE.md', import.meta.url), 'utf8');
  assert.match(readme, /code-span content joins its neighbors as written/);
  assert.doesNotMatch(readme, /code-span edges that could join or split/);
  assert.equal(placeholders(`- Use mark${BT}TO${BT}DO later`).length, 0);
});
