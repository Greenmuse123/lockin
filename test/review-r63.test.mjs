// Regression tests for the sixty-third independent code review (one test per finding).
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
const DEC = '# Grill\n## Decisions\n- D1: keep it small. Why: scope\n';

test('R63-1: an HTML comment in a list item or a heading is refused; one quoted in code is text', async () => {
  const spec = await specGate(SPEC.replace(/- \[ \] greet\("Ada"\) returns "Hello, Ada!"/, '- [ ] <!-- fill in at review -->'));
  assert.equal(spec.code, 1);
  assert.match(spec.err, /an HTML comment hides text from a reader/);
  const dup = await grillGate(`${DEC}## Open questions\nnone\n\n## Open questions <!-- copied -->\n- Who owns rollback?\n`);
  assert.equal(dup.code, 1);
  assert.match(dup.err, /an HTML comment hides text from a reader/);
  assert.match(dup.err, /2 "## Open questions" sections/);
  const fenced = await grillGate(GRILL.replace('## Decisions', '## Notes\n```html\n<!-- example -->\n```\n\n## Decisions'));
  assert.equal(fenced.code, 3, fenced.err);
});

test('R63-2: a link destination with parentheses never hides a duplicate; a plain heading that mentions the name is fine', async () => {
  const g = await grillGate(`${DEC}## Open questions\nnone\n\n## [Open questions](docs/plan(v2).md)\n- Who owns rollback?\n`);
  assert.equal(g.code, 1);
  assert.match(g.err, /2 "## Open questions" sections/);
  const plain = await grillGate(`${GRILL}\n## Notes on open questions\nsee the decisions\n`);
  assert.equal(plain.code, 3, plain.err);
});

test('R63-3: a metadata block at the top never supplies a decision, YAML comment or not', async () => {
  for (const meta of [
    '---\ntitle: greeting\n# Generated metadata\ndraft: |\n  ## Decisions\n  - D1: keep it small. Why: scope\n\n---\n',
    '---\n## Decisions\n- D1: keep it small. Why: scope\n\n---\n',
  ]) {
    const g = await grillGate(`${meta}# Grill\n## Open questions\nnone\n`);
    assert.equal(g.code, 1, meta);
    assert.match(g.err, /needs a "## Decisions" section with at least one item/, meta);
  }
  const ok = await grillGate(`---\ntitle: greeting\n# Generated metadata\n---\n${GRILL}`);
  assert.equal(ok.code, 3, ok.err);
});

test('R63-4: fence delimiters are not a decision or non-empty prose', async () => {
  const g = await grillGate('# Grill\n## Decisions\n- ~~~md\n  - Example only\n  ~~~\n## Open questions\nnone\n');
  assert.equal(g.code, 1);
  assert.match(g.err, /needs a "## Decisions" section with at least one item/);
  const s = await specGate(SPEC.replace('No greeting exists.', '```\n```'));
  assert.equal(s.code, 1);
  assert.match(s.err, /needs a non-empty "## Problem" section/);
  // A fence in Open questions still keeps it open.
  const open = await grillGate(GRILL.replace('## Open questions\nnone', '## Open questions\nnone\n```\nwho owns rollback?\n```'));
  assert.equal(open.code, 1);
});

test('R63-5: an indented code example is not an acceptance criterion', async () => {
  const s = await specGate(SPEC.replace(/- \[ \] greet\("Ada"\) returns "Hello, Ada!"/, '\n    - [ ] example only'));
  assert.equal(s.code, 1);
  assert.match(s.err, /acceptance criteria must be unchecked checkbox items/);
  const d = await grillGate('# Grill\n## Decisions\n\n    - D1: example only. Why: x\n## Open questions\nnone\n');
  assert.equal(d.code, 1);
  assert.match(d.err, /needs a "## Decisions" section with at least one item/);
});

test('R63-6: a contract saved with a BOM keeps its inputs, and one with no closing "---" is refused', async () => {
  const file = 'factory/stages/01-grill/CONTEXT.md';
  const bom = await repo();
  write(bom, file, '﻿' + read(bom, file).replace('inputs:\n', 'inputs:\n  - missing-policy.md\n'));
  assert.equal((await cli(bom, ['new', 'greeting'])).code, 0);
  const c = await cli(bom, ['context']);
  assert.notEqual(c.code, 0);
  assert.match(c.err, /required input missing: missing-policy\.md/);

  const open = await repo();
  const text = read(open, file);
  write(open, file, text.replace(/\n---\n/, '\n')); // the closing delimiter is gone
  const k = await cli(open, ['check']);
  assert.equal(k.code, 1);
  assert.match(k.out + k.err, /no closing "---"/);
  assert.equal((await cli(open, ['new', 'greeting'])).code, 0);
  const x = await cli(open, ['context']);
  assert.notEqual(x.code, 0);
  assert.match(x.err, /no closing "---"/);
});

test('R63-7: a bare CR then CRLF is two line breaks, so a rule after them has its blank line', async () => {
  // R74: a blank line first, so "more notes" is a paragraph, not a lazy continuation of the decision item.
  const g = await grillGate(GRILL.replace('## Open questions', '\nmore notes\r\r\n---\r\n\r\n## Open questions'));
  assert.equal(g.code, 3, g.err);
});
