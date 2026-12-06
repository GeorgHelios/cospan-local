import fs from 'node:fs';
import path from 'node:path';

export const PACKAGE_VERSION = '1.2.0';
export const MAX_INLINE_BYTES = 512 * 1024;
export const MAX_BACKGROUND_MS = 120 * 60 * 1000;
export const MAX_RETAINED_JOBS = 80;
export const DEFAULT_SEND_TIMEOUT = '60m';
export const DEFAULT_ASK_TIMEOUT = '2m';
export const DEFAULT_WAIT_TIMEOUT = '100s';

export const JOB_EXIT_CODES = {
  done: 0,
  running: 2,
  error: 3,
  crashed: 3,
  canceled: 4,
  attention: 5,
};

let inWorker = false;

export function setWorkerMode(active) {
  inWorker = Boolean(active);
}

export function die(msg, code = 1) {
  if (inWorker) throw new Error(msg);
  process.stderr.write(`cospan-local error: ${msg}\n`);
  throw Object.assign(new Error(msg), { exitCode: code, alreadyPrinted: true });
}

const DURATION_UNITS_MS = {
  ms: 1,
  s: 1000,
  m: 60 * 1000,
  h: 3600 * 1000,
};

export function durationToMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return NaN;
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/i.exec(raw.trim());
  if (!m) return NaN;
  const unit = (m[2] || 's').toLowerCase();
  return Math.round(Number(m[1]) * DURATION_UNITS_MS[unit]);
}

const VALUE_FLAGS = new Set([
  '--to',
  '--profile',
  '--task-type',
  '--plan',
  '--subtask',
  '--title',
  '--goal',
  '--subtasks-file',
  '--subtasks-json',
  '--id',
  '--job',
  '--model',
  '--effort',
  '--speed',
  '--timeout',
  '--prompt',
  '--prompt-file',
  '--host',
  '--config',
  '--port',
  '--cwd',
  '-C',
  '--tail',
]);

const BOOL_FLAGS = new Set([
  '--readonly',
  '--writable',
  '--restricted',
  '--unrestricted',
  '--full-access',
  '--fast',
  '--no-fast',
  '--ultrafast',
  '--wait',
  '-w',
  '--raw',
  '--last',
  '--stdin',
  '--json',
  '--force',
  '--crashed',
  '--all',
  '--init',
  '--reset',
  '--help',
  '-h',
  '--version',
  '-v',
]);

const BOOL_FLAG_ALIASES = {
  '-h': 'help',
  '--help': 'help',
  '-v': 'version',
  '--version': 'version',
  '-w': 'wait',
  '--wait': 'wait',
  '--full-access': 'unrestricted',
  '--unrestricted': 'unrestricted',
  '--no-fast': 'noFast',
};

const VALUE_FLAG_ALIASES = {
  '-C': 'cwd',
  '--prompt-file': 'promptFile',
  '--task-type': 'taskType',
  '--subtasks-file': 'subtasksFile',
  '--subtasks-json': 'subtasksJson',
  '--job': 'id',
};

function assignBoolFlag(opts, token) {
  const key = BOOL_FLAG_ALIASES[token] || token.slice(2);
  opts[key] = true;
}

function assignValueFlag(opts, flag, val) {
  const key = VALUE_FLAG_ALIASES[flag] || flag.slice(2);
  opts[key] = val;
}

function tryConsumeInlineValueFlag(opts, token) {
  if (!token.startsWith('--') || !token.includes('=')) return false;
  const eq = token.indexOf('=');
  const flag = token.slice(0, eq);
  if (!VALUE_FLAGS.has(flag)) return false;
  assignValueFlag(opts, flag, token.slice(eq + 1));
  return true;
}

export function parseCliArgs(argv) {
  const opts = { _: [] };
  const hasSubcmd = argv.length > 0 && !argv[0].startsWith('-');
  const subcmd = hasSubcmd ? argv[0] : null;
  let i = hasSubcmd ? 1 : 0;

  while (i < argv.length) {
    const token = argv[i];
    if (token === '--') {
      opts._.push(...argv.slice(i + 1));
      break;
    }
    if (BOOL_FLAGS.has(token)) {
      assignBoolFlag(opts, token);
      i += 1;
      continue;
    }
    if (VALUE_FLAGS.has(token)) {
      if (i + 1 >= argv.length) die(`${token} requires a value`);
      assignValueFlag(opts, token, argv[i + 1]);
      i += 2;
      continue;
    }
    if (tryConsumeInlineValueFlag(opts, token)) {
      i += 1;
      continue;
    }
    if (token.startsWith('-')) {
      die(`unknown flag "${token}" (run \`cospan-local --help\`)`);
    }
    opts._.push(token);
    i += 1;
  }
  return { subcmd, opts };
}

export function validatePermissionsFlags(opts) {
  if (opts.restricted && opts.unrestricted) die('cannot combine `--restricted` and `--unrestricted`');
  if (opts.readonly && opts.writable) die('cannot combine `--readonly` and `--writable`');
  const speedCount = [opts.speed !== undefined, opts.fast, opts.noFast, opts.ultrafast].filter(Boolean).length;
  if (speedCount > 1) die('specify only one of `--speed`, `--fast`, `--no-fast`, or `--ultrafast`');
}

export function pickExplicitSpeed(opts) {
  if (opts.speed !== undefined) return String(opts.speed).toLowerCase();
  if (opts.ultrafast) return 'ultrafast';
  if (opts.fast) return 'fast';
  if (opts.noFast) return 'standard';
  return undefined;
}

function loadRawPromptText(opts) {
  if (opts.prompt !== undefined) return String(opts.prompt);
  if (opts.promptFile !== undefined) {
    try {
      return fs.readFileSync(opts.promptFile, 'utf8');
    } catch (err) {
      die(`cannot read --prompt-file "${opts.promptFile}": ${err.message}`);
    }
  }
  return fs.readFileSync(0, 'utf8');
}

export function readTaskPrompt(opts) {
  const sources = [
    opts.prompt !== undefined,
    opts.promptFile !== undefined,
    Boolean(opts.stdin),
  ].filter(Boolean).length;
  if (sources === 0) die('task prompt required: pass `--prompt`, `--prompt-file`, or `--stdin`');
  if (sources > 1) die('pass only ONE of `--prompt`, `--prompt-file`, or `--stdin`');
  const text = loadRawPromptText(opts);
  if (!text.trim()) die('task prompt cannot be empty');
  if (Buffer.byteLength(text, 'utf8') > MAX_INLINE_BYTES) {
    die(`task prompt exceeds ${MAX_INLINE_BYTES} bytes ceiling`);
  }
  return text;
}

export function validateSendTimeout(rawTimeout) {
  const timeout = rawTimeout || DEFAULT_SEND_TIMEOUT;
  const ms = durationToMs(timeout);
  if (!Number.isFinite(ms) || ms <= 0) die(`invalid --timeout "${timeout}"`);
  if (ms > MAX_BACKGROUND_MS) die(`--timeout "${timeout}" exceeds maximum 120m ceiling`);
  return timeout;
}

export function resolveCommandCwd(opts) {
  if (!opts?.cwd) return process.cwd();
  const resolved = path.resolve(String(opts.cwd));
  if (!fs.existsSync(resolved)) {
    die(`--cwd directory does not exist: "${resolved}"`);
  }
  const stat = fs.statSync(resolved);
  return stat.isFile() ? path.dirname(resolved) : resolved;
}

export function parseTailLines(rawTail) {
  if (rawTail === undefined || rawTail === null || rawTail === '') return null;
  const n = Number.parseInt(String(rawTail), 10);
  if (!Number.isFinite(n) || n <= 0) die(`invalid --tail "${rawTail}" (expected positive integer)`);
  return Math.min(n, 2000);
}

export function pickExplicitPermission(opts, fallback = null) {
  if (opts.restricted) return 'restricted';
  if (opts.unrestricted) return 'unrestricted';
  return fallback;
}

export function printHelp() {
  const lines = [
    `cospan-local v${PACKAGE_VERSION} — Localized Multi-Harness Orchestration`,
    '',
    'Usage:',
    '  cospan-local route [--cwd <dir>] [--json]    # Inspect live harness profiles (model/effort/speed)',
    '  cospan-local run --to <codex[:profile]|dsh|claude> [--cwd <dir>] [--task-type <label>] [--readonly|--writable]',
    '    [--plan <id>] [--subtask <id>] [--title "<t>"] [--model <m>] [--effort <e>]',
    '    [--speed <inherit|standard|fast|ultrafast>] [--timeout <dur>] (--prompt <t> | --prompt-file <p> | --stdin) [--json]',
    '                                                 # Recommended on Windows: runs & waits in-process (immune to Job Object termination)',
    '  cospan-local send --to <codex[:profile]|...> [--wait] [--cwd <dir>] ...',
    '                                                 # Async dispatch (pass --wait to run & wait in-process)',
    '  cospan-local dispatch --to <harness> ...       # Alias of send',
    '  cospan-local plan create --goal "<goal>" (--subtasks-json <json> | --subtasks-file <path>) [--cwd <dir>] [--json]',
    '  cospan-local plan list [--cwd <dir>] [--json]',
    '  cospan-local wait [<job-id>...] [--cwd <dir>] [--timeout <dur>]',
    '  cospan-local observe [<job-id>] [--cwd <dir>] [--tail <lines>]',
    '  cospan-local result [<job-id>] [--cwd <dir>] [--tail <lines>]',
    '  cospan-local continue (--id <job-id> | --last [--to <target>]) [--wait] [--cwd <dir>] [--speed <s>] --prompt "<t>"',
    '  cospan-local restart <job-id> [--wait] [--cwd <dir>] [--timeout <dur>]',
    '  cospan-local cancel <job-id> [--cwd <dir>]',
    '  cospan-local status [<job-id>] [--cwd <dir>] [--tail <lines>] [--json]',
    '  cospan-local clean [--crashed | --all] [--cwd <dir>] [--json]',
    '  cospan-local ask --to <target[:profile]> [--cwd <dir>] [--model <m>] [--effort <e>] [--speed <s>] --prompt "<q>"',
    '  cospan-local config [--cwd <dir>] [--reset] [--json]',
    '  cospan-local doctor [--cwd <dir>] [--json]',
    '  cospan-local install [--host agy] [--json]',
    '  cospan-local serve [--port <port>]',
    '',
  ];
  process.stdout.write(lines.join('\n'));
}
