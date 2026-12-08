// lockin CLI entry. Every command returns an exit code; nothing calls process.exit directly.
import readline from 'node:readline';
import { LockinError } from './lib/core.mjs';
import * as runCmds from './commands/run.mjs';
import * as factoryCmds from './commands/factory.mjs';
import { dispatch } from './commands/dispatch.mjs';

export const VERSION = '0.1.0';

const BOOLEAN_FLAGS = new Set(['quick', 
  'all', 'brief', 'json', 'dry-run', 'force', 'self-test', 'smoke', 'git', 'claude', 'upgrade', 'help', 'version', 'gemini',
  'ci', 'staged',
]);

export function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { positional.push(...argv.slice(i + 1)); break; }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const key = eq === -1 ? a.slice(2) : a.slice(2, eq);
      if (eq !== -1) flags[key] = a.slice(eq + 1);
      else if (BOOLEAN_FLAGS.has(key)) flags[key] = true;
      else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) flags[key] = argv[++i];
      else flags[key] = true;
    } else if (a === '-h') flags.help = true;
    else positional.push(a);
  }
  return { positional, flags };
}

const COMMANDS = {
  init: factoryCmds.init,
  new: runCmds.newRun,
  status: runCmds.status,
  context: factoryCmds.context,
  gate: runCmds.gate,
  approve: runCmds.approve,
  verify: runCmds.verify,
  prove: runCmds.prove,
  check: factoryCmds.check,
  learn: factoryCmds.learn,
  dispatch,
  doctor: factoryCmds.doctor,
  hooks: factoryCmds.hooks,
  guard: factoryCmds.guard,
  rewind: runCmds.rewind,
};

export const HELP = `lockin ${VERSION}: a verifiable software factory for coding agents

  init [--dir D] [--adapters claude,codex] [--gemini] [--ci] [--upgrade]
                         install the factory into a repo (non-destructive)
  new "<title>"          start a run at 01-grill
  new --quick "<title>"  a small change: starts at 03-slice (no grill, spec, retro)
  status [--all] [--brief] [--json]
                         where the run is and what to do next
  context [--stage S] [--slice ID]
                         print the scoped, byte-budgeted context for a stage
  gate                   check the current stage; advance when it passes
  approve                human sign-off at 01-grill and 05-prove (needs a terminal)
  rewind <stage> [--why "..."]
                         reopen a passed stage (it and every later gate must pass again)
  verify [--slice ID]    run a slice's verify commands; records RED/GREEN
  prove                  rerun every slice and fingerprint the tree (05-prove)
  check [--self-test] [--json] [--staged]
                         run built-in and learned checks (pre-commit adds --staged, CI)
  learn <id> --why "..." turn a correction into a check (starts as a failing stub)
  dispatch <role> [--slice ID] [--dry-run]
                         send the scoped prompt to the model configured for a role
  doctor [--smoke]       diagnose setup; --smoke pings each configured model
  hooks install [--git] [--claude]
                         install the git pre-commit and Claude Code guard hooks

Common: --run <id> picks a run other than the current one.
Docs: README.md and DOCTRINE.md in the lockin repo.`;

function defaultIo() {
  return {
    cwd: process.cwd(),
    env: process.env,
    out: (s) => process.stdout.write(s + '\n'),
    err: (s) => process.stderr.write(s + '\n'),
    stdout: process.stdout,
    stderr: process.stderr,
    isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    readStdin: () => new Promise((resolve) => {
      if (process.stdin.isTTY) return resolve('');
      let data = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (d) => { data += d; });
      process.stdin.on('end', () => resolve(data));
    }),
    prompt: (q) => new Promise((resolve) => {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      rl.question(q, (a) => { rl.close(); resolve(a); });
    }),
  };
}

export async function main(argv, ioOverrides = {}) {
  const io = { ...defaultIo(), ...ioOverrides };
  const { positional, flags } = parseArgs(argv);
  const [name, ...rest] = positional;
  if (flags.version) { io.out(VERSION); return 0; }
  if (!name || flags.help || name === 'help') { io.out(HELP); return name || flags.help ? 0 : 1; }
  const cmd = COMMANDS[name];
  if (!cmd) { io.err(`lockin: unknown command "${name}"\n\n${HELP}`); return 1; }
  try {
    return (await cmd({ args: rest, flags, io })) ?? 0;
  } catch (e) {
    if (e instanceof LockinError) {
      io.err(`lockin ${name}: ${e.message}`);
      if (e.fix) io.err(`  fix: ${e.fix}`);
      return 1;
    }
    io.err(`lockin ${name}: unexpected error: ${e.stack || e.message}`);
    return 1;
  }
}
