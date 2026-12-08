// Regression tests for the sixty-fifth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { listItemText } from '../src/lib/core.mjs';
import { GRILL, SPEC, advanceTo, cli, read, repo, write } from './helpers.mjs';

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
const CRIT = /- \[ \] greet\("Ada"\) returns "Hello, Ada!"/;
const DEC = '# Grill\n## Decisions\n- D1: keep it small. Why: scope\n';
const FILE = 'factory/stages/01-grill/CONTEXT.md';

test('R65-1: a heading with links, HTML or code is refused, however it nests', async () => {
  for (const h of ['## [Open](guide(a(b))) questions', '## Open <span title="cost > budget">questions</span>', '## `Open questions`']) {
    const g = await grillGate(`${DEC}## Open questions\nnone\n\n${h}\n- Who owns rollback?\n`);
    assert.equal(g.code, 1, h);
    assert.match(g.err, /a heading in a governed document is plain text/, h);
  }
  const plain = await grillGate(`${GRILL}\n## Notes (open questions, **later**)\nsee the decisions\n`);
  assert.equal(plain.code, 3, plain.err);
});

test('R65-2: processing instructions, CDATA and declarations are HTML blocks', async () => {
  for (const [open, close] of [['<?sample', '?>'], ['<![CDATA[', ']]>'], ['<!DOCTYPE x', '>']]) {
    const g = await grillGate(`# Grill\n${open}\n## Decisions\n- D1: keep it small. Why: scope\n${close}\n\n## Open questions\nnone\n`);
    assert.equal(g.code, 1, open);
    assert.match(g.err, /an HTML block is not read as Markdown/, open);
  }
});

test('R65-3: an escaped backtick does not open a code span that would hide a comment', async () => {
  const s = await specGate(SPEC.replace(CRIT, '- [ ] \\`<!-- ` pending copy -->'));
  assert.equal(s.code, 1);
  assert.match(s.err, /an HTML comment hides text from a reader/);
});

test('R65-4: a reference definition over two lines or a rule alone is not spec prose', async () => {
  const ref = await specGate(SPEC.replace('No greeting exists.', '[policy]:\n/guide'));
  assert.equal(ref.code, 1);
  assert.match(ref.err, /link reference definition is invisible/);
  const rule = await specGate(SPEC.replace('No greeting exists.', '***'));
  assert.equal(rule.code, 1);
  assert.match(rule.err, /needs a non-empty "## Problem" section/);
});

test('R65-5: a rule or an invisible item is not a decision', async () => {
  for (const r of ['* * *', '- - -', '___']) assert.equal(listItemText(r), null, r); // a rule wins over a marker
  assert.equal(listItemText('- a'), 'a');
  const rule = await grillGate('# Grill\n## Decisions\n* * *\n## Open questions\nnone\n');
  assert.equal(rule.code, 1);
  assert.match(rule.err, /needs a "## Decisions" section with at least one item/);
  const ref = await grillGate('# Grill\n## Decisions\n- [policy]: /guide\n## Open questions\nnone\n');
  assert.equal(ref.code, 1);
  assert.match(ref.err, /link reference definition is invisible/);
  const mark = await grillGate('# Grill\n## Decisions\n- ***\n## Open questions\nnone\n');
  assert.equal(mark.code, 1);
  assert.match(mark.err, /needs a "## Decisions" section with at least one item/);
});

test('R65-6: a declared input keeps a blank line written as a bare CR then CRLF', async () => {
  const dir = await repo();
  write(dir, 'factory/reference/GLOSSARY.md', 'Paragraph A\r\r\n---\n');
  write(dir, 'factory/reference/adr/0001-x.md', 'Paragraph B\r\r\n---\n'); // a child of a declared folder
  assert.equal((await cli(dir, ['new', 'greeting'])).code, 0);
  const c = await cli(dir, ['context']);
  assert.equal(c.code, 0, c.err);
  assert.match(c.out, /Paragraph A\n\n---/);
  assert.match(c.out, /Paragraph B\n\n---/);
  assert.doesNotMatch(c.out, /Paragraph [AB]\r/);
});

test('R65-7: contracts-valid checks every stage contract, resolved inside the repo', async (t) => {
  const dir = await repo();
  fs.rmSync(path.join(dir, 'factory', 'stages', '01-grill'), { recursive: true, force: true });
  const c = await cli(dir, ['check']);
  assert.equal(c.code, 1);
  assert.match(c.out + c.err, /01-grill: CONTEXT\.md missing/);

  const linked = await repo();
  const outside = fs.mkdtempSync(path.join(path.dirname(linked), 'outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, 'CONTEXT.md'), read(linked, FILE));
  fs.rmSync(path.join(linked, FILE));
  try {
    fs.symlinkSync(path.join(outside, 'CONTEXT.md'), path.join(linked, FILE), 'file');
  } catch (e) {
    if (e.code === 'EPERM') return t.skip('symlinks need privileges here');
    throw e;
  }
  const k = await cli(linked, ['check']);
  assert.equal(k.code, 1);
  assert.match(k.out + k.err, /01-grill: .*(escapes|outside|link)/i);
});
