// Regression tests for the fifty-first independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { GRILL, SLICES, TEST_SRC, advanceTo, cli, read, repo, tmpDir, write } from './helpers.mjs';

const WIN = process.platform === 'win32';
const events = (dir, rd) => read(dir, `${rd}/ledger.ndjson`).trim().split('\n').map(JSON.parse);

/** A run at 05-prove with a passing proof and a SHIP verdict for it, not yet gated. `extra` adds verify steps. */
async function proven(extra = []) {
  const saved = SLICES.slices[0].verify;
  SLICES.slices[0].verify = [...saved, ...extra];
  let dir;
  let rd;
  try {
    dir = await repo();
    rd = await advanceTo(dir, '05-prove');
  } finally {
    SLICES.slices[0].verify = saved;
  }
  return { dir, rd, ...(await passingProof(dir, rd)) };
}
async function passingProof(dir, rd) {
  const p = await cli(dir, ['prove']);
  assert.equal(p.code, 0, p.err);
  const hash = p.out.match(/proof ([0-9a-f]{64})/)[1];
  assert.equal((await cli(dir, ['dispatch', 'verifier'])).code, 0);
  write(dir, `${rd}/05-prove/proof.md`, '# Proof\n- greet("Ada") checked by running node: Hello, Ada!\n');
  write(dir, `${rd}/05-prove/verdict.json`, JSON.stringify({ verdict: 'SHIP', proof: hash, builder_model: 'acme/alpha', verifier_model: 'acme/beta' }));
  return { hash };
}

test('R51-1: a slice program that is gone on a repeat prove records a failed proof', async () => {
  // A program outside the repo, named by absolute path: present for the first proof, gone for the second.
  const tool = path.join(tmpDir(), WIN ? 'tool.exe' : 'tool');
  // A copy on Windows: a hard link shares the running node.exe's file, which Windows will not delete (EPERM).
  if (WIN) fs.copyFileSync(process.execPath, tool);
  else try { fs.linkSync(process.execPath, tool); } catch { fs.copyFileSync(process.execPath, tool); }
  const { dir, rd } = await proven([[tool, '--version']]);
  fs.rmSync(tool, { maxRetries: 10, retryDelay: 200 }); // a just-run copy may be held briefly (antivirus)
  const again = await cli(dir, ['prove']);
  assert.equal(again.code, 1);
  const last = events(dir, rd).filter((e) => e.type === 'proof').pop();
  assert.equal(last.ok, false);
  assert.match(last.error, /command not found/);
  const g = await cli(dir, ['gate']);
  assert.equal(g.code, 1);
  assert.match(g.err, /latest proof failed/);
});

test('R51-2: a second Open questions section, a broken bullet and a bare marker all keep the grill open', async () => {
  const dir = await repo();
  await cli(dir, ['new', 'greeting']);
  const rd = fs.readdirSync(path.join(dir, 'factory', 'runs')).filter((n) => /^\d/.test(n))[0];
  const cases = [
    [`${GRILL}\n## Open questions\n- Who owns rollback?\n`, /2 "## Open questions" sections/],
    [GRILL.replace(/## Open questions\nnone\n/, '## Open questions\n- Who owns rollback?\n'), /1 open question/],
    [GRILL.replace(/## Open questions\nnone\n/, '## Open questions\n-\n'), /1 open question/],
  ];
  for (const [md, want] of cases) {
    assert.notEqual(md, GRILL);
    write(dir, `factory/runs/${rd}/01-grill/grill.md`, md);
    const g = await cli(dir, ['gate']);
    assert.equal(g.code, 1, md);
    assert.match(g.err, want, md);
  }
});

test('R51-3: a gate 05 fingerprint refusal is reported even when verdict.json is broken', { skip: WIN && 'needs a FIFO' }, async () => {
  const { execFileSync } = await import('node:child_process');
  const { dir, rd } = await proven();
  const before = events(dir, rd).filter((e) => e.type === 'gate_fail').length;
  execFileSync('mkfifo', [path.join(dir, 'events.fifo')]);
  write(dir, `${rd}/05-prove/verdict.json`, '{"verdict": "SH');
  const g = await cli(dir, ['gate']);
  assert.equal(g.code, 1);
  assert.match(g.err, /events\.fifo is not a file, folder or link/);
  assert.equal(events(dir, rd).filter((e) => e.type === 'gate_fail').length, before + 1);
});

test('R51-4: a FIFO a slice leaves behind fails that proof, keeps the slice result, and the old verdict stays refused', { skip: WIN && 'needs a FIFO' }, async () => {
  const dir = await repo();
  const rd = await advanceTo(dir, '05-prove');
  // The test makes a FIFO only when asked, so the first proof passes and the second leaves one behind.
  write(dir, 'greet.test.mjs', `${TEST_SRC}import { execFileSync } from 'node:child_process';\nif (process.env.LEAVE_FIFO) execFileSync('mkfifo', ['events.fifo']);\n`);
  await passingProof(dir, rd);
  // Slices inherit this process's environment, not the CLI's io.env.
  process.env.LEAVE_FIFO = '1';
  let again;
  try { again = await cli(dir, ['prove']); } finally { delete process.env.LEAVE_FIFO; }
  assert.equal(again.code, 1);
  const last = events(dir, rd).filter((e) => e.type === 'proof').pop();
  assert.equal(last.ok, false);
  assert.match(last.error, /events\.fifo is not a file, folder or link/);
  assert.equal(last.slices.length, 1);
  assert.equal(last.slices[0].slice, 'greet');
  assert.equal(last.slices[0].ok, true, 'the slice itself passed');
  fs.rmSync(path.join(dir, 'events.fifo'));
  const g = await cli(dir, ['gate']);
  assert.equal(g.code, 1);
  assert.match(g.err, /latest proof failed/);
});
