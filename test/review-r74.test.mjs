// Regression tests for the seventy-fourth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { headings, listItems } from '../src/lib/core.mjs';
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
const LAZY = /a lazy continuation is not supported/;
const DECISIONS = GRILL.match(/## Decisions\n[\s\S]*?(?=\n## |$)/)[0];

test('R74-1: a lazy quoted line keeps the paragraph depth', async () => {
  const g = await specGate(SPEC.replace('No greeting exists.', '> > ...\n> ...\n> >     <!--\n> > Draft text -->'));
  assert.equal(g.code, 1);
  assert.match(g.err, /an HTML comment hides text from a reader/);
  assert.equal(headings('> > a\n> b\n> >     c').indented.size, 0);
});

test('R74-2: a lazy continuation of a list item is refused, and the item keeps its list', async () => {
  const g = await specGate(SPEC.replace('No greeting exists.', '1. ...\n...\n2. ~~~\n   Example only\n    ~~~'));
  assert.equal(g.code, 1);
  assert.match(g.err, LAZY);
  const h = headings('1. ...\n...\n2. ~~~\n   x\n   ~~~');
  assert.equal(h.lazy.size, 1);
  assert.equal(h.code.size, 1); // the sibling still opens its fence
  const ok = await specGate(SPEC.replace('No greeting exists.', '1. No greeting\n   exists yet.'));
  assert.equal(ok.code, 0, ok.err);
});

test('R74-3: a level three to six heading ends a paragraph', async () => {
  const g = await specGate(SPEC.replace('No greeting exists.', '### ...\n2. ~~~\n   Example only\n   ~~~'));
  assert.equal(g.code, 1);
  assert.match(g.err, /needs a non-empty "## Problem" section/);
  assert.equal(headings('#### x\n2. ~~~\n   y\n   ~~~').code.size, 1);
});

test('R74-4: a heading resets decision context both ways', async () => {
  const bad = await grillGate(GRILL.replace(DECISIONS, '## Decisions\n- ...\n### Background\nA decision is still needed\n2. Keep the old format'));
  assert.equal(bad.code, 1, bad.err);
  assert.match(bad.err, /Decisions/);
  const ok = await grillGate(GRILL.replace(DECISIONS, '## Decisions\n### Storage\n2. Keep the old format. Why: no migration'));
  assert.equal(ok.code, 3, ok.err);
  assert.deepEqual(listItems('### Storage\n2. Keep'), ['Keep']);
  assert.deepEqual(listItems('- ...\n### B\nA decision\n2. Keep'), []);
});

test('R74-5: a quote opened outside the list item starts fresh', async () => {
  const g = await specGate(SPEC.replace('No greeting exists.', "- > Outer prose\n>     const tag = '<span ';"));
  assert.equal(g.code, 1, g.err); // R77: the restricted layout refuses this construct
  assert.match(g.err, /(?:block quote|nested list|indented code|list item holds plain text|fence must start)[^\n]*not supported|not supported in a governed document|holds plain text only/);
  assert.equal(headings('- > a\n>     b').indented.size, 1);
  assert.equal(headings('- > a\n  >     b').indented.size, 0); // same item: a continuation
});

test('R74-6: a reference in a link title is not read, and the CHANGELOG says so', async () => {
  const g = await specGate(SPEC.replace('No greeting exists.', 'No greeting; see [guide](/url "A &amp; B").'));
  assert.equal(g.code, 1, g.err); // R86: a governed link has no title
  assert.match(g.err, /a link in a governed document is plain/);
  const cl = fs.readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
  assert.match(cl, /link destinations and titles, which it does not read/);
  assert.doesNotMatch(cl, /wherever it would be decoded outside tags and code spans/);
});
