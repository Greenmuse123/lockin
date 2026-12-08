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
    const abs = path.resolve(cwd, cmd); // relative commands resolve against the repo, not the caller
    return fs.existsSync(abs) ? abs : null;
  }
  const dirs = (env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  const exts = _platform.win32
    ? ['', ...(env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').map((e) => e.toLowerCase())]
    : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, cmd + ext);
      try {
        if (fs.statSync(candidate).isFile()) {
          // On Windows an extensionless match (e.g. an sh shim) is not runnable; prefer a real extension.
          if (_platform.win32 && ext === '' && !/\.(exe|com|bat|cmd)$/i.test(candidate)) continue;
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
  // Only the exact form npm's cmd-shim writes: the interpreter is node, and the script is followed by
  // nothing but %*. Any other wrapper (fixed flags, another interpreter) keeps the restricted cmd.exe path.
  const lines = text.split(/\r?\n/);
  const interp = lines.some((l) => /^\s*SET\s+"_prog=(node|%dp0%\\node\.exe)"\s*$/i.test(l));
  if (!interp) return null;
  const runs = lines.filter((l) => l.includes('%*'));
  if (runs.length !== 1) return null;
  const m = runs[0].match(/(?:^|&)\s*"%_prog%"\s+"%dp0%\\([^"%]+\.[cm]?js)"\s+%\*\s*$/i);
  if (!m) return null;
  const rel = m[1];
  const script = path.join(path.dirname(shimPath), ...rel.split('\\'));
  return fs.existsSync(script) ? script : null;
}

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
    const script = unwrapNpmShim(resolved);
    if (script) return { file: process.execPath, args: [script, ...args], verbatim: false, display };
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

/**
 * Run argv. Resolves { code, stdout, stderr, timedOut, fullStdout } with bounded stdout/stderr.
 * `tee` streams child output to the given writable streams as it arrives.
 */
export function runArgv(argv, { cwd = process.cwd(), input = null, timeoutSec = 600, env = process.env, tee = null } = {}) {
  const plan = planSpawn(argv, env, cwd);
  return new Promise((resolve) => {
    const child = spawn(plan.file, plan.args, {
      cwd,
      env,
      shell: false,
      windowsVerbatimArguments: plan.verbatim,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const out = [];
    const err = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 3000).unref();
    }, timeoutSec * 1000);
    child.stdout.on('data', (d) => { out.push(d); if (tee) tee.stdout.write(d); });
    child.stderr.on('data', (d) => { err.push(d); if (tee) tee.stderr.write(d); });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: 127, stdout: '', stderr: String(e.message), timedOut, display: plan.display, fullStdout: '' });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const full = Buffer.concat(out);
      resolve({
        code: code ?? (signal ? 128 : 1),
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
