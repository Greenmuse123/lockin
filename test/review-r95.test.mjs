// Regression tests for the ninety-fifth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { placeholders } from '../src/lib/core.mjs';
import { proseReason } from '../src/lib/gates.mjs';
import { GRILL, SPEC, advanceTo, cli, repo, write } from './helpers.mjs';

const grillGate = async (text) => {
  const dir = await repo();
  await cli(dir, ['new', 'greeting']);
  const rd = fs.readdirSync(path.join(dir, 'factory', 'runs')).filter((n) => /^\d/.test(n))[0];
  write(dir, `factory/runs/${rd}/01-grill/grill.md`, text);
  return cli(dir, ['gate']);
};
const specGate = async (text) => {
  const dir = await repo();
  const rd = await advanceTo(dir, '02-spec');
  write(dir, `${rd}/02-spec/spec.md`, text);
  return cli(dir, ['gate']);
};
const retroGate = async (corrections) => {
  const dir = await repo();
  const rd = await advanceTo(dir, '07-retro');
  write(dir, `${rd}/07-retro/retro.md`, `# Retro\n\n## Corrections\n${corrections}\n`);
  return cli(dir, ['gate']);
};
const CRIT = SPEC.match(/## Acceptance criteria\n[\s\S]*?(?=\n## |$)/)[0];
const D1 = GRILL.match(/^- D1:.*$/m)[0];
const BT = String.fromCharCode(96);
const CJK = String.fromCodePoint(0x20000);

test('R95-1: an asterisk that may be unmatched is also read as a word boundary', async () => {
  const g = await grillGate(GRILL.replace(D1, '- Status*_TODO_'));
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, /placeholder/);
  assert.equal(placeholders('- Status*TODO later').length, 1);
  assert.equal(placeholders('- T**BD**').length, 1, 'the joined reading still applies');
});

test('R95-2: markup that could join a placeholder is refused by design (fail closed)', () => {
  assert.equal(placeholders(`- [ ] Return TO_${BT}DO${BT} unchanged.`).length, 1);
  assert.equal(placeholders('- [ ] Return TO_DO unchanged.').length, 0, 'an underscore inside a word is literal');
  assert.equal(placeholders('- TODO_COUNT stays at zero').length, 0);
  assert.equal(placeholders(`- glob ${BT}TO*DO.txt${BT} as written`).length, 0);
  const readme = fs.readFileSync(new URL('../docs/REFERENCE.md', import.meta.url), 'utf8');
  assert.match(readme, /fail closed/i);
});

test('R95-3: a letter outside the Basic Multilingual Plane is one word character', async () => {
  for (const line of [`- [ ] Map TODO_${CJK} to zero.`, `- [ ] Map ${CJK}_TODO to zero.`]) assert.equal(placeholders(line).length, 0, line);
  const ok = await specGate(SPEC.replace(CRIT, `## Acceptance criteria\n- [ ] Map TODO_${CJK} to zero.`));
  assert.equal(ok.code, 0, ok.err);
});

test('R95-4: a recognized link bracket before a retro marker shows nothing', async () => {
  const line = '- Naming [prose: depends on domain judgment](notes.md)';
  assert.equal(proseReason(line), 'depends on domain judgment');
  const g = await retroGate(line);
  assert.equal(g.code, 0, g.err);
  assert.equal(proseReason('- Naming x[prose: needs judgment](notes.md)'), null);
});
