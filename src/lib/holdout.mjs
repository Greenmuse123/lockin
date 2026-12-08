// Hidden scenarios (holdout): acceptance checks the builder never sees.
//
// A human writes them OUTSIDE the repository and points LOCKIN_HOLDOUT at their folder. The 03-slice gate
// commits to their hash before any code is written; `prove` runs them against the candidate and reports
// only pass or fail per scenario. The builder can't tune the code to them, because it never reads them:
// they are not in the repo, not in any context lockin builds, and LOCKIN_* variables are removed from the
// environment of every dispatched model and every verify command.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sha256 } from './core.mjs';

export const HOLDOUT_ENV = 'LOCKIN_HOLDOUT';
export const HOLDOUT_FILE = 'scenarios.json';

/** The holdout folder from the environment, or null. `~` is the home folder. */
export function holdoutDir(env) {
  const raw = env && env[HOLDOUT_ENV];
  if (!raw || !raw.trim()) return null;
  const v = raw.trim();
  return path.resolve(v === '~' || v.startsWith('~/') || v.startsWith('~\\') ? path.join(os.homedir(), v.slice(1)) : v);
}

function inside(root, p) {
  const rel = path.relative(path.resolve(root), p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Load and validate the scenarios. Returns { dir, file, hash, scenarios } or { error }.
 * The hash ignores CRLF vs LF, like artifact hashes.
 */
export function loadHoldout(root, env) {
  const dir = holdoutDir(env);
  if (!dir) return { error: `config "holdout" is on, but ${HOLDOUT_ENV} is not set: point it at a folder outside this repo holding ${HOLDOUT_FILE}` };
  if (inside(root, dir)) return { error: `${HOLDOUT_ENV} (${dir}) is inside the repository, where the builder can read it; keep hidden scenarios outside the repo` };
  const file = path.join(dir, HOLDOUT_FILE);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return { error: `hidden scenarios not found: ${file}` };
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    return { error: `${file} is not JSON: ${e.message}` };
  }
  const list = data && Array.isArray(data.scenarios) ? data.scenarios : null;
  if (!list || !list.length) return { error: `${file} must be { "scenarios": [ { "id", "title", "verify": [["cmd", "arg"]] } ] } with at least one scenario` };
  const problems = [];
  const ids = new Set();
  list.forEach((s, i) => {
    const at = `scenario[${i}]`;
    if (!s || typeof s !== 'object') { problems.push(`${at} must be an object`); return; }
    if (typeof s.id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(s.id)) problems.push(`${at}.id must be kebab-case`);
    else if (ids.has(s.id)) problems.push(`duplicate scenario id "${s.id}"`);
    else ids.add(s.id);
    if (!Array.isArray(s.verify) || !s.verify.length || s.verify.some((a) => !Array.isArray(a) || !a.length || a.some((x) => typeof x !== 'string'))) {
      problems.push(`${at} needs verify: a list of argv arrays like [["node","--test","hidden.test.mjs"]]`);
    }
  });
  if (problems.length) return { error: `${file}: ${problems.join('; ')}` };
  return { dir, file, hash: folderHash(dir), scenarios: list };
}

/**
 * One hash over every file in the holdout folder (the scenarios and the scripts they run), so neither
 * can change after the commitment. Line endings are normalized, like artifact hashes.
 */
function folderHash(dir) {
  const parts = [];
  const walk = (rel) => {
    for (const ent of fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(r);
      else if (ent.isFile()) parts.push(`${r}\0${sha256(fs.readFileSync(path.join(dir, r)).toString('latin1').replace(/\r\n/g, '\n'))}`);
      else parts.push(`${r}\0other`);
    }
  };
  walk('');
  return sha256(parts.join('\n'));
}

/** The holdout commitment of the 03-slice pass in effect, or null when the run has none. */
export function committedHoldout(run) {
  const pass = run.evidence('03-slice').filter((e) => e.type === 'gate_pass' && e.stage === '03-slice').pop();
  return pass && pass.holdoutHash ? { hash: pass.holdoutHash, count: pass.holdoutCount } : null;
}

/** Commands run from the repo root; a scenario may name files in its own folder as {holdout}/name. */
export function scenarioArgv(argv, dir) {
  return argv.map((a) => a.split('{holdout}').join(dir));
}
