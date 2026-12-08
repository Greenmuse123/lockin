// Hidden scenarios (holdout): acceptance checks the builder never sees.
//
// A human writes them OUTSIDE the repository and points LOCKIN_HOLDOUT at their folder. The 03-slice gate
// commits to their hash before any code is written; `prove` runs them against the candidate and reports
// only how many passed. The builder can't tune the code to them, because it never reads them: they are not
// in the repo, not in any context lockin builds, and LOCKIN_* variables are removed from the environment
// of every dispatched model and every verify command.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sha256 } from './core.mjs';

export const HOLDOUT_ENV = 'LOCKIN_HOLDOUT';
export const HOLDOUT_FILE = 'scenarios.json';
/** How the commitment is computed: 2 = exact bytes, links refused. Older commitments must be redone. */
export const HOLDOUT_FORMAT = 2;

/** True for lockin's own variables, in any letter case (Windows environment names ignore case). */
export const isLockinVar = (name) => /^lockin_/i.test(name);

/** A copy of env without lockin's own variables. */
export function withoutLockinVars(env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) if (!isLockinVar(k)) out[k] = v;
  return out;
}

/** The holdout folder from the environment, or null. `~` is the home folder. */
export function holdoutDir(env) {
  if (!env) return null;
  const key = Object.keys(env).find((k) => k.toUpperCase() === HOLDOUT_ENV);
  const raw = key ? env[key] : null;
  if (!raw || !raw.trim()) return null;
  const v = raw.trim();
  return path.resolve(v === '~' || v.startsWith('~/') || v.startsWith('~\\') ? path.join(os.homedir(), v.slice(1)) : v);
}

const real = (p) => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
};

/**
 * The path as written, then the path after each link on it is replaced by its target, one component at
 * a time from the root, the rest of the path carried along: /s/qa/suite, /repo/hidden/suite, /vault/suite.
 */
export function spellings(start) {
  const out = [start];
  let cur = path.resolve(start);
  for (let n = 0; n < 40; n++) {
    const { root } = path.parse(cur);
    const parts = cur.slice(root.length).split(path.sep).filter(Boolean);
    let prefix = root;
    let next = null;
    for (let k = 0; k < parts.length && !next; k++) {
      prefix = path.join(prefix, parts[k]);
      let st;
      try { st = fs.lstatSync(prefix); } catch { return out; }
      if (st.isSymbolicLink()) {
        // Windows reports a junction's target in its long form (\\?\C:\...).
        const target = path.resolve(path.dirname(prefix), fs.readlinkSync(prefix).replace(/^\\\\\?\\/, ''));
        next = path.join(target, ...parts.slice(k + 1));
      }
    }
    if (!next) return out;
    out.push(next);
    cur = next;
  }
  return out;
}

/** Whether `child` is `parent` or under it, comparing whole path components of canonical paths. */
export function within(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || !(rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel));
}

/**
 * Load and validate the scenarios. Returns { dir, file, hash, scenarios } or { error, detail }.
 * `error` names no path, scenario or file content (an agent may be reading); `detail` does, for a human.
 */
export function loadHoldout(root, env) {
  const dir = holdoutDir(env);
  if (!dir) return { error: `config "holdout" is on, but ${HOLDOUT_ENV} is not set: point it at a folder outside this repo holding ${HOLDOUT_FILE}` };
  const realDir = real(dir);
  if (!realDir) return { error: `the ${HOLDOUT_ENV} folder does not exist`, detail: dir };
  // Canonical paths: a link or junction can't smuggle the folder into the repo, nor the repo into it.
  const realRoot = real(root) || path.resolve(root);
  // Both the path as configured (a link inside the repo pointing out) and where it really leads.
  // Also every folder on the way to it, canonically: a path that reaches the repo through another name
  // (an alias of the checkout) and then a link inside it is still a path into the repo.
  const intoRepo = (p) => within(path.resolve(root), p) || within(realRoot, p) || (real(p) && within(realRoot, real(p)));
  const viaRepo = (start) => {
    for (let p = path.dirname(start); ; p = path.dirname(p)) {
      const r = real(p);
      if (r && within(realRoot, r)) return true;
      if (path.dirname(p) === p) return false;
    }
  };
  // And every spelling the path takes while links are resolved (a shortcut to a link inside the checkout
  // that leads outside, with or without folders below it): each must be outside the repo.
  const hops = spellings(dir);
  if (within(realRoot, realDir) || hops.some((h) => intoRepo(h) || viaRepo(h))) return { error: `${HOLDOUT_ENV} is inside the repository, where the builder can read it; keep hidden scenarios outside the repo`, detail: realDir };
  if (within(realDir, realRoot)) return { error: `${HOLDOUT_ENV} contains the repository; point it at a folder of its own`, detail: realDir };
  const hashed = folderHash(realDir);
  if (hashed.error) return hashed;
  const file = path.join(realDir, HOLDOUT_FILE);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return { error: `${HOLDOUT_FILE} not found in the ${HOLDOUT_ENV} folder`, detail: file };
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    return { error: `${HOLDOUT_FILE} is not valid JSON`, detail: `${file}: ${e.message}` };
  }
  const list = data && Array.isArray(data.scenarios) ? data.scenarios : null;
  const shape = `${HOLDOUT_FILE} must be { "scenarios": [ { "id", "title", "verify": [["cmd", "arg"]] } ] } with at least one scenario`;
  if (!list || !list.length) return { error: shape };
  const problems = [];
  const ids = new Set();
  list.forEach((s, i) => {
    const at = `scenario[${i}]`;
    if (!s || typeof s !== 'object') { problems.push(`${at} must be an object`); return; }
    if (typeof s.id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(s.id)) problems.push(`${at}.id must be kebab-case`);
    else if (ids.has(s.id)) problems.push(`${at}.id is a duplicate`);
    else ids.add(s.id);
    if (!Array.isArray(s.verify) || !s.verify.length || s.verify.some((a) => !Array.isArray(a) || !a.length || a.some((x) => typeof x !== 'string'))) {
      problems.push(`${at} needs verify: a list of argv arrays like [["node","--test","hidden.test.mjs"]]`);
    }
  });
  if (problems.length) return { error: `${HOLDOUT_FILE} is invalid (${problems.length} problem${problems.length > 1 ? 's' : ''})`, detail: problems.join('; ') };
  return { dir: realDir, file, hash: hashed.hash, scenarios: list };
}

/** The hash of the holdout folder as it is now, or { error }. */
export function holdoutHashNow(dir) {
  return folderHash(dir);
}

/**
 * One hash over the exact bytes of every file in the holdout folder (the scenarios and the scripts and
 * fixtures they use), so none of them can change after the commitment. A link would let its target change
 * without changing the hash, so links are refused.
 */
function folderHash(dir) {
  const parts = [];
  let bad = null;
  const strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const walk = (rel) => {
    const named = [];
    for (const ent of fs.readdirSync(path.join(dir, rel), { withFileTypes: true, encoding: 'buffer' })) {
      // A name that is not UTF-8 would be read as another name: refuse it rather than hash the wrong file.
      try { named.push([strict.decode(ent.name), ent]); } catch { if (!bad) bad = `${rel}/${ent.name.toString('hex')}`; }
    }
    for (const [name, ent] of named.sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      const r = rel ? `${rel}/${name}` : name;
      if (ent.isDirectory()) walk(r);
      else if (ent.isFile()) parts.push(`${r}\0${sha256(fs.readFileSync(path.join(dir, r)))}`);
      else if (!bad) bad = r;
    }
  };
  try {
    walk('');
  } catch (e) {
    return { error: `the ${HOLDOUT_ENV} folder can't be read`, detail: e.message };
  }
  if (bad) return { error: `the ${HOLDOUT_ENV} folder holds a link, a special file or a name that is not UTF-8; copy the real content in under plain names, so the commitment covers it`, detail: bad };
  return { hash: sha256(parts.join('\n')) };
}

/** A holdout error for output: the detail only when a human is at the terminal. */
export function holdoutMessage(h, isTTY) {
  return isTTY && h.detail ? `${h.error} (${h.detail})` : h.error;
}

/** The holdout commitment of the 03-slice pass in effect, or null when the run has none. */
export function committedHoldout(run) {
  const pass = run.evidence('03-slice').filter((e) => e.type === 'gate_pass' && e.stage === '03-slice').pop();
  return pass && pass.holdoutHash ? { hash: pass.holdoutHash, count: pass.holdoutCount, format: pass.holdoutFormat || 1 } : null;
}

/** Commands run from the repo root; a scenario may name files in its own folder as {holdout}/name. */
export function scenarioArgv(argv, dir) {
  return argv.map((a) => a.split('{holdout}').join(dir));
}
