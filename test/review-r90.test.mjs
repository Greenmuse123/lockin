// Regression tests for the ninetieth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { headings } from '../src/lib/core.mjs';
import { bundleHash, recordedHashMatches } from '../src/lib/factory.mjs';
import { SPEC, advanceTo, cli, repo, write } from './helpers.mjs';

const specGate = async (text) => {
  const dir = await repo();
  const rd = await advanceTo(dir, '02-spec');
  write(dir, `${rd}/02-spec/spec.md`, text);
  return cli(dir, ['gate']);
};
const CRIT = SPEC.match(/## Acceptance criteria\n[\s\S]*?(?=\n## |$)/)[0];
const crit = (line) => specGate(SPEC.replace(CRIT, `## Acceptance criteria\n${line}`));
const PLAIN = /a link in a governed document is plain/;
const DEL = String.fromCharCode(127);

test('R90-1: a lone "--" with nothing to underline starts a paragraph that an indented line continues', async () => {
  const g = await specGate(SPEC.replace('No greeting exists.', 'No greeting exists.\n\n--\n    <div hidden>'));
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, /HTML a reader does not see|inline HTML is not supported/);
  assert.equal(headings('--\n    code').indented.size, 0);
  assert.equal(headings('\n    code').indented.size, 1);});

test('R90-2: approval hashes the bytes, so an edit hidden by malformed UTF-8 voids it', () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lockin-r90-'));
  const stage = { id: '01-grill', artifacts: ['grill.md'] };
  const file = path.join(runDir, '01-grill', 'grill.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const doc = (unit) => Buffer.concat([Buffer.from('# Grill\n\n- D1: Measure output in '), Buffer.from([unit]), Buffer.from('C.\r\n')]);
  fs.writeFileSync(file, doc(0xb0));
  const ev = { type: 'approve', stage: stage.id, hashFormat: 3, artifactHash: bundleHash(runDir, stage) };
  assert.equal(recordedHashMatches(runDir, stage, ev), true);
  fs.writeFileSync(file, doc(0xb5));
  assert.equal(recordedHashMatches(runDir, stage, ev), false);
  fs.writeFileSync(file, Buffer.from(doc(0xb0).toString('latin1').replace(/\r\n/g, '\n'), 'latin1'));
  assert.equal(recordedHashMatches(runDir, stage, ev), true, 'CRLF to LF alone keeps approval');
  fs.rmSync(runDir, { recursive: true, force: true });
});

test('R90-3: a backslash escapes only ASCII punctuation, so it cannot hide a DEL in a link label', async () => {
  const g = await crit(`- [ ] Read [the\\${DEL}guide](/guide)`);
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, PLAIN);
  const ok = await crit('- [ ] Read [the guide](/guide) and a literal \\* star');
  assert.equal(ok.code, 0, ok.err);
});
