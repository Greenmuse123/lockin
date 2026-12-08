// Multi-model dispatch against stub adapters (node scripts). Real harnesses are covered by `doctor --smoke`.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { scrubEnv } from '../src/commands/dispatch.mjs';
import { advanceTo, cli, read, repo, runDir, write } from './helpers.mjs';

const FAKE = `let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{
  if (d.includes('LOCKIN_SMOKE_OK')) { process.stdout.write('LOCKIN_SMOKE_OK\\n'); return; }
  process.stdout.write('model=' + process.argv[2] + ' bytes=' + d.length + ' env=' + (process.env.LOCKIN_APPROVE_NONINTERACTIVE || 'none') + '\\n' + d.slice(0, 400));
});`;

async function withFakes(models = { alpha: 'acme/alpha', beta: 'acme/beta' }, roles = { builder: 'alpha', verifier: 'beta' }) {
  const dir = await repo();
  write(dir, 'fake-model.mjs', FAKE);
  const cfg = JSON.parse(read(dir, 'factory/config.json'));
  cfg.adapters = Object.fromEntries(Object.entries(models).map(([n, m]) => [n, { cmd: 'node', args: ['fake-model.mjs', n], model: m }]));
  cfg.roles = { griller: roles.builder, planner: roles.builder, ...roles };
  write(dir, 'factory/config.json', JSON.stringify(cfg, null, 2));
  return dir;
}

test('dispatch sends the scoped context over stdin, saves the transcript, and logs the model', async () => {
  const dir = await withFakes();
  await cli(dir, ['new', 'x']);
  const r = await cli(dir, ['dispatch', 'griller'], { env: { LOCKIN_APPROVE_NONINTERACTIVE: '1' } });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /model=alpha bytes=\d+ env=none/); // approval escape hatch is not forwarded
  assert.match(r.out, /You are the GRILLER/);
  const rd = runDir(dir);
  const ev = read(dir, `${rd}/ledger.ndjson`).trim().split('\n').map(JSON.parse).find((e) => e.type === 'dispatch');
  assert.equal(ev.model, 'acme/alpha');
  assert.equal(ev.code, 0);
  assert.ok(fs.existsSync(path.join(dir, rd, '01-grill', ev.transcript)));
});

test('dispatch enforces stage order: only the role that owns the current stage may run', async () => {
  const dir = await withFakes();
  await cli(dir, ['new', 'x']);
  const r = await cli(dir, ['dispatch', 'verifier']);
  assert.equal(r.code, 1);
  assert.match(r.err, /belongs to the griller/);
});

test('dispatch --dry-run shows argv and size without running anything', async () => {
  const dir = await withFakes();
  await cli(dir, ['new', 'x']);
  const r = await cli(dir, ['dispatch', 'griller', '--dry-run']);
  assert.match(r.out, /would run: node fake-model\.mjs alpha/);
  assert.match(r.out, /model: acme\/alpha/);
});

test('independence: a verifier on the same model as the builder is refused and logged', async () => {
  const dir = await withFakes({ alpha: 'acme/alpha', alpha2: 'ACME/Alpha' }, { builder: 'alpha', verifier: 'alpha2' });
  const rd = await advanceTo(dir, '05-prove');
  const r = await cli(dir, ['dispatch', 'verifier']);
  assert.equal(r.code, 2);
  assert.match(r.err, /same model that built this/);
  const refused = read(dir, `${rd}/ledger.ndjson`).includes('"type":"dispatch_refused"');
  assert.ok(refused);
});

test('the verdict must name the models that were actually dispatched', async () => {
  const dir = await withFakes();
  const rd = await advanceTo(dir, '04-build'); // builder dispatch below is recorded as model acme/alpha
  assert.equal((await cli(dir, ['dispatch', 'builder', '--slice', 'greet'])).code, 0);
  const { default: helpers } = { default: await import('./helpers.mjs') };
  helpers.write(dir, 'greet.test.mjs', helpers.TEST_SRC);
  helpers.write(dir, 'greet.mjs', 'export const greet = () => "";\n');
  await cli(dir, ['verify']);
  helpers.write(dir, 'greet.mjs', 'export const greet = (n) => `Hello, ${n}!`;\n');
  await cli(dir, ['verify']);
  assert.equal((await cli(dir, ['gate'])).code, 0);
  const hash = (await cli(dir, ['prove'])).out.match(/proof ([0-9a-f]{64})/)[1];
  write(dir, `${rd}/05-prove/proof.md`, '# Proof\n');
  write(dir, `${rd}/05-prove/verdict.json`, JSON.stringify({ verdict: 'SHIP', proof: hash, builder_model: 'anthropic/claude', verifier_model: 'acme/beta' }));
  assert.match((await cli(dir, ['gate'])).err, /is not a model that was dispatched to build this run \(acme\/alpha\)/);
});

test('doctor --smoke: passes for an adapter that answers, fails with a fix for one that does not', async () => {
  const dir = await withFakes();
  const ok = await cli(dir, ['doctor', '--smoke']);
  assert.match(ok.out, /OK\s+smoke alpha \(acme\/alpha\): exit 0/);
  const cfg = JSON.parse(read(dir, 'factory/config.json'));
  write(dir, 'fail-model.mjs', "process.stderr.write('not logged in'); process.exit(4)");
  cfg.adapters.beta.args = ['fail-model.mjs'];
  write(dir, 'factory/config.json', JSON.stringify(cfg));
  const bad = await cli(dir, ['doctor', '--smoke']);
  assert.equal(bad.code, 1);
  assert.match(bad.out, /FAIL\s+smoke beta/);
  assert.match(bad.out, /fix: run "node" yourself once to log in/);
});

test('scrubEnv drops every LOCKIN_ variable and keeps the rest', () => {
  assert.deepEqual(scrubEnv({ PATH: '/bin', LOCKIN_APPROVE_NONINTERACTIVE: '1', LOCKIN_X: 'y', HOME: '/h' }), { PATH: '/bin', HOME: '/h' });
});
