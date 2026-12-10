// Media repositories: glob excludes for regenerated output, and Git LFS pointers at 06-ship.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { commitDrift, isExcluded, lfsPointersMatch, treeFingerprint } from '../src/lib/fingerprint.mjs';
import { shippedCommit } from '../src/lib/gates.mjs';
import { loadConfig } from '../src/lib/factory.mjs';
import { git, repo, tmpDir, write } from './helpers.mjs';

const gitRepo = () => {
  const dir = tmpDir();
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'lockin test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'config', 'core.autocrlf', 'false');
  return dir;
};
const proven = (dir, exclude) => treeFingerprint(dir, exclude, { gitIds: true }).entries;
const commit = (dir, msg) => { git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', msg); return git(dir, 'rev-parse', 'HEAD'); };
const sha = (buf) => createHash('sha256').update(buf).digest('hex');
// Written out by hand from the Git LFS spec (not with lockin's serializer), so a regression there shows.
const pointer = (buf, { oid, size } = {}) => `version https://git-lfs.github.com/spec/v1\noid sha256:${oid || sha(buf)}\nsize ${size ?? buf.length}\n`;
const G = (...g) => g.map((glob) => ({ glob }));
// Commit `text` at `rel` exactly as given, past every clean filter (as a checkout that skipped smudging leaves it).
const commitRaw = (dir, rel, text) => {
  write(dir, rel, text);
  const id = git(dir, 'hash-object', '-w', '--no-filters', rel);
  git(dir, 'update-index', '--add', '--cacheinfo', `100644,${id},${rel}`);
  git(dir, 'commit', '-q', '-m', 'raw');
  return git(dir, 'rev-parse', 'HEAD');
};
const MEDIA = Buffer.from([0, 1, 2, 255, 13, 10, 7, 42, 0, 99]); // binary bytes, a CRLF among them
const MEDIA2 = Buffer.from([9, 8, 7, 255, 0, 1]); // other binary bytes
const SAME_LENGTH = Buffer.from([9, 1, 2, 255, 13, 10, 7, 42, 0, 99]);
const LFS_ATTR = 'media/** filter=lfs diff=lfs merge=lfs -text\n';
const NO_ATTR = /is committed as a Git LFS pointer to the proven bytes, but the commit's own \.gitattributes do not make it an LFS file/;
const UNKNOWN = /can't decide exactly what a checkout of that commit writes there/;

// A commit that stores each media file as an LFS pointer (written before the attribute exists, so no
// installed git-lfs filter touches it), then a working tree holding the real bytes, as a checkout with
// git-lfs installed would. `files` maps a path under media/ to [committed pointer text, working bytes].
function lfsRepo({ attr = LFS_ATTR, files = { 'clip.bin': [pointer(MEDIA), MEDIA] } } = {}) {
  const dir = gitRepo();
  for (const [name, [ptr]] of Object.entries(files)) write(dir, `media/${name}`, ptr);
  write(dir, 'README.md', 'clip\n');
  let head = commit(dir, 'pointers');
  if (attr) { // stage only the attributes, so no filter or encoding rule re-processes the committed pointers
    write(dir, '.gitattributes', attr);
    git(dir, 'add', '.gitattributes');
    git(dir, 'commit', '-q', '-m', 'attributes');
    head = git(dir, 'rev-parse', 'HEAD');
  }
  for (const [name, [, bytes]] of Object.entries(files)) fs.writeFileSync(path.join(dir, `media/${name}`), bytes);
  return { dir, sha: head };
}

test('globs: a star stays inside one segment; a whole ** segment spans folders', () => {
  const ex = G('episodes/*/frames*/', '**/__pycache__/', '*.log', 'engine/**/build-*.log');
  assert.equal(isExcluded('episodes/ep1/frames', ex, true), true);
  assert.equal(isExcluded('episodes/ep1/frames_final', ex, true), true);
  assert.equal(isExcluded('episodes/ep1/frames/0001.png', ex, false), true);
  assert.equal(isExcluded('episodes/ep1/delivery', ex, true), false);
  assert.equal(isExcluded('episodes/a/b/frames', ex, true), false); // one segment only
  assert.equal(isExcluded('__pycache__', ex, true), true);
  assert.equal(isExcluded('engine/lib/__pycache__', ex, true), true);
  assert.equal(isExcluded('render.log', ex, false), true);
  assert.equal(isExcluded('logs/render.log', ex, false), false); // a file glob without ** is top level
  assert.equal(isExcluded('engine/build-7.log', ex, false), true); // ** may match no folders
  assert.equal(isExcluded('engine/library/city/build-7.log', ex, false), true);
  assert.equal(isExcluded('render.log', ex, true), false); // a file glob never excludes a folder
  assert.equal(isExcluded('a.b', G('a?b', 'a+b'), false), false); // regex characters are literal
  assert.equal(isExcluded('a+b', G('a+b*'), false), true);
});

test('globs: a folder glob never excludes a file that only starts with the same text (review finding 3)', () => {
  assert.equal(isExcluded('cache-control.js', G('cache**/'), false), false);
  assert.equal(isExcluded('cache-control.js', G('cache*/'), false), false);
  assert.equal(isExcluded('cache/x.js', G('cache*/'), false), true);
  assert.equal(isExcluded('README.md', G('**/__pycache__/'), false), false);
  assert.equal(isExcluded('src/framework.js', G('**/frame*/'), false), false);
});

test('globs: a star in a plain fingerprintExclude entry stays literal (review finding 5)', () => {
  assert.equal(isExcluded('clip-final.bin', ['clip*.bin'], false), false);
  assert.equal(isExcluded('clip*.bin', ['clip*.bin'], false), true);
  assert.equal(isExcluded('cache-x/a.js', ['cache*/'], false), false);
});

test('globs: config accepts fingerprintExcludeGlobs and refuses one that would match everything', async () => {
  const dir = await repo();
  const cfgPath = path.join(dir, 'factory/config.json');
  const base = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  fs.writeFileSync(cfgPath, JSON.stringify({ ...base, fingerprintExcludeGlobs: ['episodes/*/frames/', '**/__pycache__/'] }));
  assert.deepEqual(loadConfig(dir).fingerprintExclude.slice(-2), G('episodes/*/frames/', '**/__pycache__/'));
  for (const bad of ['**/', '**', 'a/**', '/abs/*', 'a/../*', 'a//b', '', 7]) {
    fs.writeFileSync(cfgPath, JSON.stringify({ ...base, fingerprintExcludeGlobs: [bad] }));
    assert.throws(() => loadConfig(dir), /fingerprintExcludeGlobs entry/, `accepted ${JSON.stringify(bad)}`);
  }
  fs.writeFileSync(cfgPath, JSON.stringify({ ...base, fingerprintExcludeGlobs: 'x/' }));
  assert.throws(() => loadConfig(dir), /fingerprintExcludeGlobs must be a list/);
});

test('globs: proof and commit comparison both skip a committed, regenerated folder (review finding 7)', () => {
  const dir = gitRepo();
  write(dir, 'episodes/ep1/script.md', 'lines\n');
  write(dir, 'episodes/ep1/frames/0001.png', 'frame v1');
  const head = commit(dir, 'script and a committed frame');
  write(dir, 'episodes/ep1/frames/0001.png', 'frame v2, re-rendered');
  const ex = G('episodes/*/frames/');
  const entries = proven(dir, ex);
  assert.deepEqual(entries.map((e) => e.path).sort(), ['episodes/ep1/script.md']);
  assert.equal(commitDrift(dir, head, entries, ex), null);
  assert.match(commitDrift(dir, head, proven(dir, [])), /frames\/0001\.png differs from the commit/);
});

test('LFS: a commit holding the pointer to exactly the proven bytes matches', () => {
  const { dir, sha: head } = lfsRepo();
  assert.equal(commitDrift(dir, head, proven(dir)), null);
});

test('LFS: a pointer to other bytes of the same length, or the wrong size, does not match (review finding 6)', () => {
  const other = lfsRepo({ files: { 'clip.bin': [pointer(SAME_LENGTH), MEDIA] } });
  assert.match(commitDrift(other.dir, other.sha, proven(other.dir)), /media\/clip\.bin differs from the commit/);
  const size = lfsRepo({ files: { 'clip.bin': [pointer(MEDIA, { size: MEDIA.length + 1 }), MEDIA] } });
  assert.match(commitDrift(size.dir, size.sha, proven(size.dir)), /media\/clip\.bin differs from the commit/);
});

test('LFS: in a mixed batch each file is judged on its own pointer (review finding 6)', () => {
  const { dir, sha: head } = lfsRepo({ files: {
    'a.bin': [pointer(MEDIA), MEDIA],
    'b.bin': [pointer(SAME_LENGTH), MEDIA],
    'c.bin': [pointer(SAME_LENGTH), SAME_LENGTH],
  } });
  const drift = commitDrift(dir, head, proven(dir));
  assert.match(drift, /media\/b\.bin differs from the commit/);
  assert.doesNotMatch(drift, /a\.bin|c\.bin/);
});

test('LFS: a path with a tab or a newline keeps its own attribute', { skip: process.platform === 'win32' }, () => {
  const { dir, sha: head } = lfsRepo({ files: { 'tab\there.bin': [pointer(MEDIA), MEDIA], 'line\nbreak.bin': [pointer(MEDIA), MEDIA] } });
  assert.equal(commitDrift(dir, head, proven(dir)), null);
});

test('LFS: without filter=lfs in the commit the pointer is plain content', () => {
  const none = lfsRepo({ attr: null });
  assert.match(commitDrift(none.dir, none.sha, proven(none.dir)), NO_ATTR);
  const unset = lfsRepo({ attr: 'media/** -filter\n' });
  assert.match(commitDrift(unset.dir, unset.sha, proven(unset.dir)), NO_ATTR);
});

test('LFS: attributes outside the commit (info, user, system) never count (review finding 1)', () => {
  const { dir, sha: head } = lfsRepo({ attr: null });
  write(dir, '.git/info/attributes', LFS_ATTR);
  const userAttrs = path.join(tmpDir(), 'attributes');
  fs.writeFileSync(userAttrs, LFS_ATTR);
  git(dir, 'config', 'core.attributesFile', userAttrs);
  assert.match(git(dir, 'check-attr', 'filter', '--', 'media/clip.bin'), /filter: lfs/); // git itself would say lfs
  assert.match(commitDrift(dir, head, proven(dir)), NO_ATTR);
});

test('LFS: a replacement ref cannot stand in for the committed blob (review finding 2)', () => {
  const { dir, sha: head } = lfsRepo({ files: { 'clip.bin': [pointer(SAME_LENGTH), MEDIA] } });
  const wrong = git(dir, 'rev-parse', `${head}:media/clip.bin`);
  const right = (() => { const p = path.join(tmpDir(), 'ptr'); fs.writeFileSync(p, pointer(MEDIA)); return git(dir, 'hash-object', '-w', '--no-filters', p); })();
  git(dir, 'replace', wrong, right);
  assert.match(commitDrift(dir, head, proven(dir)), /media\/clip\.bin differs from the commit/);
});

test('a replacement ref for the named commit is never followed (review finding 2)', () => {
  const dir = gitRepo();
  write(dir, 'app.js', 'wrong\n');
  const named = commit(dir, 'the commit ship.md names');
  write(dir, 'app.js', 'proven\n');
  const other = commit(dir, 'a commit that holds the proven tree');
  git(dir, 'replace', named, other);
  assert.match(git(dir, 'show', `${named}:app.js`), /proven/); // git itself now follows the replacement
  assert.match(commitDrift(dir, named, proven(dir)), /app\.js differs from the commit/);
  assert.equal(commitDrift(dir, other, proven(dir)), null);
});

test('LFS: an empty file is never a pointer (review finding 4)', () => {
  const empty = Buffer.alloc(0);
  const { dir, sha: head } = lfsRepo({ files: { 'clip.bin': [pointer(empty), empty] } });
  assert.match(commitDrift(dir, head, proven(dir)), /media\/clip\.bin differs from the commit/);
});

test('LFS: a manifest from before sizes were recorded never matches a pointer', () => {
  const { dir, sha: head } = lfsRepo();
  const entries = proven(dir).map((e) => { const c = { ...e }; delete c.size; return c; });
  assert.match(commitDrift(dir, head, entries), /media\/clip\.bin differs from the commit/);
  assert.deepEqual(lfsPointersMatch(dir, head, []), []);
});

test('LFS: the executable bit is still compared for a matching pointer', { skip: process.platform === 'win32' }, () => {
  const { dir, sha: head } = lfsRepo();
  fs.chmodSync(path.join(dir, 'media/clip.bin'), 0o755);
  assert.match(commitDrift(dir, head, proven(dir)), /media\/clip\.bin has a different executable bit/);
});

test('LFS: a real git-lfs pointer, byte for byte, matches', () => {
  const ptr = 'version https://git-lfs.github.com/spec/v1\noid sha256:' + sha(MEDIA) + '\nsize 10\n';
  const { dir, sha: head } = lfsRepo({ files: { 'clip.bin': [ptr, MEDIA] } });
  assert.equal(commitDrift(dir, head, proven(dir)), null);
});

test('LFS: a rule that matches only without case is undecided, never LFS (round 2 finding 2)', () => {
  const { dir, sha: head } = lfsRepo({ attr: 'media/*.BIN filter=lfs -text\n' });
  assert.match(commitDrift(dir, head, proven(dir)), UNKNOWN);
});

test('LFS: nested .gitattributes override the root, last line wins', () => {
  const off = lfsRepo({ attr: 'media/*.bin filter=lfs\n' }); // not media/**, which would store the nested file itself in LFS
  write(off.dir, 'media/.gitattributes', '*.bin -filter\n');
  write(off.dir, 'media/clip.bin', pointer(MEDIA)); // keep the pointer in the commit, as before
  const offHead = commit(off.dir, 'nested unset');
  fs.writeFileSync(path.join(off.dir, 'media/clip.bin'), MEDIA);
  assert.match(commitDrift(off.dir, offHead, proven(off.dir)), NO_ATTR);
  const on = lfsRepo({ attr: '*.bin -filter\n' });
  write(on.dir, 'media/.gitattributes', 'clip.bin filter=lfs -text\n');
  write(on.dir, 'media/clip.bin', pointer(MEDIA));
  const onHead = commit(on.dir, 'nested set');
  fs.writeFileSync(path.join(on.dir, 'media/clip.bin'), MEDIA);
  assert.equal(commitDrift(on.dir, onHead, proven(on.dir)), null);
  const later = lfsRepo({ attr: 'media/** filter=lfs\nmedia/clip.bin !filter\n' });
  assert.match(commitDrift(later.dir, later.sha, proven(later.dir)), NO_ATTR);
});

test('LFS: syntax lockin does not decide is unknown, never LFS', () => {
  for (const attr of ['"media/clip.bin" filter=lfs\n', 'media/[c]lip.bin filter=lfs\n', '[attr]big filter=lfs\nmedia/** big\n', 'media/clip\\.bin filter=lfs\n']) {
    const { dir, sha: head } = lfsRepo({ attr });
    assert.match(commitDrift(dir, head, proven(dir)), UNKNOWN, attr);
  }
});

test('LFS: a missing nested attributes blob (partial clone) is unknown (round 2 finding 3)', () => {
  const { dir } = lfsRepo();
  const ptrId = git(dir, 'rev-parse', 'HEAD:media/clip.bin');
  const rootAttr = git(dir, 'rev-parse', 'HEAD:.gitattributes');
  const readme = git(dir, 'rev-parse', 'HEAD:README.md');
  const missing = 'f'.repeat(ptrId.length);
  const mk = (lines, ...flags) => execFileSync('git', ['mktree', ...flags], { cwd: dir, input: lines.join('\n') + '\n' }).toString().trim();
  const media = mk(['100644 blob ' + missing + '\t.gitattributes', '100644 blob ' + ptrId + '\tclip.bin'], '--missing');
  const root = mk(['100644 blob ' + rootAttr + '\t.gitattributes', '100644 blob ' + readme + '\tREADME.md', '040000 tree ' + media + '\tmedia']);
  const head = git(dir, 'commit-tree', root, '-m', 'partial');
  const entries = proven(dir).filter((e) => e.path !== 'media/.gitattributes');
  assert.match(commitDrift(dir, head, entries), UNKNOWN);
});

test('ship: a replacement for an annotated tag never redirects the named commit (round 2 finding 4)', () => {
  const dir = gitRepo();
  write(dir, 'a.txt', 'one\n');
  const first = commit(dir, 'first');
  write(dir, 'a.txt', 'two\n');
  const second = commit(dir, 'second');
  git(dir, 'tag', '-a', 'shipped', first, '-m', 'shipped');
  git(dir, 'tag', '-a', 'other', second, '-m', 'other');
  const tagObj = git(dir, 'rev-parse', 'shipped');
  git(dir, 'replace', '-f', tagObj, git(dir, 'rev-parse', 'other'));
  assert.equal(git(dir, 'rev-parse', tagObj + '^{commit}'), second); // git itself follows the replacement
  assert.equal(shippedCommit(dir, 'Shipped in ' + tagObj + '.'), first);
});

test('LFS: round 3 cases git would not hydrate are never accepted', () => {
  const cases = {
    '*.bin filter=lfs -text # media\n': NO_ATTR, // git rejects the whole line (# is not an attribute name)
    'media/** filter=lfs -text\nmedia/** -filter=x\n': NO_ATTR, // -name=value is unset
    'media/** filter=lfs\n': UNKNOWN, // no -text: a checkout may convert the pointer before smudging
    'media/** filter=lfs -text working-tree-encoding=UTF-16LE\n': UNKNOWN,
    'media/** filter=lfs -text ident\n': UNKNOWN,
    ['media/** filter=lfs -text ' + 'x'.repeat(2100) + '\n']: UNKNOWN, // past git's line limit
    'media/\u00e9* filter=lfs -text\n': NO_ATTR, // git matches bytes: é* never matches clip.bin
  };
  for (const [attr, want] of Object.entries(cases)) {
    const { dir, sha: head } = lfsRepo({ attr });
    assert.match(commitDrift(dir, head, proven(dir)), want, JSON.stringify(attr.slice(0, 60)));
  }
});

test('LFS: a nested override under ** reaches names with a newline', { skip: process.platform === 'win32' }, () => {
  const { dir, sha: head } = lfsRepo({ attr: 'media/** filter=lfs -text\nmedia/** -filter\n', files: { 'a\nb.bin': [pointer(MEDIA), MEDIA] } });
  assert.match(commitDrift(dir, head, proven(dir)), NO_ATTR);
});

test('LFS: a committed .lfsconfig with fetch rules makes it undecided (round 3 finding 6)', () => {
  const { dir } = lfsRepo();
  write(dir, '.lfsconfig', '[lfs]\n\tfetchexclude = media/*\n');
  write(dir, 'media/clip.bin', pointer(MEDIA));
  const head = commit(dir, 'lfsconfig');
  fs.writeFileSync(path.join(dir, 'media/clip.bin'), MEDIA);
  assert.match(commitDrift(dir, head, proven(dir)), UNKNOWN);
});

test('LFS: a proof taken on unhydrated pointer text is refused (round 3 finding 5)', () => {
  const { dir, sha: head } = lfsRepo();
  write(dir, 'media/clip.bin', pointer(MEDIA)); // a GIT_LFS_SKIP_SMUDGE checkout
  assert.match(commitDrift(dir, head, proven(dir)), /media\/clip\.bin was proven as Git LFS pointer text/);
  const plain = lfsRepo({ attr: null });
  write(plain.dir, 'media/clip.bin', pointer(MEDIA)); // pointer-shaped text that is just text in this commit
  assert.equal(commitDrift(plain.dir, plain.sha, proven(plain.dir)), null);
});

test('LFS: round 4 rules git ignores or reads differently are never LFS', () => {
  const cases = {
    'media/** filter=lfs -text builtin_probe\n': UNKNOWN, // newer git rejects the line, older git applies it
    'media/** filter=lfs -text\n"media/clip.bin"-filter\n': NO_ATTR, // git parses attributes from the closing quote: filter unset there
    'media/** filter=lfs text=unset\n': UNKNOWN, // a value named unset is not the unset state
  };
  for (const [attr, want] of Object.entries(cases)) {
    const { dir, sha: head } = lfsRepo({ attr });
    assert.match(commitDrift(dir, head, proven(dir)), want, JSON.stringify(attr));
  }
});

test('LFS: a .lfsconfig that sets more than the endpoint is undecided; an endpoint alone is fine', () => {
  const run = (cfg) => {
    const { dir } = lfsRepo();
    write(dir, '.lfsconfig', cfg);
    write(dir, 'media/clip.bin', pointer(MEDIA));
    const head = commit(dir, 'lfsconfig');
    fs.writeFileSync(path.join(dir, 'media/clip.bin'), MEDIA);
    return commitDrift(dir, head, proven(dir));
  };
  assert.match(run('[lfs]\n\tskipdownloaderrors = true\n'), UNKNOWN);
  assert.equal(run('# endpoint\n[lfs]\n\turl = https://lfs.example.com/repo\n'), null);
});

test('LFS: non-canonical pointer text in the proof is caught too (round 4 finding 1)', () => {
  for (const text of [pointer(MEDIA).replace(/\n/g, '\r\n'), pointer(MEDIA).slice(0, -1)]) {
    const { dir } = lfsRepo();
    assert.match(commitDrift(dir, commitRaw(dir, 'media/clip.bin', text), proven(dir)), /was proven as Git LFS pointer text/, JSON.stringify(text));
  }
});

test('LFS: a legacy manifest on an LFS path must be proven again (round 4 finding 2)', () => {
  const { dir } = lfsRepo();
  write(dir, 'media/clip.bin', pointer(MEDIA));
  const entries = proven(dir).map((e) => { const c = { ...e }; delete c.size; delete c.pointer; return c; });
  const head = git(dir, 'rev-parse', 'HEAD');
  assert.match(commitDrift(dir, head, entries), /did not record LFS details/);
  const plain = gitRepo();
  write(plain, 'a.txt', 'a\n');
  const ph = commit(plain, 'plain');
  assert.equal(commitDrift(plain, ph, proven(plain).map((e) => { const c = { ...e }; delete c.size; return c; })), null);
});

test('an empty proof never verifies a populated commit (round 4 finding 9)', () => {
  const dir = gitRepo();
  write(dir, 'app.js', 'x\n');
  const head = commit(dir, 'app');
  const ex = G('**/*');
  assert.deepEqual(proven(dir, ex), []);
  assert.match(commitDrift(dir, head, proven(dir, ex), ex), /covers no files at all/);
});

test('LFS: rules that differ only in case are undecided (round 5 finding 1)', () => {
  const { dir, sha: head } = lfsRepo({ attr: 'media/** filter=lfs -text\n*.BIN -filter\n' });
  assert.match(commitDrift(dir, head, proven(dir)), UNKNOWN);
});

test('LFS: padded, indented and legacy pointer text in the proof is caught (round 5 finding 2)', () => {
  const texts = [
    ` ${pointer(MEDIA)}`,
    `${pointer(MEDIA)}${' '.repeat(1100)}`,
    `version http://git-media.io/v/2\noid sha256:${sha(MEDIA)}\nsize 10\n`,
  ];
  for (const text of texts) {
    const { dir } = lfsRepo();
    assert.match(commitDrift(dir, commitRaw(dir, 'media/clip.bin', text), proven(dir)), /was proven as Git LFS pointer text/, JSON.stringify(text.slice(0, 40)));
  }
});

test('LFS: .lfsconfig endpoint values with escapes, and case-variant config names, are undecided (round 5 findings 3, 4)', () => {
  const run = (name, cfg) => {
    const { dir } = lfsRepo();
    write(dir, name, cfg);
    write(dir, 'media/clip.bin', pointer(MEDIA));
    const head = commit(dir, 'config');
    fs.writeFileSync(path.join(dir, 'media/clip.bin'), MEDIA);
    return commitDrift(dir, head, proven(dir));
  };
  assert.match(run('.lfsconfig', '[lfs]\n\turl = "https://x\\nfetchexclude=media/*"\n'), UNKNOWN);
  assert.match(run('.lfsconfig', '[lfs]\n\turl = https://x \\\n'), UNKNOWN);
  if (process.platform !== 'win32' && process.platform !== 'darwin') {
    assert.match(run('.LFSCONFIG', '[lfs]\n\tfetchexclude = media/*\n'), UNKNOWN);
  }
});

test('LFS: pointer text hidden behind CRLF padding is caught as git would store it (round 6 finding 1)', () => {
  const { dir } = lfsRepo();
  const text = `${'\r\n'.repeat(600)}${pointer(MEDIA)}`;
  assert.match(commitDrift(dir, commitRaw(dir, 'media/clip.bin', text), proven(dir)), /was proven as Git LFS pointer text/);
});

test('LFS: paths that collide without case are undecided (round 6 finding 2)', { skip: process.platform === 'win32' || process.platform === 'darwin' }, () => {
  const { dir, sha: head } = lfsRepo({ files: { 'clip.bin': [pointer(MEDIA), MEDIA], 'Clip.bin': [pointer(MEDIA2), MEDIA2] } });
  assert.match(commitDrift(dir, head, proven(dir)), UNKNOWN);
});

test('LFS: attributes that transform .lfsconfig on checkout make it undecided (round 7 finding 1)', () => {
  const { dir } = lfsRepo({ attr: 'media/** filter=lfs -text\n.lfsconfig -text working-tree-encoding=UTF-16LE\n' });
  const head = commitRaw(dir, '.lfsconfig', '# endpoint only\n');
  assert.match(commitDrift(dir, head, proven(dir)), UNKNOWN);
});

test('LFS: names that fold together (case, normalization, invisible characters) are undecided (round 7 finding 2)', { skip: process.platform === 'win32' || process.platform === 'darwin' }, () => {
  const zw = lfsRepo();
  const head = commitRaw(zw.dir, '.lfs‌config', '[lfs]\n\tfetchexclude = media/**\n');
  assert.match(commitDrift(zw.dir, head, proven(zw.dir)), UNKNOWN);
  const nf = lfsRepo({ files: { 'café.bin': [pointer(MEDIA), MEDIA], 'café.bin': [pointer(MEDIA2), MEDIA2] } });
  assert.match(commitDrift(nf.dir, nf.sha, proven(nf.dir)), UNKNOWN);
});

test('LFS: any filter driver on .lfsconfig makes it undecided (round 8 finding 1)', () => {
  const { dir } = lfsRepo({ attr: 'media/** filter=lfs -text\n.lfsconfig filter=rewrite\n' });
  const head = commitRaw(dir, '.lfsconfig', '[lfs]\n\turl = https://lfs.example.com/repo\n');
  assert.match(commitDrift(dir, head, proven(dir)), UNKNOWN);
});

test('LFS: non-ASCII media names are undecided; full case folding catches ss (round 8 finding 2)', { skip: process.platform === 'win32' || process.platform === 'darwin' }, () => {
  const one = lfsRepo({ files: { 'straße.bin': [pointer(MEDIA), MEDIA] } });
  assert.match(commitDrift(one.dir, one.sha, proven(one.dir)), UNKNOWN);
  const two = lfsRepo({ files: { 'strasse.bin': [pointer(MEDIA), MEDIA], 'straße.txt': ['x\n', 'x\n'] } });
  assert.match(commitDrift(two.dir, two.sha, proven(two.dir)), UNKNOWN); // any non-ASCII name: undecided
  const four = lfsRepo({ files: { 'strasse.bin': [pointer(MEDIA), MEDIA], 'STRA\u1e9eE.bin': ['x\n', 'x\n'] } });
  assert.match(commitDrift(four.dir, four.sha, proven(four.dir)), UNKNOWN); // capital sharp s
  const three = lfsRepo({ files: { 'strasse.bin': [pointer(MEDIA), MEDIA], 'STRAßE.bin': ['x\n', 'x\n'] } });
  assert.match(commitDrift(three.dir, three.sha, proven(three.dir)), UNKNOWN);
});

test('wildcard matching stays fast on patterns built to backtrack (round 8 finding 3)', () => {
  const evil = `${'*a'.repeat(30)}*b`;
  const name = 'a'.repeat(5000);
  const t0 = Date.now();
  assert.equal(isExcluded(name, G(evil)), false);
  const { dir, sha: head } = lfsRepo({ attr: `media/** filter=lfs -text\n${evil} -filter\n` });
  assert.equal(commitDrift(dir, head, proven(dir)), null);
  assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`);
});

test('LFS: a possible 8.3 short name anywhere in the commit is undecided (round 9 finding 2)', () => {
  const { dir, sha: head } = lfsRepo({ files: { 'clip.bin': [pointer(MEDIA), MEDIA], 'CLIP~1.TXT': ['x\n', 'x\n'] } });
  assert.match(commitDrift(dir, head, proven(dir)), UNKNOWN);
});

test('LFS: submodules whose paths differ only in case are undecided (round 9 finding 3)', { skip: process.platform === 'win32' || process.platform === 'darwin' }, () => {
  const mk = (bytes) => {
    const { dir } = lfsRepo({ files: { 'clip.bin': [pointer(bytes), bytes] } });
    return dir;
  };
  const top = gitRepo();
  write(top, 'README.md', 'top\n');
  commit(top, 'top');
  execFileSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', mk(MEDIA), 'Media'], { cwd: top, env: { ...process.env, GIT_LFS_SKIP_SMUDGE: '1' }, stdio: 'pipe' });
  fs.writeFileSync(path.join(top, 'Media/media/clip.bin'), MEDIA);
  execFileSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', mk(MEDIA2), 'media'], { cwd: top, env: { ...process.env, GIT_LFS_SKIP_SMUDGE: '1' }, stdio: 'pipe' });
  fs.writeFileSync(path.join(top, 'media/media/clip.bin'), MEDIA2);
  const head = commit(top, 'subs');
  assert.match(commitDrift(top, head, proven(top)), /may be the same file on some checkouts/);
});

test('LFS: the alias check spans submodules (round 9 finding 3, runnable everywhere)', () => {
  const { dir: src } = lfsRepo();
  const top = gitRepo();
  write(top, 'CLIP~1.TXT', 'x\n');
  commit(top, 'top');
  execFileSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', src, 'vendor'], { cwd: top, env: { ...process.env, GIT_LFS_SKIP_SMUDGE: '1' }, stdio: 'pipe' });
  const head = commit(top, 'sub');
  fs.writeFileSync(path.join(top, 'vendor/media/clip.bin'), MEDIA); // hydrated, as git lfs pull leaves it
  assert.match(commitDrift(top, head, proven(top)), /vendor\/media\/clip\.bin .*may be the same file on some checkouts/);
});

test('LFS: the alias check covers excluded paths too (round 10 finding 1)', () => {
  const { dir: src } = lfsRepo();
  const top = gitRepo();
  write(top, 'CLIP~1.TXT', 'x\n'); // excluded from the proof, still written by a checkout
  commit(top, 'top');
  execFileSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', src, 'vendor'], { cwd: top, env: { ...process.env, GIT_LFS_SKIP_SMUDGE: '1' }, stdio: 'pipe' });
  const head = commit(top, 'sub');
  fs.writeFileSync(path.join(top, 'vendor/media/clip.bin'), MEDIA);
  const ex = ['CLIP~1.TXT'];
  assert.match(commitDrift(top, head, proven(top, ex), ex), /vendor\/media\/clip\.bin .*may be the same file on some checkouts/);
});

test('LFS: a trailing period or space in a name is a possible alias (round 10 finding 2)', { skip: process.platform === 'win32' }, () => {
  const { dir, sha: head } = lfsRepo({ files: { 'clip.bin': [pointer(MEDIA), MEDIA], 'clip.bin.': [pointer(MEDIA2), MEDIA2] } });
  assert.match(commitDrift(dir, head, proven(dir)), UNKNOWN);
});

test('LFS: a match that needs CRLF conversion is refused on an LFS path (round 11 finding 1)', () => {
  const { dir } = lfsRepo({ attr: 'media/** filter=lfs -text\n' });
  const head = commitRaw(dir, 'media/notes.txt', 'a\nb\n');
  fs.writeFileSync(path.join(dir, '.git/info/attributes'), 'media/notes.txt text -filter\n'); // local only
  fs.writeFileSync(path.join(dir, 'media/notes.txt'), 'a\r\nb\r\n');
  assert.match(commitDrift(dir, head, proven(dir)), /media\/notes\.txt matches the commit only after git's CRLF conversion/);
});

test('ordinary repositories with conversion rules still ship, legacy manifests included (round 11 finding 2)', () => {
  const dir = gitRepo();
  write(dir, '.gitattributes', '* text eol=lf\n');
  write(dir, 'README.md', 'LFS pointers start with version https://git-lfs.github.com/spec/v1\n');
  const head = commit(dir, 'plain');
  assert.equal(commitDrift(dir, head, proven(dir)), null);
  assert.equal(commitDrift(dir, head, proven(dir).map((e) => { const c = { ...e }; delete c.size; return c; })), null);
});

test('a proof of only a submodule gitlink is still empty (round 11 finding 3)', () => {
  const src = gitRepo();
  write(src, 'lib.js', 'x\n');
  commit(src, 'lib');
  const top = gitRepo();
  write(top, 'app.js', 'y\n');
  commit(top, 'app');
  git(top, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', src, 'sub');
  const head = commit(top, 'sub');
  const ex = G('**/*');
  assert.match(commitDrift(top, head, proven(top, ex), ex), /covers no files at all/);
});

test('LFS: an excluded submodule leaves LFS matches undecided (round 11 finding 4)', () => {
  const src = gitRepo();
  write(src, 'CLIP~1.TXT', 'x\n');
  commit(src, 'lib');
  const { dir: top } = lfsRepo();
  git(top, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', src, 'vendor');
  const head = commit(top, 'sub');
  const ex = ['vendor/'];
  assert.match(commitDrift(top, head, proven(top, ex), ex), /excludes submodule vendor/);
});

test('a glob with a long run of double stars neither throws nor stalls (round 11 finding 5)', () => {
  assert.equal(isExcluded('clip.bin', G(`${'**/'.repeat(20000)}clip.bin`)), true);
  assert.equal(isExcluded('a/clip.bin', G(`${'**/'.repeat(20000)}x.bin`)), false);
});

test('LFS: an exact match on a path with LFS and a checkout conversion is undecided (round 12 finding 1)', () => {
  const dir = gitRepo();
  write(dir, 'notes.txt', 'a\nb\n');
  commit(dir, 'notes');
  write(dir, '.gitattributes', 'notes.txt filter=lfs text eol=crlf\n');
  git(dir, 'add', '.gitattributes');
  git(dir, 'commit', '-q', '-m', 'rule after the file');
  const head = git(dir, 'rev-parse', 'HEAD');
  assert.match(commitDrift(dir, head, proven(dir)), /notes\.txt matches the commit's blob, but lockin can't decide/);
});

test('rules lockin cannot place only matter where LFS applies (round 12 finding 2)', () => {
  const dir = gitRepo();
  write(dir, '.gitattributes', '[ab].txt text eol=crlf\n# café notes\n');
  write(dir, 'a.txt', 'x\ny\n');
  const head = commit(dir, 'plain');
  assert.equal(commitDrift(dir, head, proven(dir)), null);
  const { dir: l, sha } = lfsRepo({ attr: 'media/** filter=lfs -text\n[ab].txt text eol=crlf\n' });
  assert.equal(commitDrift(l, sha, proven(l)), null); // git places [ab].txt: it never touches the media
});

test('a non-ASCII comment and a nested .LFSCONFIG block nothing (round 13 findings 2, 3)', () => {
  const dir = gitRepo();
  write(dir, '.gitattributes', '# café filter notes\n*.txt text\n');
  write(dir, 'README.md', 'hi\n');
  write(dir, 'docs/.LFSCONFIG', '[lfs]\n\tfetchexclude = *\n');
  const head = commit(dir, 'plain');
  assert.equal(commitDrift(dir, head, proven(dir)), null);
});

test('LFS: exact LFS matches join the cross-repository alias check (round 13 finding 1)', () => {
  const { dir: src } = lfsRepo();
  commitRaw(src, 'media/clip.bin', MEDIA); // the commit holds the real bytes under filter=lfs
  const top = gitRepo();
  write(top, 'CLIP~1.TXT', 'x\n');
  commit(top, 'top');
  execFileSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', src, 'vendor'], { cwd: top, env: { ...process.env, GIT_LFS_SKIP_SMUDGE: '1' }, stdio: 'pipe' });
  const head = commit(top, 'sub');
  assert.match(commitDrift(top, head, proven(top)), /vendor\/media\/clip\.bin .*may be the same file on some checkouts/);
});

test('LFS: a NUL in an attributes file leaves it undecided (round 14 finding 1)', () => {
  const { dir, sha: head } = lfsRepo({ attr: '# x\u0000\nmedia/** filter=lfs -text\n' });
  assert.match(commitDrift(dir, head, proven(dir)), NO_ATTR); // git stops reading at the NUL
});

test('LFS: case-variant config and attributes folders are undecided (round 14 findings 2, 3)', { skip: process.platform === 'win32' || process.platform === 'darwin' }, () => {
  const { dir } = lfsRepo();
  write(dir, '.lfsconfig', '[lfs]\n\turl = https://lfs.example.com/repo\n');
  write(dir, '.LFSCONFIG', '[lfs]\n\tfetchexclude = *.bin\n');
  write(dir, 'media/clip.bin', pointer(MEDIA));
  const head = commit(dir, 'configs');
  fs.writeFileSync(path.join(dir, 'media/clip.bin'), MEDIA);
  assert.match(commitDrift(dir, head, proven(dir)), UNKNOWN);
  const two = gitRepo();
  write(two, 'Assets/.gitattributes', '*.bin filter=lfs -text\n');
  write(two, 'assets/clip.bin', pointer(MEDIA)); // pointer text a case-insensitive checkout may hydrate
  git(two, 'add', 'Assets/.gitattributes');
  const h2 = commitRaw(two, 'assets/clip.bin', pointer(MEDIA));
  assert.match(commitDrift(two, h2, proven(two)), /was proven as Git LFS pointer text/);
});

test('a quoted pattern naming a filter-ish file blocks nothing (round 14 finding 4)', () => {
  const dir = gitRepo();
  write(dir, '.gitattributes', '"filter notes.txt" diff\n');
  write(dir, 'README.md', 'hi\n');
  const head = commit(dir, 'plain');
  assert.equal(commitDrift(dir, head, proven(dir)), null);
});

test('quoted patterns: bad escapes are judged whole, attribute values never count as names (round 15)', () => {
  const { dir, sha: head } = lfsRepo({ attr: 'media/** filter=lfs -text\n"clip.bin -filter diff=\\q"\n' });
  assert.equal(commitDrift(dir, head, proven(dir)), null); // git reads the pattern `"clip.bin` here, which is another file
  const plain = gitRepo();
  write(plain, '.gitattributes', '"release notes.txt" diff=filterlog\n');
  write(plain, 'README.md', 'hi\n');
  const h = commit(plain, 'plain');
  assert.equal(commitDrift(plain, h, proven(plain)), null);
});

test('empty attribute values parse, and a symlinked .gitattributes is read as its link text (round 16)', { skip: process.platform === 'win32' }, () => {
  const plain = gitRepo();
  write(plain, '.gitattributes', '"filter notes.txt" diff=\n');
  write(plain, 'README.md', 'hi\n');
  assert.equal(commitDrift(plain, commit(plain, 'plain'), proven(plain)), null);
  const link = gitRepo();
  write(link, 'config/attributes', '# nothing\n');
  fs.symlinkSync('config/attributes', path.join(link, '.gitattributes'));
  write(link, 'README.md', 'hi\n');
  assert.equal(commitDrift(link, commit(link, 'link'), proven(link)), null);
});

test('an empty attribute value after a quoted name blocks nothing (round 16 finding 2)', () => {
  const plain = gitRepo();
  write(plain, '.gitattributes', '"filter notes.txt" diff=\n');
  write(plain, 'README.md', 'hi\n');
  assert.equal(commitDrift(plain, commit(plain, 'plain'), proven(plain)), null);
});

test('an unplaceable rule that only unsets filter blocks nothing outside LFS (round 17)', () => {
  const plain = gitRepo();
  write(plain, '.gitattributes', 'docs/[ab].txt -filter\n');
  write(plain, 'README.md', 'hi\n');
  assert.equal(commitDrift(plain, commit(plain, 'plain'), proven(plain)), null);
  const { dir, sha: head } = lfsRepo({ attr: 'media/** filter=lfs -text\nmedia/[c]lip.bin -filter\n' });
  assert.match(commitDrift(dir, head, proven(dir)), NO_ATTR); // git places the class: LFS is off there
});

test('a non-ASCII pattern that unsets filter blocks nothing; a comment-only variant leaves its folder undecided (round 18, 39)', () => {
  const plain = gitRepo();
  write(plain, '.gitattributes', 'caf\u00e9.txt -filter\n');
  write(plain, 'README.md', 'hi\n');
  assert.equal(commitDrift(plain, commit(plain, 'plain'), proven(plain)), null);
  const v = gitRepo();
  write(v, 'docs/.GitAttributes', '# documentation\n');
  write(v, 'README.md', 'hi\n');
  assert.match(commitDrift(v, commit(v, 'variant'), proven(v)), /docs\/\.GitAttributes matches the commit's blob, but lockin can't decide/); // round 39: even a comment may be re-encoded into rules
  const { dir, sha: head } = lfsRepo({ attr: 'media/** filter=lfs -text\ncaf\u00e9.bin filter=lfs\n' });
  assert.equal(commitDrift(dir, head, proven(dir)), null); // git places it: another file
});

test('LFS: a long quoted line that sets filter=lfs is never dropped (round 19 finding 1)', () => {
  const dir = gitRepo();
  write(dir, '.gitattributes', `"media/clip.bin"filter=lfs -text${' '.repeat(2001)}\n`);
  git(dir, 'add', '.gitattributes');
  git(dir, 'commit', '-q', '-m', 'attrs');
  const head = commitRaw(dir, 'media/clip.bin', pointer(MEDIA));
  assert.match(commitDrift(dir, head, proven(dir)), /was proven as Git LFS pointer text/);
});

test('a variant attributes file leaves only its own folder undecided (round 19 finding 2, round 39)', () => {
  const v = gitRepo();
  write(v, 'docs/.GitAttributes', '*.txt text=auto\n');
  write(v, 'README.md', 'hi\n');
  assert.match(commitDrift(v, commit(v, 'variant'), proven(v)), /docs\/\.GitAttributes matches the commit's blob, but lockin can't decide/); // its own folder is undecided
});

test('LFS: a carriage return before filter=lfs is a separator, never dropped (round 20 finding 1)', () => {
  const dir = gitRepo();
  write(dir, '.gitattributes', 'media/clip.bin\rfilter=lfs -text\n');
  git(dir, 'add', '.gitattributes');
  git(dir, 'commit', '-q', '-m', 'attrs');
  const head = commitRaw(dir, 'media/clip.bin', pointer(MEDIA));
  assert.match(commitDrift(dir, head, proven(dir)), /was proven as Git LFS pointer text/);
});

test('a comment-only attributes file under a case-colliding folder leaves that folder undecided (round 20 finding 2, round 39)', { skip: process.platform === 'win32' || process.platform === 'darwin' }, () => {
  const dir = gitRepo();
  write(dir, 'Assets/.gitattributes', '# notes\n');
  write(dir, 'assets/readme.txt', 'hi\n');
  assert.match(commitDrift(dir, commit(dir, 'collide'), proven(dir)), /assets\/readme\.txt matches the commit's blob, but lockin can't decide/);
});

test('LFS: ignoreCase matching folds ASCII only, as git does (round 21 finding 1)', { skip: process.platform === 'win32' || process.platform === 'darwin' }, () => {
  const dir = gitRepo();
  write(dir, '.gitattributes', '*.BIN filter=lfs -text\nk*.BIN -filter\n');
  git(dir, 'add', '.gitattributes');
  git(dir, 'commit', '-q', '-m', 'attrs');
  const head = commitRaw(dir, '\u212a.bin', pointer(MEDIA));
  assert.match(commitDrift(dir, head, proven(dir)), /was proven as Git LFS pointer text/);
});

test('a comment after a leading carriage return blocks nothing (round 21 finding 2)', () => {
  const plain = gitRepo();
  write(plain, '.gitattributes', '\r# filter=lfs\n');
  write(plain, 'README.md', 'hi\n');
  assert.equal(commitDrift(plain, commit(plain, 'plain'), proven(plain)), null);
});

test('a quoted non-ASCII name containing filter blocks nothing (round 22 finding 1)', () => {
  const plain = gitRepo();
  write(plain, '.gitattributes', '"caf\u00e9 filter notes.txt" diff\n');
  write(plain, 'README.md', 'hi\n');
  assert.equal(commitDrift(plain, commit(plain, 'plain'), proven(plain)), null);
});

test('thousands of plain text rules stay fast (round 22 finding 2)', () => {
  const dir = gitRepo();
  const n = 3000;
  write(dir, '.gitattributes', Array.from({ length: n }, (_, i) => `f${i}.txt text\n`).join(''));
  for (let i = 0; i < n; i++) fs.writeFileSync(path.join(dir, `f${i}.txt`), `${i}\n`);
  const head = commit(dir, 'many');
  const entries = proven(dir);
  const t0 = Date.now();
  assert.equal(commitDrift(dir, head, entries), null);
  assert.ok(Date.now() - t0 < 20000, `took ${Date.now() - t0} ms`);
});

test('non-ASCII attribute values and out-of-scope variants block nothing; mixed repos stay fast (round 23)', () => {
  const a = gitRepo();
  write(a, '.gitattributes', 'filter.txt label=déjà-vu\n');
  write(a, 'README.md', 'hi\n');
  assert.equal(commitDrift(a, commit(a, 'a'), proven(a)), null);
  const b = gitRepo();
  write(b, 'vendor/.GitAttributes', '*.bin filter=lfs -text\n');
  write(b, 'README.md', 'hi\n');
  const hb = commit(b, 'b');
  const ex = ['vendor/'];
  assert.equal(commitDrift(b, hb, proven(b, ex), ex), null);
  const c = gitRepo();
  const n = 3000;
  write(c, '.gitattributes', `*.bin filter=lfs -text\n${Array.from({ length: n }, (_, i) => `f${i}.txt text\n`).join('')}`);
  for (let i = 0; i < n; i++) fs.writeFileSync(path.join(c, `f${i}.txt`), `${i}\n`);
  const hc = commit(c, 'many');
  const entries = proven(c);
  const t0 = Date.now();
  assert.equal(commitDrift(c, hc, entries), null);
  assert.ok(Date.now() - t0 < 20000, `took ${Date.now() - t0} ms`);
});

test('a variant elsewhere leaves only its folder undecided; a bare non-ASCII pattern blocks nothing (round 24, 39)', () => {
  const { dir } = lfsRepo({ attr: 'media/*.bin filter=lfs -text\n' });
  write(dir, 'vendor/.GitAttributes', '*.txt text\n');
  const head = commitRaw(dir, 'media/clip.bin', MEDIA); // the commit holds the real bytes
  git(dir, 'add', 'vendor/.GitAttributes');
  git(dir, 'commit', '-q', '-m', 'variant');
  assert.match(commitDrift(dir, git(dir, 'rev-parse', 'HEAD'), proven(dir)), /vendor\/\.GitAttributes matches the commit's blob, but lockin can't decide/); // vendor/ is undecided, media/ is not
  assert.ok(head);
  const plain = gitRepo();
  write(plain, '.gitattributes', 'café-filter.txt\n');
  write(plain, 'README.md', 'hi\n');
  assert.equal(commitDrift(plain, commit(plain, 'plain'), proven(plain)), null);
});

test('an invalid line with another filter driver blocks nothing outside LFS (round 25)', () => {
  const plain = gitRepo();
  write(plain, '.gitattributes', '*.xml filter=tidy # formatter, see lfs.md\n');
  write(plain, 'README.md', 'hi\n');
  assert.equal(commitDrift(plain, commit(plain, 'plain'), proven(plain)), null);
  const two = gitRepo();
  write(two, '.gitattributes', '*.xml filter=lfstrip # formatter\n');
  write(two, 'README.md', 'hi\n');
  assert.equal(commitDrift(two, commit(two, 'two'), proven(two)), null);
});

test('LFS: filter=lfs right before a NUL still counts; a BOM before a comment blocks nothing (round 28)', () => {
  const dir = gitRepo();
  write(dir, '.gitattributes', '*.bin -text filter=lfs\u0000');
  git(dir, 'add', '.gitattributes');
  git(dir, 'commit', '-q', '-m', 'attrs');
  const head = commitRaw(dir, 'media/clip.bin', pointer(MEDIA));
  assert.match(commitDrift(dir, head, proven(dir)), /was proven as Git LFS pointer text/);
  const plain = gitRepo();
  write(plain, '.gitattributes', '﻿# Example: filter=lfs -text\n');
  write(plain, 'README.md', 'hi\n');
  assert.equal(commitDrift(plain, commit(plain, 'plain'), proven(plain)), null);
});

test('a NUL after a comment and an invalid line mentioning filter=lfs block nothing (round 29)', () => {
  const a = gitRepo();
  write(a, '.gitattributes', '# Example: filter=lfs -text\n\u0000');
  write(a, 'README.md', 'hi\n');
  assert.equal(commitDrift(a, commit(a, 'a'), proven(a)), null);
  const b = gitRepo();
  write(b, '.gitattributes', '*.txt text # use filter=lfs for media\n');
  write(b, 'README.md', 'hi\n');
  assert.equal(commitDrift(b, commit(b, 'b'), proven(b)), null);
  const c = lfsRepo({ attr: 'media/** filter=lfs -text\n\u0000media/** -filter\n' });
  assert.equal(commitDrift(c.dir, c.sha, proven(c.dir)), null); // git stops reading at the NUL
});

test('builtin_ lines stay undecided; invalid quoted lines, negative patterns and NUL comments block nothing (round 30)', () => {
  const { dir, sha: head } = lfsRepo({ attr: 'media/** filter=lfs -text\nmedia/** -filter builtin_probe\n' });
  assert.match(commitDrift(dir, head, proven(dir)), UNKNOWN);
  for (const attr of ['"*.txt" text # use filter=lfs for media\n', '!*.bin filter=lfs -text\n', '# example\u0000 filter=lfs\n']) {
    const plain = gitRepo();
    write(plain, '.gitattributes', attr);
    write(plain, 'README.md', 'hi\n');
    assert.equal(commitDrift(plain, commit(plain, 'plain'), proven(plain)), null, JSON.stringify(attr));
  }
});

test('ordinary LFS spellings are decided: binary macro, conversion overrides, quoted literal paths (round 31)', () => {
  for (const attr of ['media/** binary filter=lfs\n', '* ident\nmedia/** -ident filter=lfs -text\n', '"media/clip.bin" filter=lfs -text\n']) {
    const { dir, sha: head } = lfsRepo({ attr });
    assert.equal(commitDrift(dir, head, proven(dir)), null, JSON.stringify(attr));
  }
  const redefined = lfsRepo({ attr: '[attr]binary text\nmedia/** binary filter=lfs\n' });
  assert.match(commitDrift(redefined.dir, redefined.sha, proven(redefined.dir)), UNKNOWN);
  const plain = gitRepo();
  write(plain, '.gitattributes', '"art/cover image.png" filter=lfs -text\n');
  write(plain, 'README.md', 'hi\n');
  assert.equal(commitDrift(plain, commit(plain, 'plain'), proven(plain)), null);
});

test('LFS: -text switches off line-ending conversion, so eol beside it changes nothing (git semantics)', () => {
  const { dir, sha: head } = lfsRepo({ attr: 'media/** filter=lfs -text eol=crlf\n' });
  assert.equal(commitDrift(dir, head, proven(dir)), null);
});

test('git decides the attributes: macros, overrides and literal punctuation as git reads them (round 32)', () => {
  const ok = [
    '* text=auto eol=lf\nmedia/** filter=lfs diff=lfs merge=lfs -text\n', // -text switches eol off
    'media/clip@2x.bin filter=lfs -text\nmedia/** filter=lfs -text\n',
    '*.[ch] text\nmedia/** filter=lfs -text\n', // an unrelated rule elsewhere settles nothing on the media
  ];
  for (const attr of ok) {
    const { dir, sha: head } = lfsRepo({ attr });
    assert.equal(commitDrift(dir, head, proven(dir)), null, JSON.stringify(attr));
  }
  const refused = [
    'media/** text binary filter=lfs\n"media/**" -binary\n', // a later -binary leaves text set
    '"[attr]binary" diff\nmedia/** text binary filter=lfs\n', // a quoted redefinition of the macro
  ];
  for (const attr of refused) {
    const { dir, sha: head } = lfsRepo({ attr });
    assert.notEqual(commitDrift(dir, head, proven(dir)), null, JSON.stringify(attr));
  }
});

test('git config and attributes of this process never reach the commit check; comments and patterns are not settings (round 33)', () => {
  const { dir, sha: head } = lfsRepo({ attr: 'other/** filter=lfs -text\n' });
  const ext = tmpDir();
  write(ext, 'attrs', 'media/** filter=lfs -text\n');
  write(ext, 'cfg', `[core]\n\tattributesFile = ${path.join(ext, 'attrs').replace(/\\/g, '/')}\n`);
  const name = process.platform === 'win32' ? 'git_config_global' : 'GIT_CONFIG_GLOBAL';
  const saved = process.env[name];
  process.env[name] = path.join(ext, 'cfg');
  try {
    assert.match(commitDrift(dir, head, proven(dir)), NO_ATTR);
  } finally {
    if (saved === undefined) delete process.env[name]; else process.env[name] = saved;
  }
  for (const attr of ['src/builtin_*.c text\nmedia/** filter=lfs -text\n', '# Use -text instead of text=unset\nmedia/** filter=lfs -text\n']) {
    const r = lfsRepo({ attr });
    assert.equal(commitDrift(r.dir, r.sha, proven(r.dir)), null, JSON.stringify(attr));
  }
  for (const attr of ['media/** filter=lfs -text builtin_x\n', 'media/** filter=lfs -text text=unset\n']) {
    const r = lfsRepo({ attr });
    assert.match(commitDrift(r.dir, r.sha, proven(r.dir)), UNKNOWN, JSON.stringify(attr));
  }
});

test('lfs in comments decides nothing; a quoted line with a rejected escape is scanned whole (round 34)', () => {
  const plain = gitRepo();
  write(plain, '.gitattributes', '* text=auto\n# Run git lfs install before adding media: filter=lfs -text\n');
  write(plain, 'README.md', 'hi\n');
  assert.equal(commitDrift(plain, commit(plain, 'plain'), proven(plain)), null);
  const r = lfsRepo({ attr: 'media/** filter=lfs -text\n"* filter=lfs text=unset eol=crlf note=\\q"\n' });
  assert.match(commitDrift(r.dir, r.sha, proven(r.dir)), UNKNOWN);
});

test('a valid quoted file name is not a setting; a variant-folder rule may reach LFS through a quoted macro (round 35)', () => {
  const ok = lfsRepo({ attr: '"docs/Using builtin_objectmode.md" text\nmedia/** filter=lfs -text\n' });
  assert.equal(commitDrift(ok.dir, ok.sha, proven(ok.dir)), null);
  const v = gitRepo();
  write(v, '.gitattributes', '"[attr]asset" filter=lfs -text\n');
  write(v, 'media/clip.bin', 'version https://git-lfs.github.com/spec/v1\noid sha256:' + '0'.repeat(64) + '\nsize 5\n');
  write(v, 'variant.txt', 'clip.bin asset\n'); // committed as Media/.gitattributes only, never on disk
  git(v, 'add', '.gitattributes');
  git(v, 'update-index', '--add', '--cacheinfo', `100644,${git(v, 'hash-object', '-w', '--no-filters', 'media/clip.bin').trim()},media/clip.bin`);
  git(v, 'update-index', '--add', '--cacheinfo', `100644,${git(v, 'hash-object', '-w', '--no-filters', 'variant.txt').trim()},Media/.gitattributes`);
  fs.rmSync(path.join(v, 'variant.txt'));
  git(v, 'commit', '-q', '-m', 'variant');
  const ex = ['.git', 'Media/.gitattributes'];
  assert.match(commitDrift(v, git(v, 'rev-parse', 'HEAD').trim(), proven(v, ex), ex), /was proven as Git LFS pointer text/); // without the quoted macro: accepted
});

// A root macro and a case-variant Media/.gitattributes (kept only in git) that invokes it for media/clip.bin.
function variantMacroRepo(rootAttr, variantAttr = 'clip.bin asset\n') {
  const v = gitRepo();
  write(v, '.gitattributes', rootAttr);
  write(v, 'media/clip.bin', 'version https://git-lfs.github.com/spec/v1\noid sha256:' + '0'.repeat(64) + '\nsize 5\n');
  write(v, 'variant.txt', variantAttr);
  git(v, 'add', '.gitattributes');
  git(v, 'update-index', '--add', '--cacheinfo', `100644,${git(v, 'hash-object', '-w', '--no-filters', 'media/clip.bin').trim()},media/clip.bin`);
  git(v, 'update-index', '--add', '--cacheinfo', `100644,${git(v, 'hash-object', '-w', '--no-filters', 'variant.txt').trim()},Media/.gitattributes`);
  fs.rmSync(path.join(v, 'variant.txt'));
  git(v, 'commit', '-q', '-m', 'variant');
  return v;
}

test('an escaped macro name still counts as a macro that may set LFS (round 36)', () => {
  const v = variantMacroRepo('"\\133attr]asset" filter=lfs -text\n');
  const ex = ['.git', 'Media/.gitattributes'];
  assert.match(commitDrift(v, git(v, 'rev-parse', 'HEAD').trim(), proven(v, ex), ex), /was proven as Git LFS pointer text/);
});

test('a closing quote after a NUL is not read: git splits the rule at the first blank (round 36)', { skip: process.platform === 'win32' && 'a quote in a file name' }, () => {
  const dir = gitRepo();
  write(dir, '.gitattributes', '"clip.bin filter=lfs -text\u0000"\n');
  write(dir, '"clip.bin', 'version https://git-lfs.github.com/spec/v1\noid sha256:' + '0'.repeat(64) + '\nsize 5\n');
  git(dir, 'add', '.gitattributes');
  git(dir, 'update-index', '--add', '--cacheinfo', `100644,${git(dir, 'hash-object', '-w', '--no-filters', '"clip.bin').trim()},"clip.bin`);
  git(dir, 'commit', '-q', '-m', 'nul');
  assert.match(commitDrift(dir, git(dir, 'rev-parse', 'HEAD').trim(), proven(dir)), /was proven as Git LFS pointer text/);
});

test('a variant file that unsets a macro, or sets LFS after a NUL, leaves its folder undecided (round 37)', () => {
  const ex = ['.git', 'Media/.gitattributes'];
  const cases = [
    ['[attr]plain -filter\n*.bin filter=lfs -text\n*.bin plain\n', 'clip.bin -plain\n'],
    ['*.png filter=lfs -text\n', '# note\u0000\nclip.bin filter=lfs -text\n'],
  ];
  for (const [root, variant] of cases) {
    const v = variantMacroRepo(root, variant);
    assert.match(commitDrift(v, git(v, 'rev-parse', 'HEAD').trim(), proven(v, ex), ex), /was proven as Git LFS pointer text/, JSON.stringify(variant));
  }
});

test('a variant may add ident or acquire filter=lfs at checkout: its folder is undecided (round 38, 39)', () => {
  const ex = ['.git', 'Media/.gitattributes'];
  const v = variantMacroRepo('*.png filter=lfs -text\n', 'clip.bin filter=lfs -text ident\n');
  fs.writeFileSync(path.join(v, 'media/clip.bin'), '$Id$\n');
  const head = commitRaw(v, 'media/clip.bin', '$Id$\n');
  assert.match(commitDrift(v, head, proven(v, ex), ex), UNKNOWN);
  const d = gitRepo();
  write(d, 'docs/.GitAttributes', '*.txt text=auto\n');
  write(d, 'docs/readme.txt', 'a\nb\n');
  const c = commit(d, 'variant');
  fs.writeFileSync(path.join(d, '.git/info/attributes'), 'docs/readme.txt text\n'); // local only: the proof sees git convert it
  fs.writeFileSync(path.join(d, 'docs/readme.txt'), 'a\r\nb\r\n');
  assert.match(commitDrift(d, c, proven(d)), /docs\/readme\.txt matches the commit only after git's CRLF conversion/); // a variant's folder is undecided even where nothing says lfs (round 39: re-encoding)
});

test('paths under a case-colliding variant folder are refused (round 38)', () => {
  const v = gitRepo();
  write(v, '.gitattributes', '*.png filter=lfs -text\n');
  write(v, 'media/clip.bin', 'one\n');
  write(v, 'variant.txt', '*.bin filter=lfs -text\n');
  write(v, 'other.txt', 'two\n');
  git(v, 'add', '.gitattributes', 'media/clip.bin');
  git(v, 'update-index', '--add', '--cacheinfo', `100644,${git(v, 'hash-object', '-w', '--no-filters', 'variant.txt').trim()},Media/.gitattributes`);
  git(v, 'update-index', '--add', '--cacheinfo', `100644,${git(v, 'hash-object', '-w', '--no-filters', 'other.txt').trim()},media/Clip.bin`);
  fs.rmSync(path.join(v, 'variant.txt'));
  fs.rmSync(path.join(v, 'other.txt'));
  git(v, 'commit', '-q', '-m', 'collide');
  const ex = ['.git', 'Media/.gitattributes', 'media/Clip.bin'];
  assert.match(commitDrift(v, git(v, 'rev-parse', 'HEAD').trim(), proven(v, ex), ex), /media\/clip\.bin matches the commit's blob, but lockin can't decide/);
});

test('a variant attributes file holding only a newline still leaves its folder undecided (round 40)', () => {
  const v = gitRepo();
  write(v, 'docs/.GitAttributes', '\n');
  write(v, 'docs/clip.bin', 'hi\n');
  assert.match(commitDrift(v, commit(v, 'nl'), proven(v)), /docs\/clip\.bin matches the commit's blob, but lockin can't decide/);
});

test('a value that merely ends in =unset is not a state spelled as a value (round 41)', () => {
  const ok = lfsRepo({ attr: '*.dat annex.largefiles=metadata=status=unset\nmedia/** filter=lfs -text\n' });
  assert.equal(commitDrift(ok.dir, ok.sha, proven(ok.dir)), null);
  const drv = lfsRepo({ attr: '*.set diff=set\nmedia/** filter=lfs -text\n' }); // round 42: a driver named set
  assert.equal(commitDrift(drv.dir, drv.sha, proven(drv.dir)), null);
  const mac = lfsRepo({ attr: '[attr]m text=unset\nmedia/** filter=lfs -text\n' }); // a macro body counts
  assert.match(commitDrift(mac.dir, mac.sha, proven(mac.dir)), UNKNOWN);
  const bad = lfsRepo({ attr: 'media/** filter=lfs -text\n*.dat text=unset\n' });
  assert.match(commitDrift(bad.dir, bad.sha, proven(bad.dir)), UNKNOWN);
});

test('builtin_ inside an attribute value is no attribute name (round 43)', () => {
  const ok = lfsRepo({ attr: '*.dat metadata={"builtin_kind":"asset"}\nmedia/** filter=lfs -text\n' });
  assert.equal(commitDrift(ok.dir, ok.sha, proven(ok.dir)), null);
  const bad = lfsRepo({ attr: '*.dat builtin_kind=asset\nmedia/** filter=lfs -text\n' });
  assert.match(commitDrift(bad.dir, bad.sha, proven(bad.dir)), UNKNOWN);
});
