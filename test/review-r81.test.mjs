// Regression tests for the eighty-first independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { frontMatterEnd, listLines, plainName, section, showsText, splitLines } from '../src/lib/core.mjs';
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
const DECISIONS = GRILL.match(/## Decisions\n[\s\S]*?(?=\n## |$)/)[0];
const CRIT = SPEC.match(/## Acceptance criteria\n[\s\S]*?(?=\n## |$)/)[0];

test('R81-1: a task marker shows a box, never decision or problem text', async () => {
  const g = await grillGate(GRILL.replace(DECISIONS, '## Decisions\n- [x] ...'));
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, /Decisions/);
  const ok = await grillGate(GRILL.replace(DECISIONS, '## Decisions\n- [x] Keep the old format. Why: no migration'));
  assert.equal(ok.code, 3, ok.err);
  const p = await specGate(SPEC.replace('No greeting exists.', '- [x] ...'));
  assert.equal(p.code, 1, p.err);
  assert.match(p.err, /needs a non-empty "## Problem" section/);
  assert.equal(showsText('- [x] ...'), false);
  assert.equal(showsText('- [x] Keep'), true);
});

test('R81-2: an escaped heading name is the same section as the plain one', async () => {
  const g = await specGate(SPEC + '\n## Non\\-goals\nAnything else.\n');
  assert.equal(g.code, 1, g.err);
  assert.equal(plainName('Non\\-goals'), plainName('Non-goals'));
});

test('R81-3: a metadata value of a nonbreaking space is not an open list key', async () => {
  const g = await grillGate('---\ntags:  \n  - ~~~\n---\n' + GRILL);
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, /an opening "---" block must hold only plain "key: value" metadata/);
  assert.equal(frontMatterEnd(splitLines('---\ntags:  \n  - one\n---\n')), 0);
  assert.equal(frontMatterEnd(splitLines('---\ntags: \t\n  - one\n---\n')), 4);
});

test('R81-4: a line holding only a nonbreaking space is stray text, not a blank line', async () => {
  const crit = '## Acceptance criteria\n- [ ] User can sign in\n\n \n\n- [ ] User can sign out';
  const g = await specGate(SPEC.replace(CRIT, crit));
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, /holds only checkbox items; stray text/);
  assert.equal(listLines('- a\n\n \n\n- b').length, 3);
  assert.match(section('## A\n- a\n \n## B\n', 'A', { evidence: true }), / $/);
});

test('R81-5: inline SVG is refused, since its text can sit in a definition nothing renders', async () => {
  const g = await specGate(SPEC.replace(CRIT, '## Acceptance criteria\n- [ ] <svg><defs><text>Export</text></defs></svg>'));
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, /HTML a reader does not see/);
});

test('R81-6: the changelog states that only a new paragraph starts at the margin', () => {
  const cl = fs.readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
  assert.match(cl, /A new paragraph outside a list item starts at the left margin \(its continuation lines may be indented\)/);
  assert.doesNotMatch(cl, / Text outside a list item starts at the left margin\./);
});
