// Regression tests for the sixty-ninth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { hasOpenLink, hasOpenTag, showsText, visibleText } from '../src/lib/core.mjs';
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
const retroGate = async (body) => {
  const dir = await repo();
  const rd = await advanceTo(dir, '07-retro');
  write(dir, `${rd}/07-retro/retro.md`, `# Retro\n## Corrections\n${body}\n`);
  return cli(dir, ['gate']);
};
const CRIT = /- \[ \] greet\("Ada"\) returns "Hello, Ada!"/;
const CHECKBOX = /every acceptance criterion is a "- \[ \]" checkbox/;
const RETRO = /must end in "check: <id>" or "prose:/;

test('R69-1: an angle destination is read as a destination, never as a tag', async () => {
  const g = await specGate(SPEC.replace(CRIT, '- [ ] [](<docs> "See guide")'));
  assert.equal(g.code, 1);
  assert.match(g.err, CHECKBOX);
  const r = await retroGate('- Wording needs judgment [notes](<docs> "prose: see policy")');
  assert.equal(r.code, 1);
  assert.match(r.err, RETRO);
  assert.equal(visibleText('[a](<docs> "t") b'), '[a] b');
});

test('R69-2: backticks inside a tag attribute stay inside the tag', async () => {
  const g = await specGate(SPEC.replace(CRIT, '- [ ] <span title="`unfinished`"></span>'));
  assert.equal(g.code, 1);
  assert.match(g.err, CHECKBOX);
  const ok = await specGate(SPEC.replace(CRIT, '- [ ] `<dialog>`'));
  assert.equal(ok.code, 0, ok.err);
  assert.equal(showsText('<span title="`x`"></span>'), false);
});

test('R69-3: an inline tag split across lines is refused', async () => {
  const g = await specGate(SPEC.replace('No greeting exists.', '... <span\ntitle="tooltip"></span>'));
  assert.equal(g.code, 1);
  assert.match(g.err, /an HTML tag that does not close on its line is not supported/);
  const ok = await specGate(SPEC.replace('No greeting exists.', 'No greeting\nexists <b>yet</b>.'));
  assert.equal(ok.code, 1, ok.err); // R85: inline HTML is refused in governed prose
  assert.match(ok.err, /inline HTML is not supported in a governed document/);
  assert.equal(hasOpenTag('a <span'), true);
  assert.equal(hasOpenTag('a <span>b</span>'), false);
  assert.equal(hasOpenTag('`<span`'), false); // literal in a code span
});

test('R69-4: indented code in a container is never a decision or a correction', async () => {
  const g = await grillGate(GRILL.replace(/## Decisions\n[\s\S]*?(?=\n## |$)/, '## Decisions\n- >     sample output\n'));
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, /Decisions/);
  const r = await retroGate('- >     prose: sample output');
  assert.equal(r.code, 1);
  assert.match(r.err, /has an empty list item|"## Corrections" is empty/); // R78: indented code is blank evidence
  assert.match(r.err, /a block quote is not supported/);
});

test('R69-5: "](" inside a tag or a code span opens no link', async () => {
  const g = await specGate(SPEC.replace(CRIT, '- [ ] <span title="](">works</span>'));
  assert.equal(g.code, 1, g.err); // R83: a link and inline HTML on one line are refused
  assert.match(g.err, /inline HTML is not supported in a governed document|a link and inline HTML on one line are not supported|HTML a reader does not see|a link in a governed document is plain/);
  const c = await specGate(SPEC.replace(CRIT, '- [ ] greet never prints `](` as text'));
  assert.equal(c.code, 1, c.err); // R86: link syntax is read on the raw line, code spans included (fail closed)
  assert.match(c.err, /a link in a governed document is plain/);
  assert.equal(hasOpenLink('see [y]('), true);
  assert.equal(hasOpenLink('`[y](`'), false);
});

test('R69-6: a visible retro reason is not parsed as Markdown again', async () => {
  const r = await retroGate('- Choice of control -> prose: `<dialog>`');
  assert.equal(r.code, 0, r.err);
  const empty = await retroGate('- Choice of control -> prose: <span></span> [](/policy)');
  assert.equal(empty.code, 1);
  assert.match(empty.err, RETRO);
});
