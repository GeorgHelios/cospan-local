import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { createParser, excerpt, boundSnapshot } from './observation.mjs';
import { replaceFile } from './state-lock.mjs';
import {
  isInspectionUnavailable,
  matchesProcessIdentity,
  processTable,
  stopExecution,
  tree,
} from './process-tree.mjs';

export { processIdentity, processTable, stopExecution, tree } from './process-tree.mjs';

export function atomicJSON(file, value) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(value) + '\n');
  replaceFile(tmp, file);
}

function createDescendantTracker(getChildPid) {
  let root = null;
  const tracked = new Map();
  const track = () => {
    const rows = processTable();
    if (!rows) return null;
    for (const [pid, old] of tracked) {
      if (!rows.some((row) => row.pid === pid && row.born === old.born)) tracked.delete(pid);
    }
    const childPid = getChildPid();
    if (!root && childPid) root = rows.find((row) => row.pid === childPid) || null;
    if (matchesProcessIdentity(rows, root)) {
      for (const row of tree(root.pid, rows)) tracked.set(row.pid, row);
    }
    if (root && !rows.some((row) => row.pid === root.pid && row.born !== root.born)) {
      for (const row of rows) {
        if (row.pid !== root.pid && row.group === root.pid) tracked.set(row.pid, row);
      }
    }
    return rows;
  };
  return { track, getRoot: () => root, getKnown: () => [...tracked.values()] };
}

async function drainChildStreams(child, closed, session, displayName) {
  let drainTimer;
  const drained = await Promise.race([
    closed.then(() => true),
    new Promise((resolve) => {
      drainTimer = setTimeout(() => resolve(false), 500);
    }),
  ]);
  clearTimeout(drainTimer);
  if (!drained) {
    session.warn(`${displayName} exited with open pipes; output drain bounded.`);
    child.stdout.destroy();
    child.stderr.destroy();
  }
}

function spawnTargetChild(binary, args, { cwd, env, stdinText, windowsVerbatimArguments = false }) {
  const child = spawn(binary, args, {
    cwd,
    env,
    detached: process.platform !== 'win32',
    windowsHide: true,
    windowsVerbatimArguments: Boolean(windowsVerbatimArguments),
    stdio: [stdinText !== null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
  if (stdinText !== null && child.stdin) {
    child.stdin.on('error', () => {});
    child.stdin.end(stdinText, 'utf8');
  }
  return child;
}

export async function runStreaming(opts) {
  const {
    driver,
    binary,
    args,
    stdinText = null,
    cwd,
    env = process.env,
    job,
    budget,
    signal,
    update,
    conversation,
    onStderrChunk = (chunk) => process.stderr.write(chunk),
  } = opts;
  const rawFd = fs.openSync(job.events_file, 'a');
  const session = driver.createStreamSession({ onConversation: conversation });
  const state = {
    exitCode: null,
    stderr: '',
    stdoutTail: '',
    lastPublish: 0,
    child: null,
    deadline: null,
    publishTimer: null,
    trackingTimer: null,
    stopping: null,
    reason: null,
    spawnError: null,
    streamError: null,
  };
  const procTracker = createDescendantTracker(() => state.child?.pid);

  const publish = () => {
    state.lastPublish = Date.now();
    atomicJSON(
      job.progress_file,
      boundSnapshot({ job_id: job.id, target: driver.id, ...session.snapshot() })
    );
  };
  const cleanup = async (initialRows = null) => {
    if (!procTracker.getRoot() && state.child?.exitCode === null && state.child.signalCode === null) {
      state.child.kill('SIGTERM');
    }
    let rows = initialRows;
    const table = () => {
      const first = rows;
      rows = null;
      return first || processTable();
    };
    await stopExecution(procTracker.getRoot(), procTracker.getKnown(), table);
    if (state.child?.exitCode === null && state.child.signalCode === null) state.child.kill('SIGKILL');
  };
  const stop = (why) => {
    if (why === 'canceled') state.reason = why;
    if (state.stopping) return;
    state.reason = why;
    clearInterval(state.trackingTimer);
    state.stopping = cleanup(procTracker.track());
  };
  const abort = () => stop('canceled');
  const safely = (action) => {
    try {
      action();
    } catch (error) {
      state.streamError ||= error;
      stop('stream_error');
    }
  };

  try {
    publish();
    state.child = spawnTargetChild(binary, args, {
      cwd,
      env,
      stdinText,
      windowsVerbatimArguments: opts.windowsVerbatimArguments,
    });
    const exited = new Promise((resolve) => {
      state.child.once('error', (error) => {
        state.spawnError = error;
        resolve({ exit: null, killedSignal: null });
      });
      state.child.once('exit', (exit, killedSignal) => resolve({ exit, killedSignal }));
    });
    const closed = new Promise((resolve) => state.child.once('close', resolve));
    const parser = createParser(
      (event) => {
        if (session.acceptEvent(event) && state.child?.exitCode === null) procTracker.track();
        if (Date.now() - state.lastPublish >= 100) publish();
        else if (!state.publishTimer) {
          state.publishTimer = setTimeout(() => {
            state.publishTimer = null;
            safely(publish);
          }, 100);
        }
      },
      session.warn,
      64 * 1024 * 1024
    );
    state.child.stdout.on('data', (chunk) =>
      safely(() => {
        fs.writeSync(rawFd, chunk);
        state.stdoutTail = excerpt(state.stdoutTail + chunk.toString('utf8'), 8192, true).text;
        parser.write(chunk);
      })
    );
    state.child.stderr.on('data', (chunk) =>
      safely(() => {
        onStderrChunk(chunk);
        session.writeStderr(chunk);
        state.stderr = excerpt(state.stderr + chunk.toString('utf8'), 8192, true).text;
      })
    );
    procTracker.track();
    state.trackingTimer = setInterval(procTracker.track, process.platform === 'win32' ? 5000 : 1000);
    const startedAt = Date.now();
    const hardDeadline = startedAt + Math.max(0, budget);
    update({
      target_pid: state.child.pid,
      execution_started_at: new Date(startedAt).toISOString(),
      hard_deadline_at: new Date(hardDeadline).toISOString(),
    });
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    state.deadline = setTimeout(() => stop('hard_timeout'), Math.max(0, hardDeadline - Date.now()));

    const outcome = await exited;
    state.exitCode = outcome.exit;
    clearTimeout(state.deadline);
    clearInterval(state.trackingTimer);
    if (!state.stopping) state.stopping = cleanup(procTracker.track());
    await state.stopping;
    await drainChildStreams(state.child, closed, session, driver.displayName);
    safely(() => parser.end());
    const finalized = session.finalize(state.exitCode);
    clearTimeout(state.publishTimer);
    if (isInspectionUnavailable() && state.reason) {
      session.warn('Process-tree inspection unavailable in sandbox.');
    }
    publish();

    if (state.streamError) {
      throw Object.assign(state.streamError, { reason: 'stream_error', native: finalized.native });
    }
    const hasResponse =
      typeof finalized.payload?.response === 'string' && Boolean(finalized.payload.response.trim());
    if (state.reason && !(state.reason === 'hard_timeout' && hasResponse)) {
      const msg = state.reason === 'hard_timeout' ? 'Worker hard execution limit reached.' : 'Execution canceled.';
      throw Object.assign(new Error(msg), { reason: state.reason, native: finalized.native });
    }
    if (state.spawnError) {
      throw Object.assign(
        new Error(`failed to launch ${driver.id} (${binary}): ${state.spawnError.message}`),
        { reason: 'launch_error', native: finalized.native }
      );
    }
    if (finalized.streamFailure) {
      throw Object.assign(new Error(finalized.streamFailure), {
        reason: 'target_error',
        native: finalized.native,
      });
    }
    if (!finalized.payload) {
      throw Object.assign(
        new Error(
          `${driver.id} did not return a parseable JSON result (exit ${outcome.exit}). stderr: ${state.stderr || '(empty)'}`
        ),
        { reason: 'missing_result', native: finalized.native }
      );
    }
    return {
      payload: finalized.payload,
      stderr: state.stderr,
      exit: outcome.exit ?? 1,
      observationWarnings: session.snapshot().warnings,
      native: finalized.native,
    };
  } catch (error) {
    if (!state.stopping && state.child?.pid) await cleanup();
    if (!error.native) {
      try {
        error.native = session.finalize(state.exitCode).native;
      } catch {}
    }
    throw error;
  } finally {
    clearInterval(state.trackingTimer);
    clearTimeout(state.deadline);
    clearTimeout(state.publishTimer);
    signal.removeEventListener('abort', abort);
    fs.closeSync(rawFd);
  }
}
