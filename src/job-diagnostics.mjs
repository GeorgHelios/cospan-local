import fs from 'node:fs';
import { boundSnapshot } from './observation.mjs';
import { getDriver } from './drivers/index.mjs';
import { DEFAULT_SEND_TIMEOUT, durationToMs, JOB_EXIT_CODES, MAX_BACKGROUND_MS } from './cli-args.mjs';
import { findJob, liveJobStatus, repoRoot, resolveJob } from './job-store.mjs';
import { readTextRetry } from './state-lock.mjs';

export function isTimeoutReason(reason) {
  return reason === 'response_timeout' || reason === 'hard_timeout';
}

export function readTail(file, limit = 8192) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, limit));
    fs.readSync(fd, buffer, 0, buffer.length, Math.max(0, size - buffer.length));
    return buffer.toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function timeoutRecovery(job) {
  const previous = durationToMs(job.timeout) || durationToMs(DEFAULT_SEND_TIMEOUT);
  const next = Math.min(previous * 2, MAX_BACKGROUND_MS);
  const suggested = next % 60000 === 0 ? `${next / 60000}m` : `${Math.round(next / 1000)}s`;
  const hasConv = Boolean(job.conversation_id);
  return {
    requires_user_confirmation: true,
    suggested_timeout: suggested,
    continue: hasConv ? `cospan-local continue --id ${job.id} --wait --timeout ${suggested} --prompt "Continue"` : null,
    restart: `cospan-local restart ${job.id} --wait --timeout ${suggested}`,
  };
}

export function buildCrashHint(job, status, logBytes) {
  if (status !== 'crashed') return null;
  if (!job.worker_started_at && (logBytes === 0 || logBytes === null)) {
    return (
      'Detached worker terminated before initialization (common on Windows when the parent shell exits inside a Job Object). ' +
      'Use `cospan-local run --to ...` or `cospan-local send --wait --to ...` so the worker runs inside the active command lifecycle.'
    );
  }
  return 'Worker process exited unexpectedly before writing a final status. Inspect log_file or rerun with `cospan-local restart <job-id> --wait`.';
}

export function diagnosticPacket(job) {
  let logBytes = null;
  try {
    logBytes = fs.statSync(job.log_file).size;
  } catch {}
  const status = liveJobStatus(job);
  const hint = buildCrashHint(job, status, logBytes);
  return {
    job_id: job.id,
    target: job.target,
    profile_id: job.profile_id || null,
    task_type: job.task_type || null,
    plan_id: job.plan_id || null,
    subtask_id: job.subtask_id || null,
    readonly: Boolean(job.readonly),
    cwd: job.cwd || process.cwd(),
    status,
    started_at: job.started_at,
    worker_started_at: job.worker_started_at || null,
    finished_at: job.finished_at || null,
    pid: job.pid,
    log_bytes: logBytes,
    result_exists: Boolean(job.result_file && fs.existsSync(job.result_file)),
    log_file: job.log_file,
    events_file: job.events_file || null,
    conversation_id: job.conversation_id || null,
    model: job.model || null,
    effort: job.effort || null,
    speed: job.speed || 'standard',
    ...(hint ? { hint } : {}),
    ...(job.native ? { native: job.native } : {}),
    recovery: isTimeoutReason(job.reason) ? timeoutRecovery(job) : null,
  };
}

export function readObservation(job) {
  let snapshot = {
    recent_activities: [],
    latest_text: null,
    last_event_at: null,
    warnings: ['No activity record is available for this job yet.'],
  };
  try {
    snapshot = JSON.parse(readTextRetry(job.progress_file));
  } catch {}
  return boundSnapshot({
    ...snapshot,
    job_id: job.id,
    target: job.target,
    task_type: job.task_type || null,
    readonly: Boolean(job.readonly),
    status: liveJobStatus(job),
    started_at: job.started_at,
    observed_at: new Date().toISOString(),
    elapsed_seconds: Math.max(0, Math.round((Date.now() - Date.parse(job.started_at)) / 1000)),
    details: {
      raw_output: job.events_file || null,
      diagnostics: job.log_file,
      result: job.result_file,
    },
  });
}

export function readTerminalObservation(job, status) {
  let final = {};
  try {
    final = JSON.parse(readTextRetry(job.result_file + '.status.json'));
  } catch {}
  const finishedAt = job.finished_at || final.finished_at || null;
  const endMs = Date.parse(finishedAt) || Date.now();
  return boundSnapshot({
    job_id: job.id,
    target: job.target,
    task_type: job.task_type || null,
    readonly: Boolean(job.readonly),
    status,
    started_at: job.started_at,
    finished_at: finishedAt,
    observed_at: new Date().toISOString(),
    elapsed_seconds: Math.max(0, Math.round((endMs - Date.parse(job.started_at)) / 1000)),
    result_file: job.result_file,
    result_available: fs.existsSync(job.result_file),
  });
}

export function writeSettledJobResponse(initialJob, status) {
  let job = initialJob;
  if (job.status === 'running') {
    try {
      job = { ...job, ...JSON.parse(readTextRetry(job.result_file + '.status.json')) };
    } catch {}
  }
  const accessLabel = job.readonly ? 'readonly' : 'writable';
  let resumeCmd = null;
  try {
    resumeCmd = getDriver(job.target).humanResumeCommand?.(job.conversation_id) || null;
  } catch {}
  if (fs.existsSync(job.result_file)) {
    const typeTag = job.task_type ? `, task_type=${job.task_type}` : '';
    const speedTag = job.speed && job.speed !== 'standard' ? `, speed=${job.speed}` : '';
    process.stdout.write(
      `# Job ${job.id} (target=${job.target}${typeTag}, ${accessLabel}, model=${job.model || 'default'}` +
        (job.effort ? `, effort=${job.effort}` : '') +
        `${speedTag}, status=${status}` +
        (job.conversation_id ? `, session=${job.conversation_id}` : '') +
        `)\n` +
        (resumeCmd ? `<!-- interactive_resume: ${resumeCmd} -->\n` : '') +
        `\n`
    );
    const body = readTextRetry(job.result_file);
    process.stdout.write(body);
    return body.endsWith('\n');
  }
  process.stdout.write(`Job ${job.id} (${job.target}) finished with status ${status} and no stored result.\n`);
  process.stdout.write(JSON.stringify(diagnosticPacket(job), null, 2) + '\n');
  return true;
}

export function renderJobResponse(initial, { observeOnly = false, root = repoRoot() } = {}) {
  const resolved = resolveJob(initial.id, root);
  let job = resolved.job;
  const jobRoot = resolved.root;
  let status = liveJobStatus(job);
  if (status === 'running') {
    const snapshot = readObservation(job);
    job = findJob(job.id, jobRoot);
    status = liveJobStatus(job);
    if (status === 'running') {
      process.stdout.write(JSON.stringify(snapshot) + '\n');
      process.exitCode = 2;
      return;
    }
  }
  if (observeOnly) {
    process.stdout.write(JSON.stringify(readTerminalObservation(job, status)) + '\n');
    process.exitCode = JOB_EXIT_CODES[status] ?? 1;
    return;
  }
  writeSettledJobResponse(job, status);
  process.exitCode = JOB_EXIT_CODES[status] ?? 1;
}
