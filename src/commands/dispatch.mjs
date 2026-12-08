// Multi-model dispatch: send a stage's scoped context to the model configured for a role.
import fs from 'node:fs';
import path from 'node:path';
import { LockinError, requireRoot, sha256 } from '../lib/core.mjs';
import { assertNoDrift, builderDispatches, latestProof, loadConfig, normalizeModel, openRun } from '../lib/factory.mjs';
import { planSpawn, runArgv } from '../lib/exec.mjs';
import { withoutLockinVars } from '../lib/holdout.mjs';
import { buildContext } from './factory.mjs';

const PREAMBLE = {
  griller: 'You are the GRILLER. Interview the human one question at a time; recommend an answer for each. Record decisions; leave no open question.',
  planner: 'You are the PLANNER. Turn resolved decisions into a spec and thin vertical slices, each with argv verify commands.',
  builder: 'You are the BUILDER. Work one slice at a time: failing test first (RED), smallest change to pass (GREEN), then refactor.',
  verifier: 'You are the independent VERIFIER. You did not write this code. Check the real behavior, not the builder\'s claims. Default to REWORK unless the evidence proves SHIP.',
  // With independence off (a single adapter), the verifier may be the model that built the code.
  verifierSameModel: 'You are the VERIFIER. Independence is off in this factory, so you may be the model that built this code: judge it as if a stranger wrote it. Check the real behavior, not the builder\'s claims. Default to REWORK unless the evidence proves SHIP.',
};

export async function dispatch({ args, flags, io }) {
  const role = args[0];
  const root = requireRoot(io.cwd);
  const cfg = loadConfig(root);
  if (!role || !cfg.roles[role]) throw new LockinError(`dispatch needs a role: ${Object.keys(cfg.roles).join(', ')}`, 'E_USAGE');
  const run = openRun(root, flags.run);
  assertNoDrift(run);
  if (!run.stage) throw new LockinError(`run ${run.id} is done`, 'E_STAGE');
  if (run.stage.role !== role) {
    throw new LockinError(`stage ${run.stageId} belongs to the ${run.stage.role}, not the ${role}`, 'E_STAGE', `node factory/lockin.mjs dispatch ${run.stage.role}`);
  }
  const adapterName = cfg.roles[role];
  const adapter = cfg.adapters[adapterName];

  if (role === 'verifier' && cfg.independence) {
    const built = builderDispatches(run).map((e) => e.model);
    const candidates = built.length ? built : [cfg.adapters[cfg.roles.builder].model];
    const builderModel = candidates.find((m) => normalizeModel(m) === normalizeModel(adapter.model));
    if (builderModel) {
      run.log({ type: 'dispatch_refused', role, model: adapter.model, reason: 'verifier equals builder' });
      io.err(`independence: the verifier (${adapter.model}) is the same model that built this (${builderModel}). Refused.`);
      io.err('  fix: point roles.verifier at a different adapter in factory/config.json');
      return 2;
    }
  }

  const ctx = buildContext(root, cfg, run, run.stageId, flags.slice);
  const proven = role === 'verifier' ? latestProof(run.evidence('05-prove')) : null;
  if (proven && proven.incomplete) throw new LockinError('the latest prove did not record a result, so there is no proof to verify', 'E_STAGE', 'node factory/lockin.mjs prove');
  const proof = proven ? proven.proof : null;
  if (role === 'verifier' && !proof) throw new LockinError('nothing to verify yet: run prove first', 'E_STAGE', 'node factory/lockin.mjs prove');
  const preamble = role === 'verifier' && !cfg.independence ? PREAMBLE.verifierSameModel : PREAMBLE[role];
  const prompt = `${preamble || `You are the ${role}.`}${proof ? verdictInstructions(proof.hash) : ''}\n\n${ctx.text}`;
  const argv = [adapter.cmd, ...adapter.args];
  if (flags['dry-run']) {
    io.out(`would run: ${argv.join(' ')}  (prompt on stdin: ${Buffer.byteLength(prompt)} bytes, ~${Math.ceil(prompt.length / 4)} tokens)`);
    io.out(`model: ${adapter.model}`);
    return 0;
  }
  io.err(`[lockin] dispatch ${role} -> ${adapter.model} (${argv.join(' ')}), ${ctx.bytes} bytes of context`);
  // Logged before the adapter sees the prompt (after checking it can start at all: a missing executable
  // never touched the code): a builder that is interrupted, and never reaches the record below, has still
  // touched the code, and independence holds against it.
  const env = scrubEnv(io.env);
  const plan = planSpawn(argv, env, root); // looked up once: what was checked is what is launched
  const attempt = sha256(`${process.pid}:${Date.now()}:${Math.random()}`).slice(0, 16);
  run.log({ type: 'dispatch_start', attempt, stage: run.stageId, role, adapter: adapterName, model: adapter.model, slice: flags.slice || null });
  const r = await runArgv(argv, { cwd: root, input: prompt, timeoutSec: cfg.dispatchTimeoutSec, env, plan, tee: { stdout: io.stdout, stderr: io.stderr } });
  if (r.spawnFailed) {
    // The OS never started the adapter: it read nothing and wrote nothing, so it is not a builder.
    run.log({ type: 'dispatch_failed', attempt, stage: run.stageId, role, model: adapter.model, reason: r.stderr });
    io.err(`[lockin] could not start ${adapter.cmd}: ${r.stderr}`);
    return 1;
  }
  const n = run.events.filter((e) => e.type === 'dispatch').length + 1;
  // Unique per dispatch, so two dispatches running at once never overwrite each other's transcript.
  const logFile = path.join(run.dir, run.stageId, `dispatch-${String(n).padStart(2, '0')}-${role}-${Date.now().toString(36)}-${process.pid}.log`);
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.writeFileSync(logFile, r.fullStdout, { flag: 'wx' });
  const decided = proof ? parseVerdict(r.fullStdout) : null;
  if (proof) io.err(decided ? `[lockin] verifier verdict: ${decided.verdict} for proof ${decided.proof.slice(0, 12)}` : `[lockin] the verifier printed no LOCKIN_VERDICT line; ${cfg.requireDispatchedVerifier ? 'the 05 gate will refuse its verdict' : 'requireDispatchedVerifier is off, so the 05 gate does not need one'}`);
  run.log({
    type: 'dispatch', stage: run.stageId, role, adapter: adapterName, model: adapter.model, slice: flags.slice || null,
    ...(proof ? { proofAtDispatch: proof.hash, decision: decided ? decided.verdict : null, decisionProof: decided ? decided.proof : null, transcriptHash: sha256(r.fullStdout) } : {}),
    code: r.code, timedOut: r.timedOut, promptHash: sha256(prompt), promptBytes: Buffer.byteLength(prompt),
    transcript: path.basename(logFile),
  });
  if (r.code !== 0) io.err(`[lockin] ${adapter.cmd} exited ${r.code}${r.timedOut ? ' (timed out)' : ''}`);
  return r.code === 0 ? 0 : 1;
}

/** What the verifier must print, so its decision is bound to the proof it judged. */
export function verdictInstructions(proofHash) {
  // The example is deliberately not a valid line (placeholder, indented), so an adapter that echoes its
  // prompt cannot produce a verdict by accident.
  return `\n\nThe latest proof hash is ${proofHash}. When you are done, print one line that starts with LOCKIN_VERDICT, a space, and JSON naming your decision and that hash:\n    LOCKIN_VERDICT {"verdict": "SHIP or REWORK", "proof": "<the proof hash>"}\nThen write 05-prove/proof.md and 05-prove/verdict.json saying the same.`;
}

/** The last valid LOCKIN_VERDICT line in the verifier's output, or null. */
export function parseVerdict(text) {
  let found = null;
  for (const m of String(text).matchAll(/^LOCKIN_VERDICT (\{.*\})\s*$/gm)) {
    try {
      const v = JSON.parse(m[1]);
      if ((v.verdict === 'SHIP' || v.verdict === 'REWORK') && typeof v.proof === 'string') found = { verdict: v.verdict, proof: v.proof };
    } catch {
      /* not a verdict line */
    }
  }
  return found;
}

/** Forward the environment (harness auth needs it) minus lockin's approval escape hatches. */
export function scrubEnv(env) {
  return withoutLockinVars(env);
}
