// Factory-level commands: init, context, check, learn, doctor, hooks, guard.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FACTORY_DIR, LockinError, canonical, estimateTokens, findRoot, insideRoot, sha256, parseFrontMatter, readJson, readMarkdown, readNormalized, readText, requireRoot, writeJson, writeText,
} from '../lib/core.mjs';
import { DEFAULT_CONFIG, LANES, assertNoDrift, factoryPath, loadConfig, normalizeModel, openRun, stageById, validateConfig } from '../lib/factory.mjs';
import { appendEvent } from '../lib/ledger.mjs';
import { runAllChecks, stubSource } from '../lib/checks.mjs';
import { lockedSlices } from '../lib/gates.mjs';
import { resolveCommand, runArgv } from '../lib/exec.mjs';
import { holdoutSpellings, plainSpelling, remotePath, withoutLockinVars } from '../lib/holdout.mjs';

export const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const MARK_START = '<!-- lockin:start -->';
const MARK_END = '<!-- lockin:end -->';
const CLI = 'node factory/lockin.mjs';

// ---------- init ----------

function listTree(dir, base = dir) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...listTree(abs, base));
    else out.push(path.relative(base, abs).replace(/\\/g, '/'));
  }
  return out.sort();
}

function buildConfig(flags) {
  const cfg = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  if (flags.adapters) {
    const names = String(flags.adapters).split(',').map((s) => s.trim()).filter(Boolean);
    for (const n of names) if (!cfg.adapters[n]) throw new LockinError(`unknown adapter "${n}" (known: ${Object.keys(cfg.adapters).join(', ')})`, 'E_USAGE');
    const [builder, verifier = builder] = names;
    cfg.roles = { griller: builder, planner: builder, builder, verifier };
    if (builder === verifier) cfg.independence = false;
  }
  validateConfig(cfg);
  return cfg;
}

/** Compute every write first, so conflicts are reported and failures roll back. */
function planInit(target, flags) {
  const tpl = path.join(PKG_ROOT, 'template');
  const plan = [];
  const add = (rel, content, mode) => plan.push({ rel, abs: path.join(target, rel), content, mode });

  for (const rel of listTree(tpl)) {
    const content = fs.readFileSync(path.join(tpl, rel), 'utf8');
    if (rel === 'AGENTS.md') add(rel, content, 'block');
    else add(rel, content, 'create');
  }
  add('factory/config.json', JSON.stringify(buildConfig(flags), null, 2) + '\n', 'create');
  for (const rel of listTree(path.join(PKG_ROOT, 'src'))) {
    add(`factory/tool/src/${rel}`, fs.readFileSync(path.join(PKG_ROOT, 'src', rel), 'utf8'), 'tool');
  }
  add('CLAUDE.md', '@AGENTS.md\n', 'import');
  if (flags.ci) add('.github/workflows/lockin.yml', CONSUMER_CI, 'create');
  if (flags.gemini) add('GEMINI.md', '@AGENTS.md\n', 'import');
  return plan;
}

const CONSUMER_CI = `name: lockin
on: [push, pull_request]
permissions:
  contents: read
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - name: lockin checks (built-in + learned lessons + ledger integrity)
        run: node factory/lockin.mjs check
`;

const normalized = (t) => t.replace(/\r\n/g, '\n');

// sha256 (LF line endings) of template files as earlier lockin versions generated them. On --upgrade a
// file still equal to one of these is replaced; anything else is the owner's and is kept.
const GENERATED_BEFORE = {
  'factory/stages/05-prove/CONTEXT.md': [
    '0fccc7dd97ae7fcbe24e93630bf1eb8f8d74462725006ac277be6d3f73f49627',
    'c8f695efa10efafa73faf938dfc6cb40a9c6156f86489b378418310d8be52514',
    'fedae48fdb72c2bca941657b286b92026ae148d27acddf353f2fd2871a271810',
    '56dd166977e70c84f399a7277a40741db902371add886ded836598982f58441f',
    '9dafafde19eefa8f4b0d4d8f102551c128761dcb56845cdf88d02ae68cb97514',
  ],
  'factory/stages/03-slice/CONTEXT.md': [
    '5e64e971bdd3ee49c80b25d195be190223a9d8c770365b4181d983ac4a65b727',
    '86f437da7ae2a66cb094165b94fcbb6366f5be6cd2cb7f1f82530e2a65ab95e6', // before RED was stated per slice
  ],
  'factory/lockin.mjs': [
    '7005c0bd03b1dda12cb052fb65d39acd7aacd3e7e4fecf0721f3a1bb620466df', // before the package owner was named
  ],
};

// The one change a customized copy must still pick up.
const MERGE_HINT = {
  'factory/stages/03-slice/CONTEXT.md': 'verify commands run with no shell, except that on Windows a `.cmd`/`.bat` other than an npm shim can only run through `cmd.exe`, with restricted arguments',
  'factory/stages/05-prove/CONTEXT.md': 'the verifier must NOT run prove itself ("prove already ran before you were dispatched; the proof hash is in your prompt"); a verdict counts only for the proof the verifier was dispatched for',
};

// fingerprintExclude defaults earlier versions wrote into factory/config.json.
const OLD_DEFAULT_EXCLUDES = [
  ['.git/', 'node_modules/', 'factory/runs/', '.next/', '.turbo/', '.cache/', 'coverage/'],
];

/** Bring an existing config up to the current defaults where the owner never changed them. */
export function migrateConfig(text) {
  const notes = [];
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return { text, notes: ['factory/config.json is not valid JSON; fix it, then run init --upgrade again'] };
  }
  const ex = raw.fingerprintExclude;
  if (Array.isArray(ex) && OLD_DEFAULT_EXCLUDES.some((d) => JSON.stringify(d) === JSON.stringify(ex))) {
    raw.fingerprintExclude = [...DEFAULT_CONFIG.fingerprintExclude];
    return { text: `${JSON.stringify(raw, null, 2)}\n`, notes };
  }
  if (Array.isArray(ex) && !ex.includes('.env')) {
    notes.push('factory/config.json fingerprintExclude is customized and lacks ".env": add ".env" and every other credential file, or the proof (and 06-ship) will require committing them');
  }
  return { text, notes };
}

function blockOf(content) {
  return `${MARK_START}\n${content.trim()}\n${MARK_END}\n`;
}

/** How init writes part of a new file (replaceable in tests, to simulate a full disk or a short write). Returns the bytes written. */
export const _initWrite = { write: (fd, buf, off) => fs.writeSync(fd, buf, off, buf.length - off) };

/** Write all of `text`: a short write is continued, and a write that puts nothing down is an error. */
function writeAll(fd, text) {
  const buf = Buffer.from(text);
  for (let off = 0; off < buf.length;) {
    const n = _initWrite.write(fd, buf, off);
    if (!(n > 0)) throw new LockinError(`write stopped after ${off} of ${buf.length} bytes`, 'E_INIT');
    off += n;
  }
}

export async function init({ flags, io }) {
  const target = path.resolve(io.cwd, flags.dir || '.');
  if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) throw new LockinError(`not a directory: ${target}`, 'E_USAGE');
  if (!fs.existsSync(path.join(PKG_ROOT, 'template'))) {
    // The copy vendored into factory/tool carries no templates; install and upgrade come from the package.
    throw new LockinError('init runs from the lockin package, not from the vendored copy', 'E_USAGE', 'npx github:Greenmuse123/lockin init <same flags>');
  }
  const plan = planInit(target, flags);
  const report = { created: [], appended: [], updated: [], kept: [], notes: [] };
  const created = [];
  const backups = new Map(); // file identity -> { path, bytes } of the original, saved before the first edit
  // The same file, whatever names lead to it (a symlink or a hard link): device and inode of its real path.
  const identity = (p) => { try { const s = fs.statSync(fs.realpathSync.native(p), { bigint: true }); return `${s.dev}:${s.ino}`; } catch { return `path:${p}`; } };
  const createdIds = new Set();
  const save = (abs, rel) => {
    const bytes = fs.readFileSync(abs);
    // Editing goes through a UTF-8 string: a file in another encoding (UTF-16 with a BOM, say) would be
    // rewritten lossily, so it is refused before anything is written.
    // NUL bytes mean another encoding even when they decode (UTF-16 without a BOM is valid UTF-8 byte by byte).
    if (bytes.includes(0) || !Buffer.from(bytes.toString('utf8')).equals(bytes)) throw new LockinError(`${rel} is not UTF-8 text; init will not edit it (convert it to UTF-8, or add the lockin block by hand)`, 'E_INIT');
    const key = identity(abs);
    if (createdIds.has(key)) return; // created by this init (reached again through a link): rollback removes it
    if (!backups.has(key)) backups.set(key, { path: abs, bytes });
  };
  try {
    for (const item of plan) {
      const entry = fs.lstatSync(item.abs, { throwIfNoEntry: false });
      if (entry && entry.isSymbolicLink() && !fs.existsSync(item.abs)) {
        throw new LockinError(`${item.rel} is a link to a file that does not exist; init will not create its target`, 'E_INIT');
      }
      const existing = fs.existsSync(item.abs) ? fs.readFileSync(item.abs, 'utf8') : null;
      if (existing === null) {
        // Created exclusively and recorded before any byte is written, so a write that fails part way
        // (a full disk) still leaves the partial file for rollback to remove.
        fs.mkdirSync(path.dirname(item.abs), { recursive: true });
        const fd = fs.openSync(item.abs, 'wx');
        created.push(item.abs);
        createdIds.add(identity(item.abs));
        try { writeAll(fd, item.mode === 'block' ? blockOf(item.content) : item.content); } finally { fs.closeSync(fd); }
        report.created.push(item.rel);
        continue;
      }
      if (item.mode === 'block') {
        const has = existing.includes(MARK_START) && existing.includes(MARK_END);
        if (!has) {
          save(item.abs, item.rel);
          fs.writeFileSync(item.abs, `${existing.replace(/\s*$/, '')}\n\n${blockOf(item.content)}`);
          report.appended.push(item.rel);
        } else if (flags.upgrade) {
          save(item.abs, item.rel);
          const re = new RegExp(`${MARK_START}[\\s\\S]*?${MARK_END}\\n?`);
          fs.writeFileSync(item.abs, existing.replace(re, blockOf(item.content)));
          report.updated.push(item.rel);
        } else report.kept.push(item.rel);
      } else if (item.mode === 'import') {
        if (/^@AGENTS\.md\s*$/m.test(existing) || identity(item.abs) === identity(path.join(target, 'AGENTS.md'))) report.kept.push(item.rel); // includes a CLAUDE.md that links to AGENTS.md
        else {
          save(item.abs, item.rel);
          fs.writeFileSync(item.abs, `${existing.replace(/\s*$/, '')}\n\n@AGENTS.md\n`);
          report.appended.push(item.rel);
        }
      } else if (item.mode === 'tool' && flags.upgrade && existing !== item.content) {
        save(item.abs, item.rel);
        fs.writeFileSync(item.abs, item.content);
        report.updated.push(item.rel);
      } else if (flags.upgrade && item.mode === 'create' && GENERATED_BEFORE[item.rel] && normalized(existing) !== normalized(item.content)) {
        // A file an earlier lockin generated: replace it only if nobody changed it since.
        if (GENERATED_BEFORE[item.rel].includes(sha256(normalized(existing)))) {
          save(item.abs, item.rel);
          fs.writeFileSync(item.abs, item.content);
          report.updated.push(item.rel);
        } else {
          report.kept.push(item.rel);
          report.notes.push(`${item.rel} is customized and was kept; merge by hand from ${path.join(PKG_ROOT, 'template', item.rel)}${MERGE_HINT[item.rel] ? `. What changed: ${MERGE_HINT[item.rel]}` : ''}`);
        }
      } else if (flags.upgrade && item.rel === 'factory/config.json') {
        const migrated = migrateConfig(existing);
        if (migrated.text !== existing) {
          save(item.abs, item.rel);
          fs.writeFileSync(item.abs, migrated.text);
          report.updated.push(item.rel);
        } else report.kept.push(item.rel);
        report.notes.push(...migrated.notes);
      } else {
        report.kept.push(item.rel);
      }
    }
  } catch (e) {
    // Every step is attempted: one file that cannot be restored must not leave the others edited.
    const unrestored = [];
    for (const { path: f, bytes } of [...backups.values()].reverse()) {
      try {
        if (!fs.readFileSync(f).equals(bytes)) fs.writeFileSync(f, bytes); // the original bytes
      } catch (err) {
        unrestored.push(`${path.relative(target, f)} (${err.code || err.message})`);
      }
    }
    for (const f of created.reverse()) {
      try { fs.rmSync(f, { force: true }); } catch (err) { unrestored.push(`${path.relative(target, f)} (${err.code || err.message})`); }
    }
    if (unrestored.length) throw new LockinError(`init failed: ${e.message}; rollback could not restore: ${unrestored.join(', ')}`, 'E_INIT', 'restore those files from git');
    throw new LockinError(`init failed and was rolled back: ${e.message}`, 'E_INIT');
  }
  const show = (label, list) => { if (list.length) io.out(`${label} (${list.length}): ${list.filter((r) => !r.startsWith('factory/tool/')).join(', ')}${list.some((r) => r.startsWith('factory/tool/')) ? ' + factory/tool/**' : ''}`); };
  show('created', report.created);
  show('appended', report.appended);
  show('updated', report.updated);
  show('kept (already present)', report.kept);
  const staleTool = report.kept.some((r) => r.startsWith('factory/tool/')) && !flags.upgrade;
  if (staleTool) io.out('note: factory/tool already existed and was kept; run init --upgrade to replace it with this version');
  for (const n of report.notes) io.out(`note: ${n}`);
  io.out(`\nnext:\n  ${CLI} doctor\n  ${CLI} hooks install\n  ${CLI} new "<what you are building>"`);
  return 0;
}

// ---------- context ----------

const fileId = (p) => { try { const s = fs.statSync(fs.realpathSync.native(p), { bigint: true }); return `${s.dev}:${s.ino}`; } catch { return null; } };

/**
 * Whether path `p` is the skipped stage folder `dir` or inside it, by file identity. With `dir` present:
 * some existing ancestor of `p` (or `p`) is that folder. With `dir` absent (a fresh clone): some existing
 * ancestor of `p` is the folder `dir` would be in, and the rest of `p` below it starts with the missing
 * names, compared exactly (a case-distinct folder is another folder).
 */
function underSkipped(dir, p) {
  let anchor = dir;
  const missing = [];
  while (!fs.existsSync(anchor) && path.dirname(anchor) !== anchor) { missing.unshift(path.basename(anchor)); anchor = path.dirname(anchor); }
  const want = fileId(anchor);
  if (!want) return false;
  for (let a = p; ; a = path.dirname(a)) {
    if (fileId(a) === want) {
      const below = path.relative(a, p).split(path.sep).filter(Boolean);
      return missing.every((name, i) => below[i] === name);
    }
    if (path.dirname(a) === a) return false;
  }
}

/**
 * The quick-lane walk: look `given` up under `root` the way the kernel does, one component at a time. A
 * link's target goes back on the queue of pending components (so links inside it are met one by one), with
 * one 40-link budget for the whole lookup, and `..` goes to the parent of where the walk really is. On
 * Windows `..` is applied to the spelling first, as Windows does. Returns every link crossed (where the link
 * itself sits) and where the lookup ends: the resolved file, the spelled rest of a lookup that stops at a
 * missing name, or null when the kernel would fail the lookup (`..` after a missing name, a name below a
 * file, too many links).
 */
function walkInput(root, given) {
  const win = process.platform === 'win32';
  const sep = win ? /[\\/]/ : /\//;
  // A trailing `/` or `/.` asks for a folder: DIR stays on the queue after the last name, so a file there is a
  // failed lookup (ENOTDIR), as in the kernel, even when the name came from a link target.
  const DIR = '\0dir';
  const DOT = '\0dot'; // a final `/.`: DIR, plus a lookup of `.` inside the folder (search permission)
  const marks = (x) => x !== DIR && x !== DOT;
  const split = (p) => {
    const parts = String(p).split(sep).filter((s) => s && s !== '.');
    const dotDir = win ? /(^|[\\/])\.$/ : /(^|\/)\.\/*$/; // a POSIX name may end in `\.`; `./` is still `.`
    if (dotDir.test(String(p))) return [...parts, win ? DIR : DOT];
    return sep.test(String(p).slice(-1)) ? [...parts, DIR] : parts;
  };
  const spelled = win ? path.resolve(root, given) + (/[\\/]\.?$/.test(String(given)) ? path.sep : '') : (String(given).startsWith('/') ? String(given) : `${root}/${given}`);
  let cur = path.parse(spelled).root;
  let pending = split(spelled.slice(cur.length));
  const crossed = [];
  let links = 0;
  while (pending.length) {
    const c = pending.shift();
    if (c === DIR) continue; // reached only when cur is a folder (checked below)
    if (c === DOT) {
      try { fs.statSync(`${cur}/.`); } catch (e) { // not path.join: the kernel must search `cur` for `.`
        throw new LockinError(`input ${given} cannot be looked up: ${e.code || e.message} at ${path.relative(root, cur) || cur}/.`, 'E_PATH');
      }
      continue;
    }
    if (c === '..') {
      if (!win) {
        try { fs.statSync(`${cur}/..`); } catch (e) { // not path.join: the kernel must search `cur` for `..`
          throw new LockinError(`input ${given} cannot be looked up: ${e.code || e.message} at ${path.relative(root, cur) || cur}/..`, 'E_PATH');
        }
      }
      cur = path.dirname(cur);
      continue;
    }
    const next = path.join(cur, c);
    let st = null;
    try { st = fs.lstatSync(next); } catch (e) {
      if (e.code !== 'ENOENT') throw new LockinError(`input ${given} cannot be looked up: ${e.code || e.message} at ${path.relative(root, next) || next}`, 'E_PATH');
    }
    if (!st) return { crossed, missing: true, end: pending.includes('..') ? null : path.join(next, ...pending.filter(marks)) };
    if (st.isSymbolicLink()) {
      if (++links > 40) return { crossed, end: null };
      crossed.push(next);
      // Read as bytes: a target that is not UTF-8 cannot be followed as text, so it is refused, not guessed.
      const raw = fs.readlinkSync(next, { encoding: 'buffer' });
      const target = raw.toString();
      if (!Buffer.from(target).equals(raw)) throw new LockinError(`input ${given} goes through a link whose target is not valid UTF-8: ${path.relative(root, next)}`, 'E_PATH');
      if (path.isAbsolute(target)) {
        cur = path.parse(target).root;
        pending = [...split(target.slice(cur.length)), ...pending];
      } else pending = [...split(target), ...pending];
      continue;
    }
    if (pending.length && !st.isDirectory()) return { crossed, end: null }; // a name below a file: ENOTDIR
    cur = next;
  }
  return { crossed, end: cur };
}

/**
 * Whether an input belongs to a stage the run's lane skips: the lookup ends in that stage's folder, or
 * crosses a link that sits in it. A lookup the kernel fails belongs nowhere: collectInput reports it.
 */
function skippedInput(dirs, walk) {
  if (walk.end === null) return false; // a failed lookup is reported, whatever it crossed on the way
  // A missing name is skipped only when it is in a skipped stage (an absent stage folder in a fresh clone);
  // a dangling name reached through a stage link is reported like any other missing input.
  if (walk.missing) return dirs.some((dir) => underSkipped(dir, walk.end));
  return dirs.some((dir) => underSkipped(dir, walk.end) || walk.crossed.some((entry) => linkSitsIn(dir, entry)));
}

/**
 * Whether the link entry `entry` sits in the skipped folder `dir`: its parent folder is that folder (or
 * under it), or it is that folder's own entry. The link itself is never followed for this.
 */
function linkSitsIn(dir, entry) {
  const parent = path.dirname(entry);
  if (underSkipped(dir, parent)) return true;
  const own = entryId(dir);
  // Same containing folder (by identity) and the same entry in it (by identity, so any case of its name):
  // a hard link to the same link inode elsewhere is a different entry.
  if (own === null || fileId(parent) === null || fileId(parent) !== fileId(path.dirname(dir)) || entryId(entry) !== own) return false;
  // Two names in one folder can be hard links to one link inode: compare the names the folder holds.
  if (path.basename(entry) === path.basename(dir)) return true;
  const a = listedName(entry);
  return a !== null && a === listedName(dir);
}

/**
 * The name a folder entry is listed under: the spelled name when the folder lists it, else the one listed
 * name equal to it ignoring case (a case-insensitive folder found it under another case), else null.
 */
function listedName(p) {
  let names;
  try { names = fs.readdirSync(path.dirname(p)); } catch (e) {
    throw new LockinError(`cannot list ${path.dirname(p)} to tell its entries apart (${e.code || e.message})`, 'E_PATH');
  }
  const base = path.basename(p);
  if (names.includes(base)) return base;
  const ci = names.filter((n) => n.toLowerCase() === base.toLowerCase());
  return ci.length === 1 ? ci[0] : null;
}

/** The identity of a folder entry itself (a link is not followed), reached through its parent's real path. */
function entryId(p) {
  try {
    const s = fs.lstatSync(path.join(fs.realpathSync.native(path.dirname(p)), path.basename(p)), { bigint: true });
    return `${s.dev}:${s.ino}`;
  } catch { return null; }
}

function collectInput(root, runDir, spec, skip = () => false, failed = () => false) {
  const optional = spec.endsWith('?');
  const raw = optional ? spec.slice(0, -1) : spec;
  const relPath = raw.replace('{run}', path.relative(root, runDir).replace(/\\/g, '/'));
  const abs = insideRoot(root, relPath);
  if (!fs.existsSync(abs)) {
    if (optional) return [];
    throw new LockinError(`required input missing: ${relPath}`, 'E_INPUT', 'produce it in the earlier stage, or mark the input optional with "?" in the contract');
  }
  if (fs.statSync(abs).isDirectory()) {
    return fs.readdirSync(abs, { encoding: 'buffer' })
      .map((raw) => {
        const name = raw.toString();
        // Two different byte names can decode to one string (an invalid byte becomes U+FFFD): refuse instead.
        if (/\.(md|json|txt)$/.test(name) && !Buffer.from(name).equals(raw)) {
          throw new LockinError(`input folder ${relPath} holds a file name that is not valid UTF-8 (${JSON.stringify(name)})`, 'E_INPUT', 'rename that file');
        }
        return name;
      })
      .filter((f) => /\.(md|json|txt)$/.test(f))
      .sort()
      .map((f) => `${relPath.replace(/\/$/, '')}/${f}`)
      .flatMap((rel) => {
        // A child the kernel cannot look up (a link loop, a dangling link) is missing: left out of an optional
        // folder, reported by name for a required one. A child linked into a skipped stage is left out.
        const text = failed(rel) ? null : skip(rel) ? undefined : readNormalized(insideRoot(root, rel));
        if (text === undefined) return [];
        if (text === null) {
          if (optional) return [];
          throw new LockinError(`required input missing: ${rel}`, 'E_INPUT', 'fix or remove that file, or mark the input optional with "?" in the contract');
        }
        return [{ rel, text }];
      });
  }
  return [{ rel: relPath, text: readNormalized(abs) }];
}

/** The scoped context for a stage: its contract plus exactly the inputs it declares. */
export function buildContext(root, cfg, run, stageId, sliceId) {
  const stage = stageById(stageId);
  if (!stage) throw new LockinError(`unknown stage "${stageId}"`, 'E_USAGE');
  const contractRel = `${FACTORY_DIR}/stages/${stageId}/CONTEXT.md`;
  const contract = readMarkdown(insideRoot(root, contractRel)); // a linked contract must not pull in outside files
  if (contract === null) throw new LockinError(`missing contract ${contractRel}`, 'E_CONTRACT', 'lockin init');
  const { data, body } = parseFrontMatter(contract);
  const parts = [{ rel: contractRel, text: body }];
  // A quick-lane run has no grill or spec: inputs from stages its lane skips are left out, and the title
  // stands in for them.
  const skipped = LANES[run.lane || 'full'];
  // The title comes from the ledger's run_created event (hash-chained), never from run.json, which a link
  // could point outside the repository.
  const title = run.events[0] && run.events[0].type === 'run_created' ? run.events[0].title : '';
  if (skipped.length) parts.push({ rel: 'quick lane', text: `This is a quick-lane run (no ${skipped.join(', ')}). What it is for: "${title}". slices.json holds its acceptance criteria.` });
  const runRel = path.relative(root, run.dir).replace(/\\/g, '/');
  const skippedDirs = skipped.map((id) => path.join(run.dir, id));
  const isSkipped = (given) => skippedInput(skippedDirs, walkInput(root, given));
  const failed = (given) => walkInput(root, given).end === null;
  for (const spec of data.inputs || []) {
    // Only this run's own artifacts of a skipped stage ({run}/02-spec/...); shared references stay. One
    // walk decides (walkInput): where the lookup really ends and every link it crosses are compared with the
    // skipped folders by file identity, so a link either way or another case of a folder's name (on a
    // case-insensitive Windows folder) is the same folder, and a case-distinct folder is not.
    const given = String(spec).replace(/\?$/, '').replace('{run}', runRel);
    if (failed(given)) {
      // The kernel fails this lookup (a name below a file, `..` after a missing name, too many links), so
      // it is never read, whatever another spelling of it would find.
      if (String(spec).endsWith('?')) continue;
      throw new LockinError(`required input missing: ${given}`, 'E_INPUT', 'produce it in the earlier stage, or mark the input optional with "?" in the contract');
    }
    if (isSkipped(given)) continue;
    parts.push(...collectInput(root, run.dir, String(spec), isSkipped, failed));
  }
  if (sliceId) {
    const locked = lockedSlices(run);
    if (locked.error) throw new LockinError(locked.error, 'E_SLICES');
    const slice = locked.slices.find((s) => s.id === sliceId);
    if (!slice) throw new LockinError(`no slice "${sliceId}"`, 'E_USAGE');
    parts.push({ rel: `slice ${sliceId}`, text: JSON.stringify(slice, null, 2) });
  }
  const outDir = path.relative(root, path.join(run.dir, stageId)).replace(/\\/g, '/');
  const header = `# lockin context: run ${run.id}, stage ${stageId}${sliceId ? `, slice ${sliceId}` : ''}\nWrite this stage's outputs into ${outDir}/. Use \`${CLI}\` for every deterministic step.\n`;
  const text = header + parts.map((p) => `\n===== ${p.rel} =====\n${p.text.trim()}\n`).join('');
  const bytes = Buffer.byteLength(text);
  if (bytes > cfg.budgets.contextBytes) {
    const biggest = parts.map((p) => ({ rel: p.rel, bytes: Buffer.byteLength(p.text) })).sort((a, b) => b.bytes - a.bytes).slice(0, 3);
    throw new LockinError(
      `context for ${stageId} is ${bytes} bytes, over the ${cfg.budgets.contextBytes}-byte budget (largest: ${biggest.map((b) => `${b.rel} ${b.bytes}`).join(', ')})`,
      'E_BUDGET',
      'trim the inputs or narrow the contract; raise budgets.contextBytes only on purpose',
    );
  }
  return { text, bytes, tokens: estimateTokens(text), files: parts.length };
}

export async function context({ flags, io }) {
  const root = requireRoot(io.cwd);
  const cfg = loadConfig(root);
  const run = openRun(root, flags.run);
  assertNoDrift(run); // never hand an agent an approved artifact that changed after its gate
  const stageId = flags.stage || run.stageId;
  if (stageId === 'done') throw new LockinError('run is done; pass --stage', 'E_USAGE');
  const ctx = buildContext(root, cfg, run, stageId, flags.slice);
  io.out(ctx.text);
  io.err(`[lockin] ${ctx.files} parts, ${ctx.bytes}/${cfg.budgets.contextBytes} bytes, ~${ctx.tokens} tokens (estimate: chars/4)`);
  return 0;
}

// ---------- check / learn ----------

export async function check({ flags, io }) {
  const root = requireRoot(io.cwd);
  const cfg = loadConfig(root);
  const results = await runAllChecks(root, cfg, { withSelfTest: Boolean(flags['self-test']), staged: Boolean(flags.staged) });
  const failed = results.filter((r) => !r.ok || (r.selfTest && !r.selfTest.ok));
  if (flags.json) io.out(JSON.stringify({ ok: failed.length === 0, results }, null, 2));
  else {
    for (const r of results) {
      io.out(`${r.ok ? 'PASS' : 'FAIL'}  ${r.id.padEnd(28)} ${r.message}`);
      if (r.selfTest) io.out(`      self-test ${r.selfTest.ok ? 'PASS' : 'FAIL'}: ${r.selfTest.message}`);
    }
    io.out(`${results.length - failed.length}/${results.length} checks passed`);
  }
  return failed.length ? 1 : 0;
}

export async function learn({ args, flags, io }) {
  const root = requireRoot(io.cwd);
  const id = args[0];
  if (!id || !/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new LockinError('learn needs a kebab-case id', 'E_USAGE', `${CLI} learn no-default-exports --why "agents kept adding default exports"`);
  if (!flags.why || flags.why === true) throw new LockinError('learn needs --why "<the correction, in one line>"', 'E_USAGE');
  const file = factoryPath(root, 'checks', `${id}.mjs`);
  if (fs.existsSync(file)) throw new LockinError(`check ${id} already exists: ${path.relative(root, file)}`, 'E_EXISTS');
  writeText(file, stubSource(id, String(flags.why)));
  appendEvent(factoryPath(root, 'lessons.ndjson'), { type: 'lesson', id, why: String(flags.why) });
  io.out(`created ${path.relative(root, file).replace(/\\/g, '/')} (a failing stub)`);
  io.out('next: implement run(root) and both examples, delete the LOCKIN_STUB line, then:');
  io.out(`  ${CLI} check --self-test`);
  return 0;
}

// ---------- doctor ----------

export async function doctor({ flags, io }) {
  const lines = [];
  const add = (level, msg, fix) => lines.push({ level, msg, fix });
  const major = Number(process.versions.node.split('.')[0]);
  add(major >= 20 ? 'ok' : 'fail', `node ${process.versions.node}`, major >= 20 ? null : 'install Node.js 20 or newer');
  let root = null;
  let cfg = null;
  try {
    root = requireRoot(io.cwd);
    add('ok', `factory at ${root}`);
  } catch (e) {
    add('fail', e.message, e.fix);
  }
  if (root) {
    try {
      cfg = loadConfig(root);
      add('ok', 'factory/config.json valid');
    } catch (e) {
      add('fail', e.message, e.fix);
    }
    add(fs.existsSync(path.join(root, 'AGENTS.md')) ? 'ok' : 'fail', 'AGENTS.md present', 'lockin init');
    const pre = gitHooksDir(root);
    const hook = pre && rawText(path.join(pre, 'pre-commit'));
    const unreachable = pre && hooksPathProblem(root);
    const top = pre && otherGitTop(root);
    const hookOk = !unreachable && !top && Boolean(hook) && runsLockinCheck(hook) && hookRunnable(path.join(pre, 'pre-commit'));
    const hookNote = unreachable ? ` (${unreachable})` : top ? ` (git runs it at ${top}, so it checks that folder's factory, not this one)` : !hook ? '' : !hookRunnable(path.join(pre, 'pre-commit')) ? ' (the hook file is not executable, so git skips it)' : hook !== PRE_COMMIT ? (hookOk ? ' (from your own hook)' : ' (your own hook; unverified: no unconditional top-level line runs it)') : '';
    add(hookOk ? 'ok' : 'warn', `git pre-commit runs lockin check${hookNote}`, `${CLI} hooks install --git`);
    const settings = readJson(path.join(root, '.claude', 'settings.json'));
    add(hasHook(settings, 'PreToolUse', GUARD_HOOK, GUARD_MATCHER) ? 'ok' : 'warn', 'Claude Code guard hook installed as lockin writes it (matcher, onFailure: block; needs Claude Code 2.1.295+)', `${CLI} hooks install --claude (repairs an edited entry; or install the lockin plugin)`);
  }
  if (cfg) {
    const used = [...new Set(Object.values(cfg.roles))];
    for (const name of used) {
      const a = cfg.adapters[name];
      const found = resolveCommand(a.cmd, io.env, root); // same resolution as dispatch, from any subfolder
      add(found ? 'ok' : 'warn', `adapter ${name}: ${a.cmd} ${found ? `at ${found}` : 'not on PATH'}`, found ? null : `install ${a.cmd}, or point roles at another adapter in factory/config.json`);
    }
    const b = cfg.adapters[cfg.roles.builder];
    const v = cfg.adapters[cfg.roles.verifier];
    if (normalizeModel(b.model) === normalizeModel(v.model)) {
      add(cfg.independence ? 'fail' : 'warn', `builder and verifier share model "${b.model}"`, 'set roles.verifier to a different adapter (independent verification)');
    } else add('ok', `independent verifier: ${v.model} checks ${b.model}`);
    if (flags.smoke) {
      for (const name of used) {
        const a = cfg.adapters[name];
        const t0 = Date.now();
        let r;
        try {
          r = await runArgv([a.cmd, ...a.args], { cwd: root, input: 'Reply with exactly LOCKIN_SMOKE_OK and nothing else.\n', timeoutSec: 240, env: withoutLockinVars(io.env) });
        } catch (e) {
          add('fail', `smoke ${name}: ${e.message}`, e.fix);
          continue;
        }
        const secs = ((Date.now() - t0) / 1000).toFixed(1);
        const ok = r.code === 0 && r.fullStdout.includes('LOCKIN_SMOKE_OK');
        add(ok ? 'ok' : 'fail', `smoke ${name} (${a.model}): exit ${r.code}, ${secs}s${ok ? ', answered' : `, stderr: ${r.stderr.trim().split('\n').slice(-2).join(' | ')}`}`, ok ? null : `run "${a.cmd}" yourself once to log in, then retry`);
      }
    }
  }
  for (const l of lines) {
    io.out(`${l.level.toUpperCase().padEnd(4)}  ${l.msg}`);
    if (l.fix && l.level !== 'ok') io.out(`      fix: ${l.fix}`);
  }
  return lines.some((l) => l.level === 'fail') ? 1 : 0;
}

// ---------- hooks ----------

/** The hooks path exactly as git reports it (it may start or end with a space), or null without git. */
function gitHooksSpelling(root) {
  const raw = gitHooksBytes(root);
  return raw && raw.toString().replace(/\n$/, '');
}

function gitHooksBytes(root) {
  try {
    return execFileSync('git', ['rev-parse', '--git-path', 'hooks'], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
}

/**
 * Why git cannot reach its hooks folder, or null. On POSIX `..` is applied to the entry before it, so a
 * missing folder or a regular file on the way (`gone/../hooks`, `README.md/../hooks`) stops git, while the
 * same text collapses to a real folder. Each prefix ending in `..` is opened exactly as spelled (the file
 * system, not path text, applies the `..`), as git's open() will.
 */
function hooksPathProblem(root) {
  const raw = gitHooksBytes(root);
  if (raw === null) return null;
  const out = raw.toString().replace(/\n$/, '');
  // A byte that is not UTF-8 decodes to U+FFFD: a path built from that text would name another folder.
  if (!Buffer.from(raw.toString()).equals(raw)) return `git's hooks path is not valid UTF-8 (${JSON.stringify(out)}), so lockin cannot name the folder git uses`;
  if (process.platform === 'win32') return null;
  const parts = out.split('/');
  for (let i = 1; i < parts.length; i++) {
    if (parts[i] !== '..') continue;
    const spelled = parts.slice(0, i + 1).join('/');
    const at = path.isAbsolute(out) ? spelled : `${root}/${spelled}`;
    try {
      fs.statSync(at); // string concatenation above: no normalization, so the kernel walks every entry
    } catch (e) {
      const why = e.code === 'ENOTDIR' ? 'is not a folder' : 'does not exist';
      return `git's hooks path "${out}" passes through ${parts.slice(0, i).join('/') || '/'}, which ${why}, so git can never run a hook there`;
    }
  }
  // Resolving `..` after links reads folder names from the file system; one that is not UTF-8 decodes to
  // U+FFFD, and a hook written under that text would land where git never looks. Refuse (fail closed).
  if (parts.includes('..')) {
    const dir = gitHooksDir(root);
    if (dir && dir.includes('�')) return `git's hooks path "${out}" leads to a folder whose name is not valid UTF-8 (${JSON.stringify(dir)}), so lockin cannot name the folder git uses`;
  }
  return null;
}

function gitHooksDir(root) {
  try {
    const out = gitHooksSpelling(root);
    if (out === null) return null;
    // git keeps `..` in the path it reports (`shared/../hooks`), and on POSIX the file system applies it after
    // the links before it: resolve it the way git's open() will, not as text. Windows applies `..` as text.
    if (process.platform === 'win32' || !out.split('/').includes('..')) return path.resolve(root, out);
    return canonicalPath(path.isAbsolute(out) ? out : `${root}/${out}`);
  } catch {
    return null;
  }
}

/**
 * Null only when git confirms this factory's root is the top of its working tree; otherwise the top folder
 * (or why it could not be confirmed). git runs a hook from the top, so there `factory/lockin.mjs` names the
 * top's factory, not this one.
 */
function otherGitTop(root) {
  let top;
  try {
    // Only git's line ending is removed: a folder name may end in a space.
    top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).toString().replace(/\n$/, '');
  } catch {
    return 'a folder git could not report';
  }
  try {
    return fs.realpathSync.native(path.resolve(top)) === fs.realpathSync.native(root) ? null : path.resolve(top);
  } catch {
    return `${top} (could not be confirmed)`;
  }
}

const PRE_COMMIT = `#!/bin/sh
# lockin: every commit must pass the factory checks (built-in + learned).
exec node factory/lockin.mjs check --staged
`;
// Hooks earlier lockin versions wrote. Only these, or the current one, are ever overwritten.
const OLD_PRE_COMMITS = ['#!/bin/sh\n# lockin: every commit must pass the factory checks (built-in + learned).\nexec node factory/lockin.mjs check\n'];

const isLockinHook = (h, hook) => h && h.command === hook.command && JSON.stringify(h.args) === JSON.stringify(hook.args);

/** A hook file's text exactly as the shell reads it (no line-ending normalization), or null. */
function rawText(p) {
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
}

/**
 * True when a shell hook visibly runs `node factory/lockin.mjs check` so that a failure blocks the
 * commit: an unindented line, with nothing before it that could exit or branch. Anything cleverer is
 * reported as unverified, never as installed.
 */
export function runsLockinCheck(text) {
  return lockinCheckLine(text) !== null;
}

// Words that change which later lines run, or hand the hook to something else, when they start a command:
// a hook using them before the check is unverified.
const CONTROL = new Set(['if', 'then', 'else', 'elif', 'fi', 'case', 'esac', 'while', 'until', 'for', 'select', 'do', 'done',
  'function', '{', '}', '[[', ']]', '!', 'time', 'coproc', 'return', 'trap', 'exec', 'eval', 'source', '.', 'command', 'builtin',
  // An alias (or shell option that enables one) can make any later word mean `exit 0`.
  'alias', 'unalias', 'shopt', 'enable',
  // zsh changes options (errexit included) with its own builtins, which are not followed here.
  'setopt', 'unsetopt', 'emulate',
  // A changed folder changes which factory a relative `factory/lockin.mjs` checks.
  'cd', 'chdir', 'pushd', 'popd']);
// An exit status the shell reports as a failure: 1 to 255 (`exit 256` is 0).
const FAILURE = /^([1-9]|[1-9]\d|1\d\d|2[0-4]\d|25[0-5])$/;
// `set -o` names whose effect on running the hook is known; `+o` may also switch noexec off.
const SET_O = /^(errexit|nounset|xtrace|verbose|noglob|allexport|noclobber|pipefail)$/;
const SET_O_OFF = /^(errexit|nounset|xtrace|verbose|noglob|allexport|noclobber|pipefail|noexec)$/;

/**
 * A POSIX shell line read as a whitelist: plain words (letters, digits and `_./:=@,+%~^-`, `$NAME` and
 * `${NAME}`), '...' strings, "..." strings with only `$NAME`/`${NAME}` expansions, the operators `;` `&&`
 * `||` `|`, simple redirections (`>`, `>>`, `2>&1`, `<`), and a comment starting a word. Returns the
 * commands, each a list of words (quotes removed; `.ops` holds the operators between them), or null for anything else: command substitution,
 * backticks, here-documents, subshells, groups, globs, a line that ends on an operator or a backslash.
 * Every construct outside this list is unverified, so new shell syntax can't hide control flow.
 */
function plainCommands(line) {
  const out = [[]];
  const ops = [];
  const redirected = new Set(); // indexes of commands that carry a redirection
  let i = 0;
  let pendingOp = false;
  const name = /^\$(\{[A-Za-z_]\w*\}|[A-Za-z_]\w*|[0-9?#@*])/;
  while (i < line.length) {
    const c = line[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '#') break; // a comment: starts a word, runs to the end of the line
    const op = line.slice(i).match(/^(&&|\|\||;|\|)/);
    if (op) {
      if (!out[out.length - 1].length) return null; // an operator with no command before it
      out.push([]);
      ops.push(op[0]);
      pendingOp = true;
      i += op[0].length;
      continue;
    }
    const redir = line.slice(i).match(/^[0-9]?(>>|>&[0-9]|>|<(?![<&(]))/);
    if (redir) {
      // A redirection that fails to open skips its command, so the command it belongs to is recorded.
      redirected.add(out.length - 1);
      i += redir[0].length;
      if (/&[0-9]$/.test(redir[0])) continue; // 2>&1 needs no target
      while (/\s/.test(line[i] || '')) i++;
      if (i >= line.length || /[#;&|<>]/.test(line[i])) return null;
    }
    // One word: plain characters, quoted parts and simple expansions, side by side.
    let w = '';
    let any = false;
    while (i < line.length && !/[\s;&|<>]/.test(line[i])) {
      const d = line[i];
      if (/[A-Za-z0-9_./:=@,+%~^-]/.test(d)) { w += d; i++; } else if (d === '$') {
        const m = line.slice(i).match(name);
        if (!m) return null;
        w += m[0];
        i += m[0].length;
      } else if (d === "'") {
        const close = line.indexOf("'", i + 1);
        if (close === -1) return null;
        w += line.slice(i + 1, close);
        i = close + 1;
      } else if (d === '"') {
        let j = i + 1;
        for (; j < line.length && line[j] !== '"'; j++) {
          if (line[j] === '`' || line[j] === '\\') return null;
          if (line[j] === '$') {
            const m = line.slice(j).match(name);
            if (!m) return null;
            j += m[0].length - 1;
          }
        }
        if (j >= line.length) return null;
        w += line.slice(i + 1, j);
        i = j + 1;
      } else return null; // ( ) { } ` \ * ? [ ! and anything else
      any = true;
    }
    if (!any) return null;
    if (!redir) out[out.length - 1].push(w);
    pendingOp = false;
  }
  if (pendingOp) return null; // continues on the next line, conditionally
  // A command of redirections only (`|| >.check-failed`) still runs and succeeds: unverified, never dropped.
  if (out.some((cmd) => !cmd.length)) return null;
  out.ops = ops;
  out.redirected = redirected;
  return out;
}

/**
 * The hook's unconditional top-level `node factory/lockin.mjs check` line, as `{ staged }`, or null when
 * the hook is not verified to run it so that a failure blocks the commit. Before the check, every line must
 * be plain commands (plainCommands) that can't branch or end the hook: no control words, no `exit` but a
 * literal failure. `set` lines are followed for errexit. The check line itself is unindented and is
 * `exec node ... check`, `node ... check || exit N`, or a bare line when errexit is on or nothing follows.
 */
export function lockinCheckLine(text) {
  // A carriage return is part of the word the shell passes on (`--staged\r` is not `--staged`), and
  // shells disagree about it: a hook holding one is unverified.
  if (String(text).includes('\r')) return null;
  // A POSIX shell splits words on space and tab only: any other whitespace (a nonbreaking space, a form
  // feed) is part of a word there but a boundary to a JavaScript `\s`, so a hook holding one is unverified.
  if (/[^\S \t\n]/.test(String(text))) return null;
  const lines = String(text).split('\n');
  let setE = false;
  // The interpreter line counts too: `#!/bin/sh -n` only checks syntax and `-s` reads commands from stdin
  // instead of the file. Only options known to still run the script are read (`-e` turns errexit on):
  // e, u, x, v, f, a, C. Anything else is unverified.
  if (lines[0].startsWith('#!')) {
    const words = lines[0].slice(2).trim().split(/\s+/);
    let k = 0;
    if (/(^|\/)env$/.test(words[0])) k = 1;
    if (!/(^|\/)(sh|bash|dash|ksh|zsh)$/.test(words[k] || '')) return null;
    for (const opt of words.slice(k + 1)) {
      if (!/^-[euxvfaC]+$/.test(opt)) return null;
      if (opt.includes('e')) setE = true;
    }
  }
  const isCheck = (cmd) => {
    let k = cmd[0] === 'exec' ? 1 : 0;
    if (cmd[k] !== 'node' || !/^(\.\/)?factory\/lockin\.mjs$/.test(cmd[k + 1] || '') || cmd[k + 2] !== 'check') return false;
    return true;
  };
  for (let i = lines[0].startsWith('#!') ? 1 : 0; i < lines.length; i++) {
    const l = lines[i];
    const t = l.trim();
    if (!t || t.startsWith('#')) continue;
    const cmds = plainCommands(t);
    if (cmds === null || l !== t) return null; // unreadable, or indented (inside something)
    const at = cmds.findIndex(isCheck);
    if (at !== -1) {
      // Exactly the check, alone: `exec node ... check [--staged]`, or `node ... check [--staged] || exit N`.
      const cmd = cmds[0];
      const args = cmd.slice(cmd[0] === 'exec' ? 4 : 3);
      if (at !== 0 || args.some((a) => a !== '--staged')) return null;
      // A redirection anywhere on the check line may fail to open and skip the command it belongs to
      // (`exec ... check <missing.log`), so the hook carries on: unverified.
      if (cmds.redirected.size) return null;
      const staged = args.includes('--staged');
      if (cmd[0] === 'exec' && cmds.length === 1) return { staged };
      if (cmd[0] === 'exec') return null;
      if (cmds.length === 2 && cmds.ops[0] === '||' && cmds[1].length === 2 && cmds[1][0] === 'exit' && FAILURE.test(cmds[1][1])) return { staged };
      if (cmds.length !== 1) return null;
      const rest = lines.slice(i + 1).every((x) => !x.trim() || x.trim().startsWith('#'));
      return setE || rest ? { staged } : null;
    }
    for (const [n, cmd] of cmds.entries()) {
      let k = 0;
      while (k < cmd.length && /^[A-Za-z_]\w*=/.test(cmd[k])) k++; // VAR=value prefixes
      const head = cmd[k];
      if (head === undefined) continue;
      // `set` and `exit` count only if they take effect; a redirection that fails to open skips them.
      if ((head === 'set' || head === 'exit') && cmds.redirected.has(n)) return null;
      // Any of these words anywhere on the line hands control elsewhere (`env X=1 exec ./shared`): fail closed.
      if (cmd.some((w) => w === 'exec' || w === 'eval' || w === 'source' || w === '.')) return null;
      if (CONTROL.has(head)) return null;
      // A command name from a variable (`$skip`) could be anything, `exit 0` included.
      if (head.includes('$')) return null;
      if (head === 'exit') {
        if (cmd.length !== k + 2 || !FAILURE.test(cmd[k + 1])) return null; // exit 0, exit 256, exit $x, bare exit
        continue;
      }
      if (head === 'set') {
        // Follow errexit (`set -e`, `set +e`, `set -o errexit`, `set +o errexit`). Only options, alone on
        // the line: `set --` or any operand sets positional arguments, so the hook is unverified.
        if (cmds.length !== 1 || k !== 0) return null;
        // Only options whose effect on running the hook is known are accepted (like the interpreter line):
        // `set -t` or `-o onecmd` stop after one command, so any other option is unverified.
        const tok = cmd.slice(1);
        for (let j = 0; j < tok.length; j++) {
          const x = tok[j];
          const on = x[0] === '-';
          // n (noexec) only switched off; o at the end of a cluster names an option in the next word.
          if (!(on ? /^-[euxvfaC]*o?$/ : /^\+[euxvfaCn]*o?$/).test(x) || x.length < 2) return null;
          if (x.slice(1).includes('e')) setE = on;
          if (x.endsWith('o')) {
            const opt = tok[j + 1];
            if (!opt || !(on ? SET_O : SET_O_OFF).test(opt)) return null;
            if (opt === 'errexit') setE = on;
            j++;
          }
        }
      }
    }
  }
  return null;
}

/** git skips a hook file it cannot execute (POSIX); Windows has no such bit. */
function hookRunnable(file) {
  if (process.platform === 'win32') return true;
  try {
    // git asks whether this user may execute it, not whether its owner may (a shared 0744 hook is skipped).
    if (!fs.statSync(file).isFile()) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** True only when lockin's entry is present exactly as installed: same matcher, and the hook object equal key for key (no async, no timeout). */
function hasHook(settings, event, hook, matcher) {
  const list = (settings && settings.hooks && settings.hooks[event]) || [];
  const want = JSON.stringify(canonical(hook));
  return list.some((e) => (matcher === undefined || e.matcher === matcher)
    && (e.hooks || []).some((h) => h && typeof h === 'object' && JSON.stringify(canonical(h)) === want));
}

// Exec form (command + args, no shell): shell-form hooks are unreliable on Windows.
export const GUARD_HOOK = { type: 'command', command: 'node', args: ['${CLAUDE_PROJECT_DIR}/factory/lockin.mjs', 'guard'], onFailure: 'block' };
export const BRIEF_HOOK = { type: 'command', command: 'node', args: ['${CLAUDE_PROJECT_DIR}/factory/lockin.mjs', 'status', '--brief'] };
// Read tools are matched too, so the hidden-scenario folder can't simply be opened; the protected-path
// rules below still judge only tools that write.
export const GUARD_MATCHER = 'Bash|PowerShell|Edit|Write|MultiEdit|NotebookEdit|Read|Grep|Glob';

export async function hooks({ args, flags, io }) {
  if (args[0] !== 'install') throw new LockinError('usage: lockin hooks install [--git] [--claude]', 'E_USAGE');
  const root = requireRoot(io.cwd);
  const both = !flags.git && !flags.claude;
  let code = 0;
  if (flags.git || both) {
    const dir = gitHooksDir(root);
    const unreachable = dir && hooksPathProblem(root);
    const top = dir && otherGitTop(root);
    if (!dir) { io.err('git: not a git repository; skipped'); code = 1; }
    else if (unreachable) { io.err(`git: ${unreachable}; skipped`); code = 1; }
    else if (top) {
      io.err(`git: this factory is not at the top of its repository (${top}); git runs hooks there, where factory/lockin.mjs is another factory; skipped`);
      code = 1;
    } else {
      const file = path.join(dir, 'pre-commit');
      const existing = rawText(file);
      let entry = null;
      try { entry = fs.lstatSync(file); } catch { /* absent */ }
      // Ownership only: a checked-out copy of lockin's own hook with CRLF endings is still lockin's, and is
      // rewritten with LF below.
      const lf = existing === null ? null : existing.replace(/\r\n/g, '\n');
      const ours = existing === null || lf === PRE_COMMIT || OLD_PRE_COMMITS.includes(lf);
      if (existing === null && entry) {
        // A link whose target is missing (or anything else that is there but cannot be read as a file):
        // writing would create a file wherever the link points.
        io.err(`git: ${file} is a link to a missing file (or not a readable file); left as is. Restore its target, or remove it, and run hooks install again`);
        code = 1;
      } else if (!ours && existing.includes('\r')) {
        io.err(`git: ${file} exists and is not lockin's, and has carriage returns (CRLF line endings), which the shell passes on as part of each line, so it is unverified; left as is. Convert it to LF line endings, make sure it has this unconditional top-level line, and run hooks install again:\n  node factory/lockin.mjs check --staged || exit 1`);
        code = 1;
      } else if (!ours && /[^\S \t\n]/.test(existing)) {
        io.err(`git: ${file} exists and is not lockin's, and holds whitespace other than space and tab (a nonbreaking space, say), which the shell reads as part of a word, so it is unverified; left as is. Replace it with an ASCII space or tab, make sure it has this unconditional top-level line, and run hooks install again:\n  node factory/lockin.mjs check --staged || exit 1`);
        code = 1;
      } else if (!ours && runsLockinCheck(existing)) {
        // The owner's own hook already runs the check: never overwrite it.
        if (!hookRunnable(file)) {
          io.err(`git: ${file} is yours and runs lockin check, but it is not executable, so git skips it: chmod +x it`);
          code = 1;
        } else io.out(`git: ${file} is yours and already runs lockin check; left as is${lockinCheckLine(existing).staged ? '' : ' (add --staged so it also verifies the staged run evidence)'}`);
      } else if (!ours) {
        const mentions = /lockin\.mjs["']?\s+check/.test(existing);
        io.err(`git: ${file} exists and is not lockin's${mentions ? ' (it runs lockin check only conditionally, or after control flow, so it is unverified)' : ''}; left as is. Add this as an unconditional top-level line yourself:\n  node factory/lockin.mjs check --staged || exit 1`);
        code = 1;
      } else {
        writeText(file, PRE_COMMIT);
        fs.chmodSync(file, 0o755);
        io.out(`git: pre-commit installed (${path.relative(root, file).replace(/\\/g, '/')})`);
      }
    }
  }
  if (flags.claude || both) {
    const file = path.join(root, '.claude', 'settings.json');
    const settings = readJson(file) || {};
    settings.hooks = settings.hooks || {};
    const ensure = (event, entry) => {
      settings.hooks[event] = settings.hooks[event] || [];
      if (hasHook(settings, event, entry.hooks[0], entry.matcher)) return;
      // Repair: drop any edited copy of lockin's hook (narrowed matcher, missing onFailure), keep everything else.
      settings.hooks[event] = settings.hooks[event]
        .map((e) => ({ ...e, hooks: (e.hooks || []).filter((h) => !isLockinHook(h, entry.hooks[0])) }))
        .filter((e) => e.hooks.length);
      settings.hooks[event].push(entry);
    };
    ensure('PreToolUse', { matcher: GUARD_MATCHER, hooks: [GUARD_HOOK] });
    ensure('SessionStart', { hooks: [BRIEF_HOOK] });
    writeJson(file, settings);
    io.out('claude: guard (PreToolUse) and run brief (SessionStart) hooks merged into .claude/settings.json');
  }
  return code;
}

// ---------- guard (Claude Code PreToolUse hook) ----------

const WRITERS = '(>|\\btee\\b|\\bsed\\s+-i|\\brm\\b|\\bmv\\b|\\bcp\\b|\\btruncate\\b|set-content|add-content|out-file|remove-item|move-item|copy-item|new-item|clear-content|\\bdel\\b|\\bren\\b)';
const SHELL_RULES = [
  [/--no-verify\b/i, 'never bypass git hooks (--no-verify); fix what the hook reports'],
  [/\bgit\b(?:\s+-c\s+\S+)*\s+commit\b[^\n;&|]*\s-[a-z]*n[a-z]*(\s|$)/i, 'never bypass git hooks (commit -n); fix what the hook reports'],
  [/core\.hookspath/i, 'never redirect git hooks (core.hooksPath)'],
  [/lockin(\.mjs)?["']?\s+approve\b/i, 'approval belongs to a human in their own terminal, not an agent'],
  [/LOCKIN_APPROVE_NONINTERACTIVE/i, 'agents may not use the non-interactive approval escape'],
  [/\bgit\s+push\b[^\n;&|]*\s(--force(?!-with-lease)|-f)(\s|$)/i, 'no force pushes; use --force-with-lease on your own branch if you must'],
];

// One list of protected paths, used for file tools AND for shell commands that write.
// Patterns run against lowercased, forward-slash text. `$E` marks "end of the path".
const PROTECTED = [
  ['factory/runs/[^/\\s"\']+/(ledger\\.ndjson|run\\.json)$E', 'run ledgers are evidence; change them only through lockin commands'],
  ['factory/(runs/current|lessons\\.ndjson)$E', 'managed by lockin; use lockin new / --run / learn'],
  ['factory/tool/', 'factory/tool is the enforcer; upgrade it with lockin init --upgrade'],
  ['factory/lockin\\.mjs$E', 'factory/lockin.mjs is the launcher every hook runs; it is human-owned'],
  ['factory/config\\.json$E', 'factory/config.json (models, independence, budgets) is human-owned'],
  ['\\.claude/settings(\\.local)?\\.json$E', 'agents may not edit their own hook settings'],
  ['\\.git/hooks/', 'agents may not edit git hooks'],
];
const PATH_RULES = PROTECTED.map(([p, why]) => [new RegExp(p.replace('$E', '$')), why]);
const SHELL_WRITE_RULES = PROTECTED.map(([p, why]) => [new RegExp(`${WRITERS}[^\\n]*${p.replace('$E', '(?=$|[\\s"\'`;|&)>])')}`, 'm'), why]);

const escapeRe = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * `hooksDir`: git's active hooks folder, relative to the repo root (".githooks") or absolute when
 * core.hooksPath points outside the repo. It is protected like .git/hooks.
 */
/**
 * The words of a shell command as that shell would split them, good enough to find paths. Quotes ('...',
 * "...") keep spaces inside a word; whitespace and ; & | ( ) < > end one; a `#` that starts a word begins a
 * comment to the end of the line. The escape character is the shell's own: `\` in Bash (`QA\ Vault`), the
 * backtick in PowerShell (`QA` Vault`, where `\` is a path separator); PowerShell's `<# ... #>` block
 * comments are skipped. `--opt=value` also yields `value`.
 */
function shellWords(cmd, powershell = false, depth = 0) {
  const esc = powershell ? '`' : '\\';
  const words = [];
  let w = '';
  let q = null;
  let has = false;
  // PowerShell: an unquoted comma makes an array for a cmdlet (`'a','b'` is two paths), but a native
  // program gets the whole text as one argument (`node x.mjs a,b/c`). Both readings are kept.
  let group = null;
  // Which command each word belongs to (`;`, `&`, `|` and a newline start the next one), so a nested
  // shell's script never takes the outer commands after it.
  const cmdOf = [];
  let cmdNo = 0;
  const redirTargets = new Set(); // indexes of words that are a redirection's target
  let redirNext = false;
  const push = (x) => {
    if (redirNext) { redirTargets.add(words.length); redirNext = false; }
    words.push(x);
    cmdOf.push(cmdNo);
  };
  const end = (comma = false) => {
    if (comma) group = `${group ?? ''}${w},`;
    else if (group !== null) { push(group + w); group = null; }
    if (has) push(w);
    w = '';
    has = false;
  };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (q === "'") {
      if (c === "'" && powershell && cmd[i + 1] === "'") { w += "'"; i++; } // '' inside '...' is a quote
      else if (c === "'") q = null;
      else w += c;
    } else if (q === '"') {
      if (c === esc && i + 1 < cmd.length) {
        const n = cmd[++i];
        if (n !== '\n') w += powershell || '"\\$`'.includes(n) ? n : c + n;
      } else if (c === '"') q = null;
      else w += c;
    } else if (c === esc && i + 1 < cmd.length) {
      const n = cmd[++i];
      if (n !== '\n') { w += n; has = true; } // an escaped space joins the word; escaped newline continues
    } else if (c === '"' || c === "'") { q = c; has = true; }
    else if (powershell && c === '<' && cmd[i + 1] === '#') {
      end();
      const close = cmd.indexOf('#>', i + 2);
      i = close === -1 ? cmd.length : close + 1;
    } else if (c === '#' && !has) {
      // A comment runs to the end of the line; the newline itself still ends the command.
      const nl = cmd.indexOf('\n', i);
      i = nl === -1 ? cmd.length : nl - 1;
    } else if (powershell && c === ',') end(true);
    else if (c === '>' || c === '<') {
      // A redirection's target belongs to the command that redirects (`pwsh -Command x > out.txt`: the
      // outer shell opens out.txt), so it is marked and never taken into a nested script. `>&1` is no
      // command separator. A stream number written against it (`2>`, PowerShell's all-streams `*>`) is part
      // of the operator, not a word.
      if (has && (/^\d+$/.test(w) || (powershell && w === '*')) && !/['"\s]/.test(cmd[i - 1] ?? ' ')) { w = ''; has = false; }
      end();
      if (cmd[i + 1] === '&') i++;
      if (cmd[i + 1] === c) i++;
      redirNext = true;
    } else if (/[\s;&|()]/.test(c) || (!powershell && c === '`')) {
      end();
      if (/[;&|\n]/.test(c)) cmdNo++;
    } else { w += c; has = true; }
  }
  end();
  // A command string handed to another shell (`sh -c 'ls a b'`, `pwsh -Command '...'`) is split by that
  // shell's rules too.
  // The interpreter's options are walked to find the script: `bash -e -c`, `bash -ce`, `bash -o pipefail
  // -c`, `pwsh -NoProfile -Command`. Once a word is read as a script, its parsed words replace it (its
  // comments are not paths).
  const nested = [];
  const scripts = new Set();
  if (depth < 4) {
    for (let k = 0; k < words.length; k++) {
      // The next word of this command that is not an outer redirection's target: an option's value.
      const after = (n) => { let m = n + 1; while (m < words.length && cmdOf[m] === cmdOf[k] && redirTargets.has(m)) m++; return m; };
      const name = path.basename(words[k].replace(/\\/g, '/')).toLowerCase().replace(/\.exe$/, '');
      if (/^(sh|bash|dash|ksh|zsh)$/.test(name)) {
        let j = k + 1;
        let script = false;
        // An outer redirection's target (`sh -c <in.txt 'cat'`) is neither an option nor the script.
        for (; j < words.length && cmdOf[j] === cmdOf[k] && (redirTargets.has(j) || /^[-+][A-Za-z-]/.test(words[j])); j++) {
          if (redirTargets.has(j)) continue;
          const opt = words[j];
          if (opt === '--') { j = after(j); break; }
          if (/^--(rcfile|init-file)$/.test(opt)) { j = after(j); continue; } // these take a file name
          if (/^--/.test(opt)) continue; // other long options (--norc, --login) take no operand
          if (opt.slice(1).includes('c')) script = true;
          if (/^[-+][A-Za-z]*o$/.test(opt) || /^[-+][A-Za-z]*O$/.test(opt)) j = after(j); // -o name, -O shopt
        }
        if (script && j < words.length && cmdOf[j] === cmdOf[k]) { scripts.add(j); nested.push(...shellWords(words[j], false, depth + 1)); }
      } else if (/^(pwsh|powershell)$/.test(name)) {
        const valued = /^-(executionpolicy|ex|ep|workingdirectory|wd|configurationname|config|settingsfile|inputformat|in|outputformat|of|o|version|v|windowstyle|w|psconsolefile|custompipename)$/i;
        let j = k + 1;
        let wd = null;
        for (; j < words.length && cmdOf[j] === cmdOf[k] && (redirTargets.has(j) || words[j].startsWith('-')); j++) {
          if (redirTargets.has(j)) continue;
          if (/^-(c|command)$/i.test(words[j])) {
            // The rest of this command (not the outer commands after it) is the script.
            const rest = [];
            for (let n = j + 1; n < words.length && cmdOf[n] === cmdOf[k]; n++) {
              if (redirTargets.has(n)) continue; // the outer shell's redirection stays an outer word
              rest.push(words[n]);
              scripts.add(n);
            }
            // Its paths are read from -WorkingDirectory, when one is given: relative ones under it, and on
            // Windows a path with a root but no drive (`\tests`) on that folder's drive.
            const inner = shellWords(rest.join(' '), true, depth + 1);
            const win = process.platform === 'win32';
            const rebase = (x) => {
              if (remotePath(x) || /^~/.test(x)) return [x];
              if (win && path.isAbsolute(x) && !/^[a-z]:/i.test(plainSpelling(x))) return [/^[a-z]:/i.test(wd) ? path.resolve(wd, x) : x];
              if (path.isAbsolute(x)) return [x];
              // A native program resolves `..` after the links before it (the text keeps its components);
              // a PowerShell cmdlet resolves it against its logical location (as text). Both are checked.
              return win ? [path.join(wd, x)] : [`${wd.replace(/\/+$/, '')}/${x}`, path.join(wd, x)];
            };
            nested.push(...(wd === null ? inner : inner.flatMap(rebase)));
            break;
          }
          if (/^-(workingdirectory|wd)$/i.test(words[j])) wd = words[after(j)] ?? null;
          if (valued.test(words[j])) j = after(j);
        }
      }
    }
  }
  return words.filter((_, n) => !scripts.has(n)).concat(nested).flatMap((x) => {
    // PowerShell takes a parameter's value after a colon (`-LiteralPath:'\\server\share\x'`): the value
    // is the path, the word as a whole is not one.
    const param = powershell && x.match(/^-[A-Za-z][\w-]*:(.+)$/s);
    if (param) return [param[1]];
    return x.includes('=') ? [x, x.slice(x.indexOf('=') + 1)] : [x];
  });
}

/**
 * Where a path really leads: the canonical path of its longest existing head (the file system resolves
 * links and `..` in it, in its own order), with the rest appended. Null when nothing of it exists.
 */
function canonicalPath(p) {
  const tail = [];
  let head = p;
  for (let n = 0; n < 128; n++) {
    try {
      return path.join(fs.realpathSync.native(head), ...tail.reverse());
    } catch { /* not there: try its parent */ }
    const dir = path.dirname(head);
    if (dir === head) return null;
    tail.push(path.basename(head));
    head = dir;
  }
  return null;
}

/**
 * Whether a tool call names the holdout folder (`holdout`: its spellings). A path is matched as the folder
 * itself or something under it, never a sibling sharing its prefix (`vault` is not `vault-docs`, nor
 * `vault notes`). A relative path or one starting with `~` is read the way the tool would read it, against
 * `cwd` and `home`. Paths are compared as written and canonically (where the file system takes them), never
 * by collapsing `..` as text, which on POSIX can name another folder. In a shell command every word is such
 * a path (quotes respected); an absolute spelling is also found in the command text. Grep's search text is
 * not a path; a Glob pattern is resolved against its own base folder.
 */
function holdoutNamed(tool, input, shell, holdout, cwd, home) {
  const win = process.platform === 'win32';
  // Repeated separators name the same folder (`///home/u` is `/home/u`); a Windows UNC path keeps its
  // leading pair.
  const norm = (s) => {
    const t = plainSpelling(s).replace(/\\/g, '/');
    const lead = remotePath(s) ? '/' : '';
    return lead + t.replace(/\/+/g, '/').replace(/\/$/, '').toLowerCase();
  };
  // Where a path really leads, except on another machine: resolving that would contact the server, so it
  // is compared as written only.
  const canon = (x) => (remotePath(x) ? null : canonicalPath(plainSpelling(x)));
  const hs = [...new Set(holdout.flatMap((h) => [h, canon(h)]).filter(Boolean).map(norm))].filter(Boolean);
  if (!hs.length) return false;
  const under = (p) => hs.some((h) => p === h || p.startsWith(`${h}/`));
  // A path against a base folder, as the tool would take it. Windows applies `..` to the text and resolves a
  // drive-relative path (C:src) against that drive's folder: path.resolve does both. POSIX keeps the text,
  // and the file system's own resolution is compared below.
  const against = (x, base) => (win ? path.resolve(base, x) : `${base}${path.sep}${x}`);
  const expand = (x) => (home && (x === '~' || x.startsWith('~/') || x.startsWith('~\\')) ? `${home}${x.slice(1)}` : x);
  // The path a word names, made absolute against `base` the way the tool would (null: relative, no base).
  const absolute = (w, base) => {
    const x = expand(w);
    if (remotePath(x)) return x;
    // A Windows path with a root but no drive (`\x`, `///x`) is on the tool's drive, not the hook's.
    if (win && path.isAbsolute(x) && !/^[a-z]:/i.test(plainSpelling(x))) return base ? path.resolve(base, x) : x;
    if (path.isAbsolute(x)) return x;
    return base ? against(x, base) : null;
  };
  const named = (w, base = cwd) => {
    const x = absolute(w, base);
    if (x === null) return under(norm(w));
    if (under(norm(x))) return true;
    const c = canon(x);
    return c !== null && under(norm(c));
  };
  if ([input.file_path, input.notebook_path, input.path].some((p) => typeof p === 'string' && named(p))) return true;
  if (tool === 'Glob' && typeof input.pattern === 'string') {
    // The pattern is relative to the Glob's own folder, which is itself relative to the tool's folder.
    const p = input.path;
    const base = typeof p !== 'string' ? cwd : absolute(p, cwd) ?? p;
    if (named(input.pattern, base)) return true;
  }
  if (shell && typeof input.command === 'string') {
    // Comments are not code: the absolute-spelling search runs over the shell's own words, one argument at a
    // time (two arguments never make one path). Each word is normalized on its own, so a UNC value
    // (`-LiteralPath:\\server\share`, split off above) keeps its leading pair.
    const words = shellWords(input.command, tool === 'PowerShell');
    // A word is one complete argument, quotes already removed: the spelling must end at a component
    // boundary (`/`, the end, or a wildcard). A space or comma inside it is part of the name (`factory
    // notes` and `QA Vault,old` are not the holdout); array elements are words of their own.
    const res = hs.map((h) => new RegExp(`${escapeRe(h)}(?=$|[/*?])`));
    const spelled = (w) => res.some((re) => re.test(norm(w)));
    if (words.some((w) => spelled(w) || named(w))) return true;
  }
  return false;
}

export function guardDecision(payload, { hooksDir = null, holdout = null, cwd = null, home = null } = {}) {
  const input = payload && payload.tool_input ? payload.tool_input : {};
  // Hidden scenarios are for the prover and the human. Any tool call that names their folder, or the
  // variable that points at it, is refused (a speed bump for an in-session agent, not a sandbox).
  // Only what a tool would run or open is judged (a shell command, a path, a glob), never text being
  // written, so documentation that mentions the variable stays editable.
  const reach = [input.command, input.file_path, input.notebook_path, input.path, input.pattern && input.path ? null : input.pattern]
    .filter((x) => typeof x === 'string').map((x) => x.replace(/\\/g, '/').toLowerCase());
  const shell = payload && /^(Bash|PowerShell)$/.test(payload.tool_name);
  if (shell && reach.some((x) => x.includes('lockin_holdout'))) return { block: true, why: 'hidden scenarios (LOCKIN_HOLDOUT) are not for agents' };
  // `holdout`: the folder's spellings (as configured, canonical); a tool call naming any of them is refused.
  if (holdoutNamed(payload && payload.tool_name, input, shell, [].concat(holdout || []), cwd, home)) return { block: true, why: 'hidden scenarios are not for agents' };
  let pathRules = PATH_RULES;
  let writeRules = SHELL_WRITE_RULES;
  if (hooksDir && hooksDir.toLowerCase() !== '.git/hooks') {
    const p = `${escapeRe(hooksDir.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase())}/`;
    const why = 'agents may not edit git hooks';
    pathRules = [...PATH_RULES, [new RegExp(`(^|/)${p}`), why]];
    writeRules = [...SHELL_WRITE_RULES, [new RegExp(`${WRITERS}[^\\n]*${p}`, 'm'), why]];
  }
  if (payload && /^(Bash|PowerShell)$/.test(payload.tool_name) && typeof input.command === 'string') {
    for (const [re, why] of SHELL_RULES) if (re.test(input.command)) return { block: true, why };
    const norm = input.command.replace(/\\/g, '/').toLowerCase();
    for (const [re, why] of writeRules) if (re.test(norm)) return { block: true, why };
  }
  const p = input.file_path || input.notebook_path || input.path;
  if (typeof p === 'string' && payload && /^(Edit|Write|MultiEdit|NotebookEdit)$/.test(payload.tool_name)) {
    // Case-insensitive: Windows and macOS file systems usually are.
    const norm = p.replace(/\\/g, '/').toLowerCase();
    for (const [re, why] of pathRules) if (re.test(norm)) return { block: true, why };
  }
  return { block: false };
}

/** git's active hooks folder: repo-relative when inside the repo, else absolute; null without git. */
function hooksDirFor(start) {
  const root = findRoot(start);
  const dir = root && gitHooksDir(root);
  if (!dir) return null;
  const rel = path.relative(root, dir).replace(/\\/g, '/');
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : dir.replace(/\\/g, '/');
}

export async function guard({ io }) {
  const raw = await io.readStdin();
  let payload;
  try {
    payload = JSON.parse(raw || '{}');
  } catch {
    return 0; // not a hook payload; nothing to judge
  }
  const cwd = typeof payload.cwd === 'string' ? payload.cwd : io.cwd;
  const d = guardDecision(payload, { hooksDir: hooksDirFor(cwd), holdout: holdoutSpellings(io.env, io.cwd), cwd, home: os.homedir() });
  if (d.block) {
    io.err(`lockin guard: blocked. ${d.why}.`);
    return 2;
  }
  return 0;
}

export { readJson };
