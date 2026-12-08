// Corrections-as-checks. A lesson that can be checked lives here as code, not as prose.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { FACTORY_DIR, insideRoot, parseFrontMatter, readMarkdown, readText, sha256, writeText } from './core.mjs';
import { readLedger, verifyChain } from './ledger.mjs';
import { STAGES, factoryPath, ledgerStartProblem, loadConfig, passedProof, listRuns, openRun, proofReaders, readCurrent, readManifest, runsDir } from './factory.mjs';

export const STUB_MARKER = 'LOCKIN_STUB';
/**
 * `check --staged` reads at most `batchBytes` of blobs from git per call (a larger blob is streamed to
 * disk instead); `reads` records each call's byte count (0 for a streamed blob), for tests.
 */
// For tests: the batch bound, and (when `record` is set) each read's size and the paths fetched.
export const _staged = { batchBytes: 64 * 1024 * 1024, record: false, reads: [], fetched: [] };
const LISTING_MAX = 1024 * 1024 * 1024; // git's path listings, not file contents

/** Run files the staged checks read: factory/runs/CURRENT and, per run, its ledger, run.json, stage artifacts and proof manifests. */
function isEvidence(p) {
  const parts = p.split('/').slice(2); // drop factory/runs
  if (parts.length === 1) return parts[0] === 'CURRENT';
  if (parts.length === 2) return parts[1] === 'ledger.ndjson' || parts[1] === 'run.json';
  if (parts.length === 3 && parts[1] === 'proofs') return parts[2].endsWith('.json');
  if (parts.length === 3) return STAGES.some((s) => s.id === parts[1] && s.artifacts.includes(parts[2]));
  return false;
}

function normalizeResult(r) {
  if (typeof r === 'boolean') return { ok: r, message: r ? 'ok' : 'failed' };
  if (r && typeof r === 'object') return { ok: Boolean(r.ok), message: r.message || (r.ok ? 'ok' : 'failed') };
  return { ok: false, message: `check returned ${JSON.stringify(r)}; expected { ok, message }` };
}

/** The artifacts-intact check, run on its own: every run's passed artifacts and sealed proof manifests. */
export function evidenceIntact(root) {
  return builtinChecks({ budgets: {} }).find((c) => c.id === 'artifacts-intact').run(root);
}

export function builtinChecks(cfg) {
  return [
    {
      id: 'agents-budget',
      why: 'L0 prose is the weakest enforcement layer; keep it small so rules migrate into checks.',
      builtin: true,
      run(root) {
        const p = path.join(root, 'AGENTS.md');
        if (!fs.existsSync(p)) return { ok: false, message: 'AGENTS.md missing (run lockin init)' };
        const bytes = fs.statSync(p).size;
        return { ok: bytes <= cfg.budgets.agentsBytes, message: `AGENTS.md ${bytes}/${cfg.budgets.agentsBytes} bytes` };
      },
    },
    {
      id: 'contracts-valid',
      why: 'Every stage contract must parse and stay inside its byte budget.',
      builtin: true,
      run(root) {
        // Every stage's contract, resolved inside the repo the way `context` resolves it (a link outside refused).
        const problems = [];
        for (const { id: d } of STAGES) {
          let p;
          try {
            p = insideRoot(root, `${FACTORY_DIR}/stages/${d}/CONTEXT.md`);
          } catch (e) { problems.push(`${d}: ${e.message}`); continue; }
          let text;
          try { text = readMarkdown(p); } catch (e) { problems.push(`${d}: CONTEXT.md unreadable (${e.code || e.message})`); continue; }
          if (text === null) { problems.push(`${d}: CONTEXT.md missing`); continue; }
          const bytes = Buffer.byteLength(text);
          if (bytes > cfg.budgets.contractBytes) problems.push(`${d}: ${bytes} bytes > ${cfg.budgets.contractBytes}`);
          try { parseFrontMatter(text); } catch (e) { problems.push(`${d}: ${e.message}`); }
        }
        return { ok: problems.length === 0, message: problems.length ? problems.join('; ') : 'all contracts parse and fit budget' };
      },
    },
    {
      id: 'ledgers-intact',
      why: 'Run ledgers are evidence; a broken hash chain means someone edited history.',
      builtin: true,
      run(root) {
        const broken = [];
        const runs = listRuns(root);
        // A committed CURRENT must name a run that is committed too, or a fresh clone has no current run.
        let pointer = null;
        try { pointer = readCurrent(root); } catch (e) { broken.push(e.message); }
        const current = pointer === null ? null : pointer.trim();
        if (current === '') broken.push('CURRENT is empty (write a run id into it, or delete it)');
        else if (current !== null && !runs.includes(current)) broken.push(`CURRENT names run "${current}", which is not here (add its folder, or fix CURRENT)`);
        for (const id of runs) {
          let events;
          try {
            events = readLedger(insideRoot(root, path.join(FACTORY_DIR, 'runs', id, 'ledger.ndjson'))); // never a ledger linked outside
          } catch (e) {
            broken.push(`${id} (${e.message})`);
            continue;
          }
          const res = verifyChain(events);
          const start = ledgerStartProblem(events, id);
          if (!res.ok) broken.push(`${id} (event ${res.index + 1})`);
          else if (start) broken.push(`${id} (${start})`);
        }
        return { ok: broken.length === 0, message: broken.length ? `run evidence broken: ${broken.join(', ')}` : 'all ledgers verify' };
      },
    },
    {
      id: 'artifacts-intact',
      why: 'An artifact edited after its gate passed (an approved grill, a spec) must not slip through a commit or CI.',
      builtin: true,
      run(root) {
        const drifted = [];
        for (const id of listRuns(root)) {
          try {
            const run = openRun(root, id);
            if (run.drift.length) drifted.push(`${id}: ${run.drift.join(', ')}`);
            // A passed 05 is only checkable at 06 (or later, from a fresh clone) with its sealed manifest.
            // Only the 05 pass still in effect (after the latest rewind that reopened 05) counts, with
            // the proof it passed on.
            const ev = run.evidence('05-prove');
            const passed = passedProof(ev, proofReaders(run));
            const proof = passed.proof;
            if (passed.unknown) drifted.push(`${id}: the proof 05-prove approved is not in the ledger (lockin rewind 05-prove)`);
            if (passed.superseded) drifted.push(`${id}: a prove ran after 05-prove passed (lockin rewind 05-prove)`);
            // A proof from before sealed manifests has nothing to check here; 06 explains its options.
            if (proof && proof.manifest) {
              const text = readManifest(run, proof.manifest); // a linked manifest is refused
              if (text === null) drifted.push(`${id}: proof manifest ${proof.manifest} is missing`);
              else if (sha256(text) !== proof.manifestHash) drifted.push(`${id}: proof manifest ${proof.manifest} was edited`);
            }
          } catch (e) {
            // A run that can't be opened can't be inspected, and that is a failure, not a pass.
            drifted.push(`${id}: cannot be inspected (${e.message})`);
          }
        }
        return {
          ok: drifted.length === 0,
          message: drifted.length ? `not intact (restore, or lockin rewind): ${drifted.join('; ')}` : 'every passed artifact matches its gate',
        };
      },
    },
  ];
}

/**
 * For the pre-commit hook: git commits the index, so the run evidence in the index must be what the
 * other checks just read from the working tree.
 */
export function stagedCheck() {
  return {
    id: 'runs-staged-as-checked',
    why: 'A commit stores the index; an edited artifact staged and then restored in the working tree would slip past a working-tree check.',
    builtin: true,
    run(root) {
      const gitOut = (args, input) => execFileSync('git', args, { cwd: root, input, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'], maxBuffer: LISTING_MAX }).toString();
      let differ;
      let staged;
      try {
        differ = gitOut(['diff', '--name-only', '-z', '--', 'factory/runs']).split('\0').filter(Boolean);
        staged = gitOut(['ls-files', '-s', '-z', '--', 'factory/runs']).split('\0').filter(Boolean).map((rec) => {
          const tab = rec.indexOf('\t');
          const [mode, id] = rec.slice(0, tab).split(' ');
          return { path: rec.slice(tab + 1), mode, id };
        });
      } catch {
        return { ok: false, message: 'could not read the git index (is this a git repository?)' };
      }
      if (differ.length) return { ok: false, message: `staged run files differ from the working tree; stage or restore them: ${differ.slice(0, 3).join(', ')}` };
      // Check the index itself: the ledgers and artifacts exactly as the commit will hold them, read as raw
      // blobs (no checkout filters). A passed artifact or proof manifest that was never staged is missing
      // there, and that fails.
      const snap = fs.mkdtempSync(path.join(os.tmpdir(), 'lockin-staged-'));
      // Any staged symlink in run evidence (a file or a stage folder) is refused: the check would hash a
      // path name where the gate read a file.
      const problemsBefore = staged.filter((s) => s.mode === '120000').map((s) => `${s.path} is staged as a symlink; run evidence must be regular files`);
      // Only what the checks read is fetched (ledgers, run.json, CURRENT, stage artifacts, proof
      // manifests); dispatch transcripts, however large, are never read.
      // Every run folder in the index exists in the snapshot, even one whose only staged file is a
      // transcript: a fresh checkout has that folder too, and must find its ledger.
      for (const s of staged) {
        const m = s.path.match(/^factory\/runs\/([^/]+)\//);
        if (m) fs.mkdirSync(path.join(snap, 'factory', 'runs', m[1]), { recursive: true });
      }
      staged = staged.filter((s) => s.mode !== '120000' && isEvidence(s.path));
      try {
        // Sizes first (small output), then the blobs in batches of bounded size, so accumulated
        // evidence never outgrows one read.
        const sizes = staged.length
          ? gitOut(['cat-file', '--batch-check=%(objectsize)'], `${staged.map((s) => s.id).join('\n')}\n`).trim().split('\n').map(Number)
          : [];
        for (let i = 0; i < staged.length;) {
          if (sizes[i] > _staged.batchBytes) {
            // Too big for a batch: git writes it straight into the snapshot file, never into memory.
            const dest = path.join(snap, ...staged[i].path.split('/'));
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            const fd = fs.openSync(dest, 'w');
            try {
              if (_staged.record) { _staged.reads.push(0); _staged.fetched.push(staged[i].path); }
              execFileSync('git', ['cat-file', 'blob', staged[i].id], { cwd: root, stdio: ['ignore', fd, 'ignore'] });
            } finally {
              fs.closeSync(fd);
            }
            i++;
            continue;
          }
          const batch = [];
          let bytes = 0;
          while (i < staged.length && sizes[i] <= _staged.batchBytes && (!batch.length || bytes + sizes[i] <= _staged.batchBytes)) {
            batch.push(staged[i]);
            bytes += sizes[i];
            i++;
          }
          if (_staged.record) { _staged.reads.push(bytes); for (const s of batch) _staged.fetched.push(s.path); }
          const blobs = execFileSync('git', ['cat-file', '--batch'], {
            cwd: root, input: `${batch.map((s) => s.id).join('\n')}\n`, stdio: ['pipe', 'pipe', 'ignore'], maxBuffer: bytes + 128 * batch.length + 1024 * 1024,
          });
          let at = 0;
          for (const s of batch) {
            const nl = blobs.indexOf(0x0a, at);
            const size = Number(blobs.subarray(at, nl).toString().split(' ')[2]);
            const body = blobs.subarray(nl + 1, nl + 1 + size);
            at = nl + 1 + size + 1;
            const dest = path.join(snap, ...s.path.split('/'));
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.writeFileSync(dest, body);
          }
        }
        const problems = [...problemsBefore];
        for (const c of builtinChecks({ budgets: {} }).filter((x) => x.id === 'ledgers-intact' || x.id === 'artifacts-intact')) {
          const r = normalizeResult(c.run(snap));
          if (!r.ok) problems.push(r.message);
        }
        return {
          ok: problems.length === 0,
          message: problems.length ? `as staged: ${problems.join('; ')}` : 'the staged run evidence is complete and intact',
        };
      } finally {
        fs.rmSync(snap, { recursive: true, force: true });
      }
    },
  };
}

export function checkFiles(root) {
  const dir = factoryPath(root, 'checks');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.mjs') && !f.startsWith('_')).sort().map((f) => path.join(dir, f));
}

export async function loadCheck(file) {
  const mod = await import(`${pathToFileURL(file).href}?v=${Date.now()}`);
  const c = mod.default && typeof mod.default === 'object' ? mod.default : mod;
  const id = c.id || path.basename(file, '.mjs');
  return {
    id,
    why: c.why || '',
    run: c.run,
    examples: c.examples || null,
    file,
    stub: readText(file).includes(STUB_MARKER),
  };
}

export async function runCheck(check, root) {
  if (typeof check.run !== 'function') return { ok: false, message: 'check has no run(root) function' };
  try {
    return normalizeResult(await check.run(root));
  } catch (e) {
    return { ok: false, message: `threw: ${e.message}` };
  }
}

function materialize(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lockin-selftest-'));
  for (const [rel, content] of Object.entries(files || {})) writeText(path.join(dir, rel), content);
  return dir;
}

/** A real lesson must fail on its bad example and pass on its good example. */
export async function selfTest(check) {
  if (check.stub) return { ok: false, message: `still a stub (remove ${STUB_MARKER} once implemented)` };
  const ex = check.examples;
  if (!ex || !ex.fail || !ex.pass) return { ok: false, message: 'missing examples.fail and examples.pass' };
  const failDir = materialize(ex.fail.files);
  const passDir = materialize(ex.pass.files);
  try {
    const onFail = await runCheck(check, failDir);
    const onPass = await runCheck(check, passDir);
    if (onFail.ok) return { ok: false, message: 'passed on examples.fail (the check does not catch the mistake)' };
    if (!onPass.ok) return { ok: false, message: `failed on examples.pass: ${onPass.message}` };
    return { ok: true, message: 'fails on the bad example, passes on the good one' };
  } finally {
    fs.rmSync(failDir, { recursive: true, force: true });
    fs.rmSync(passDir, { recursive: true, force: true });
  }
}

/** Run every check. Returns [{ id, ok, message, builtin, selfTest? }]. */
export async function runAllChecks(root, cfg, { withSelfTest = false, staged = false } = {}) {
  const results = [];
  for (const c of [...builtinChecks(cfg), ...(staged ? [stagedCheck()] : [])]) results.push({ id: c.id, builtin: true, ...normalizeResult(c.run(root)) });
  for (const file of checkFiles(root)) {
    let check;
    try {
      check = await loadCheck(file);
    } catch (e) {
      results.push({ id: path.basename(file), ok: false, message: `failed to load: ${e.message}` });
      continue;
    }
    const r = { id: check.id, ...(await runCheck(check, root)) };
    if (withSelfTest) r.selfTest = await selfTest(check);
    results.push(r);
  }
  // Learned checks run on the live checkout: every built-in check (and, for a commit, the index) runs again
  // after them, so a check that rewrites a sealed file or grows AGENTS.md can't leave a passing result behind.
  let fresh = cfg;
  try {
    fresh = loadConfig(root);
  } catch (e) {
    results.push({ id: 'config (after learned checks)', builtin: true, ok: false, message: e.message });
  }
  const again = [...builtinChecks(fresh), ...(staged ? [stagedCheck()] : [])];
  for (const c of again) {
    const r = normalizeResult(c.run(root));
    if (!r.ok) results.push({ id: `${c.id} (after learned checks)`, builtin: true, ok: false, message: r.message });
  }
  return results;
}

export function stubSource(id, why) {
  return `// ${STUB_MARKER}: replace run() and the examples, then delete this marker line.
// Lesson: ${why.replace(/\n/g, ' ')}
import fs from 'node:fs';
import path from 'node:path';

export const id = ${JSON.stringify(id)};
export const why = ${JSON.stringify(why)};

/** Return { ok, message }. root is the repo root (or a self-test fixture directory). */
export function run(root) {
  return { ok: false, message: 'not implemented yet: encode the lesson as a check' };
}

// self-test: run() must FAIL on examples.fail and PASS on examples.pass.
export const examples = {
  fail: { files: { 'example.txt': 'the mistake' } },
  pass: { files: { 'example.txt': 'the fix' } },
};
`;
}
