// Regression tests for the ninety-second independent code review (one test per finding).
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

test('R92-1: asterisk emphasis or an escape cannot split a placeholder a reader sees', async () => {
  const g = await grillGate(GRILL.replace(D1, '- **OPEN**: Which database should we use?'));
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, /placeholder/);
  const s = await specGate(SPEC.replace(CRIT, '## Acceptance criteria\n- [ ] T**BD**'));
  assert.equal(s.code, 1, s.err);
  assert.match(s.err, /has a placeholder/);
  assert.equal(placeholders('- OPEN\\: which database').length, 1);
  assert.equal(placeholders('- FIX*ME*').length, 1);
  assert.equal(placeholders('- TODO_COUNT stays at zero').length, 0);
  assert.equal(placeholders('- the **open** question is settled').length, 0);
  const ok = await specGate(SPEC.replace(CRIT, '## Acceptance criteria\n- [ ] TODO_COUNT stays at **zero**'));
  assert.equal(ok.code, 0, ok.err);
});

test('R92-2: the planner skill and the 03-slice contract both ask for RED per slice', () => {
  const RED = /The slice must record a failing \(RED\) run before its first passing one, and every command must pass/;
  for (const rel of ['../skills/lockin-plan/SKILL.md', '../template/factory/stages/03-slice/CONTEXT.md']) {
    const text = fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.match(text, RED, rel);
    assert.doesNotMatch(text, /Each command must fail now|Each must fail before the slice is built/, rel);
  }
});
