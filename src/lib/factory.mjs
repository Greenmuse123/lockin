// Config, stages, and runs. Stage position is DERIVED from the ledger, never stored.
import fs from 'node:fs';
import path from 'node:path';
import { FACTORY_DIR, LockinError, readJson, readText, sha256, writeJson, writeText, insideRoot, nativeReal, sameOrUnder } from './core.mjs';
import { assertChain, appendEvent } from './ledger.mjs';

export const STAGES = [
  { id: '01-grill', role: 'griller', artifacts: ['grill.md'], human: true },
  { id: '02-spec', role: 'planner', artifacts: ['spec.md'], human: false },
  { id: '03-slice', role: 'planner', artifacts: ['slices.json'], human: false },
  { id: '04-build', role: 'builder', artifacts: [], human: false },
  { id: '05-prove', role: 'verifier', artifacts: ['proof.md', 'verdict.json'], human: true },
  { id: '06-ship', role: 'builder', artifacts: ['ship.md'], human: false },
  { id: '07-retro', role: 'builder', artifacts: ['retro.md'], human: false },
];

export const DONE = 'done';

/**
 * Lanes: the full lane runs every stage. The quick lane is for small, well-understood changes: it skips
 * the grill, the spec and the retro, and keeps everything that makes the result trustworthy (locked
 * verify commands, RED before GREEN, the proof, the verifier, human approval, the ship check).
 * A run's lane is written in its first ledger event, so it can't be changed afterwards.
 */
export const LANES = { full: [], quick: ['01-grill', '02-spec', '07-retro'] };

export function laneOf(events) {
  return events.length && events[0].lane === 'quick' ? 'quick' : 'full';
}

export function stagesFor(lane) {
  return STAGES.filter((s) => !LANES[lane].includes(s.id));
}

export const DEFAULT_CONFIG = {
  version: 1,
  roles: { griller: 'claude', planner: 'claude', builder: 'claude', verifier: 'codex' },
  adapters: {
    claude: { cmd: 'claude', args: ['-p'], model: 'anthropic/claude' },
    codex: { cmd: 'codex', args: ['exec', '-'], model: 'openai/codex' },
    gemini: { cmd: 'gemini', args: [], model: 'google/gemini' },
  },
  independence: true,
  requireDispatchedVerifier: true,
  holdout: false,
  fingerprintExclude: ['node_modules/', 'factory/runs/', '.next/', '.turbo/', '.cache/', 'coverage/', '.env'],
  budgets: { agentsBytes: 6000, contractBytes: 4000, contextBytes: 60000 },
  maxProseLessonsPerRun: 1,
  verifyTimeoutSec: 600,
  dispatchTimeoutSec: 1800,
};

const SAFE_ARG = /^[A-Za-z0-9_./:=@,+-]+$/;

export function factoryPath(root, ...parts) {
  return path.join(root, FACTORY_DIR, ...parts);
}

export function loadConfig(root) {
  const raw = readJson(factoryPath(root, 'config.json'));
  if (!raw) throw new LockinError('factory/config.json missing', 'E_CONFIG', 'run `lockin init`');
  validateRawConfig(raw);
  const cfg = {
    ...DEFAULT_CONFIG,
    ...raw,
    budgets: { ...DEFAULT_CONFIG.budgets, ...(raw.budgets || {}) },
    roles: { ...DEFAULT_CONFIG.roles, ...(raw.roles || {}) },
    adapters: raw.adapters || DEFAULT_CONFIG.adapters,
  };
  validateConfig(cfg);
  // Globs travel as { glob } next to the literal entries, so every consumer applies both (isExcluded).
  cfg.fingerprintExclude = [...cfg.fingerprintExclude, ...(cfg.fingerprintExcludeGlobs || []).map((glob) => ({ glob }))];
  return cfg;
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Shape checks on the file as written, before defaults could hide a typo. */
export function validateRawConfig(raw) {
  const problems = [];
  if (!isObj(raw)) problems.push('the file must be a JSON object');
  else {
    for (const k of ['roles', 'adapters', 'budgets']) if (k in raw && !isObj(raw[k])) problems.push(`${k} must be an object`);
    if (isObj(raw.roles)) for (const [r, v] of Object.entries(raw.roles)) if (typeof v !== 'string') problems.push(`roles.${r} must be an adapter name (a string)`);
    if ('fingerprintExclude' in raw && !Array.isArray(raw.fingerprintExclude)) problems.push('fingerprintExclude must be a list');
    if ('fingerprintExcludeGlobs' in raw && !Array.isArray(raw.fingerprintExcludeGlobs)) problems.push('fingerprintExcludeGlobs must be a list');
  }
  if (problems.length) throw new LockinError(`invalid factory/config.json:\n  - ${problems.join('\n  - ')}`, 'E_CONFIG');
}

const posInt = (v, max) => Number.isInteger(v) && v > 0 && v <= max;

export function validateConfig(cfg) {
  const problems = [];
  if (typeof cfg.independence !== 'boolean') problems.push('independence must be true or false');
  if (typeof cfg.requireDispatchedVerifier !== 'boolean') problems.push('requireDispatchedVerifier must be true or false');
  if (typeof cfg.holdout !== 'boolean') problems.push('holdout must be true or false (the scenarios themselves live outside the repo, in LOCKIN_HOLDOUT)');
  for (const k of ['agentsBytes', 'contractBytes', 'contextBytes']) {
    if (!posInt(cfg.budgets[k], 10_000_000)) problems.push(`budgets.${k} must be a positive integer (bytes)`);
  }
  if (!Number.isInteger(cfg.maxProseLessonsPerRun) || cfg.maxProseLessonsPerRun < 0 || cfg.maxProseLessonsPerRun > 100) problems.push('maxProseLessonsPerRun must be an integer from 0 to 100');
  for (const k of ['verifyTimeoutSec', 'dispatchTimeoutSec']) if (!posInt(cfg[k], 86_400)) problems.push(`${k} must be a positive integer (seconds, max 86400)`);
  if (!Array.isArray(cfg.fingerprintExclude) || cfg.fingerprintExclude.some((x) => typeof x !== 'string' || !x || x.startsWith('/') || x.split('/').includes('..'))) problems.push('fingerprintExclude entries are repo-relative: "dir/" for a folder, or an exact file like ".env"');
  for (const g of cfg.fingerprintExcludeGlobs || []) {
    const segs = typeof g === 'string' ? (g.endsWith('/') ? g.slice(0, -1) : g).split('/') : [];
    if (typeof g !== 'string' || !g || g.startsWith('/') || segs.some((x) => !x || x === '..') || segs[segs.length - 1] === '**') {
      problems.push(`fingerprintExcludeGlobs entry ${JSON.stringify(g)} must be repo-relative with no empty or ".." segment, and must not end in a "**" segment (that would match everything): "episodes/*/frames/", "**/__pycache__/"`);
    }
  }
  if (!cfg.adapters || typeof cfg.adapters !== 'object') problems.push('adapters must be an object');
  for (const [name, a] of Object.entries(cfg.adapters)) {
    if (!a || typeof a !== 'object') { problems.push(`adapter "${name}" must be an object`); continue; }
    if (typeof a.cmd !== 'string' || !SAFE_ARG.test(a.cmd)) problems.push(`adapter "${name}".cmd must be a plain command name`);
    if (!Array.isArray(a.args) || a.args.some((x) => typeof x !== 'string')) problems.push(`adapter "${name}".args must be an array of strings`);
    else for (const x of a.args) if (!SAFE_ARG.test(x)) problems.push(`adapter "${name}" arg "${x}" has characters outside [A-Za-z0-9_./:=@,+-]`);
    if (typeof a.model !== 'string' || !a.model.trim()) problems.push(`adapter "${name}".model must name the model (e.g. "openai/gpt-x")`);
  }
  for (const [role, adapter] of Object.entries(cfg.roles)) {
    if (!cfg.adapters[adapter]) problems.push(`role "${role}" uses unknown adapter "${adapter}"`);
  }
  if (problems.length) throw new LockinError(`invalid factory/config.json:\n  - ${problems.join('\n  - ')}`, 'E_CONFIG');
}

export function normalizeModel(model) {
  return String(model).trim().toLowerCase();
}

// ---------- runs ----------

export function runsDir(root) {
  return factoryPath(root, 'runs');
}

export function listRuns(root) {
  const dir = runsDir(root);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^\d{3,}-/.test(d.name))
    .map((d) => d.name)
    .sort((a, b) => parseInt(a, 10) - parseInt(b, 10) || (a < b ? -1 : a > b ? 1 : 0)); // 999 before 1000
}

/**
 * The path of a proof manifest under the run folder, refused when its folder or the file itself is a link
 * (dangling or not): its bytes must live in the run, and prove must never write through a link.
 */
export function manifestFile(run, rel) {
  const parts = String(rel).split(/[\\/]/).filter(Boolean);
  if (!parts.length || parts.some((s) => s === '..' || s === '.')) throw new LockinError(`proof manifest path is not plain: ${rel}`, 'E_PATH');
  for (let i = 1; i <= parts.length; i++) {
    const p = path.join(run.dir, ...parts.slice(0, i));
    const st = fs.lstatSync(p, { throwIfNoEntry: false });
    if (st && st.isSymbolicLink()) throw new LockinError(`proof manifest ${rel} is reached through a link (${parts.slice(0, i).join('/')}); run evidence must be regular files in real folders`, 'E_PATH', 'replace the link with a copy of its content, or prove again');
  }
  return path.join(run.dir, ...parts);
}

/** A proof manifest's text, or null when it is missing. Links are refused (manifestFile). */
export function readManifest(run, rel) {
  return readText(manifestFile(run, rel));
}

export function slugify(title) {
  const slug = title
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return slug || 'run';
}

export function createRun(root, title, { lane = 'full' } = {}) {
  if (!LANES[lane]) throw new LockinError(`unknown lane "${lane}"`, 'E_USAGE');
  if (!title || !title.trim()) throw new LockinError('a run needs a title', 'E_USAGE', 'lockin new "add password reset"');
  const runs = listRuns(root);
  const next = runs.reduce((max, r) => Math.max(max, parseInt(r, 10)), 0) + 1;
  const id = `${String(next).padStart(3, '0')}-${slugify(title)}`;
  // factory/runs linked to shared storage is refused before anything is written there.
  const dir = insideRoot(root, path.join(FACTORY_DIR, 'runs', id));
  readCurrent(root); // refuses a CURRENT that is a link before anything is written
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  try {
    fs.mkdirSync(dir); // exclusive: an existing run is never reused or overwritten
  } catch (e) {
    if (e.code === 'EEXIST') throw new LockinError(`run folder ${id} already exists`, 'E_RUN_EXISTS', 'lockin status --all');
    throw e;
  }
  for (const s of STAGES) fs.mkdirSync(path.join(dir, s.id), { recursive: true });
  writeJson(path.join(dir, 'run.json'), { id, title: title.trim(), created: new Date().toISOString(), ...(lane === 'full' ? {} : { lane }) });
  appendEvent(path.join(dir, 'ledger.ndjson'), { type: 'run_created', run: id, title: title.trim(), ...(lane === 'full' ? {} : { lane }) });
  writeText(path.join(runsDir(root), 'CURRENT'), id + '\n');
  return id;
}

/**
 * The text of factory/runs/CURRENT, or null when there is none. A link (even a dangling one) is refused:
 * writing through it would create a file elsewhere, and reading it would show another file's contents.
 */
export function readCurrent(root) {
  const p = insideRoot(root, path.join(FACTORY_DIR, 'runs', 'CURRENT'));
  const st = fs.lstatSync(p, { throwIfNoEntry: false });
  if (!st) return null;
  if (st.isSymbolicLink() || !st.isFile()) throw new LockinError('factory/runs/CURRENT must be a regular file, not a link', 'E_PATH', 'delete it and write the run id into a new file');
  return readText(p);
}

export function resolveRunId(root, requested) {
  if (requested) {
    const runs = listRuns(root);
    if (runs.includes(requested)) return requested;
    const matches = runs.filter((r) => r.startsWith(requested + '-') || r.split('-')[0] === requested);
    if (!matches.length) throw new LockinError(`no run "${requested}"`, 'E_NO_RUN', 'lockin status --all');
    if (matches.length > 1) throw new LockinError(`run "${requested}" is ambiguous: ${matches.join(', ')}`, 'E_AMBIGUOUS_RUN', 'name the run by its full id');
    return matches[0];
  }
  const current = readCurrent(root);
  const id = current && current.trim();
  if (!id || !listRuns(root).includes(id)) {
    throw new LockinError('no current run', 'E_NO_RUN', 'lockin new "<what you are building>"');
  }
  return id;
}

/** A run's history must exist and begin where the run did; an emptied ledger is erased evidence. */
export function ledgerStartProblem(events, id) {
  if (!events.length) return 'the ledger is missing or empty';
  if (events[0].type !== 'run_created' || events[0].run !== id) return 'the ledger does not begin with this run\'s run_created event';
  return null;
}

export function openRun(root, requested) {
  const id = resolveRunId(root, requested);
  const dir = insideRoot(root, path.join(FACTORY_DIR, 'runs', id));
  // A ledger linked outside the repo is refused before it is read or appended to.
  const ledgerFile = insideRoot(root, path.join(FACTORY_DIR, 'runs', id, 'ledger.ndjson'));
  const events = assertChain(ledgerFile);
  const startProblem = ledgerStartProblem(events, id);
  if (startProblem) throw new LockinError(`run ${id}: ${startProblem}`, 'E_LEDGER', 'restore the ledger from git');
  const meta = readJson(insideRoot(root, path.join(FACTORY_DIR, 'runs', id, 'run.json'))) || { id }; // a link out is refused
  const lane = laneOf(events);
  const stages = stagesFor(lane);
  // Replayed in order: a pass counts only for the stage that was open when it was recorded (a late pass
  // from a gate that finished after a rewind reopened an earlier stage does not skip that stage).
  const passed = new Map();
  for (const e of events) {
    if (e.type === 'gate_pass') {
      const open = stages.find((s) => !passed.has(s.id));
      if (open && open.id === e.stage) passed.set(e.stage, e);
    }
    if (e.type === 'rewind') for (const s of STAGES) if (s.id >= e.to) passed.delete(s.id);
  }
  const stage = stages.find((s) => !passed.has(s.id));
  // An artifact that changed after its gate passed voids that gate: the run must rewind to it.
  const drift = [];
  for (const [id, ev] of passed) {
    const s = stageById(id);
    if (s.artifacts.length && ev.artifactHash && !recordedHashMatches(dir, s, ev)) drift.push(id);
  }
  return {
    id,
    root,
    dir,
    meta,
    ledgerFile,
    events,
    lane,
    stages,
    drift,
    stage: stage || null,
    stageId: stage ? stage.id : DONE,
    stageDir: stage ? path.join(dir, stage.id) : null,
    /** Events that still count as evidence for a stage: those after the latest rewind that reopened it. */
    evidence(stageId) {
      return evidenceOf(this.events, stageId, previousStage(stages, stageId));
    },
    /**
     * A guard for run.log: refuses the append if another command wrote to the ledger since this one read
     * it (a rewind, a prove, an approval), so what was validated is still what the ledger says.
     */
    unchanged(what) {
      const want = this.events.length ? this.events[this.events.length - 1].hash : null;
      return (events) => {
        const have = events.length ? events[events.length - 1].hash : null;
        if (have !== want) throw new LockinError(`the run's ledger changed while ${what} ran (another lockin command wrote to it, a rewind perhaps); nothing was recorded`, 'E_STAGE', `run ${what} again`);
      };
    },
    log(event, guard = null) {
      const rec = appendEvent(ledgerFile, { run: id, ...event }, guard);
      this.events.push(rec);
      return rec;
    },
  };
}

/** Current format of recorded artifact hashes (gate_pass and approve events). */
// Format history of recorded artifact hashes (gate_pass and approve events):
//   (none) pre-release: either one file's raw bytes, or the raw-byte bundle below
//   2      the raw-byte bundle
//   3      the bundle with line endings normalized, so a Windows CRLF checkout and a Linux LF
//          checkout of the same committed text hash the same (artifacts are md/json text)
export const HASH_FORMAT = 3;

/** Does a recorded artifactHash still describe the files, under the format it was written in? */
export function recordedHashMatches(runDir, stage, ev) {
  if (ev.hashFormat === 3) return bundleHash(runDir, stage) === ev.artifactHash;
  if (ev.hashFormat === 2) return bundleHash(runDir, stage, { raw: true }) === ev.artifactHash;
  if (ev.hashFormat !== undefined) return false;
  if (bundleHash(runDir, stage, { raw: true }) === ev.artifactHash) return true;
  // A single-file record covers a multi-file stage (05) only partly, so it can't vouch for it.
  if (stage.artifacts.length !== 1) return false;
  const p = path.join(runDir, stage.id, stage.artifacts[0]);
  return ownFile(runDir, p) === 'file' && sha256(fs.readFileSync(p)) === ev.artifactHash;
}

/**
 * Whether an artifact may be read for its hash: a regular file, not a link, in a folder that really is under
 * the run's. Anything else is never opened (its bytes could live outside the repository).
 */
function ownFile(runDir, p) {
  const st = fs.lstatSync(p, { throwIfNoEntry: false });
  if (!st) return 'missing';
  if (st.isSymbolicLink() || !st.isFile()) return 'linked';
  try {
    return sameOrUnder(nativeReal(runDir), nativeReal(path.dirname(p))) ? 'file' : 'linked';
  } catch {
    return 'linked';
  }
}

/** One hash over every artifact a stage owns (missing files count as "-"). */
export function bundleHash(runDir, stage, { raw = false } = {}) {
  const parts = stage.artifacts.map((name) => {
    const p = path.join(runDir, stage.id, name);
    const own = ownFile(runDir, p);
    if (own === 'missing') return `${name}:-`;
    if (own === 'linked') return `${name}:linked`; // never equal to a recorded hash
    const bytes = fs.readFileSync(p);
    // CRLF is normalized on the bytes themselves (latin1 maps each byte to one character and back), so two
    // documents that differ in any other byte, malformed UTF-8 included, never share a hash.
    return `${name}:${sha256(raw ? bytes : Buffer.from(bytes.toString('latin1').replace(/\r\n/g, '\n'), 'latin1'))}`;
  });
  return sha256(parts.join('\n'));
}

export function assertNoDrift(run) {
  if (run.drift.length) {
    const first = run.drift.slice().sort()[0];
    throw new LockinError(
      `artifacts changed after their gate passed: ${run.drift.sort().join(', ')}`,
      'E_DRIFT',
      `restore them from git, or reopen the earliest one: node factory/lockin.mjs rewind ${first}`,
    );
  }
}

/**
 * Every builder dispatch in the run's whole history. A rewind does not erase authorship: code an
 * earlier builder wrote may still be in place, so independence holds against every model that built
 * any of it. Records from before lockin logged a stage are placed by where their transcript was written
 * (the stage open when the dispatch STARTED; the record itself was logged when it ended). A record that
 * can't be placed counts as a build: when in doubt, a model is treated as a builder.
 */
export function builderDispatches(run) {
  // `dispatch_start` is logged before the adapter runs, so an interrupted builder still counts; an attempt
  // the OS confirmed it never started (`dispatch_failed`) does not.
  const neverStarted = new Set(run.events.filter((e) => e.type === 'dispatch_failed' && e.attempt).map((e) => e.attempt));
  return run.events.filter((e) => (e.type === 'dispatch' || (e.type === 'dispatch_start' && !neverStarted.has(e.attempt))) && e.role === 'builder' && (e.stage ? e.stage === '04-build' : legacyStage(run, e) === '04-build'));
}

function legacyStage(run, e) {
  if (!run.dir || typeof e.transcript !== 'string' || path.basename(e.transcript) !== e.transcript) return '04-build';
  const where = STAGES.find((s) => fs.existsSync(path.join(run.dir, s.id, e.transcript)));
  return !where || where.id === '04-build' ? '04-build' : 'other';
}

export function lastBuilderDispatch(run) {
  return builderDispatches(run).pop() || null;
}

export function stageById(id) {
  return STAGES.find((s) => s.id === id) || null;
}

/**
 * The proof that counts among a stage's evidence: the result of the latest started prove attempt. Each
 * attempt logs proof_started with an id, then one proof with that id. An attempt with no result yet leaves
 * no proof (incomplete), and a result from another, overlapping attempt never stands in for it. Ledgers
 * from before attempt ids fall back to the order of events.
 */
export function latestProof(evidence) {
  const start = evidence.filter((e) => e.type === 'proof_started').pop();
  if (start && start.attempt) {
    const proof = evidence.filter((p) => p.type === 'proof' && p.attempt === start.attempt).pop() || null;
    return { proof, incomplete: !proof };
  }
  // Ledgers from before attempt ids: event order decides. A result that carries an attempt id counts only
  // with its own start in the evidence (an attempt started before a rewind is not evidence after it).
  const last = evidence.filter((e) => (e.type === 'proof' || e.type === 'proof_started') && !e.attempt).pop();
  if (!last) return { proof: null, incomplete: false };
  return last.type === 'proof' ? { proof: last, incomplete: false } : { proof: null, incomplete: true };
}

/** Verify records that count for 04-build: after the latest rewind that reopened 04 and after the 03 pass in effect. */
export function buildEvidence(run) {
  return run.evidence('04-build'); // evidence() starts after the 03 pass in effect
}

/**
 * Events that still count as evidence for a stage: those after the latest rewind that reopened it, and
 * after the latest pass of the stage before it (work begun under an earlier plan never counts).
 */
export function evidenceOf(events, stageId, previousId = null) {
  let from = 0;
  events.forEach((e, i) => { if ((e.type === 'rewind' && e.to <= stageId) || (previousId && e.type === 'gate_pass' && e.stage === previousId)) from = i + 1; });
  return events.slice(from);
}

/** The id of the stage before stageId in a lane, or null. */
export function previousStage(stages, stageId) {
  const i = stages.findIndex((s) => s.id === stageId);
  return i > 0 ? stages[i - 1].id : null;
}

/**
 * The proof a 05-prove pass approved: the one its pass names, or (passes from before they named it) the
 * latest proof before the pass. superseded: a prove started after that proof (its result may be pending).
 */
export function passedProof(evidence, { readVerdict = () => null, sameFiles = (a, b) => !!a.artifactHash && a.artifactHash === b.artifactHash } = {}) {
  const at = evidence.findLastIndex((e) => e.type === 'gate_pass' && e.stage === '05-prove');
  if (at < 0) return { pass: null, proof: null, superseded: false, unknown: false };
  const pass = evidence[at];
  const latest = latestProof(evidence);
  // A 05 pass counts only for files a human approved before it, in the same interval (sameFiles compares
  // each record under its own hash format). The approved proof is the one the approval names, or (older
  // approvals) the one the covered verdict.json names, read only then; a pass that names a different one,
  // or none known, leaves what was approved unknown.
  const before = evidence.slice(0, at);
  const approval = pass.approval
    ? before.find((e) => e.type === 'approve' && e.stage === '05-prove' && e.hash === pass.approval) // validated by the gate itself
    : before.filter((e) => e.type === 'approve' && e.stage === '05-prove' && sameFiles(e, pass)).pop();
  let named = null;
  if (approval) {
    const v = approval.proof || readVerdict();
    const approved = typeof v === 'string' ? v : null;
    named = !pass.proof || pass.proof === approved ? approved : null;
  }
  const proof = named ? evidence.slice(0, at).find((e) => e.type === 'proof' && e.hash === named) || null : null;
  if (!proof) return { pass, proof: null, superseded: false, unknown: true };
  return { pass, proof, superseded: latest.incomplete || !latest.proof || latest.proof.hash !== proof.hash, unknown: false };
}

/** passedProof's readers for a run: its verdict, and whether two records cover the files on disk now. */
export function proofReaders(run) {
  const stage = run.stages.find((s) => s.id === '05-prove') || STAGES.find((s) => s.id === '05-prove');
  return { readVerdict: () => verdictProof(run), sameFiles: (a, b) => recordedHashMatches(run.dir, stage, a) && recordedHashMatches(run.dir, stage, b) };
}

/** The proof hash the run's 05-prove/verdict.json names, or null: a regular file in real run folders only. */
export function verdictProof(run) {
  const dir = path.join(run.dir, '05-prove');
  const file = path.join(dir, 'verdict.json');
  try {
    for (const p of [run.dir, dir]) if (!fs.lstatSync(p).isDirectory()) return null;
    if (!fs.lstatSync(file).isFile()) return null; // never a FIFO, device or link
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    return typeof v.proof === 'string' ? v.proof : null;
  } catch { return null; }
}
