// Regression tests for the eightieth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { frontMatterEnd, headings, splitLines, underlineLines } from '../src/lib/core.mjs';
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
const OPEN = GRILL.match(/## Open questions\n[\s\S]*?(?=\n## |$)/)[0];
const CRIT = SPEC.match(/## Acceptance criteria\n[\s\S]*?(?=\n## |$)/)[0];

test('R80-1: an underlined line inside a list item never ends the section', async () => {
  const g = await grillGate(GRILL.replace(OPEN, '## Open questions\n- Who owns migration?\n   \n  --\n- Who signs off?'));
  assert.equal(g.code, 1, g.err);
  assert.equal(headings('- Who owns?\n  x\n  --\n- Who signs?').list.length, 0);
  assert.deepEqual(underlineLines('- a\n   \n  --'), [2]);
  assert.deepEqual(underlineLines('- a\n  \t\n  --'), []);
});

test('R80-2: an indented "- item" in front matter needs an open list-valued key', async () => {
  const g = await grillGate('---\n  - ~~~\n---\n' + GRILL);
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, /an opening "---" block must hold only plain "key: value" metadata/);
  assert.equal(frontMatterEnd(splitLines('---\ntags:\n  - one\n---\n')), 4);
  assert.equal(frontMatterEnd(splitLines('---\n  - ~~~\n---\n')), 0);
  assert.equal(frontMatterEnd(splitLines('---\ntitle: x\n  - one\n---\n')), 0);
});

test('R80-3: "none" counts only after a real list marker', async () => {
  const g = await grillGate(GRILL.replace(OPEN, '## Open questions\n- none'));
  assert.equal(g.code, 1, g.err);
  const ok = await grillGate(GRILL.replace(OPEN, '## Open questions\n- none'));
  assert.equal(ok.code, 3, ok.err);
});

test('R80-4: a checkbox needs a space or tab after its brackets', async () => {
  const g = await specGate(SPEC.replace(CRIT, '## Acceptance criteria\n- [ ] User can sign in'));
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, /every acceptance criterion is a "- \[ \]" checkbox/);
  const ok = await specGate(SPEC.replace(CRIT, '## Acceptance criteria\n- [ ] User can sign in'));
  assert.equal(ok.code, 0, ok.err);
});
