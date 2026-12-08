// Regression tests for the seventy-third independent code review (one test per finding).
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
const PROBLEM = /needs a non-empty "## Problem" section/;

test('R73-1: a sibling item interrupts its list; the rule binds only a paragraph in the same container', async () => {
  const g = await specGate(SPEC.replace('No greeting exists.', '1. ...\n2. ~~~\n   Example only\n   ~~~'));
  assert.equal(g.code, 1);
  assert.match(g.err, PROBLEM);
  assert.equal(headings('1. ...\n2. ~~~\n   x\n   ~~~').code.size, 1);
  assert.equal(headings('Text\n2. ~~~\nx').code.size, 0); // in a paragraph "2." is a continuation: no fence
});

test('R73-2: a quote opened on a list item line keeps its paragraph open', async () => {
  const g = await specGate(SPEC.replace('No greeting exists.', '- > > ...\n  > >     <!--\n  > > Draft text -->'));
  assert.equal(g.code, 1);
  assert.match(g.err, /an HTML comment hides text from a reader/);
  assert.equal(headings('- > > ...\n  > >     code').indented.size, 0);
});

test('R73-3: a nonbreaking space after a list marker is content, not an empty item', async () => {
  const doc = SPEC.replace('No greeting exists.', '-     \n  ~~~\nExample only') + '\n~~~\n';
  const g = await specGate(doc);
  assert.equal(g.code, 1, g.err);
  const h = headings('-     \n  ~~~\nx\n## Goals\n');
  assert.equal(h.list.some((x) => x.name === 'Goals'), false); // inside the fence
});

test('R73-4: a paragraph continuation is never a decision item', async () => {
  const g = await grillGate(GRILL.replace(/## Decisions\n[\s\S]*?(?=\n## |$)/, '## Decisions\nA decision is still needed\n2. Keep the old format\n'));
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, /Decisions/);
  assert.deepEqual(listItems('A decision\n2. Keep'), []);
  assert.deepEqual(listItems('A decision\n1. Keep'), ['Keep']);
  assert.deepEqual(listItems('A decision\n\n2. Keep'), ['Keep']);
  assert.deepEqual(listItems('1. One\n2. Two'), ['One', 'Two']);
});

test('R73-5: a deeper quote starts fresh, so it may open with code', async () => {
  const g = await specGate(SPEC.replace('No greeting exists.', "> Outer prose\n> >     const tag = '<span ';"));
  assert.equal(g.code, 1, g.err); // R77: the restricted layout refuses this construct
  assert.match(g.err, /(?:block quote|nested list|indented code|list item holds plain text|fence must start)[^\n]*not supported|not supported in a governed document|holds plain text only/);
  assert.equal(headings('> > Inner\n>     lazy').indented.size, 0); // fewer markers: a lazy continuation
});

test('R73-6: an escaped ampersand is literal, never a character reference', async () => {
  const g = await specGate(SPEC.replace('No greeting exists.', 'Use \\&amp; literally.'));
  assert.equal(g.code, 0, g.err);
  const ref = await specGate(SPEC.replace('No greeting exists.', 'Use \\\\&amp; here.'));
  assert.equal(ref.code, 1); // an escaped backslash, then a real reference
  assert.match(ref.err, /a character reference/);
});
