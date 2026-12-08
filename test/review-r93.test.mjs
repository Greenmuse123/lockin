// Regression tests for the ninety-third independent code review (one test per finding).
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

test('R93-1: a placeholder joined across a link label, underscore emphasis or a code span is still seen', async () => {
  for (const d of ['- [OPEN](decisions.md): Which database?', '- _OPEN_: Which database?']) {
    const g = await grillGate(GRILL.replace(D1, d));
    assert.equal(g.code, 1, d);
    assert.match(g.err, /placeholder/, d);
  }
  const s = await specGate(SPEC.replace(CRIT, `## Acceptance criteria\n- [ ] T${BT}BD${BT}`));
  assert.equal(s.code, 1, s.err);
  assert.match(s.err, /has a placeholder/);
  assert.equal(placeholders('- OPEN\\: which database').length, 1);
  assert.equal(placeholders('- [TO](a)[DO](b) later').length, 1);
  assert.equal(placeholders('- TODO_COUNT stays at zero').length, 0);
  assert.equal(placeholders('- a snake_TODO_name').length, 0);
  assert.equal(placeholders('- T*_BD_* later').length, 1);
});

test('R93-2: characters inside a code span stay literal, so a glob does not become a placeholder', async () => {
  const line = `- [ ] Match filenames with the glob ${BT}TO*DO.txt${BT}.`;
  assert.equal(placeholders(line).length, 0);
  assert.equal(placeholders(`- [ ] Name ${BT}FIX_ME${BT} as written`).length, 0);
  assert.equal(placeholders(`- TO*${BT}_${BT}*DO stays`).length, 0);
  assert.equal(placeholders('- TO*\\_*DO stays').length, 0);
  const ok = await specGate(SPEC.replace(CRIT, `## Acceptance criteria\n${line}`));
  assert.equal(ok.code, 0, ok.err);
});
