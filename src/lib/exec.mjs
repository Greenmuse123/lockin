// Run argv arrays without a shell. The prompt or any untrusted text travels over stdin only.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { LockinError } from './core.mjs';

const SAFE_ARG = /^[A-Za-z0-9_./:=@,+-]+$/;
const KEEP = 2048;

// Exported for tests: lets the Windows shim paths be exercised on any OS.
export const _platform = { win32: process.platform === 'win32' };

export function resolveCommand(cmd, env = process.env, cwd = process.cwd()) {
  if (cmd === 'node') return process.execPath;
  if (cmd.includes('/') || cmd.includes('\\')) {
    // Relative commands resolve against the repo, not the caller. POSIX applies `..` after links, so there
    // the spelling is kept (joined as text) for both the check and the launch; Windows applies it as text.
    const abs = _platform.win32 ? path.resolve(cwd, cmd) : cmd.startsWith('/') ? cmd : `${cwd}/${cmd}`;
    return fs.existsSync(abs) ? abs : null;
  }
  return searchPath(cmd, env, cwd);
}

/**
 * The first match for `cmd` on PATH (with PATHEXT on Windows), as an absolute path. Never the current
 * directory. A relative PATH entry is read against `cwd`, the folder the command will run in, so the file
 * checked is the file launched wherever lockin itself was started.
 */
export function searchPath(cmd, env = process.env, cwd = process.cwd()) {
  const dirs = (env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  const exts = _platform.win32
    ? ['', ...(env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').map((e) => e.toLowerCase())]
    : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      // POSIX applies `..` after the links before it, so the path is joined as text and never normalized:
      // the kernel walks it exactly as the launch will. Windows applies `..` as text, as path.resolve does.
      const candidate = _platform.win32 ? path.resolve(cwd, dir, cmd + ext) : `${dir.startsWith('/') ? dir : `${cwd}/${dir}`}/${cmd}`;
      try {
        if (fs.statSync(candidate).isFile()) {
          // On Windows an extensionless match (e.g. an sh shim) is not runnable; prefer a real extension.
          if (_platform.win32 && ext === '' && !/\.(exe|com|bat|cmd)$/i.test(candidate)) continue;
          // A file this user may not execute is skipped, as a shell would, not reported as found.
          if (!_platform.win32) fs.accessSync(candidate, fs.constants.X_OK);
          return candidate;
        }
      } catch {
        /* not here */
      }
    }
  }
  return null;
}

/**
 * npm writes .cmd shims that just run `node <script> %*`. Running that script with node directly
 * avoids cmd.exe entirely, so any argument is safe. Returns the script path or null.
 */
export function unwrapNpmShim(shimPath) {
  let text;
  try {
    text = fs.readFileSync(shimPath, 'utf8');
  } catch {
    return null;
  }
  // Only the complete template npm's cmd-shim writes, line for line: node (or the node.exe beside the
  // shim) runs one script with nothing but %*. Anything else (fixed flags, environment changes, another
  // interpreter, extra commands) keeps the restricted cmd.exe path.
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const last = lines.pop();
  if (lines.length !== NPM_SHIM_HEAD.length || lines.some((l, i) => l.toLowerCase() !== NPM_SHIM_HEAD[i].toLowerCase())) return null;
  const m = String(last).match(/^endLocal & goto #_undefined_# 2>NUL \|\| title %COMSPEC% & "%_prog%" {1,2}"%dp0%\\([^"%!^&|<>()]+\.[cm]?js)" %\*$/i);
  if (!m) return null;
  const dir = path.dirname(shimPath);
  const script = path.join(dir, ...m[1].split('\\'));
  if (!fs.existsSync(script)) return null;
  // The shim prefers a node.exe next to itself; otherwise it runs whatever "node" is on PATH.
  const local = path.join(dir, 'node.exe');
  return { script, node: fs.existsSync(local) ? local : null };
}

const NPM_SHIM_HEAD = [
  '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0',
  'IF EXIST "%dp0%\\node.exe" (', 'SET "_prog=%dp0%\\node.exe"', ') ELSE (', 'SET "_prog=node"', 'SET PATHEXT=%PATHEXT:;.JS;=;%', ')',
];

/** Build the actual spawn call. */
export function planSpawn(argv, env = process.env, cwd = process.cwd()) {
  if (!Array.isArray(argv) || argv.length === 0 || argv.some((a) => typeof a !== 'string')) {
    throw new LockinError(`command must be a non-empty array of strings, got ${JSON.stringify(argv)}`, 'E_ARGV');
  }
  const [cmd, ...args] = argv;
  if (!SAFE_ARG.test(cmd) && !path.isAbsolute(cmd)) {
    throw new LockinError(`unsafe command name: ${cmd}`, 'E_UNSAFE_ARG');
  }
  const resolved = resolveCommand(cmd, env, cwd);
  if (!resolved) {
    throw new LockinError(`command not found: ${cmd}`, 'E_NOT_FOUND', `install ${cmd} or fix the command`);
  }
  const display = argv.join(' ');
  if (_platform.win32 && /\.(cmd|bat)$/i.test(resolved)) {
    const shim = unwrapNpmShim(resolved);
    if (shim) {
      // As the shim would: its own node.exe, else "node" from PATH (this ignores the current directory,
      // which cmd.exe would also search; a repo-local node.exe is never run). No silent substitutes.
      let node = shim.node;
      if (!node) {
        const onPath = searchPath('node', env, cwd);
        if (!onPath) throw new LockinError(`${path.basename(resolved)} runs "node" from PATH, and there is none`, 'E_NOT_FOUND', 'install Node.js or put node.exe on PATH');
        if (!/\.(exe|com)$/i.test(onPath)) {
          throw new LockinError(
            `${path.basename(resolved)} would run node through ${onPath}, a wrapper lockin cannot run without a shell`,
            'E_UNSAFE_ARG',
            `put node.exe first on PATH, or set the adapter to "cmd": "node", "args": ["${shim.script.replace(/\\/g, '/')}", ...]`,
          );
        }
        node = onPath;
      }
      return { file: node, args: [shim.script, ...args], verbatim: false, display };
    }
    // A non-npm batch file can only run through cmd.exe, so nothing shell-active may reach it.
    if (/["%!^&|<>()]/.test(resolved)) {
      throw new LockinError(`refusing to run a .cmd/.bat file whose path has shell metacharacters: ${resolved}`, 'E_UNSAFE_ARG');
    }
    const bad = args.find((a) => !SAFE_ARG.test(a));
    if (bad !== undefined) {
      throw new LockinError(
        `refusing to pass "${bad}" through cmd.exe to ${path.basename(resolved)} (only [A-Za-z0-9_./:=@,+-] is allowed for non-npm batch files)`,
        'E_UNSAFE_ARG',
        'call the underlying program directly, e.g. ["node", "path/to/script.js", ...]',
      );
    }
    return {
      file: env.ComSpec || process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', `""${resolved}" ${args.join(' ')}"`],
      verbatim: true,
      display,
    };
  }
  return { file: resolved, args, verbatim: false, display };
}

function bounded(buf) {
  const s = buf.toString('utf8');
  if (s.length <= KEEP * 2) return s;
  return `${s.slice(0, KEEP)}\n…[${s.length - KEEP * 2} chars elided]…\n${s.slice(-KEEP)}`;
}

// Process groups of the runs in progress (POSIX). They are not in lockin's own group, so a Ctrl-C at the
// terminal does not reach them: lockin forwards SIGINT/SIGTERM/SIGHUP to each, waits a bounded grace period,
// kills whatever is left of those groups (a worker may catch the signal and keep going), then exits as
// interrupted. From the first signal on, no run resolves (nothing records a cancelled command as evidence)
// and no new command starts; a second signal kills the groups at once.
const running = new Set();
const EXIT_SIGNALS = { SIGINT: 2, SIGTERM: 15, SIGHUP: 1 };
/** How long the first signal waits before killing what is left (tests lengthen it). */
export const _shutdown = { graceMs: 2000 };
let stopping = null; // { status, groups } once a signal arrived
const killGroups = (groups, s) => { for (const pid of groups) { try { process.kill(-pid, s); } catch { /* already gone */ } } };
function forward(sig) {
  if (stopping) {
    killGroups(stopping.groups, 'SIGKILL');
    process.exit(stopping.status);
  }
  stopping = { status: 128 + EXIT_SIGNALS[sig], groups: [...running] };
  // Whatever else ends the process meanwhile, it ends as interrupted.
  process.on('exit', () => { process.exitCode = stopping.status; });
  killGroups(stopping.groups, sig);
  setTimeout(() => { killGroups(stopping.groups, 'SIGKILL'); process.exit(stopping.status); }, _shutdown.graceMs);
}
function track(pid) {
  if (!running.size) for (const sig of Object.keys(EXIT_SIGNALS)) process.on(sig, forward);
  running.add(pid);
}
function untrack(pid) {
  // During shutdown the handlers stay, so a second signal still reaches `forward`.
  if (!running.delete(pid) || running.size || stopping) return;
  for (const sig of Object.keys(EXIT_SIGNALS)) process.off(sig, forward);
}
/** True once lockin is shutting down after a signal. */
export const shuttingDown = () => Boolean(stopping);

/**
 * Run argv. Resolves { code, stdout, stderr, timedOut, fullStdout } with bounded stdout/stderr.
 * `tee` streams child output to the given writable streams as it arrives. `plan` is a planSpawn result the
 * caller already made (and recorded against), so the command is not looked up a second time.
 */
export function runArgv(argv, { cwd = process.cwd(), input = null, timeoutSec = 600, env = process.env, tee = null, plan: planned = null } = {}) {
  const plan = planned ?? planSpawn(argv, env, cwd);
  // Shutting down: start nothing, and never report back (the caller must not record anything).
  if (stopping) return new Promise(() => {});
  return new Promise((resolve0) => {
    const posix = process.platform !== 'win32';
    // `spawnFailed` marks a command the OS never started (not executable, wrong file type): it ran nothing,
    // so callers must not treat it as a run that failed.
    const neverStarted = (e) => resolve0({ code: 127, stdout: '', stderr: String(e.message), timedOut: false, spawnFailed: true, display: plan.display, fullStdout: '' });
    let child;
    try {
      child = spawn(plan.file, plan.args, {
        cwd,
        env,
        shell: false,
        windowsVerbatimArguments: plan.verbatim,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        // On POSIX the child leads its own process group, so the timeout reaches the workers it starts.
        detached: posix,
      });
    } catch (e) {
      neverStarted(e);
      return;
    }
    let settled = false;
    if (posix && child.pid) track(child.pid);
    const resolve = (v) => {
      if (settled) return;
      settled = true;
      if (posix && child.pid) untrack(child.pid);
      if (!stopping) resolve0(v); // an interrupted run never reports a result
    };
    const out = [];
    const err = [];
    let timedOut = false;
    const signal = (sig) => {
      try {
        if (posix && child.pid) process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch { /* already gone */ }
    };
    // A worker that outlives the child can keep its output pipes open: after the grace period the run
    // ends anyway, with what was read so far.
    const finish = () => {
      child.stdout.destroy();
      child.stderr.destroy();
      const full = Buffer.concat(out);
      resolve({ code: 124, stdout: bounded(full), stderr: bounded(Buffer.concat(err)), timedOut, display: plan.display, fullStdout: full.toString('utf8') });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      signal('SIGTERM');
      setTimeout(() => signal('SIGKILL'), 3000).unref();
      setTimeout(finish, 5000).unref();
    }, timeoutSec * 1000);
    child.stdout.on('data', (d) => { out.push(d); if (tee) tee.stdout.write(d); });
    child.stderr.on('data', (d) => { err.push(d); if (tee) tee.stderr.write(d); });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: 127, stdout: '', stderr: String(e.message), timedOut, spawnFailed: !child.pid, display: plan.display, fullStdout: '' });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const full = Buffer.concat(out);
      resolve({
        // A run stopped by the timeout failed, even if the child caught the signal and exited 0.
        code: timedOut && !code ? 124 : code ?? (signal ? 128 : 1),
        stdout: bounded(full),
        stderr: bounded(Buffer.concat(err)),
        timedOut,
        display: plan.display,
        fullStdout: full.toString('utf8'),
      });
    });
    child.stdin.on('error', () => {}); // child may exit before reading stdin
    if (input !== null) child.stdin.end(input);
    else child.stdin.end();
  });
}
