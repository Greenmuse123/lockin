// Deterministic stage gates. A gate checks FORM and EVIDENCE, never truth; humans approve at 01 and 05.
import fs from 'node:fs';
import path from 'node:path';
import { listItems, placeholders, readJson, readText, section, sha256 } from './core.mjs';
import { normalizeModel } from './factory.mjs';
import { runArgv } from './exec.mjs';
import { treeFingerprint } from './fingerprint.mjs';
import { checkFiles, loadCheck, runAllChecks, selfTest } from './checks.mjs';

// ---------- shared helpers ----------

function noPlaceholders(text, file, fail) {
  for (const p of placeholders(text)) fail(`${file}:${p.line} has a placeholder: "${p.text.trim()}"`);
}

function artifactPath(run, stageId, name) {
  return path.join(run.dir, stageId, name);
}

export function artifactHash(run, stage) {
  if (!stage.artifact) return null;
  const p = artifactPath(run, stage.id, stage.artifact);
  return fs.existsSync(p) ? sha256(fs.readFileSync(p)) : null;
}

// ---------- slices ----------

export function loadSlices(run) {
  const file = artifactPath(run, '03-slice', 'slices.json');
  const raw = readText(file);
  if (raw === null) return { file, raw: null, slices: null, hash: null };
  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    return { file, raw, slices: null, hash: sha256(raw), error: `slices.json is not JSON: ${e.message}` };
  }
  return { file, raw, slices: Array.isArray(data.slices) ? data.slices : null, hash: sha256(raw), error: Array.isArray(data.slices) ? null : 'slices.json must be { "slices": [...] }' };
}

export function validateSlices(slices) {
  const problems = [];
  const ids = new Set();
  slices.forEach((s, i) => {
    const at = `slice[${i}]`;
    if (!s || typeof s !== 'object') { problems.push(`${at} must be an object`); return; }
    if (typeof s.id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(s.id)) problems.push(`${at}.id must be kebab-case`);
    else if (ids.has(s.id)) problems.push(`duplicate slice id "${s.id}"`);
    else ids.add(s.id);
    if (typeof s.title !== 'string' || !s.title.trim()) problems.push(`${at}.title required`);
    if (!Array.isArray(s.acceptance) || s.acceptance.length === 0) problems.push(`${at} (${s.id}) needs >= 1 acceptance criterion`);
    if (!Array.isArray(s.verify) || s.verify.length === 0) problems.push(`${at} (${s.id}) needs >= 1 verify command`);
    else s.verify.forEach((argv, j) => {
      if (!Array.isArray(argv) || argv.length === 0 || argv.some((a) => typeof a !== 'string')) {
        problems.push(`${at} (${s.id}).verify[${j}] must be an argv array like ["node","--test"]`);
      }
    });
    if (s.blocked_by !== undefined && !Array.isArray(s.blocked_by)) problems.push(`${at}.blocked_by must be an array`);
    if (s.files !== undefined && !Array.isArray(s.files)) problems.push(`${at}.files must be an array`);
  });
  for (const s of slices) for (const b of s.blocked_by || []) if (!ids.has(b)) problems.push(`slice "${s.id}" blocked_by unknown "${b}"`);
  if (!problems.length) {
    const cycle = findCycle(slices);
    if (cycle) problems.push(`blocked_by cycle: ${cycle.join(' -> ')}`);
  }
  return problems;
}

function findCycle(slices) {
  const edges = new Map(slices.map((s) => [s.id, s.blocked_by || []]));
  const state = new Map();
  const stack = [];
  const visit = (id) => {
    if (state.get(id) === 1) return [...stack.slice(stack.indexOf(id)), id];
    if (state.get(id) === 2) return null;
    state.set(id, 1);
    stack.push(id);
    for (const n of edges.get(id) || []) {
      const c = visit(n);
      if (c) return c;
    }
    stack.pop();
    state.set(id, 2);
    return null;
  };
  for (const s of slices) {
    const c = visit(s.id);
    if (c) return c;
  }
  return null;
}

/** Slices in dependency order (blockers first). */
export function orderSlices(slices) {
  const done = new Set();
  const out = [];
  let progress = true;
  while (out.length < slices.length && progress) {
    progress = false;
    for (const s of slices) {
      if (done.has(s.id)) continue;
      if ((s.blocked_by || []).every((b) => done.has(b))) {
        out.push(s);
        done.add(s.id);
        progress = true;
      }
    }
  }
  return out;
}

export function slicesGateHash(run) {
  const pass = run.events.filter((e) => e.type === 'gate_pass' && e.stage === '03-slice').pop();
  return pass ? pass.slicesHash : null;
}

/** Refuse to run commands from a slices.json that changed after its gate. */
export function lockedSlices(run) {
  const loaded = loadSlices(run);
  const locked = slicesGateHash(run);
  if (!locked) return { error: 'slices.json has not passed its gate yet' };
  if (loaded.hash !== locked) return { error: 'slices.json changed after the 03-slice gate passed; commands are untrusted. Restore it or start a new run.' };
  return { slices: loaded.slices, hash: loaded.hash };
}

export async function runSliceVerify(root, cfg, slice) {
  const results = [];
  // Verify commands run as top-level processes, even when lockin itself runs under a test runner.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  for (const argv of slice.verify) {
    const r = await runArgv(argv, { cwd: root, timeoutSec: cfg.verifyTimeoutSec, env });
    results.push({ argv, code: r.code, timedOut: r.timedOut, stdout: r.stdout, stderr: r.stderr });
    if (r.code !== 0) break;
  }
  return { ok: results.every((r) => r.code === 0) && results.length === slice.verify.length, results };
}

// ---------- per-stage validators ----------

const VALIDATORS = {
  async '01-grill'(ctx) {
    const { run, fail } = ctx;
    const file = artifactPath(run, '01-grill', 'grill.md');
    const md = readText(file);
    if (md === null) return fail('01-grill/grill.md missing');
    const decisions = listItems(section(md, 'Decisions'));
    if (decisions.length === 0) fail('grill.md needs a "## Decisions" section with at least one item');
    const open = section(md, 'Open questions');
    if (open === null) fail('grill.md needs a "## Open questions" section (write "none" when resolved)');
    else {
      const items = listItems(open).filter((i) => !/^none\.?$/i.test(i));
      const bare = open.trim().toLowerCase().replace(/\.$/, '');
      if (items.length) fail(`${items.length} open question(s) remain; keep grilling until the design tree is resolved`);
      else if (bare && bare !== 'none' && !listItems(open).length) fail('"## Open questions" must be empty or say "none"');
    }
    noPlaceholders(md, 'grill.md', fail);
  },

  async '02-spec'(ctx) {
    const { run, fail } = ctx;
    const md = readText(artifactPath(run, '02-spec', 'spec.md'));
    if (md === null) return fail('02-spec/spec.md missing');
    for (const s of ['Problem', 'Goals', 'Non-goals', 'Acceptance criteria']) {
      const body = section(md, s);
      if (body === null || !body.trim()) fail(`spec.md needs a non-empty "## ${s}" section`);
    }
    const criteria = listItems(section(md, 'Acceptance criteria') || '').filter((i) => /^\[[ xX]\]\s+\S/.test(i));
    if (criteria.length === 0) fail('acceptance criteria must be checkbox items: "- [ ] user can ..."');
    noPlaceholders(md, 'spec.md', fail);
  },

  async '03-slice'(ctx) {
    const { run, fail, info } = ctx;
    const loaded = loadSlices(run);
    if (loaded.raw === null) return fail('03-slice/slices.json missing');
    if (loaded.error) return fail(loaded.error);
    if (loaded.slices.length === 0) return fail('slices.json has no slices');
    const problems = validateSlices(loaded.slices);
    for (const p of problems) fail(p);
    if (problems.length) return;
    info.slicesHash = loaded.hash;
    info.commands = loaded.slices.flatMap((s) => s.verify.map((argv) => `${s.id}: ${argv.join(' ')}`));
  },

  async '04-build'(ctx) {
    const { root, cfg, run, fail } = ctx;
    const locked = lockedSlices(run);
    if (locked.error) return fail(locked.error);
    for (const s of locked.slices) {
      const ev = run.events.filter((e) => e.type === 'verify' && e.slice === s.id && e.slicesHash === locked.hash);
      const firstRed = ev.findIndex((e) => !e.ok);
      const firstGreen = ev.findIndex((e) => e.ok);
      if (firstGreen === -1) fail(`slice "${s.id}": no passing verify recorded (lockin verify --slice ${s.id})`);
      else if (firstRed === -1 || firstRed > firstGreen) fail(`slice "${s.id}": no failing (RED) verify recorded before the first GREEN; write the failing test first`);
    }
    if (ctx.failures.length) return;
    for (const s of orderSlices(locked.slices)) {
      const r = await runSliceVerify(root, cfg, s);
      if (!r.ok) fail(`slice "${s.id}" verify fails now: ${r.results.map((x) => `${x.argv.join(' ')} -> ${x.code}`).join(', ')}`);
    }
  },

  async '05-prove'(ctx) {
    const { root, cfg, run, fail } = ctx;
    const proof = run.events.filter((e) => e.type === 'proof').pop();
    if (!proof) return fail('no proof recorded (lockin prove)');
    if (!proof.ok) fail('latest proof failed; fix and re-run lockin prove');
    const now = treeFingerprint(root);
    if (now.hash !== proof.fingerprint) fail('the working tree changed after the latest proof; re-run lockin prove');
    const verdict = readJson(artifactPath(run, '05-prove', 'verdict.json'));
    if (!verdict) return fail('05-prove/verdict.json missing (written by the verifier)');
    if (verdict.verdict !== 'SHIP') fail(`verdict is "${verdict.verdict}", not "SHIP"`);
    if (verdict.proof !== proof.hash) fail('verdict.json "proof" must equal the latest proof hash (lockin status shows it)');
    if (!verdict.builder_model || !verdict.verifier_model) fail('verdict.json needs builder_model and verifier_model');
    else {
      const b = normalizeModel(verdict.builder_model);
      const v = normalizeModel(verdict.verifier_model);
      if (cfg.independence && b === v) fail(`independence: verifier model "${v}" equals builder model "${b}"`);
      const lastBuild = run.events.filter((e) => e.type === 'dispatch' && e.role === 'builder').pop();
      const lastVerify = run.events.filter((e) => e.type === 'dispatch' && e.role === 'verifier').pop();
      if (lastBuild && normalizeModel(lastBuild.model) !== b) fail(`builder_model "${b}" does not match the dispatched builder "${lastBuild.model}"`);
      if (lastVerify && normalizeModel(lastVerify.model) !== v) fail(`verifier_model "${v}" does not match the dispatched verifier "${lastVerify.model}"`);
    }
    if (!readText(artifactPath(run, '05-prove', 'proof.md'))) fail('05-prove/proof.md missing (what the verifier checked, and how)');
  },

  async '06-ship'(ctx) {
    const { root, cfg, run, fail } = ctx;
    const md = readText(artifactPath(run, '06-ship', 'ship.md'));
    if (md === null) return fail('06-ship/ship.md missing');
    if (!/\b[0-9a-f]{7,40}\b/.test(md) && !/https?:\/\/\S+/.test(md)) fail('ship.md must name the commit SHA or the PR URL');
    noPlaceholders(md, 'ship.md', fail);
    const results = await runAllChecks(root, cfg);
    for (const r of results.filter((x) => !x.ok)) fail(`check "${r.id}" fails: ${r.message}`);
  },

  async '07-retro'(ctx) {
    const { root, cfg, run, fail, info } = ctx;
    const md = readText(artifactPath(run, '07-retro', 'retro.md'));
    if (md === null) return fail('07-retro/retro.md missing');
    const body = section(md, 'Corrections');
    if (body === null) return fail('retro.md needs a "## Corrections" section (each item ends in "check: <id>" or "prose: <why>", or write "none")');
    const items = listItems(body).filter((i) => !/^none\.?$/i.test(i));
    const known = new Map();
    for (const f of checkFiles(root)) {
      try {
        const c = await loadCheck(f);
        known.set(c.id, c);
      } catch (e) {
        fail(`check file ${path.basename(f)} failed to load: ${e.message}`);
      }
    }
    let prose = 0;
    for (const item of items) {
      const check = item.match(/check:\s*([a-z0-9][a-z0-9-]*)/i);
      const proseM = item.match(/prose:\s*(\S.*)$/i);
      if (check) {
        const c = known.get(check[1]);
        if (!c) { fail(`correction points to check "${check[1]}" but factory/checks has no such check`); continue; }
        const st = await selfTest(c);
        if (!st.ok) fail(`check "${c.id}" self-test: ${st.message}`);
      } else if (proseM) {
        prose++;
      } else {
        fail(`correction "${item}" must end in "check: <id>" or "prose: <why it cannot be a check>"`);
      }
    }
    info.proseLessons = prose;
    if (prose > cfg.maxProseLessonsPerRun) fail(`${prose} prose-only lessons > maxProseLessonsPerRun (${cfg.maxProseLessonsPerRun}); encode more of them as checks`);
  },
};

/** Validate the run's current stage. Returns { ok, failures, info }. */
export async function validateStage(root, cfg, run) {
  const failures = [];
  const info = {};
  if (!run.stage) return { ok: false, failures: ['run is already done'], info };
  const ctx = { root, cfg, run, info, failures, fail: (m) => failures.push(m) };
  await VALIDATORS[run.stage.id](ctx);
  return { ok: failures.length === 0, failures, info };
}

/** A human approval counts only if it covers the artifact exactly as it is now. */
export function approvalFor(run, stage) {
  const hash = artifactHash(run, stage);
  return run.events.filter((e) => e.type === 'approve' && e.stage === stage.id && e.artifactHash === hash).pop() || null;
}
