// Regression tests for the ninety-ninth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import { listItemText } from '../src/lib/core.mjs';
import { proseReason } from '../src/lib/gates.mjs';
import { advanceTo, cli, repo, write } from './helpers.mjs';

const retroGate = async (corrections) => {
  const dir = await repo();
  const rd = await advanceTo(dir, '07-retro');
  write(dir, `${rd}/07-retro/retro.md`, `# Retro\n\n## Corrections\n${corrections}\n`);
  return cli(dir, ['gate']);
};
const BT = String.fromCharCode(96);
const RETRO = /must end in "check: <id>" or "prose: <why it cannot be a check>"/;
const BS = String.fromCharCode(92);
const LS = String.fromCharCode(0x2028);
const NBSP = String.fromCharCode(0xa0);

test('R99-1: flanking uses CommonMark whitespace, so U+2028 is not a space and the item end keeps it', async () => {
  const item = `- Naming${LS}*[context ](u)*[prose: judgment](v)`;
  const g = await retroGate(item);
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, RETRO);
  assert.equal(proseReason(item), null);
  assert.equal(proseReason('- Naming *[context ](u)*[prose: judgment](v)'), 'judgment');
  assert.equal(proseReason(`- Naming${NBSP}*[context ](u)*[prose: judgment](v)`), 'judgment');
  assert.equal(proseReason(`- Fix prose: why${LS}`), `why${LS}`);
  assert.equal(listItemText(`- why${LS} 	`), `why${LS}`);
  assert.equal(listItemText(`- why${NBSP}`), `why${NBSP}`);
});

test('R99-2: the ambiguity check reads the rendered reason, so literal punctuation never forms a second marker', async () => {
  const ok = await retroGate(`- Naming prose: keep the exact prefix ${BT}pro_se:${BT}`);
  assert.equal(ok.code, 0, ok.err);
  assert.equal(proseReason(`- Naming prose: keep the exact prefix ${BT}pro_se:${BT}`), 'keep the exact prefix pro_se:');
  assert.equal(proseReason(`- Fix prose: keep ${BT}x${BT} and ${BT}prose:${BT} y`), null);
  assert.equal(proseReason('- Fix prose: x ~~pro~~se: y'), null);
  assert.equal(proseReason(`- Fix prose: keep pro${BS}~se: y`), `keep pro~se: y`);
});

test('R99-3: an escape shows its punctuation once in the reason', () => {
  assert.equal(proseReason(`- Naming *prose:* document glob${BS}* syntax`), 'document glob* syntax');
  assert.equal(proseReason(`- Fix prose: a ${BS}${BS} b ${BS}_c${BS}_`), `a ${BS} b _c_`);
});

test('R99-4: unmatched closers are searched once per class, so a long correction stays linear', () => {
  const item = '- Fix prose: ' + 'a _x* '.repeat(40000);
  const t = Date.now();
  assert.equal(proseReason(item).startsWith('a _x* a _x*'), true);
  assert.ok(Date.now() - t < 1000, `took ${Date.now() - t} ms`);
  assert.equal(proseReason('- Fix prose: *a _b* c_'), 'a _b c_');
});
