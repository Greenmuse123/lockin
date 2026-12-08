// Run lifecycle: new, status, gate, approve, verify, prove.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { LockinError, findRoot, requireRoot, sha256, writeText } from '../lib/core.mjs';
import { HASH_FORMAT, STAGES, assertNoDrift, buildEvidence, createRun, evidenceOf, latestProof, previousStage, listRuns, loadConfig, manifestFile, openRun, stageById, stagesFor } from '../lib/factory.mjs';
import { readLedger } from '../lib/ledger.mjs';
import {
  approvalFor, artifactHash, isRed, lockedSlices, orderSlices, runSliceVerify, validateStage,
} from '../lib/gates.mjs';
import { treeFingerprint } from '../lib/fingerprint.mjs';
import { checkFiles, evidenceIntact } from '../lib/checks.mjs';
import { HOLDOUT_FORMAT, committedHoldout, holdoutHashNow, holdoutMessage, loadHoldout, scenarioArgv } from '../lib/holdout.mjs';

const CLI = 'node factory/lockin.mjs';

export const NEXT = {
  '01-grill': 'grill the human until every open question is resolved; write 01-grill/grill.md (skill: lockin-grill)',
  '02-spec': 'turn the grill into 02-spec/spec.md with checkbox acceptance criteria (skill: lockin-plan)',
  '03-slice': 'cut tracer-bullet slices into 03-slice/slices.json, each with argv verify commands (skill: lockin-plan)',
  '04-build': `per slice: write the failing test, \`${CLI} verify --slice <id>\` (RED), implement, verify again (GREEN) (skill: lockin-build)`,
  '05-prove': `\`${CLI} prove\`, then the verifier (a different model unless \`independence\` is off) writes 05-prove/proof.md + verdict.json (skill: lockin-prove)`,
  '06-ship': 'commit or open the PR; write 06-ship/ship.md with the SHA or PR URL',
  '07-retro': 'list every correction in 07-retro/retro.md; encode each as a check (`lockin learn`) or justify prose (skill: lockin-prove)',
};

function rel(root, p) {
  return path.relative(root, p).replace(/\\/g, '/');
}

function setup(flags, io, { drift = true } = {}) {
  const root = requireRoot(io.cwd);
  const cfg = loadConfig(root);
  const run = openRun(root, flags.run);
  if (drift) assertNoDrift(run);
  return { root, cfg, run };
}

export async function rewind({ args, flags, io }) {
  const { run } = setup(flags, io, { drift: false });
  const to = args[0];
  const stage = stageById(to || '');
  if (!stage) throw new LockinError(`rewind needs a stage id: ${STAGES.map((s) => s.id).join(', ')}`, 'E_USAGE');
  if (!run.stages.includes(stage)) throw new LockinError(`run ${run.id} is a ${run.lane}-lane run; it has no ${to}`, 'E_USAGE', `rewind to one of: ${run.stages.map((s) => s.id).join(', ')}`);
  const passed = run.events.some((e) => e.type === 'gate_pass' && e.stage === to);
  if (!passed || (run.stage && run.stage.id <= to)) throw new LockinError(`run ${run.id} is not past ${to}; nothing to rewind`, 'E_USAGE');
  run.log({ type: 'rewind', to, reason: typeof flags.why === 'string' ? flags.why : null });
  io.out(`rewound run ${run.id} to ${to}. Its gate, and every gate after it, must pass again.`);
  io.out(`next: ${NEXT[to]}`);
  return 0;
}

export async function newRun({ args, flags, io }) {
  const root = requireRoot(io.cwd);
  loadConfig(root);
  const lane = flags.quick ? 'quick' : 'full';
  const id = createRun(root, args.join(' '), { lane });
  const first = stagesFor(lane)[0].id;
  io.out(`created run ${id} at ${first}${lane === 'quick' ? ' (quick lane: no grill, spec or retro; slices, RED/GREEN, proof, verifier, approval and ship still apply)' : ''}`);
  io.out(`next: ${lane === 'quick' ? QUICK_SLICE : NEXT[first]}`);
  return 0;
}

const QUICK_SLICE = 'write 03-slice/slices.json for this small change: usually one slice, its acceptance criteria and argv verify commands (skill: lockin-plan)';

function summarize(events) {
  const count = (pred) => events.filter(pred).length;
  return {
    gatePasses: count((e) => e.type === 'gate_pass'),
    gateFails: count((e) => e.type === 'gate_fail'),
    red: count(isRed),
    green: count((e) => e.type === 'verify' && e.ok),
    proofs: count((e) => e.type === 'proof'),
    dispatches: count((e) => e.type === 'dispatch'),
    refusals: count((e) => e.type === 'dispatch_refused'),
  };
}

export async function status({ flags, io }) {
  if (flags.brief && !findRoot(io.cwd)) return 0; // SessionStart in a repo without a factory: stay silent
  const root = requireRoot(io.cwd);
  if (flags.all) {
    const runs = listRuns(root).map((id) => {
      const r = openRun(root, id);
      return { id, stage: r.stageId, ...summarize(r.events) };
    });
    const totals = runs.reduce((t, r) => {
      for (const k of ['gatePasses', 'gateFails', 'red', 'green', 'proofs', 'dispatches', 'refusals']) t[k] = (t[k] || 0) + r[k];
      return t;
    }, {});
    const lessons = checkFiles(root).length;
    if (flags.json) { io.out(JSON.stringify({ runs, totals, lessons, countsCover: 'the whole ledger history, events before rewinds included' }, null, 2)); return 0; }
    if (!runs.length) io.out('no runs yet: lockin new "<what you are building>"');
    for (const r of runs) io.out(`${r.id.padEnd(40)} ${r.stage.padEnd(9)} gates ${r.gatePasses} pass / ${r.gateFails} fail, verify ${r.red} red / ${r.green} green`);
    if (runs.length) io.out('(counts cover each run\'s whole ledger history, events before rewinds included)');
    io.out(`\nlearned checks: ${lessons}; gate rework (fails): ${totals.gateFails || 0}; independence refusals: ${totals.refusals || 0}`);
    return 0;
  }
  let run;
  try {
    run = openRun(root, flags.run);
  } catch (e) {
    if (flags.brief && e.code === 'E_NO_RUN') { io.out('lockin: no active run. Start one: node factory/lockin.mjs new "<title>"'); return 0; }
    throw e;
  }
  const total = run.stages.length;
  const idx = run.stage ? run.stages.indexOf(run.stage) + 1 : total;
  const nextText = run.lane === 'quick' && run.stageId === '03-slice' ? QUICK_SLICE : NEXT[run.stageId];
  if (flags.brief) {
    if (run.drift.length) { io.out(`lockin: run ${run.id} has DRIFT in ${run.drift.join(', ')}; run ${CLI} status`); return 0; }
    io.out(run.stage
      ? `lockin: run ${run.id} at ${run.stageId} (${idx}/${total}${run.lane === 'quick' ? ', quick lane' : ''}). Next: ${nextText}. Gate: ${CLI} gate`
      : `lockin: run ${run.id} is done. Start the next: ${CLI} new "<title>"`);
    return 0;
  }
  const attempt = latestProof(run.evidence('05-prove'));
  const proof = attempt.proof;
  if (flags.json) {
    io.out(JSON.stringify({ run: run.id, title: run.meta.title, lane: run.lane, stage: run.stageId, next: nextText || null, drift: run.drift, proof: proof ? proof.hash : null, ...summarize(run.events), countsCover: 'the whole ledger history, events before rewinds included' }, null, 2));
    return 0;
  }
  io.out(`run ${run.id}: "${run.meta.title}"`);
  if (run.drift.length) io.out(`DRIFT: ${run.drift.join(', ')} changed after passing their gate. Restore from git, or: ${CLI} rewind ${run.drift.slice().sort()[0]}`);
  io.out(`stage ${run.stageId}${run.stage ? ` (${idx}/${total})` : ''}${run.lane === 'quick' ? ', quick lane' : ''}`);
  if (run.stage) {
    io.out(`folder ${rel(root, run.stageDir)}/`);
    io.out(`next: ${nextText}`);
  }
  if (run.stageId === '04-build' && !run.drift.includes('03-slice')) { // a drifted slices.json is not reopened
    const locked = lockedSlices(run);
    if (!locked.error) {
      for (const s of orderSlices(locked.slices)) {
        const ev = buildEvidence(run).filter((e) => e.type === 'verify' && e.slice === s.id && e.slicesHash === locked.hash);
        const mark = ev.some((e) => e.ok) ? (ev.findIndex(isRed) > -1 && ev.findIndex(isRed) < ev.findIndex((e) => e.ok) ? 'RED->GREEN' : 'GREEN (no RED first)') : ev.some(isRed) ? 'RED' : ev.length ? 'failed, not RED (an exit 127 from an older lockin may be a command that never started: verify it RED again)' : 'todo';
        io.out(`  slice ${s.id.padEnd(28)} ${mark}`);
      }
    }
  }
  if (attempt.incomplete) io.out(`proof: the latest prove did not record a result; run ${CLI} prove again`);
  else if (proof) io.out(`proof ${proof.hash} (${proof.ok ? 'passed' : 'FAILED'})`);
  if (proof && proof.ok && !proof.manifest && run.stageId === '06-ship') {
    io.out(`note: this proof predates sealed manifests. To ship by commit SHA: ${CLI} rewind 05-prove, then prove again. A pull request URL ships it unverified.`);
  }
  return 0;
}

export async function gate({ flags, io }) {
  const { root, cfg, run } = setup(flags, io);
  if (!run.stage) { io.out(`run ${run.id} is done`); return 0; }
  const stage = run.stage;
  const validated = artifactHash(run, stage); // what the gate is about to judge
  const result = await validateStage(root, cfg, run, { env: io.env, isTTY: io.isTTY });
  if (!result.ok) {
    run.log({ type: 'gate_fail', stage: stage.id, failures: result.failures.length });
    io.err(`gate ${stage.id}: FAIL (${result.failures.length})`);
    for (const f of result.failures) io.err(`  - ${f}`);
    return 1;
  }
  if (result.info.commands) {
    io.out('verify commands locked by this gate (they will run with your privileges):');
    for (const c of result.info.commands) io.out(`  ${c}`);
  }
  const approval = stage.human ? approvalFor(run, stage) : null;
  if (stage.human && (!approval || (approval.proof && approval.proof !== result.info.proof))) {
    io.out(`gate ${stage.id}: PASS, waiting for human approval.`);
    io.out(`  a human runs, in their own terminal: ${CLI} approve`);
    return 3;
  }
  const extra = {};
  if (result.info.slicesHash) extra.slicesHash = result.info.slicesHash;
  if (result.info.holdoutHash) Object.assign(extra, { holdoutHash: result.info.holdoutHash, holdoutCount: result.info.holdoutCount, holdoutFormat: result.info.holdoutFormat });
  if (result.info.shipped) Object.assign(extra, { shipped: result.info.shipped, shipVerified: result.info.shipVerified });
  if (result.info.proof) extra.proof = result.info.proof;
  if (approval) extra.approval = approval.hash; // the approval this pass validated (under its own hash format)
  // Checked under the ledger lock: a prove that started (or finished) since validation means the pass
  // would name a proof that is no longer the latest one.
  const fresh = run.unchanged(`${CLI} gate`);
  const guard = (events) => {
    if (result.info.proof) {
      const now = latestProof(evidenceOf(events, '05-prove', previousStage(run.stages, '05-prove')));
      if (now.incomplete || !now.proof || now.proof.hash !== result.info.proof) throw new LockinError('a prove started while this gate ran; the pass would approve a proof that is no longer the latest', 'E_STAGE', `wait for it to finish, then ${CLI} gate again`);
    }
    fresh(events); // a rewind (or any other write) since this gate read the ledger voids what it validated
    if (artifactHash(run, stage) !== validated) throw new LockinError(`the ${stage.id} artifacts changed while the gate checked them; nothing was recorded`, 'E_STAGE', `${CLI} gate again`);
    // Checks run while the gate validates (06 runs learned checks on the live checkout): earlier stages'
    // approved files must still be what their gates passed.
    const again = openRun(root, run.id).drift;
    if (again.length) throw new LockinError(`artifacts changed after their gate passed while this gate ran: ${again.join(', ')}; nothing was recorded`, 'E_DRIFT', `restore them, then ${CLI} gate again`);
    // 06 ran learned checks on the live checkout: the run evidence (sealed proof manifests included) must
    // still be intact, checked again after them.
    if (stage.id === '06-ship') {
      const intact = evidenceIntact(root);
      if (!intact.ok) throw new LockinError(`a check changed run evidence while gate 06 ran: ${intact.message}; nothing was recorded`, 'E_DRIFT', `restore it, then ${CLI} gate again`);
    }
  };
  run.log({ type: 'gate_pass', stage: stage.id, artifactHash: validated, hashFormat: HASH_FORMAT, ...extra }, guard);
  if (result.info.shipped) io.out(`shipped: ${result.info.shipped} (${result.info.shipVerified ? 'commit verified against the proof' : 'pull request URL, NOT verified offline'})`);
  const next = run.stages[run.stages.indexOf(stage) + 1];
  io.out(`gate ${stage.id}: PASS`);
  io.out(next ? `now at ${next.id}. next: ${NEXT[next.id]}` : `run ${run.id} complete.`);
  return 0;
}

export async function approve({ flags, io }) {
  const { root, cfg, run } = setup(flags, io);
  const stage = run.stage;
  if (!stage || !stage.human) throw new LockinError(`stage ${run.stageId} has no human approval step`, 'E_STAGE');
  const validated = artifactHash(run, stage); // what the human is shown and signs, fixed before validation
  const result = await validateStage(root, cfg, run, { env: io.env, isTTY: io.isTTY });
  if (!result.ok) throw new LockinError(`gate ${stage.id} does not pass yet; nothing to approve`, 'E_GATE', `${CLI} gate`);
  let mode;
  if (io.isTTY) {
    io.out(`Approving ${stage.id} for run ${run.id}. Review ${rel(root, path.join(run.dir, stage.id))}/ first.`);
    const typed = (await io.prompt(`Type the run id (${run.id}) to approve: `)).trim();
    if (typed !== run.id) { io.err('not approved (run id did not match)'); return 1; }
    mode = 'interactive';
  } else if (io.env.LOCKIN_APPROVE_NONINTERACTIVE === '1') {
    mode = 'noninteractive';
  } else {
    throw new LockinError('approve needs an interactive terminal: a human signs off, not an agent', 'E_NOT_TTY',
      'run it yourself in a terminal (scripted pipelines may set LOCKIN_APPROVE_NONINTERACTIVE=1; it is logged)');
  }
  const by = flags.by || io.env.LOCKIN_APPROVER || io.env.USER || io.env.USERNAME || 'unknown';
  const fresh = run.unchanged(`${CLI} approve`);
  run.log({ type: 'approve', stage: stage.id, artifactHash: validated, hashFormat: HASH_FORMAT, by, mode, ...(result.info.proof ? { proof: result.info.proof } : {}) }, (events) => {
    fresh(events);
    if (artifactHash(run, stage) !== validated) throw new LockinError(`the ${stage.id} artifacts changed while approval was pending; nothing was approved`, 'E_STAGE', `review them again, then ${CLI} approve`);
  });
  io.out(`approved ${stage.id} by ${by} (${mode}). Now: ${CLI} gate`);
  return 0;
}

function printResults(io, label, r) {
  io.out(`${label}: ${r.ok ? 'GREEN' : 'RED'}`);
  for (const x of r.results) {
    io.out(`  $ ${x.argv.join(' ')}  -> exit ${x.code}${x.timedOut ? ' (timed out)' : ''}`);
    if (x.code !== 0) {
      const tail = (x.stderr || x.stdout || '').trim().split('\n').slice(-15).join('\n    ');
      if (tail) io.out(`    ${tail}`);
    }
  }
}

export async function verify({ flags, io }) {
  const { root, cfg, run } = setup(flags, io);
  if (run.stageId !== '04-build') throw new LockinError(`verify runs in 04-build; run is at ${run.stageId}`, 'E_STAGE');
  const locked = lockedSlices(run);
  if (locked.error) throw new LockinError(locked.error, 'E_SLICES');
  let targets = orderSlices(locked.slices);
  if (flags.slice) {
    targets = targets.filter((s) => s.id === flags.slice);
    if (!targets.length) throw new LockinError(`no slice "${flags.slice}"`, 'E_USAGE');
  }
  let allOk = true;
  for (const s of targets) {
    // The result is evidence only for the stage and 03 pass it started under: recorded only if nothing
    // (a rewind) was written to the ledger while the command ran.
    const fresh = run.unchanged(`${CLI} verify`);
    const r = await runSliceVerify(root, cfg, s);
    if (r.launchFailed) {
      // Nothing ran, so this is neither RED nor GREEN evidence: no record.
      const x = r.results.find((y) => y.spawnFailed);
      io.err(`slice ${s.id}: could not start ${x.argv.join(' ')} (${x.stderr}); nothing recorded. Make it runnable and verify again.`);
      allOk = false;
      continue;
    }
    run.log({ type: 'verify', slice: s.id, ok: r.ok, started: true, slicesHash: locked.hash, results: r.results.map((x) => ({ argv: x.argv, code: x.code })) }, fresh);
    printResults(io, `slice ${s.id}`, r);
    allOk = allOk && r.ok;
  }
  return allOk ? 0 : 1;
}

export async function prove({ flags, io }) {
  const { root, cfg, run } = setup(flags, io);
  if (run.stageId !== '05-prove') throw new LockinError(`prove runs in 05-prove; run is at ${run.stageId}`, 'E_STAGE');
  const locked = lockedSlices(run);
  if (locked.error) throw new LockinError(locked.error, 'E_SLICES');
  let ok = true;
  const summary = [];
  // The candidate is fixed BEFORE verification. If a slice rewrites part of it (a build step that an
  // earlier slice already tested), no slice can be said to have passed the tree that would be certified.
  const gitIds = fs.existsSync(path.join(root, '.git'));
  // Each attempt has an id, logged at its start and on its one result. Gate 05, status and dispatch use the
  // result of the latest started attempt: an attempt that never recorded a result (it was interrupted, or
  // its ledger append failed) leaves no proof that counts, and overlapping attempts can't stand in for each
  // other.
  const attempt = crypto.randomBytes(8).toString('hex');
  // Only against the ledger the slice plan was read from: a rewind in between would let this attempt
  // count for a plan it never ran.
  const fresh = run.unchanged(`${CLI} prove`);
  run.log({ type: 'proof_started', attempt }, (events) => {
    fresh(events);
    if (lockedSlices(run).hash !== locked.hash) throw new LockinError('slices.json changed while prove started; nothing was recorded', 'E_SLICES', 'restore it, then prove again');
  });
  // Anything that stops the attempt (a tree the proof cannot cover, a slice program that is gone, a refused
  // manifest write) becomes its failed result, with the slice results so far. Logging that result is outside
  // this conversion: an error while appending it propagates and is never followed by a second result.
  let result;
  let stopped = null;
  try {
    const before = treeFingerprint(root, cfg.fingerprintExclude, { gitIds });
    for (const s of orderSlices(locked.slices)) {
      const r = await runSliceVerify(root, cfg, s);
      summary.push({ slice: s.id, ok: r.ok, results: r.results.map((x) => ({ argv: x.argv, code: x.code, stdout: x.stdout, stderr: x.stderr })) });
      printResults(io, `slice ${s.id}`, r);
      ok = ok && r.ok;
    }
    // Hidden scenarios committed at 03-slice: run against the same candidate, reported as pass/fail only, so
    // nothing about them reaches whoever reads this output.
    let holdout = null;
    const hidden = committedHoldout(run);
    if (!hidden && cfg.holdout) {
      ok = false;
      io.err('hidden scenarios: config "holdout" is on, but this run committed none at 03-slice; rewind 03-slice so the gate commits to them');
    }
    if (hidden) {
      const h = loadHoldout(root, io.env);
      if (h.error) {
        ok = false;
        io.err(`hidden scenarios: ${holdoutMessage(h, io.isTTY)}`);
      } else if (hidden.format !== HOLDOUT_FORMAT) {
        ok = false;
        io.err('hidden scenarios: this run committed to them before exact-byte hashing; rewind 03-slice to commit to them again');
      } else if (h.hash !== hidden.hash) {
        ok = false;
        io.err('hidden scenarios changed after the 03-slice gate committed to them; restore them, or rewind 03-slice to commit to the new set');
      } else {
        // Only counts are printed or logged: scenario names, commands and output would hint at what they test.
        let failed = 0;
        let intact = true;
        for (const sc of h.scenarios) {
          try {
            const r = await runSliceVerify(root, cfg, { verify: sc.verify.map((argv) => scenarioArgv(argv, h.dir)) });
            if (!r.ok) failed++;
          } catch {
            failed++; // could not even start (a missing program): a failure, and its message would name paths
          }
          // A scenario could rewrite a later one's fixture: before the next runs, the folder must still be
          // what 03-slice committed to. (A change undone within one scenario's own commands isn't seen.)
          const now = holdoutHashNow(h.dir);
          if (now.error || now.hash !== hidden.hash) { intact = false; break; }
        }
        if (!intact) {
          ok = false;
          io.err('hidden scenarios: the holdout folder changed while its scenarios ran; this proof does not count');
        } else {
          if (failed) ok = false;
          io.out(`hidden scenarios: ${h.scenarios.length - failed}/${h.scenarios.length} pass${failed ? ' (the human runs them from LOCKIN_HOLDOUT to see which, and turns that into REWORK feedback)' : ''}`);
          holdout = { hash: h.hash, passed: h.scenarios.length - failed, failed };
        }
      }
    }
    const fp = treeFingerprint(root, cfg.fingerprintExclude, { gitIds });
    let changed = null;
    if (fp.hash !== before.hash) {
      const was = new Map(before.entries.map((e) => [e.path, JSON.stringify(e)]));
      const now = new Map(fp.entries.map((e) => [e.path, JSON.stringify(e)]));
      changed = [...new Set([...was.keys(), ...now.keys()])].filter((p) => was.get(p) !== now.get(p)).sort();
      ok = false;
      io.err(`the slices changed the tree while it was being proven: ${changed.slice(0, 5).join(', ')}${changed.length > 5 ? ` and ${changed.length - 5} more` : ''}`);
      io.err('  fix: build first so verification leaves the tree as it found it, or add generated scratch output (caches, reports) to fingerprintExclude; then prove again');
    }
    // The manifest is what 06-ship compares a commit against; the ledger keeps its hash so it can't be swapped.
    const manifestText = JSON.stringify(fp.entries);
    const manifestRel = `proofs/${fp.hash}.json`;
    writeText(manifestFile(run, manifestRel), manifestText); // never through a linked proofs folder or file
    result = { type: 'proof', attempt, ok, fingerprint: fp.hash, files: fp.files, manifest: manifestRel, manifestHash: sha256(manifestText), slices: summary, ...(holdout ? { holdout } : {}), ...(changed ? { changedDuringProof: changed.slice(0, 50) } : {}) };
  } catch (e) {
    stopped = e;
    result = { type: 'proof', attempt, ok: false, error: e.message, slices: summary };
  }
  const rec = run.log(result);
  if (stopped) {
    io.err(`proof ${rec.hash} FAILED: ${stopped.message}${stopped.fix ? `\n  fix: ${stopped.fix}` : ''}`);
    return 1;
  }
  io.out(`proof ${rec.hash} ${result.ok ? 'PASSED' : 'FAILED'} over ${result.files} files`);
  if (result.ok) io.out(`next: ${CLI} dispatch verifier. It inspects the real behavior against THIS proof (it must not run prove again), prints LOCKIN_VERDICT, and writes 05-prove/proof.md + verdict.json with "proof": "${rec.hash}"`);
  return result.ok ? 0 : 1;
}

export { readLedger };
