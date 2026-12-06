import {
  die,
  durationToMs,
  JOB_EXIT_CODES,
  PACKAGE_VERSION,
  parseCliArgs,
  printHelp,
} from './cli-args.mjs';
import { cmdConfig, cmdDoctor, cmdInstall, cmdServe } from './commands/admin.mjs';
import { cmdAsk, cmdContinue, cmdDispatch, cmdRestart, cmdRun, cmdSend } from './commands/dispatch.mjs';
import { cmdCancel, cmdClean, cmdObserve, cmdResult, cmdStatus, cmdWait } from './commands/lifecycle.mjs';
import { cmdPlan, cmdRoute } from './commands/orchestrate.mjs';
import { repoRoot, workspaceStateDir } from './job-store.mjs';
import { cmdWorker } from './job-worker.mjs';

export { durationToMs, JOB_EXIT_CODES, parseCliArgs, repoRoot, workspaceStateDir };

const SUBCOMMAND_HANDLERS = {
  run: cmdRun,
  dispatch: cmdDispatch,
  send: cmdSend,
  route: cmdRoute,
  plan: cmdPlan,
  ask: cmdAsk,
  continue: cmdContinue,
  wait: cmdWait,
  observe: cmdObserve,
  result: cmdResult,
  cancel: cmdCancel,
  clean: cmdClean,
  restart: cmdRestart,
  status: cmdStatus,
  config: cmdConfig,
  doctor: cmdDoctor,
  install: cmdInstall,
  serve: cmdServe,
  _worker: (opts) => cmdWorker(opts._[0]),
};

export async function main(argv = process.argv.slice(2)) {
  try {
    const { subcmd, opts } = parseCliArgs(argv);
    if (opts.version) {
      process.stdout.write(`cospan-local ${PACKAGE_VERSION}\n`);
      return;
    }
    if (!subcmd || subcmd === 'help' || opts.help) {
      printHelp();
      return;
    }
    const handler = Object.prototype.hasOwnProperty.call(SUBCOMMAND_HANDLERS, subcmd)
      ? SUBCOMMAND_HANDLERS[subcmd]
      : null;
    if (!handler) die(`unknown subcommand "${subcmd}" (run \`cospan-local --help\`)`);
    await handler(opts);
  } catch (error) {
    if (!error?.alreadyPrinted) {
      process.stderr.write(`cospan-local error: ${error?.message || error}\n`);
    }
    process.exitCode = error?.exitCode ?? 1;
  }
}
