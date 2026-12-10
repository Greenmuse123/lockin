// Deterministic stage gates. A gate checks FORM and EVIDENCE, never truth; humans approve at 01 and 05.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { AUTOLINK, CONTAINER, FENCE_OPEN, layoutProblems, hasOpenLink, hasOpenTag, hasProse, inlineScan, tagParts, trimBlanks, headings, showsText, visibleScan, visibleText, insideRoot, listItems, listLines, nameLines, namesSection, placeholders, readJson, readMarkdown, readText, section, sha256, splitLines, underlineLines } from './core.mjs';
import { buildEvidence, builderDispatches, bundleHash, lastBuilderDispatch, latestProof, normalizeModel, passedProof, proofReaders, readManifest, recordedHashMatches } from './factory.mjs';
import { runArgv } from './exec.mjs';
import { commitDrift, treeFingerprint } from './fingerprint.mjs';
import { checkFiles, loadCheck, runAllChecks, selfTest } from './checks.mjs';
import { HOLDOUT_FORMAT, committedHoldout, holdoutMessage, loadHoldout, withoutLockinVars } from './holdout.mjs';

// ---------- shared helpers ----------

function noPlaceholders(text, file, fail) {
  for (const p of placeholders(text)) fail(`${file}:${p.line} has a placeholder: "${p.text.trim()}"`);
}

function artifactPath(run, stageId, name) {
  const p = path.join(run.dir, stageId, name);
  // A stage artifact linked outside the repo is refused (its bytes could reach a builder prompt).
  return run.root ? insideRoot(run.root, path.relative(run.root, p)) : p;
}

export function artifactHash(run, stage) {
  return stage.artifacts.length ? bundleHash(run.dir, stage) : null;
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
    // Each criterion is a sentence someone can check: the quick lane has no spec, so this is its only one.
    else s.acceptance.forEach((a, j) => {
      if (typeof a !== 'string' || !a.trim()) problems.push(`${at} (${s.id}).acceptance[${j}] must be a nonblank sentence`);
    });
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
  const pass = run.evidence('03-slice').filter((e) => e.type === 'gate_pass' && e.stage === '03-slice').pop();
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

/**
 * Whether a verify record is RED evidence: it failed, and every command in it started. Records written
 * since lockin knew launch failures say so (`started: true`); an older failing record with an exit 127 may
 * be a command the OS never started, so it is not evidence that a test ran.
 */
export function isRed(e) {
  return e.type === 'verify' && !e.ok && (e.started === true || !(e.results || []).some((r) => r.code === 127));
}

export async function runSliceVerify(root, cfg, slice) {
  const results = [];
  // Verify commands run as top-level processes, even when lockin itself runs under a test runner, and
  // never see lockin's own settings (LOCKIN_HOLDOUT names the hidden scenarios).
  const env = withoutLockinVars(process.env);
  delete env.NODE_TEST_CONTEXT;
  for (const argv of slice.verify) {
    const r = await runArgv(argv, { cwd: root, timeoutSec: cfg.verifyTimeoutSec, env });
    results.push({ argv, code: r.code, timedOut: r.timedOut, spawnFailed: Boolean(r.spawnFailed), stdout: r.stdout, stderr: r.stderr });
    if (r.code !== 0) break;
  }
  // A command the OS never started tested nothing: the slice neither passed nor failed.
  const launchFailed = results.some((r) => r.spawnFailed);
  return { ok: !launchFailed && results.every((r) => r.code === 0) && results.length === slice.verify.length, launchFailed, results };
}

// ---------- ship evidence ----------

function git(root, args) {
  // Replacement refs never redirect which commit ship.md names (GIT_NO_REPLACE_OBJECTS).
  return execFileSync('git', args, { cwd: root, env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' }, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
}

/** The first hex token in ship.md that names a real commit in this repo. */
export function shippedCommit(root, md) {
  // 40 hex for SHA-1 repositories, 64 for SHA-256 ones; git decides whether it names a commit.
  for (const m of md.matchAll(/\b[0-9a-f]{7,64}\b/g)) {
    try {
      return git(root, ['rev-parse', '--verify', '--quiet', `${m[0]}^{commit}`]);
    } catch {
      /* not a commit here */
    }
  }
  return null;
}

// ---------- per-stage validators ----------

/** A line with its code spans (a backtick run closed by a run of the same length) replaced by a space. */
export function stripCodeSpans(s) {
  let out = '';
  let i = 0;
  while (i < s.length) {
    if (s[i] === '\\' && i + 1 < s.length) { out += s.slice(i, i + 2); i += 2; continue; } // an escape, never an opener
    if (s[i] !== '`') { out += s[i++]; continue; }
    let j = i;
    while (s[j] === '`') j++;
    let close = -1;
    for (let k = j; k < s.length; ) {
      if (s[k] !== '`') { k++; continue; }
      let m = k;
      while (s[m] === '`') m++;
      if (m - k === j - i) { close = m; break; }
      k = m;
    }
    if (close < 0) { out += s.slice(i, j); i = j; } else { out += ' '; i = close; }
  }
  return out;
}

/** Inline HTML that shows a reader nothing, or not what is written: refused in governed documents. */
const HIDDEN_ELEMENTS = new Set(['template', 'script', 'style', 'noscript', 'title', 'head', 'meta', 'link', 'base', 'iframe', 'object', 'embed', 'datalist', 'dialog', 'audio', 'video', 'canvas', 'noembed', 'noframes', 'frameset', 'frame', 'param', 'source', 'track', 'svg', 'math', 'rp', 'details', 'progress', 'meter', 'select', 'option', 'optgroup', 'textarea', 'xmp', 'plaintext', 'listing', 'input', 'img', 'picture']);
const hiddenTag = (t) => { const { name, attrs } = tagParts(t); return HIDDEN_ELEMENTS.has(name) || ['hidden', 'style', 'popover'].some((a) => attrs.includes(a)); };

/**
 * The positions of plain "*" and "_" marks that render as emphasis, paired the CommonMark way: delimiter
 * runs are left or right flanking by their neighbors, openers match the nearest closer of the same mark
 * (rule of three included), and marks inside a link label pair only with each other. Every other mark
 * stays visible. Code, autolinks, escapes and link brackets count as punctuation, as their source marks do.
 */
function emphasisMarks(out, kinds) {
  const hidden = new Set();
  const cls = (j) => {
    if (j < 0 || j >= out.length) return 'ws';
    if (kinds[j] !== 'p') return 'punct';
    const u = out.charCodeAt(j);
    const c = u >= 0xdc00 && u <= 0xdfff && j > 0 ? out.slice(j - 1, j + 1) : u >= 0xd800 && u <= 0xdbff ? out.slice(j, j + 2) : out[j];
    if (/[\p{Zs}\t\n\f\r]/u.test(c)) return 'ws'; // CommonMark whitespace: not U+2028, not JavaScript's \s
    return /[\p{P}\p{S}]/u.test(c) ? 'punct' : 'other';
  };
  // Runs form a linked list; a failed search records its floor per (mark, closer can open, length mod 3),
  // the CommonMark openers_bottom, so no later closer of that class searches the same runs again.
  const process = (list) => {
    list.forEach((r, i) => { r.prev = i - 1; r.next = i + 1; });
    const unlink = (i) => { const r = list[i]; if (r.prev >= 0) list[r.prev].next = r.next; if (r.next < list.length) list[r.next].prev = r.prev; };
    const floors = new Map();
    for (let ci = 0; ci < list.length; ) {
      const c = list[ci];
      if (!c.close) { ci = c.next; continue; }
      const key = c.ch + (c.open ? 1 : 0) + (c.orig % 3);
      const floor = floors.has(key) ? floors.get(key) : -1;
      let oi = c.prev;
      for (; oi > floor; oi = list[oi].prev) {
        const o = list[oi];
        if (!o.open || o.ch !== c.ch) continue;
        if ((o.close || c.open) && (o.orig + c.orig) % 3 === 0 && !(o.orig % 3 === 0 && c.orig % 3 === 0)) continue;
        break;
      }
      if (oi <= floor) { floors.set(key, c.prev); const nx = c.next; if (!c.open) unlink(ci); ci = nx; continue; }
      const o = list[oi];
      const use = o.len >= 2 && c.len >= 2 ? 2 : 1;
      for (let k = 0; k < use; k++) { hidden.add(o.start + o.len - 1 - k); hidden.add(c.start + k); }
      o.len -= use; c.start += use; c.len -= use;
      o.next = ci; c.prev = oi; // the runs between them can no longer pair
      if (o.len === 0) unlink(oi);
      if (c.len === 0) { const nx = c.next; unlink(ci); ci = nx; }
    }
  };
  const runs = [];
  const labels = [];
  for (let i = 0; i < out.length; ) {
    if (kinds[i] === 'l' && out[i] === '[') { labels.push(runs.length); i++; continue; }
    if (kinds[i] === 'l' && out[i] === ']') { if (labels.length) { const m = labels.pop(); process(runs.slice(m)); runs.length = m; } i++; continue; }
    if (kinds[i] !== 'p' || (out[i] !== '*' && out[i] !== '_')) { i++; continue; }
    let j = i;
    while (j < out.length && kinds[j] === 'p' && out[j] === out[i]) j++;
    const before = cls(i - 1);
    const after = cls(j);
    const lf = after !== 'ws' && (after !== 'punct' || before !== 'other');
    const rf = before !== 'ws' && (before !== 'punct' || after !== 'other');
    const star = out[i] === '*';
    runs.push({ ch: out[i], start: i, len: j - i, orig: j - i,
      open: star ? lf : lf && (!rf || before === 'punct'), close: star ? rf : rf && (!lf || after === 'punct') });
    i = j;
  }
  process(runs);
  return hidden;
}

/** The addresses of the autolinks inlineScan recognizes (never an autolink-shaped code span). */
function autolinkAddresses(item) {
  return visibleScan(item).autolinks;
}

/**
 * The reason after a retro item's last eligible "prose:" marker, or null. The marker is plain text (never
 * code-span content or an autolink address), starts the visible text or follows a visible space or tab,
 * and its reason is the visible text after that same marker, holding a letter or digit and no other marker.
 * Link brackets and the emphasis marks that pair (emphasisMarks) show nothing, on either side of the marker.
 */
export function proseReason(item) {
  const { out, kinds } = visibleScan(item);
  const hidden = emphasisMarks(out, kinds);
  const shown = (j) => kinds[j] !== 'l' && !hidden.has(j);
  const re = /prose:/gi;
  let at = -1;
  for (let m = re.exec(out); m; m = re.exec(out)) {
    const k = m.index;
    let b = k - 1;
    while (b >= 0 && !shown(b)) b--;
    if (kinds.slice(k, k + 6) === 'pppppp' && (b < 0 || out[b] === ' ' || out[b] === '\t')) at = k;
  }
  if (at < 0) return null;
  // The rendered reason: out and kinds share UTF-16 offsets; an escape shows its punctuation once. A reason
  // that renders another marker ("**prose:**", "[](/u)prose:") is ambiguous and refused, and so is one that
  // reads as a marker once plain "~" marks (unpaired here, possibly strikethrough) are dropped.
  let reason = '';
  let bare = '';
  for (let j = at + 6; j < out.length; j++) {
    if (!shown(j)) continue;
    if (kinds[j] === 'e') { reason += out[j + 1]; bare += out[j + 1]; j++; continue; }
    reason += out[j];
    if (!(kinds[j] === 'p' && out[j] === '~')) bare += out[j];
  }
  reason = trimBlanks(reason);
  // Another marker is the six characters "prose:" with the marker's own boundary: it starts the reason or
  // follows a space or tab ("MicroProse:" and "prose :" are not markers).
  if (/(?:^|[ \t])prose:/i.test(bare)) return null;
  return /[\p{L}\p{N}]/u.test(reason) ? reason : null;
}

/** A plain link: a label without brackets, backticks, backslashes or autolinks, then an address of visible ASCII-safe characters. */
const PLAIN_LINK = /\[[^[\]`\\\x00-\x1f\x7f]*\]\([^\x00-\x20\x7f()<>"'[\]\\`]*\)/g;
/**
 * True when a line with link syntax is anything but plain links among plain text. Read on the inlineScan
 * skeleton, so autolinks and code spans take the characters a renderer gives them (first to start wins):
 * after removing plain links no bracket or backtick may remain.
 */
function linkProblem(l) {
  if (!l.includes('](')) return false;
  return /[[\]`]/.test(visibleScan(l).skel.replace(PLAIN_LINK, ' '));
}

/** A governed section appears at most once: a second copy would be read by a person but not by the gate. */
function onlyOnce(md, file, names, fail) {
  // HTML a reader does not see as written (a comment, or a block such as <pre> or <details>) is refused
  // outside code rather than interpreted; a governed document is plain Markdown.
  const { code, delims, indented, lazy } = headings(md);
  for (const i of lazy) fail(`${file}:${i + 1}: a line continuing a list item must be indented to the item's text (a lazy continuation is not supported)`);
  for (const p of layoutProblems(md)) fail(`${file}:${p.line + 1}: ${p.message}`);
  splitLines(md).forEach((l, i) => {
    if (code.has(i) || delims.has(i) || indented.has(i) || lazy.has(i)) return; // code is literal: nothing in it is interpreted
    // Container content: after any mix of quote and list markers (a list item inside a quote, and the reverse).
    const prefix = l.match(CONTAINER)[0];
    const content = l.slice(prefix.length);
    const bare = stripCodeSpans(l);
    const scan = inlineScan(l); // the same token boundaries visibleText reads
    // A comment beside an inline tag is ambiguous (a backtick in an attribute changes the pairing): refused too.
    if (bare.includes('<!--') || (l.includes('<!--') && /<\/?[A-Za-z]|\]\(|\]:/.test(l))) fail(`${file}:${i + 1}: an HTML comment hides text from a reader; delete it (or quote "<!--" in a code span)`);
    else if (/&(?:#[0-9]{1,7}|#[xX][0-9A-Fa-f]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});/.test(scan.plain)) { // text outside tags and code spans, where a reference is decoded
      fail(`${file}:${i + 1}: a character reference (like "&nbsp;") shows a reader another character; type the character itself`);
    } else if (prefix.includes('>') && FENCE_OPEN.test(content)) {
      fail(`${file}:${i + 1}: a fence inside a block quote is not supported; put the example in an unquoted fence`);
    } else if (scan.openCode) {
      fail(`${file}:${i + 1}: a code span that does not close on its line is not supported; close each backtick run on its line`);
    } else if (/<[?!]/.test(scan.plain) || scan.tags.some(hiddenTag)) {
      fail(`${file}:${i + 1}: HTML a reader does not see (a template, script, style, processing instruction or declaration, or a hidden, popover or styled tag) is not supported; write plain Markdown`);
    } else if (linkProblem(l)) {
      fail(`${file}:${i + 1}: a link in a governed document is plain: [text](address), with no title, no nested brackets, and no space, quote, bracket, parenthesis or control character in the address; a label holds no autolink, and beside a link a bracket or backtick sits only inside a complete code span`);
    } else if (scan.tags.length) {
      fail(`${file}:${i + 1}: inline HTML is not supported in a governed document; write plain Markdown (show a tag in a code span)`);
    } else if ((/\]\(/.test(l) || AUTOLINK.test(l)) && /<\/?[A-Za-z][A-Za-z0-9-]*(?:[\s/>]|$)/.test(scan.skel)) { // on the skeleton: a tag shown in a code span is text, a tag in a link's raw slice is not
      fail(`${file}:${i + 1}: a link and inline HTML on one line are not supported (link syntax can turn HTML into a title, or a title into HTML); put them on separate lines`);
    } else if (/!\[/.test(l)) { // raw: a backtick in a link title is not a code span
      fail(`${file}:${i + 1}: an image is not supported in a governed document (its description is not text a reader sees); describe it in words`);
    } else if (l.includes(']:')) { // raw: a code span cannot be told from a backtick in a label or title
      fail(`${file}:${i + 1}: "]:" can make a link reference definition, invisible to a reader; write the link inline`);
    } else if (hasOpenLink(l)) {
      fail(`${file}:${i + 1}: a link that does not close on its line is not supported (an unclosed "[" counts); keep each link on one line`);
    } else if (hasOpenTag(l)) {
      fail(`${file}:${i + 1}: an HTML tag that does not close on its line is not supported; keep each tag on one line`);
    }
    if (/^ {0,3}(?:<[!?]|<\/?[A-Za-z][A-Za-z0-9-]*(?:[\s/>]|$))/.test(content)) {
      fail(`${file}:${i + 1}: an HTML block is not read as Markdown; write plain Markdown (a fence for an example)`);
    } else if (/^ {0,3}#{1,6}(?:[ \t]|$)/.test(content) && /<[!?/A-Za-z]|\[|`/.test(content)) {
      fail(`${file}:${i + 1}: a heading in a governed document is plain text (no links, HTML or code)`);
    }
  });
  // Underlined (Setext) headings are refused outright: what is a heading is then decided by "#" lines.
  for (const i of underlineLines(md)) fail(`${file}:${i + 1}: a line of only "-" or "=" right under text makes that text a heading; use "## " headings (and a blank line above a "---" rule)`);
  for (const n of names) {
    // Every place a person could read as this section: parsed headings, and (parser-free) every line whose
    // only words are the name. Their union is counted, one heading counting once.
    const parsed = headings(md).list.filter((h) => h.level === 2 && namesSection(h.name, n));
    const loose = nameLines(md, n).filter((i) => !parsed.some((h) => i >= h.line && i <= h.end));
    const c = parsed.length + loose.length;
    if (c > 1) fail(`${file} has ${c} "## ${n}" sections; keep one (the name may stand on a line of its own only once, code examples included)`);
  }
}

const VALIDATORS = {
  async '01-grill'(ctx) {
    const { run, fail } = ctx;
    const file = artifactPath(run, '01-grill', 'grill.md');
    const md = readMarkdown(file);
    if (md === null) return fail('01-grill/grill.md missing');
    const decisions = listItems(section(md, 'Decisions', { evidence: true }));
    if (decisions.length === 0) fail('grill.md needs a "## Decisions" section with at least one item');
    const open = section(md, 'Open questions');
    onlyOnce(md, 'grill.md', ['Decisions', 'Open questions'], fail);
    if (open === null) fail('grill.md needs a "## Open questions" section (write "none" when resolved)');
    else {
      // The whole section counts: every non-blank line is "none" (bare or as a list item), else it is open.
      // Each non-blank line is classified once: a list item (any text after the marker, a bare marker
      // included) is an open question unless it says none; any other line must itself say none.
      const NONE = /^none\.?$/i;
      const items = [];
      const stray = [];
      for (const l of listLines(open)) {
        if (l.item !== null) { if (!NONE.test(l.item.trim())) items.push(l.raw); }
        else if (!NONE.test(l.raw)) stray.push(l.raw);
      }
      if (items.length) fail(`${items.length} open question(s) remain; keep grilling until the design tree is resolved`);
      if (stray.length) fail(`"## Open questions" must be empty or say "none" (it also holds: ${stray[0].slice(0, 80)})`);
    }
    noPlaceholders(md, 'grill.md', fail);
  },

  async '02-spec'(ctx) {
    const { run, fail } = ctx;
    const md = readMarkdown(artifactPath(run, '02-spec', 'spec.md'));
    if (md === null) return fail('02-spec/spec.md missing');
    onlyOnce(md, 'spec.md', ['Problem', 'Goals', 'Non-goals', 'Acceptance criteria'], fail);
    for (const s of ['Problem', 'Goals', 'Non-goals', 'Acceptance criteria']) {
      const body = section(md, s, { evidence: true });
      if (body === null || !hasProse(body)) fail(`spec.md needs a non-empty "## ${s}" section (prose a reader sees, not only code or link definitions)`);
    }
    const body = section(md, 'Acceptance criteria', { evidence: true }) || '';
    const lines = listLines(body);
    for (const l of lines.filter((x) => x.item === '')) fail(`"## Acceptance criteria" has an empty list item: "${l.raw}"`);
    const items = lines.filter((x) => x.item).map((x) => x.item);
    if (items.length === 0) fail('acceptance criteria must be unchecked checkbox items: "- [ ] user can ..."');
    if (items.some((i) => /^\[[xX]\]/.test(i))) fail('acceptance criteria start unchecked ("- [ ]"); nothing is proven yet at 02-spec');
    for (const i of items.filter((x) => !/^\[[ xX]\][ \t]+\S/.test(x) || !showsText(x.slice(3)))) fail(`every acceptance criterion is a "- [ ]" checkbox; this one is not: "${i}"`);
    for (const l of lines.filter((x) => x.item === null)) fail(`"## Acceptance criteria" holds only checkbox items; stray text: "${l.raw}"`);
    noPlaceholders(md, 'spec.md', fail);
  },

  async '03-slice'(ctx) {
    const { root, cfg, run, fail, info } = ctx;
    const loaded = loadSlices(run);
    if (loaded.raw === null) return fail('03-slice/slices.json missing');
    if (loaded.error) return fail(loaded.error);
    if (loaded.slices.length === 0) return fail('slices.json has no slices');
    const problems = validateSlices(loaded.slices);
    for (const p of problems) fail(p);
    if (problems.length) return;
    info.slicesHash = loaded.hash;
    if (cfg.holdout) {
      // Commit to the hidden scenarios now, before any code exists. Their commands are never printed.
      const h = loadHoldout(root, ctx.env);
      if (h.error) return fail(holdoutMessage(h, ctx.isTTY));
      info.holdoutHash = h.hash;
      info.holdoutCount = h.scenarios.length;
      info.holdoutFormat = HOLDOUT_FORMAT;
    }
    info.commands = loaded.slices.flatMap((s) => s.verify.map((argv) => `${s.id}: ${argv.join(' ')}`));
  },

  async '04-build'(ctx) {
    const { root, cfg, run, fail } = ctx;
    const locked = lockedSlices(run);
    if (locked.error) return fail(locked.error);
    for (const s of locked.slices) {
      const ev = buildEvidence(run).filter((e) => e.type === 'verify' && e.slice === s.id && e.slicesHash === locked.hash);
      const firstRed = ev.findIndex(isRed);
      const firstGreen = ev.findIndex((e) => e.ok);
      if (firstGreen === -1) fail(`slice "${s.id}": no passing verify recorded (lockin verify --slice ${s.id})`);
      else if (firstRed === -1 || firstRed > firstGreen) fail(`slice "${s.id}": no failing (RED) verify recorded before the first GREEN; write the failing test first (a failure recorded before lockin told launch failures apart, with exit 127, may be a command that never started and does not count: run lockin rewind 03-slice, pass that gate, then verify RED before GREEN)`);
    }
    if (ctx.failures.length) return;
    for (const s of orderSlices(locked.slices)) {
      const r = await runSliceVerify(root, cfg, s);
      if (!r.ok) fail(`slice "${s.id}" verify fails now: ${r.results.map((x) => `${x.argv.join(' ')} -> ${x.code}`).join(', ')}`);
    }
  },

  async '05-prove'(ctx) {
    const { root, cfg, run, fail } = ctx;
    const evidence = run.evidence('05-prove');
    // The result of the latest started attempt (latestProof): an attempt with no result leaves no proof.
    const attempt = latestProof(evidence);
    if (attempt.incomplete) return fail('the latest prove did not record a result; run lockin prove again');
    const proof = attempt.proof;
    if (!proof) return fail('no proof recorded since this stage opened (lockin prove)');
    if (!proof.ok) fail('latest proof failed; fix and re-run lockin prove');
    ctx.info.proof = proof.hash; // the pass names what it approved
    const hidden = committedHoldout(run);
    if (!hidden && cfg.holdout) fail('config "holdout" is on, but this run committed no hidden scenarios at 03-slice; rewind 03-slice so the gate commits to them, then build and prove again');
    if (hidden && hidden.format !== HOLDOUT_FORMAT) fail('the hidden-scenario commitment of this run predates exact-byte hashing; rewind 03-slice to commit to them again, then prove again');
    if (hidden && (!proof.holdout || proof.holdout.hash !== hidden.hash)) fail('the latest proof did not run the hidden scenarios committed at 03-slice (set LOCKIN_HOLDOUT to their folder and prove again)');
    let now = null;
    try { now = treeFingerprint(root, cfg.fingerprintExclude); } catch (e) { return fail(e.fix ? `${e.message} (${e.fix})` : e.message); } // recorded as a gate failure
    if (now && now.hash !== proof.fingerprint) fail('the working tree changed after the latest proof; re-run lockin prove');
    const verdict = readJson(artifactPath(run, '05-prove', 'verdict.json'));
    if (!verdict) return fail('05-prove/verdict.json missing (written by the verifier)');
    if (verdict.verdict !== 'SHIP') fail(`verdict is "${verdict.verdict}", not "SHIP"`);
    if (verdict.proof !== proof.hash) fail('verdict.json "proof" must equal the latest proof hash (lockin status shows it)');
    if (!verdict.builder_model || !verdict.verifier_model) fail('verdict.json needs builder_model and verifier_model');
    else {
      const b = normalizeModel(verdict.builder_model);
      const v = normalizeModel(verdict.verifier_model);
      if (cfg.independence && b === v) fail(`independence: verifier model "${v}" equals builder model "${b}"`);
      const lastVerify = evidence.slice(evidence.indexOf(proof) + 1).filter((e) => e.type === 'dispatch' && e.role === 'verifier' && e.code === 0).pop();
      // Every model that may have built the code in play (legacy records without a stage included).
      const builders = [...new Set(builderDispatches(run).map((e) => normalizeModel(e.model)))];
      if (builders.length && !builders.includes(b)) fail(`builder_model "${b}" is not a model that was dispatched to build this run (${builders.join(', ')})`);
      if (cfg.independence) {
        // The declared verifier, and the dispatched one if any, must differ from EVERY builder.
        for (const m of new Set([v, ...(lastVerify ? [normalizeModel(lastVerify.model)] : [])])) {
          if (builders.includes(m)) fail(`independence: verifier "${m}" also built this run`);
        }
      }
      if (lastVerify && normalizeModel(lastVerify.model) !== v) fail(`verifier_model "${v}" does not match the dispatched verifier "${lastVerify.model}"`);
      if (cfg.requireDispatchedVerifier) {
        if (!lastVerify) {
          fail('no successful verifier dispatch after the latest proof: run `lockin dispatch verifier` (or set requireDispatchedVerifier: false to accept a self-declared verifier)');
        } else if (!lastVerify.decision) {
          fail(`the dispatched verifier printed no verdict line (see ${lastVerify.transcript}); it must print LOCKIN_VERDICT {"verdict":"SHIP" or "REWORK","proof":"<hash>"}`);
        } else {
          if (lastVerify.decision !== verdict.verdict) fail(`verdict.json says "${verdict.verdict}" but the dispatched verifier said "${lastVerify.decision}"`);
          // Dispatched for this proof, and decided about this proof: a verifier that re-proves mid-review doesn't count.
          if (lastVerify.proofAtDispatch !== proof.hash || lastVerify.decisionProof !== proof.hash) {
            fail('the latest verifier dispatch was not for the latest proof (prove first, then dispatch the verifier; the verifier must not run prove)');
          }
        }
      }
    }
    if (!readText(artifactPath(run, '05-prove', 'proof.md'))) fail('05-prove/proof.md missing (what the verifier checked, and how)');
  },

  async '06-ship'(ctx) {
    const { root, cfg, run, fail } = ctx;
    const md = readText(artifactPath(run, '06-ship', 'ship.md'));
    if (md === null) return fail('06-ship/ship.md missing');
    noPlaceholders(md, 'ship.md', fail);
    const passed = passedProof(run.evidence('05-prove'), proofReaders(run));
    if (passed.unknown) return fail('the proof 05-prove approved is not in the ledger; lockin rewind 05-prove, then prove and approve again');
    if (passed.superseded) return fail('a prove ran after 05-prove passed; ship only what was approved (lockin rewind 05-prove to approve the newer proof)');
    const proof = passed.proof;
    if (!proof || !proof.ok) return fail('no passing proof in this run');
    let now = null;
    try { now = treeFingerprint(root, cfg.fingerprintExclude); } catch (e) { return fail(e.fix ? `${e.message} (${e.fix})` : e.message); }
    if (now.hash !== proof.fingerprint) {
      fail('the code changed after it was proven; what ships must be what was proven (lockin rewind 05-prove, then prove again)');
    }
    const sha = shippedCommit(root, md);
    const url = md.match(/https:\/\/\S+\/(pull|merge_requests)\/\d+/);
    if (sha) {
      // Compare the commit with the manifest stored at proof time: git objects only, no second read of the tree.
      let text = null;
      let linked = null;
      try { text = proof.manifest ? readManifest(run, proof.manifest) : null; } catch (e) { linked = e.message; }
      if (linked) fail(linked);
      else if (text === null) fail(proof.manifest ? `the proof manifest ${proof.manifest} is missing; restore it from git` : 'this proof predates sealed manifests, so no commit can be verified against it: rewind 05-prove and prove again, or ship with a pull request URL (recorded as unverified)');
      else if (sha256(text) !== proof.manifestHash) fail('the stored proof manifest was edited; prove again');
      else {
        const drift = commitDrift(root, sha, JSON.parse(text), cfg.fingerprintExclude);
        if (drift) fail(`commit ${sha.slice(0, 12)} is not the proven tree: ${drift}`);
      }
    } else if (!url) {
      fail('ship.md must name a commit SHA that exists in this repo, or a pull/merge request URL');
    }
    if (sha) Object.assign(ctx.info, { shipped: `commit ${sha}`, shipVerified: true });
    else if (url) Object.assign(ctx.info, { shipped: `pr ${url[0]}`, shipVerified: false });
    const results = await runAllChecks(root, cfg);
    for (const r of results.filter((x) => !x.ok)) fail(`check "${r.id}" fails: ${r.message}`);
    // The checks ran against the live checkout: what ships must still be what was proven after them.
    if (now.hash === proof.fingerprint) {
      let after = null;
      try { after = treeFingerprint(root, cfg.fingerprintExclude); } catch (e) { return fail(e.fix ? `${e.message} (${e.fix})` : e.message); }
      if (after.hash !== proof.fingerprint) fail('a check changed the working tree while gate 06 ran; what ships must be what was proven (make the check leave the tree as it found it)');
    }
  },

  async '07-retro'(ctx) {
    const { root, cfg, run, fail, info } = ctx;
    const md = readMarkdown(artifactPath(run, '07-retro', 'retro.md'));
    if (md === null) return fail('07-retro/retro.md missing');
    onlyOnce(md, 'retro.md', ['Corrections'], fail);
    const body = section(md, 'Corrections', { evidence: true });
    if (body === null) return fail('retro.md needs a "## Corrections" section (each item ends in "check: <id>" or "prose: <why>", or write "none")');
    if (!/[^ \t\n]/.test(body)) return fail('"## Corrections" is empty: list each correction, or write "none"');
    const isNone = /^[ \t\n]*none\.?[ \t\n]*$/i.test(body); // anchored on the whole body: linear
    const lines = isNone ? [] : listLines(body);
    const stray = lines.filter((x) => x.item === null);
    if (stray.length) fail(`"## Corrections" must be a list or exactly "none" (any case, optional period); stray text: "${stray[0].raw}"`);
    for (const l of lines.filter((x) => x.item === '')) fail(`"## Corrections" has an empty list item: "${l.raw}"`);
    const items = lines.filter((x) => x.item).map((x) => x.item);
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
      if (autolinkAddresses(item).some((a) => /(?:prose|check):/i.test(a))) {
        fail(`correction "${item}" has a marker inside a link address; write "check: <id>" or "prose: <why>" outside the link`);
        continue;
      }
      // The suffix is trimmed once, then one optional period: two "\s*" around the period split a long
      // blank run every way while a later "prose:" fails the end anchor (quadratic).
      let tail = item.trimEnd();
      if (tail.endsWith('.')) tail = tail.slice(0, -1).trimEnd();
      const check = tail.match(/(?:^|[ \t])check:\s*([a-z0-9][a-z0-9-]*)$/i);
      const proseM = proseReason(item) !== null; // in the text a reader sees (never a link title), already visible: not parsed again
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
export async function validateStage(root, cfg, run, { env = process.env, isTTY = false } = {}) {
  const failures = [];
  const info = {};
  if (!run.stage) return { ok: false, failures: ['run is already done'], info };
  const ctx = { root, cfg, run, env, isTTY, info, failures, fail: (m) => failures.push(m) };
  // Evidence must be real files in real folders: a symlink (to the file, or to its stage folder) would be
  // read through its target here but stored as a path name in git. Nothing else is judged until fixed.
  // Every folder from the repo root down (factory, factory/runs, the run, the stage), for every stage,
  // even one with no artifacts (04-build); then each artifact file.
  const lstat = (p) => { try { return fs.lstatSync(p); } catch { return null; } };
  const linked = (p) => failures.push(`${path.relative(root, p).split(path.sep).join('/')} is a symlink; run evidence must be regular files in real folders (copy the content in)`);
  const parts = path.relative(root, path.join(run.dir, run.stage.id)).split(path.sep);
  let chainOk = true;
  for (let i = 0; i < parts.length && chainOk; i++) {
    const p = path.join(root, ...parts.slice(0, i + 1));
    const st = lstat(p);
    if (st && st.isSymbolicLink()) { linked(p); chainOk = false; }
  }
  if (chainOk) {
    for (const name of run.stage.artifacts) {
      const leaf = path.join(run.dir, run.stage.id, name); // not followed: a link is a failure, not an error
      const st = lstat(leaf);
      if (st && st.isSymbolicLink()) linked(leaf);
      else if (st && !st.isFile()) failures.push(`${run.stage.id}/${name} must be a regular file`);
    }
  }
  if (failures.length) return { ok: false, failures: [...new Set(failures)], info };
  await VALIDATORS[run.stage.id](ctx);
  return { ok: failures.length === 0, failures, info };
}

/** A human approval counts only if it covers the artifact exactly as it is now. */
export function approvalFor(run, stage) {
  // Read each approval under the hash format it was recorded in (older records stay valid if they still match).
  return run.evidence(stage.id).filter((e) => e.type === 'approve' && e.stage === stage.id && recordedHashMatches(run.dir, stage, e)).pop() || null;
}
