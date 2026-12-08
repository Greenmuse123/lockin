import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  canonical, insideRoot, listItems, parseFrontMatter, placeholders, readText, section,
} from '../src/lib/core.mjs';
import { slugify, validateConfig, DEFAULT_CONFIG } from '../src/lib/factory.mjs';
import { appendEvent, readLedger, verifyChain } from '../src/lib/ledger.mjs';
import { parseArgs } from '../src/cli.mjs';
import { tmpDir } from './helpers.mjs';

test('front matter: scalars, inline lists, block lists, CRLF', () => {
  const src = '---\r\nstage: 01-grill\r\nhuman: true\r\nn: 3\r\ntags: [a, b]\r\ninputs:\r\n  - x.md\r\n  - {run}/y?\r\n---\r\n# Body\r\n';
  const { data, body } = parseFrontMatter(src);
  assert.deepEqual(data, { stage: '01-grill', human: true, n: 3, tags: ['a', 'b'], inputs: ['x.md', '{run}/y?'] });
  assert.equal(body, '# Body\n');
});

test('front matter: rejects lines it does not understand', () => {
  assert.throws(() => parseFrontMatter('---\n: nope\n---\n'), /not understood/);
});

test('section + listItems: case-insensitive heading, stops at next h2, CRLF safe', () => {
  const md = '# T\r\n## Decisions\r\n- one\r\n* two\r\n1. three\r\n## Next\r\n- no\r\n';
  assert.deepEqual(listItems(section(md, 'decisions')), ['one', 'two', 'three']);
  assert.equal(section(md, 'missing'), null);
});

test('placeholders catch TBD/TODO/FIXME/OPEN: but not words containing them', () => {
  assert.equal(placeholders('a TBD here\nTODOS fine\nOPEN: x\ntodo lower').length, 2);
});

test('canonical JSON sorts keys deterministically', () => {
  assert.equal(canonical({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: null } }), '{"a":{"c":null,"d":[2,{"y":2,"z":1}]},"b":1}');
});

test('insideRoot refuses escapes', () => {
  const root = tmpDir();
  assert.ok(insideRoot(root, 'factory/x').startsWith(root));
  assert.throws(() => insideRoot(root, '../outside'), /escapes/);
});

test('slugify handles unicode and empties', () => {
  assert.equal(slugify('Café · Résumé Upload!'), 'cafe-resume-upload');
  assert.equal(slugify('!!!'), 'run');
});

test('readText normalizes CRLF', () => {
  const dir = tmpDir();
  const f = path.join(dir, 'x.md');
  fs.writeFileSync(f, 'a\r\nb\r\n');
  assert.equal(readText(f), 'a\nb\n');
});

test('ledger: appended events verify; any edit breaks the chain', () => {
  const dir = tmpDir();
  const f = path.join(dir, 'ledger.ndjson');
  appendEvent(f, { type: 'a' });
  appendEvent(f, { type: 'verify', ok: false });
  appendEvent(f, { type: 'verify', ok: true });
  assert.deepEqual(verifyChain(readLedger(f)), { ok: true });

  const lines = fs.readFileSync(f, 'utf8').trim().split('\n');
  const forged = lines.map((l, i) => (i === 1 ? l.replace('"ok":false', '"ok":true') : l));
  fs.writeFileSync(f, forged.join('\n') + '\n');
  assert.equal(verifyChain(readLedger(f)).ok, false);

  fs.writeFileSync(f, [lines[0], lines[2]].join('\n') + '\n'); // deleted the RED event
  assert.equal(verifyChain(readLedger(f)).index, 1);
  assert.throws(() => appendEvent(f, { type: 'x' }), /tampered/);
});

test('config validation rejects unsafe adapters and unknown roles', () => {
  const bad = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  bad.adapters.claude.args = ['-p', 'x; rm -rf /'];
  bad.adapters.codex.cmd = 'codex && evil';
  bad.roles.verifier = 'nobody';
  assert.throws(() => validateConfig(bad), (e) => /arg "x; rm -rf \/"/.test(e.message) && /plain command/.test(e.message) && /unknown adapter "nobody"/.test(e.message));
  assert.doesNotThrow(() => validateConfig(DEFAULT_CONFIG));
});

test('parseArgs: booleans, values, = form, -- passthrough', () => {
  assert.deepEqual(parseArgs(['gate', '--run', '001', '--json', '--why=a b', '--', '--x']), {
    positional: ['gate', '--x'],
    flags: { run: '001', json: true, why: 'a b' },
  });
});

test('config validation rejects wrong types and out-of-range values', () => {
  const cfg = (o) => ({ ...DEFAULT_CONFIG, ...o, budgets: { ...DEFAULT_CONFIG.budgets, ...(o.budgets || {}) } });
  assert.throws(() => validateConfig(cfg({ budgets: { contextBytes: 'unlimited' } })), /budgets.contextBytes/);
  assert.throws(() => validateConfig(cfg({ independence: 'yes' })), /independence/);
  assert.throws(() => validateConfig(cfg({ requireDispatchedVerifier: 0 })), /requireDispatchedVerifier/);
  assert.throws(() => validateConfig(cfg({ verifyTimeoutSec: -1 })), /verifyTimeoutSec/);
  assert.throws(() => validateConfig(cfg({ fingerprintExclude: ['../dist'] })), /fingerprintExclude/);
  assert.throws(() => validateConfig(cfg({ maxProseLessonsPerRun: 1.5 })), /maxProseLessonsPerRun/);
  assert.doesNotThrow(() => validateConfig(cfg({})));
});

test('insideRoot refuses a symlink that points outside the repo', (t) => {
  const root = tmpDir();
  const outside = tmpDir();
  try {
    fs.symlinkSync(outside, path.join(root, 'escape'), 'junction');
  } catch {
    t.skip('symlinks not available here');
    return;
  }
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'x');
  assert.throws(() => insideRoot(root, 'escape/secret.txt'), /outside/);
  assert.throws(() => insideRoot(root, 'escape/not-yet.txt'), /outside/);
  fs.mkdirSync(path.join(root, 'real'));
  assert.doesNotThrow(() => insideRoot(root, 'real/file.txt'));
});
