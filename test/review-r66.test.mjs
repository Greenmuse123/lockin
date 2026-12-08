// Regression tests for the sixty-sixth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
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
const CRIT = /- \[ \] greet\("Ada"\) returns "Hello, Ada!"/;
const DEC = '# Grill\n## Decisions\n- D1: keep it small. Why: scope\n';

test('R66-1: a character reference in a heading (or anywhere outside code) is refused', async () => {
  const g = await grillGate(`${DEC}## Open questions\nnone\n\n## Open&#32;questions\n- Who owns rollback?\n`);
  assert.equal(g.code, 1);
  assert.match(g.err, /a character reference .* shows a reader another character/);
  const quoted = await grillGate(GRILL.replace('A greet(name) function.', 'A greet(name) function; `&amp;` stays as typed.'));
  assert.equal(quoted.code, 3, quoted.err);
});

test('R66-2: a reference definition split over lines or inside a quoted list item is refused', async () => {
  for (const body of ['[release\npolicy]: /guide', '- > [policy]: /guide']) {
    const s = await specGate(SPEC.replace('No greeting exists.', body));
    assert.equal(s.code, 1, body);
    assert.match(s.err, /link reference definition/, body);
  }
});

test('R66-3: an empty link label, a link destination or "&nbsp;" is not required evidence', async () => {
  const dec = await grillGate('# Grill\n## Decisions\n- [](/guide)\n## Open questions\nnone\n');
  assert.equal(dec.code, 1);
  assert.match(dec.err, /needs a "## Decisions" section with at least one item/);
  const nbsp = await specGate(SPEC.replace('No greeting exists.', '&nbsp;'));
  assert.equal(nbsp.code, 1);
  const crit = await specGate(SPEC.replace(CRIT, '- [ ] [](/guide)'));
  assert.equal(crit.code, 1);
  assert.match(crit.err, /every acceptance criterion is a "- \[ \]" checkbox/);
  // A link with a visible label is evidence.
  const ok = await grillGate(GRILL.replace('- D1: greet returns "Hello, `<name>`!".', '- [D1](https://example.org/adr/1) as decided: greet returns a greeting.')); // R83: no inline HTML beside a link
  assert.equal(ok.code, 3, ok.err);
});

test('R66-4: a fence inside a block quote is refused, both as evidence and as a hiding place', async () => {
  const only = await specGate(SPEC.replace('No greeting exists.', '> ~~~\n> sample output\n> ~~~'));
  assert.equal(only.code, 1);
  assert.match(only.err, /a fence inside a block quote is not supported/);
  const mixed = await specGate(SPEC.replace('No greeting exists.', 'No greeting exists.\n\n> ~~~\n> [policy]: /guide\n> ~~~'));
  assert.equal(mixed.code, 1);
  assert.match(mixed.err, /a fence inside a block quote is not supported/);
});

test('R66-5: a comment beside an inline tag is refused; one quoted in code alone still passes', async () => {
  const s = await specGate(SPEC.replace(CRIT, '- [ ] <span title="`"></span><!-- ` unfinished -->'));
  assert.equal(s.code, 1);
  assert.match(s.err, /an HTML comment hides text from a reader/);
  const quoted = await specGate(SPEC.replace(CRIT, '- [ ] greet never prints `<!--` text'));
  assert.equal(quoted.code, 0, quoted.err);
});

test('R66-6: an unreadable contract is a failed contracts-valid entry in a complete JSON report', async () => {
  const dir = await repo();
  const p = path.join(dir, 'factory', 'stages', '01-grill', 'CONTEXT.md');
  fs.rmSync(p);
  fs.mkdirSync(p);
  const c = await cli(dir, ['check', '--json']);
  assert.equal(c.code, 1);
  const report = JSON.parse(c.out);
  const results = Array.isArray(report) ? report : report.results;
  const contracts = results.find((r) => r.id === 'contracts-valid');
  assert.equal(contracts.ok, false);
  assert.match(contracts.message, /01-grill: CONTEXT\.md unreadable/);
  assert.ok(results.some((r) => r.id === 'ledgers-intact'), 'the checks after it still ran');
});
