// Regression tests for the fifty-sixth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { _lock, appendEvent } from '../src/lib/ledger.mjs';
import { HASH_FORMAT, openRun, passedProof, stageById, verdictProof } from '../src/lib/factory.mjs';
import { artifactHash } from '../src/lib/gates.mjs';
import { APPROVE_ENV, GRILL, TEST_SRC, advanceTo, cli, read, repo, write } from './helpers.mjs';

const events = (dir, rd) => read(dir, `${rd}/ledger.ndjson`).trim().split('\n').map(JSON.parse);
const ledger = (dir, rd) => path.join(dir, rd, 'ledger.ndjson');

async function proven(before = () => {}) {
  const dir = await repo();
  const rd = await advanceTo(dir, '05-prove');
  before(dir);
  const p = await cli(dir, ['prove']);
  assert.equal(p.code, 0, p.err);
  const hash = p.out.match(/proof ([0-9a-f]{64})/)[1];
  assert.equal((await cli(dir, ['dispatch', 'verifier'])).code, 0);
  write(dir, `${rd}/05-prove/proof.md`, '# Proof\n- greet("Ada") checked by running node: Hello, Ada!\n');
  write(dir, `${rd}/05-prove/verdict.json`, JSON.stringify({ verdict: 'SHIP', proof: hash, builder_model: 'acme/alpha', verifier_model: 'acme/beta' }));
  return { dir, rd };
}
async function shipping(before) {
  const r = await proven(before);
  assert.equal((await cli(r.dir, ['gate'], { env: APPROVE_ENV })).code, 3);
  assert.equal((await cli(r.dir, ['approve'], { env: APPROVE_ENV })).code, 0);
  assert.equal((await cli(r.dir, ['gate'])).code, 0);
  write(r.dir, `${r.rd}/06-ship/ship.md`, '# Ship\nhttps://example.com/acme/x/pull/1\n');
  return r;
}

test('R56-1: a fence in an outer list item after a nested bullet does not hide Open questions', async () => {
  const dir = await repo();
  await cli(dir, ['new', 'greeting']);
  const rd = fs.readdirSync(path.join(dir, 'factory', 'runs')).filter((n) => /^\d/.test(n))[0];
  write(dir, `factory/runs/${rd}/01-grill/grill.md`, `${GRILL}\n## Notes\n1. outer\n   - inner\n   \`\`\`sh\n   npm test\n     \`\`\`\n\n## Open questions\n- Who owns rollback?\n`);
  const g = await cli(dir, ['gate']);
  assert.equal(g.code, 1);
  assert.match(g.err, /2 "## Open questions" sections/);
});

test('R56-2: an unnamed 05 pass counts only for files a human approved before it', async () => {
  const A = { type: 'proof', hash: 'a', ok: true };
  const B = { type: 'proof', hash: 'b', ok: true };
  const stale = { type: 'approve', stage: '05-prove', artifactHash: 'hA' };
  const passB = { type: 'gate_pass', stage: '05-prove', artifactHash: 'hB' };
  const r = passedProof([A, stale, B, passB], { readVerdict: () => 'b' });
  assert.equal(r.unknown, true);
  assert.equal(r.proof, null);
  // Through gate 06 and artifacts-intact.
  const dir = await repo();
  const rd = await advanceTo(dir, '06-ship');
  write(dir, `${rd}/06-ship/ship.md`, '# Ship\nhttps://example.com/acme/x/pull/1\n');
  const first = events(dir, rd).filter((e) => e.type === 'proof').pop();
  appendEvent(ledger(dir, rd), { type: 'rewind', to: '05-prove' });
  appendEvent(ledger(dir, rd), { type: 'approve', stage: '05-prove', artifactHash: 'for-other-files', hashFormat: HASH_FORMAT, by: 't', mode: 'noninteractive' });
  const { hash, prev, ts, ...body } = first;
  const later = appendEvent(ledger(dir, rd), { ...body, attempt: undefined });
  const vf = path.join(dir, rd, '05-prove', 'verdict.json');
  fs.writeFileSync(vf, JSON.stringify({ ...JSON.parse(fs.readFileSync(vf, 'utf8')), proof: later.hash }));
  const h = artifactHash(openRun(dir, path.basename(rd)), stageById('05-prove'));
  appendEvent(ledger(dir, rd), { type: 'gate_pass', stage: '05-prove', artifactHash: h, hashFormat: HASH_FORMAT });
  const g = await cli(dir, ['gate']);
  assert.equal(g.code, 1);
  assert.match(g.err, /the proof 05-prove approved is not in the ledger/);
  const c = await cli(dir, ['check']);
  assert.match(c.out + c.err, /the proof 05-prove approved is not in the ledger/);
});

test('R56-3: a verify result that finishes after a rewind is not recorded', async (t) => {
  const dir = await repo();
  const rd = await advanceTo(dir, '04-build');
  write(dir, 'greet.test.mjs', TEST_SRC);
  write(dir, 'greet.mjs', 'export const greet = () => "";\n'); // RED, as the previous build left it
  const real = _lock.create;
  t.after(() => { _lock.create = real; });
  let armed = true;
  _lock.create = (p) => {
    if (armed && p.endsWith('ledger.ndjson.lock')) { armed = false; _lock.create = real; appendEvent(ledger(dir, rd), { type: 'rewind', to: '03-slice' }); }
    return real(p);
  };
  const v = await cli(dir, ['verify', '--slice', 'greet']).catch((e) => ({ code: 99, err: e.message }));
  _lock.create = real;
  assert.notEqual(v.code, 0);
  assert.match(v.err, /ledger changed while/);
  const ev = events(dir, rd);
  assert.equal(ev.slice(ev.findLastIndex((e) => e.type === 'rewind')).some((e) => e.type === 'verify'), false);
});

test('R56-4: checks never open an unfinished run\'s verdict, and only a regular file is read', async (t) => {
  const dir = await repo();
  await cli(dir, ['new', 'greeting']);
  const rd = fs.readdirSync(path.join(dir, 'factory', 'runs')).filter((n) => /^\d/.test(n))[0];
  write(dir, `factory/runs/${rd}/05-prove/verdict.json`, '{"proof":"x"}');
  const realRead = fs.readFileSync;
  t.after(() => { fs.readFileSync = realRead; });
  const opened = [];
  fs.readFileSync = (p, ...rest) => { if (String(p).endsWith('verdict.json')) opened.push(String(p)); return realRead(p, ...rest); };
  await cli(dir, ['check']);
  fs.readFileSync = realRead;
  assert.deepEqual(opened, []);
  const run = openRun(dir, rd);
  assert.equal(verdictProof(run), 'x');
  fs.rmSync(path.join(dir, `factory/runs/${rd}/05-prove/verdict.json`));
  fs.mkdirSync(path.join(dir, `factory/runs/${rd}/05-prove/verdict.json`));
  assert.equal(verdictProof(run), null, 'a folder (or FIFO, device, link) is never read');
  fs.rmSync(path.join(dir, `factory/runs/${rd}/05-prove/verdict.json`), { recursive: true });
  write(dir, 'elsewhere.json', '{"proof":"y"}');
  let linked = true;
  try { fs.symlinkSync(path.join(dir, 'elsewhere.json'), path.join(dir, `factory/runs/${rd}/05-prove/verdict.json`), 'file'); } catch { linked = false; }
  if (linked) assert.equal(verdictProof(run), null, 'a linked verdict is not followed');
});

test('R56-5: a check that changes the proven tree fails gate 06', async (t) => {
  t.after(() => { delete process.env.REWRITE_ON_CHECK; });
  const { dir } = await shipping((d) => write(d, 'factory/checks/rewrites.mjs', "import fs from 'node:fs'; import path from 'node:path';\nexport const id = 'rewrites';\nexport function run(root) { if (process.env.REWRITE_ON_CHECK) fs.appendFileSync(path.join(root, 'greet.mjs'), '// regenerated\\n'); return { ok: true, message: 'ok' }; }\n"));
  process.env.REWRITE_ON_CHECK = '1';
  const g = await cli(dir, ['gate']);
  delete process.env.REWRITE_ON_CHECK;
  assert.equal(g.code, 1);
  assert.match(g.err, /a check changed the working tree while gate 06 ran/);
});

test('R56-6: a prove start rechecks the slice plan', () => {
  const text = fs.readFileSync(new URL('../src/commands/run.mjs', import.meta.url), 'utf8');
  assert.match(text, /lockedSlices\(run\)\.hash !== locked\.hash\) throw new LockinError\('slices\.json changed while prove started/);
});
