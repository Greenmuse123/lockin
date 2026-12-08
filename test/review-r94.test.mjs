// Regression tests for the ninety-fourth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { placeholders } from '../src/lib/core.mjs';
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
const CRIT = SPEC.match(/## Acceptance criteria\n[\s\S]*?(?=\n## |$)/)[0];
const D1 = GRILL.match(/^- D1:.*$/m)[0];
const BT = String.fromCharCode(96);

test('R94-1: only the brackets of a recognized link are dropped; literal brackets keep word boundaries', async () => {
  const g = await grillGate(GRILL.replace(D1, '- Status[_TODO_]'));
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, /placeholder/);
  const ok = await specGate(SPEC.replace(CRIT, '## Acceptance criteria\n- [ ] Return TO[DO] unchanged.'));
  assert.equal(ok.code, 0, ok.err);
  assert.equal(placeholders('- [TO](a)[DO](b) later').length, 1);
  assert.equal(placeholders('- [OPEN](d.md): which database').length, 1);
});

test('R94-2: an underscore beside a code span is judged by its source neighbor, the backtick', async () => {
  const s = await specGate(SPEC.replace(CRIT, `## Acceptance criteria\n- [ ] _T_${BT}BD${BT}`));
  assert.equal(s.code, 1, s.err);
  assert.match(s.err, /has a placeholder/);
  assert.equal(placeholders(`- ${BT}T${BT}_BD_ later`).length, 1);
  assert.equal(placeholders(`- [ ] Name ${BT}FIX_ME${BT} as written`).length, 0);
  assert.equal(placeholders('- TODO_COUNT stays at zero').length, 0);
});

test('R94-3: a fenced example is literal, so only the raw placeholder check applies to it', async () => {
  const fenced = SPEC.replace('No greeting exists.', 'No greeting exists. An example link:\n\n~~~text\n[OPEN](d.md): which database\n~~~');
  const ok = await specGate(fenced);
  assert.equal(ok.code, 0, ok.err);
  const prose = await specGate(SPEC.replace('No greeting exists.', 'No greeting exists. [OPEN](d.md): which database'));
  assert.equal(prose.code, 1, prose.err);
  assert.match(prose.err, /placeholder/);
  assert.equal(placeholders('~~~text\nTODO here\n~~~').length, 1, 'a raw placeholder in a fence still counts');
});
