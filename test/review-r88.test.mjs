// Regression tests for the eighty-eighth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import { proseReason } from '../src/lib/gates.mjs';
import { SPEC, advanceTo, cli, repo, write } from './helpers.mjs';

const specGate = async (text) => {
  const dir = await repo();
  const rd = await advanceTo(dir, '02-spec');
  write(dir, `${rd}/02-spec/spec.md`, text);
  return cli(dir, ['gate']);
};
const retroGate = async (corrections) => {
  const dir = await repo();
  const rd = await advanceTo(dir, '07-retro');
  write(dir, `${rd}/07-retro/retro.md`, `# Retro\n\n## Corrections\n${corrections}\n`);
  return cli(dir, ['gate']);
};
const CRIT = SPEC.match(/## Acceptance criteria\n[\s\S]*?(?=\n## |$)/)[0];
const crit = (line) => specGate(SPEC.replace(CRIT, `## Acceptance criteria\n${line}`));
const PLAIN = /a link in a governed document is plain/;
const BT = String.fromCharCode(96);
const RETRO = /must end in "check: <id>" or "prose: <why it cannot be a check>"/;

test('R88-1: a backtick inside an autolink opens no code span, so link syntax between two autolinks is still read', async () => {
  const g = await retroGate(`- Fix <https://e.org/${BT}> [[a](.)](u '[doc](. "old') prose: needs judgment") <https://e.org/${BT}>`);
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, PLAIN);
  const span = await crit(`- [ ] ${BT}a <https://x/${BT}[[a](.)](u)${BT}>${BT} works`);
  assert.equal(span.code, 1, span.err);
  assert.match(span.err, PLAIN);
  const ok = await crit('- [ ] See <https://e.org/a> and [the guide](/guide) works');
  assert.equal(ok.code, 0, ok.err);
});

test('R88-2: the reason is read after the same plain marker that qualified, so an empty last field fails', async () => {
  const g = await retroGate(`- Document the ${BT}prose:${BT} field -> prose:`);
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, RETRO);
  const ok = await retroGate(`- Document the ${BT}prose:${BT} field -> prose: wording needs judgment`);
  assert.equal(ok.code, 0, ok.err);
  assert.equal(proseReason(`- Document the ${BT}prose:${BT} field -> prose:`), null);
  assert.equal(proseReason('- Fix it -> prose: needs judgment'), 'needs judgment');
  assert.equal(proseReason('- Fix it -> prose: old prose:'), null);
  assert.equal(proseReason(`- Fix it ${BT}prose: in code${BT}`), null);
  const code = await retroGate(`- Fix it ${BT}prose: in code${BT}`);
  assert.equal(code.code, 1, code.err);
});

test('R88-3: code-span padding is stripped, so the character a reader sees before the marker decides', async () => {
  const g = await retroGate(`- Fix pre${BT} fix ${BT}prose: required`);
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, RETRO);
  const ok = await retroGate(`- Fix pre${BT} fix ${BT} prose: required`);
  assert.equal(ok.code, 0, ok.err);
});

test('R88-4: a link label holding an autolink is a nested link and is refused', async () => {
  const g = await crit('- [ ] [Contact <qa@example.org>](/support) works');
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, PLAIN);
  const ok = await crit('- [ ] [Contact](/support) or <qa@example.org> works');
  assert.equal(ok.code, 0, ok.err);
});
