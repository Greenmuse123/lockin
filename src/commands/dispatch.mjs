// Multi-model dispatch: send a stage's scoped context to the model configured for a role.
import fs from 'node:fs';
import path from 'node:path';
import { LockinError, requireRoot, sha256 } from '../lib/core.mjs';
import { assertNoDrift, loadConfig, normalizeModel, openRun } from '../lib/factory.mjs';
import { runArgv } from '../lib/exec.mjs';
import { buildContext } from './factory.mjs';

const PREAMBLE = {
  griller: 'You are the GRILLER. Interview the human one question at a time; recommend an answer for each. Record decisions; leave no open question.',
  planner: 'You are the PLANNER. Turn resolved decisions into a spec and thin vertical slices, each with argv verify commands.',
  builder: 'You are the BUILDER. Work one slice at a time: failing test first (RED), smallest change to pass (GREEN), then refactor.',
  verifier: 'You are the independent VERIFIER. You did not write this code. Check the real behavior, not the builder\'s claims. Default to REWORK unless the evidence proves SHIP.',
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
    const lastBuild = run.events.filter((e) => e.type === 'dispatch' && e.role === 'builder').pop();
    const builderModel = lastBuild ? lastBuild.model : cfg.adapters[cfg.roles.builder].model;
    if (normalizeModel(builderModel) === normalizeModel(adapter.model)) {
      run.log({ type: 'dispatch_refused', role, model: adapter.model, reason: 'verifier equals builder' });
      io.err(`independence: the verifier (${adapter.model}) is the same model that built this (${builderModel}). Refused.`);
      io.err('  fix: point roles.verifier at a different adapter in factory/config.json');
      return 2;
    }
  }

  const ctx = buildContext(root, cfg, run, run.stageId, flags.slice);
  const prompt = `${PREAMBLE[role] || `You are the ${role}.`}\n\n${ctx.text}`;
  const argv = [adapter.cmd, ...adapter.args];
  if (flags['dry-run']) {
    io.out(`would run: ${argv.join(' ')}  (prompt on stdin: ${Buffer.byteLength(prompt)} bytes, ~${Math.ceil(prompt.length / 4)} tokens)`);
    io.out(`model: ${adapter.model}`);
    return 0;
  }
  io.err(`[lockin] dispatch ${role} -> ${adapter.model} (${argv.join(' ')}), ${ctx.bytes} bytes of context`);
  const r = await runArgv(argv, { cwd: root, input: prompt, timeoutSec: cfg.dispatchTimeoutSec, env: scrubEnv(io.env), tee: { stdout: io.stdout, stderr: io.stderr } });
  const n = run.events.filter((e) => e.type === 'dispatch').length + 1;
  const logFile = path.join(run.dir, run.stageId, `dispatch-${String(n).padStart(2, '0')}-${role}.log`);
  fs.writeFileSync(logFile, r.fullStdout);
  run.log({
    type: 'dispatch', role, adapter: adapterName, model: adapter.model, slice: flags.slice || null,
    code: r.code, timedOut: r.timedOut, promptHash: sha256(prompt), promptBytes: Buffer.byteLength(prompt),
    transcript: path.basename(logFile),
  });
  if (r.code !== 0) io.err(`[lockin] ${adapter.cmd} exited ${r.code}${r.timedOut ? ' (timed out)' : ''}`);
  return r.code === 0 ? 0 : 1;
}

/** Forward the environment (harness auth needs it) minus lockin's approval escape hatches. */
export function scrubEnv(env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) if (!k.startsWith('LOCKIN_')) out[k] = v;
  return out;
}
