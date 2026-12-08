// Core helpers: filesystem, hashing, markdown, and repo discovery. Zero dependencies.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const FACTORY_DIR = 'factory';

export function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

export function exists(p) {
  return fs.existsSync(p);
}

/** Read a text file with CRLF normalized to LF. Returns null when missing. */
export function readText(p) {
  if (!fs.existsSync(p)) return null;
  return fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
}

export function readJson(p) {
  const text = readText(p);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new LockinError(`invalid JSON in ${p}: ${err.message}`, 'E_JSON');
  }
}

export function writeText(p, text) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
}

export function writeJson(p, value) {
  writeText(p, JSON.stringify(value, null, 2) + '\n');
}

export class LockinError extends Error {
  constructor(message, code = 'E_LOCKIN', fix = null) {
    super(message);
    this.code = code;
    this.fix = fix;
  }
}

/** Walk up from `start` to the directory that holds factory/config.json. */
export function findRoot(start = process.cwd()) {
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(dir, FACTORY_DIR, 'config.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function requireRoot(start) {
  const root = findRoot(start);
  if (!root) {
    throw new LockinError('no factory found (looked for factory/config.json)', 'E_NO_FACTORY', 'run `lockin init` in your repo root');
  }
  return root;
}

/** Resolve `rel` under `root` and refuse anything that escapes it. */
export function insideRoot(root, rel) {
  const abs = path.resolve(root, rel);
  const escapes = (base, p) => {
    const back = path.relative(base, p);
    return back.startsWith('..') || path.isAbsolute(back);
  };
  if (escapes(root, abs)) throw new LockinError(`path escapes the repo root: ${rel}`, 'E_PATH');
  // Symlinks must not lead outside the repo either (their content could end up in a model prompt).
  // Check the nearest existing ancestor, so a not-yet-created file under a linked folder is caught too.
  let probe = abs;
  while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
  // The kernel's own resolution (realpath.native): a link target with `..` after another link is resolved
  // in file-system order, as the later open() will, never as text. A name that is not UTF-8 cannot be
  // compared as text, so it is refused.
  const real = (p) => {
    const b = fs.realpathSync.native(p, { encoding: 'buffer' });
    const s = b.toString();
    if (!Buffer.from(s).equals(b)) throw new LockinError(`path resolves through a name that is not valid UTF-8: ${rel}`, 'E_PATH');
    return s;
  };
  if (escapes(real(root), real(probe))) {
    throw new LockinError(`path resolves outside the repo root through a symlink: ${rel}`, 'E_PATH');
  }
  return abs;
}

/** Deterministic JSON: object keys sorted at every level. */
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .filter((k) => value[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function estimateTokens(text) {
  return Math.ceil(text.length / 4);
}

// ---------- markdown ----------

/** Parse a small YAML subset: `key: value`, `key: [a, b]`, and `key:` followed by `  - item` lines. */
export function parseFrontMatter(text) {
  const src = text.replace(/\r\n/g, '\n');
  if (!src.startsWith('---\n')) return { data: {}, body: src };
  const end = src.indexOf('\n---', 4);
  if (end === -1) return { data: {}, body: src };
  const block = src.slice(4, end);
  const body = src.slice(src.indexOf('\n', end + 1) + 1);
  const data = {};
  let listKey = null;
  for (const raw of block.split('\n')) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const item = raw.match(/^\s+-\s+(.*)$/);
    if (item && listKey) {
      data[listKey].push(scalar(item[1]));
      continue;
    }
    const kv = raw.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!kv) throw new LockinError(`front matter line not understood: "${raw}"`, 'E_FRONTMATTER');
    const [, key, value] = kv;
    if (value === '') {
      data[key] = [];
      listKey = key;
    } else if (value.startsWith('[') && value.endsWith(']')) {
      data[key] = value.slice(1, -1).split(',').map((s) => s.trim()).filter(Boolean).map(scalar);
      listKey = null;
    } else {
      data[key] = scalar(value);
      listKey = null;
    }
  }
  return { data, body };
}

function scalar(v) {
  const s = v.trim().replace(/^["']|["']$/g, '');
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (/^-?\d+$/.test(s)) return Number(s);
  return s;
}

/** Text under `## <name>` (case-insensitive) up to the next heading of level <= 2. null if absent. */
export function section(markdown, name) {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const want = name.trim().toLowerCase();
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const h = lines[i].match(/^(#{1,2})\s+(.*?)\s*#*\s*$/);
    if (!h) continue;
    if (start >= 0) return lines.slice(start, i).join('\n').trim();
    if (h[1] === '##' && h[2].toLowerCase() === want) start = i + 1;
  }
  return start >= 0 ? lines.slice(start).join('\n').trim() : null;
}

/** Bullet or numbered list items in a block of markdown. */
export function listItems(text) {
  if (!text) return [];
  return text
    .split('\n')
    .map((l) => l.match(/^\s*(?:[-*+]|\d+[.)])\s+(.*)$/))
    .filter(Boolean)
    .map((m) => m[1].trim())
    .filter(Boolean);
}

export const PLACEHOLDER = /\b(TBD|TODO|FIXME|XXX)\b|\bOPEN:/;

export function placeholders(text) {
  return text
    .split('\n')
    .map((line, i) => ({ line: i + 1, text: line }))
    .filter((l) => PLACEHOLDER.test(l.text));
}
