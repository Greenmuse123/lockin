// Regression tests for the seventy-first independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import { headings, inlineScan, tagParts } from '../src/lib/core.mjs';
import { SPEC, advanceTo, cli, repo, write } from './helpers.mjs';

const specGate = async (text) => {
  const dir = await repo();
  const rd = await advanceTo(dir, '02-spec');
  write(dir, `${rd}/02-spec/spec.md`, text);
  return cli(dir, ['gate']);
};
const CRIT = /- \[ \] greet\("Ada"\) returns "Hello, Ada!"/;
const HIDDEN = /HTML a reader does not see/;
const OPEN_TAG = /an HTML tag that does not close on its line/;

test('R71-1: a link label that does not close on its line is refused', async () => {
  const g = await specGate(SPEC.replace('No greeting exists.', '[\n](install)'));
  assert.equal(g.code, 1);
  assert.match(g.err, /a link that does not close on its line is not supported/);
  const lit = await specGate(SPEC.replace(CRIT, '- [ ] \\[](install)'));
  assert.equal(lit.code, 1, lit.err); // R88: beside link syntax a bracket sits only in a plain link or a code span
  assert.match(lit.err, /a link in a governed document is plain/);
  assert.equal(inlineScan('a [b').open, true);
  assert.equal(inlineScan('a [b] c').open, false);
});

test('R71-2: a lone "=" with nothing to underline is paragraph text', async () => {
  const g = await specGate(SPEC.replace('No greeting exists.', '=\n    <!--\nDraft text -->'));
  assert.equal(g.code, 1);
  assert.match(g.err, /an HTML comment hides text from a reader/);
  assert.equal(headings('=\n    code').indented.size, 0);
  assert.equal(headings('\n    code').indented.size, 1);
});

test('R71-3: attribute names come from the tag grammar, not a word search', async () => {
  const hid = await specGate(SPEC.replace(CRIT, '- [ ] <span title="a > b" hidden>Preview</span>'));
  assert.equal(hid.code, 1);
  assert.match(hid.err, HIDDEN);
  const ok = await specGate(SPEC.replace(CRIT, '- [ ] <span title="initially hidden during setup">Published</span>'));
  assert.equal(ok.code, 1, ok.err); // R85: inline HTML is refused in governed prose
  assert.match(ok.err, /inline HTML is not supported in a governed document/);
  assert.deepEqual(tagParts('<span title="a > b" hidden>'), { name: 'span', attrs: ['title', 'hidden'] });
});

test('R71-4: a datalist is refused like a template', async () => {
  const g = await specGate(SPEC.replace(CRIT, '- [ ] <datalist><option>Preview</option></datalist>'));
  assert.equal(g.code, 1);
  assert.match(g.err, HIDDEN);
  const t = await specGate(SPEC.replace(CRIT, '- [ ] <template>Preview only</template>'));
  assert.equal(t.code, 1);
  assert.match(t.err, HIDDEN);
});

test('R71-5: indented code is classified at a quote or list item content column', async () => {
  for (const ex of [">     const open = '<span ';", "-     const open = '<span ';"]) {
    const g = await specGate(SPEC.replace('No greeting exists.', `No greeting exists.\n\n${ex}\n`));
    assert.equal(g.code, 1, g.err); // R77: the restricted layout refuses this construct
    assert.match(g.err, /(?:block quote|nested list|indented code|list item holds plain text|fence must start)[^\n]*not supported|not supported in a governed document|holds plain text only/);
  }
  const lazy = await specGate(SPEC.replace('No greeting exists.', '> ...\n>     <span\n> title="tooltip"></span>'));
  assert.equal(lazy.code, 1); // a quoted paragraph continuation is not code
  assert.match(lazy.err, OPEN_TAG);
  const para = await specGate(SPEC.replace('No greeting exists.', '...\n    <span\ntitle="tooltip"></span>'));
  assert.equal(para.code, 1);
  assert.match(para.err, OPEN_TAG);
});
