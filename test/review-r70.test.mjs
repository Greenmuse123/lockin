// Regression tests for the seventieth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import { inlineScan, showsText } from '../src/lib/core.mjs';
import { SPEC, advanceTo, cli, repo, write } from './helpers.mjs';

const specGate = async (text) => {
  const dir = await repo();
  const rd = await advanceTo(dir, '02-spec');
  write(dir, `${rd}/02-spec/spec.md`, text);
  return cli(dir, ['gate']);
};
const retroGate = async (body) => {
  const dir = await repo();
  const rd = await advanceTo(dir, '07-retro');
  write(dir, `${rd}/07-retro/retro.md`, `# Retro\n## Corrections\n${body}\n`);
  return cli(dir, ['gate']);
};
const CRIT = /- \[ \] greet\("Ada"\) returns "Hello, Ada!"/;
const CHECKBOX = /every acceptance criterion is a "- \[ \]" checkbox/;
const HIDDEN = /HTML a reader does not see/;

test('R70-1: a code span that crosses a line is refused', async () => {
  const g = await specGate(SPEC.replace('No greeting exists.', '`...\n`[](/docs "Press ` twice")'));
  assert.equal(g.code, 1);
  assert.match(g.err, /a code span that does not close on its line is not supported/);
  const ok = await specGate(SPEC.replace('No greeting exists.', 'No greeting exists;\nrun `greet --help` to see.'));
  assert.equal(ok.code, 0, ok.err);
  assert.equal(inlineScan('a `b` c').openCode, false);
  assert.equal(inlineScan('a `b c').openCode, true);
});

test('R70-2: a character reference is found with the same token boundaries as visible text', async () => {
  const g = await specGate(SPEC.replace(CRIT, '- [ ] <span title="`">&nbsp;</span><span title="`"></span>'));
  assert.equal(g.code, 1);
  assert.match(g.err, /a character reference/);
  const literal = await specGate(SPEC.replace(CRIT, '- [ ] greet escapes `&amp;` as written'));
  assert.equal(literal.code, 0, literal.err);
  assert.equal(inlineScan('<span title="`">&nbsp;</span>').plain.trim(), '&nbsp;'); // R72: a tag leaves a separating space
});

test('R70-3: inline HTML that renders nothing is refused', async () => {
  const t = await specGate(SPEC.replace(CRIT, '- [ ] <template>Preview only</template>'));
  assert.equal(t.code, 1);
  assert.match(t.err, HIDDEN);
  const pi = await retroGate('- Wording -> <?draft prose: internal?>');
  assert.equal(pi.code, 1);
  assert.match(pi.err, HIDDEN);
  const hid = await specGate(SPEC.replace(CRIT, '- [ ] <span hidden>works</span>'));
  assert.equal(hid.code, 1);
  assert.match(hid.err, HIDDEN);
  const ok = await specGate(SPEC.replace(CRIT, '- [ ] <span>works</span>'));
  assert.equal(ok.code, 1, ok.err); // R85: inline HTML is refused in governed prose
  assert.match(ok.err, /inline HTML is not supported in a governed document/);
});

test('R70-4: an indented code block is literal, an open tag in it is fine', async () => {
  const g = await specGate(SPEC.replace('No greeting exists.', "No greeting exists.\n\n    const prefix = '<span ';\n"));
  assert.equal(g.code, 1, g.err); // R77: the restricted layout refuses this construct
  assert.match(g.err, /(?:block quote|nested list|indented code|list item holds plain text|fence must start)[^\n]*not supported|not supported in a governed document|holds plain text only/);
  const only = await specGate(SPEC.replace('No greeting exists.', "    const prefix = '<span ';\n"));
  assert.equal(only.code, 1);
  assert.match(only.err, /needs a non-empty "## Problem" section/);
  const para = await specGate(SPEC.replace('No greeting exists.', '...\n    <span\ntitle="tooltip"></span>'));
  assert.equal(para.code, 1); // a paragraph continuation is not code: the tag is refused
  assert.match(para.err, /an HTML tag that does not close on its line/);
});

test('R70-5: "](" with no eligible "[" is text, not a link', async () => {
  const g = await specGate(SPEC.replace(CRIT, '- [ ] \\[](install)'));
  assert.equal(g.code, 1, g.err); // R88: beside link syntax a bracket sits only in a plain link or a code span
  assert.match(g.err, /a link in a governed document is plain/);
  const empty = await specGate(SPEC.replace(CRIT, '- [ ] [](install)'));
  assert.equal(empty.code, 1);
  assert.match(empty.err, CHECKBOX);
  assert.equal(showsText('x](install)'), true);
  assert.equal(inlineScan('see ](').open, false);
});
