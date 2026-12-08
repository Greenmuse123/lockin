// Regression tests for the sixty-fourth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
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

test('R64-1: contract metadata delimiters are whole lines', async () => {
  // "----" is not a closer: the block is unterminated.
  const dash = await repo();
  write(dash, FILE, read(dash, FILE).replace('inputs:\n', '----\ninputs:\n  - missing-policy.md\n').replace(/\n---\n/, '\n'));
  const k = await cli(dash, ['check']);
  assert.equal(k.code, 1);
  assert.match(k.out + k.err, /no closing "---"/);
  assert.equal((await cli(dash, ['new', 'greeting'])).code, 0);
  assert.match((await cli(dash, ['context'])).err, /no closing "---"|not understood/);
  // An empty block is valid metadata, and a closer on the last line leaves an empty body.
  const empty = await repo();
  const body = read(empty, FILE).replace(/^---\n[\s\S]*?\n---\n/, '');
  write(empty, FILE, `---\n---\n${body}`);
  const k0 = await cli(empty, ['check']);
  assert.equal(k0.code, 0, k0.out + k0.err); // R65: the exit code itself, not a pattern over the report
  assert.equal((await cli(empty, ['new', 'greeting'])).code, 0);
  const c = await cli(empty, ['context']);
  assert.equal(c.code, 0, c.err);
  assert.doesNotMatch(c.out, /^---$/m);
  const eof = await repo();
  write(eof, FILE, '---\nstage: 01-grill\nrole: griller\n---');
  assert.equal((await cli(eof, ['new', 'greeting'])).code, 0);
  const e = await cli(eof, ['context']);
  assert.equal(e.code, 0, e.err); // R65: a refused closer at EOF must fail here, not pass on empty output
  assert.doesNotMatch(e.out, /role: griller/);
});

test('R64-2: a heading whose visible text is the name counts; parentheses alone are not markup', async () => {
  const em = await grillGate(`${DEC}## Open questions\nnone\n\n## Open <em>questions</em>\n- Who owns rollback?\n`);
  assert.equal(em.code, 1);
  assert.match(em.err, /2 "## Open questions" sections/);
  const plain = await grillGate(`${GRILL}\n## Notes (open questions for next quarter)\nsee the decisions\n`);
  assert.equal(plain.code, 3, plain.err);
});

test('R64-3: an HTML block never supplies a decision', async () => {
  for (const tag of ['<pre>', '<details>', '<div class="x">']) {
    const close = tag.replace(/<(\w+).*/, '</$1>');
    const g = await grillGate(`# Grill\n${tag}\n## Decisions\n- D1: keep it small. Why: scope\n${close}\n\n## Open questions\nnone\n`);
    assert.equal(g.code, 1, tag);
    assert.match(g.err, /an HTML block is not read as Markdown/, tag);
  }
  // R84: an autolink and inline HTML on one line are refused; on separate lines each is fine.
  const mix = await grillGate(GRILL.replace('A greet(name) function.', 'A greet(name) function, see <https://example.org/> and <kbd>Enter</kbd>.'));
  assert.equal(mix.code, 1, mix.err);
  assert.match(mix.err, /inline HTML is not supported in a governed document|a link and inline HTML on one line are not supported|HTML a reader does not see/);
  const ok = await grillGate(GRILL.replace('A greet(name) function.', 'A greet(name) function, see <https://example.org/>.\nPress `Enter`.'));
  assert.equal(ok.code, 3, ok.err);
});

test('R64-4: indented code or a link definition alone is not a non-empty spec section', async () => {
  for (const body of ['\n    No greeting exists.', '[spec]: https://example.org/']) {
    const s = await specGate(SPEC.replace('No greeting exists.', body));
    assert.equal(s.code, 1, body);
    // Since R65 a link reference definition is refused outright.
    assert.match(s.err, /needs a non-empty "## Problem" section|link reference definition/, body);
  }
});

test('R64-5: five spaces or a nonbreaking space after the marker is not a checkbox item', async () => {
  for (const crit of ['-     [ ] example only', '- [ ] example only']) {
    const s = await specGate(SPEC.replace(CRIT, crit));
    assert.equal(s.code, 1, crit);
    assert.match(s.err, /acceptance criteria must be unchecked checkbox items|stray text/, crit);
  }
  const tab = await specGate(SPEC.replace(CRIT, '-\t[ ] greet("Ada") returns "Hello, Ada!"'));
  assert.equal(tab.code, 0, tab.err);
});

test('R64-6: only equal backtick runs make a code span that may hold "<!--"', async () => {
  const hidden = await specGate(SPEC.replace(CRIT, '- [ ] greet works `<!-- ``hidden`` -->'));
  assert.equal(hidden.code, 1);
  assert.match(hidden.err, /an HTML comment hides text from a reader/);
  const quoted = await specGate(SPEC.replace(CRIT, '- [ ] greet never prints `` a ` <!-- ``'));
  assert.equal(quoted.code, 0, quoted.err);
});

test('R64-7: a contract keeps a blank line written as a bare CR then CRLF', async () => {
  const dir = await repo();
  const text = read(dir, FILE);
  write(dir, FILE, text.replace(/\n---\n/, '\n---\nParagraph A\r\r\n---\n'));
  assert.equal((await cli(dir, ['new', 'greeting'])).code, 0);
  const c = await cli(dir, ['context']);
  assert.equal(c.code, 0, c.err);
  assert.match(c.out, /Paragraph A\n\n---/);
});
