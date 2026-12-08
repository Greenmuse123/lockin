// Regression tests for the seventy-sixth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { headings, listItems, section } from '../src/lib/core.mjs';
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

test('R76-1: a block start is read at the container column, with Markdown spaces only', async () => {
  const g = await specGate(SPEC.replace('No greeting exists.', '> ...\n    ***\n2. ~~~\n   Example only\n    ~~~'));
  assert.equal(g.code, 1);
  assert.match(g.err, LAZY);
  assert.equal(headings('> ...\n    ***').lazy.size, 1);
  assert.equal(headings('> ...\n ***').lazy.size, 1);
  assert.equal(headings('> ...\n   ***').lazy.size, 0);
});

test('R76-2: outdented prose after an item heading is a new paragraph', async () => {
  const g = await grillGate(GRILL.replace(DECISIONS, '## Decisions\n- ...\n  ### Context\nPending\n2. Keep the old format'));
  assert.equal(g.code, 1, g.err);
  assert.deepEqual(listItems('- ...\n  ### Context\nPending\n2. Keep'), []);
});

test('R76-3: a bare marker has a content column one past the marker', async () => {
  assert.deepEqual(listItems('*\n\n Pending\n2. Keep'), []);
  const g = await grillGate(GRILL.replace(DECISIONS, '## Decisions\n*\n\n Pending\n2. Keep the old format'));
  assert.equal(g.code, 1, g.err);
});

test('R76-4: a nested item is a decision', async () => {
  const g = await grillGate(GRILL.replace(DECISIONS, '## Decisions\n- ...\n  - Keep the old format. Why: no migration'));
  assert.equal(g.code, 1, g.err); // R77: the restricted layout refuses this construct
  assert.match(g.err, /(?:block quote|nested list|indented code|list item holds plain text|fence must start)[^\n]*not supported|not supported in a governed document|holds plain text only/);
  assert.deepEqual(listItems('- ...\n  - Keep'), ['Keep']); // "..." shows no text
});

test('R76-5: a level-two heading inside an item is not a section boundary', async () => {
  const md = '## Decisions\n- ...\n  ## Context\n- Keep the old format\n';
  assert.equal(headings(md).list.filter((h) => h.level === 2).length, 1);
  assert.match(section(md, 'Decisions'), /Keep the old format/);
});

test('R76-6: a heading or rule behind a list marker opens no paragraph', async () => {
  for (const p of ['> - ### Example\nSome context', '- ***\nSome context']) {
    const g = await specGate(SPEC.replace('No greeting exists.', p));
    assert.equal(g.code, 1, g.err); // R77: the restricted layout refuses this construct
    assert.match(g.err, /(?:block quote|nested list|indented code|list item holds plain text|fence must start)[^\n]*not supported|not supported in a governed document|holds plain text only/);
  }
});

test('R76-7: a complete quoted code span is not a fence', async () => {
  const g = await specGate(SPEC.replace('No greeting exists.', '> ```guide```'));
  assert.equal(g.code, 1, g.err); // R77: the restricted layout refuses this construct
  assert.match(g.err, /(?:block quote|nested list|indented code|list item holds plain text|fence must start)[^\n]*not supported|not supported in a governed document|holds plain text only/);
  const f = await specGate(SPEC.replace('No greeting exists.', 'No greeting exists.\n\n> ```js\n> x\n> ```'));
  assert.equal(f.code, 1);
  assert.match(f.err, /a fence inside a block quote is not supported/);
});
