// Regression tests for the seventy-ninth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { frontMatterEnd, hasProse, layoutProblems, splitLines } from '../src/lib/core.mjs';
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
const msgs = (md) => layoutProblems(md).map((p) => p.message).join('\n');
const MARGIN = /a new paragraph outside a list item starts at the left margin/;

test('R79-1: an indented line in an opening "---" block must be a "- item" line', async () => {
  const doc = '---\n ~~~markdown\n\n---\n## Decisions\n- Keep the format\n## Open questions\nnone\n## Notes\n ~~~\n';
  const g = await grillGate(doc);
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, /an opening "---" block must hold only plain "key: value" metadata/);
  assert.equal(frontMatterEnd(splitLines('---\ntags:\n  - one\n---\n')), 4);
  assert.equal(frontMatterEnd(splitLines('---\n ~~~\n---\n')), 0);
});

test('R79-2: a paragraph after a fence starts at the margin, so a deeper line cannot pose as a decision', async () => {
  const g = await grillGate(GRILL.replace(DECISIONS, '## Decisions\n- ...\n~~~\n~~~\n  Why?\n    2. Keep the format'));
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, MARGIN);
  assert.match(msgs('  Indented start'), MARGIN);
  assert.deepEqual(layoutProblems('Text\n  continues here'), []);
  assert.deepEqual(layoutProblems('- item\n  wraps'), []);
});

test('R79-3: a sentence that opens with a code span is prose, not a fence', async () => {
  const g = await specGate(SPEC.replace('No greeting exists.', '```ERR_IO``` blocks sign-in.'));
  assert.equal(g.code, 0, g.err);
  assert.equal(hasProse('```ERR_IO``` blocks sign-in.'), true);
  assert.equal(hasProse('```js\n    x'), false);
});

test('R79-4: a nonbreaking space is text, never Markdown indentation', async () => {
  const g = await specGate(SPEC.replace('No greeting exists.', ' Users cannot sign in.'));
  assert.equal(g.code, 0, g.err);
  assert.equal(hasProse(' Users cannot sign in.'), true);
  const h = await grillGate(GRILL.replace(DECISIONS, '## Decisions\n ### Background\n- Keep the format. Why: no migration'));
  assert.equal(h.code, 1, h.err);
  assert.match(h.err, /a list needs a blank line/);});

test('R79-5: the changelog states the blank-line rule the gate implements', () => {
  const cl = fs.readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
  assert.match(cl, /a blank line separates a paragraph from a following list/);
  assert.doesNotMatch(cl, /a list follows a blank line or a heading/);
});
