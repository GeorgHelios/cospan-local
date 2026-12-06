import fs from 'node:fs';
import { collectUniqueWaitIds, waitForBatchJobs } from '../batch-wait.mjs';
import { processIdentity } from '../process-tree.mjs';
import {
  DEFAULT_WAIT_TIMEOUT,
  die,
  durationToMs,
  JOB_EXIT_CODES,
  parseTailLines,
  resolveCommandCwd,
} from '../cli-args.mjs';
import { readTail, renderJobResponse } from '../job-diagnostics.mjs';
import {
  findJob,
  liveJobStatus,
  loadState,
  lookupJob,
  pidAlive,
  reconcileDeadJobs,
  refreshJobs,
  repoRoot,
  resolveJob,
  updateState,
} from '../job-store.mjs';
import { readTextRetry } from '../state-lock.mjs';

function tailLinesOfText(text, count) {
  if (!text || !count) return text || '';
  const lines = String(text).split(/\r?\n/);
  return lines.slice(-count).join('\n');
}

export async function cmdWait(opts) {
  const ids = collectUniqueWaitIds(opts);
  const timeout = opts.timeout || DEFAULT_WAIT_TIMEOUT;
  const budget = durationToMs(timeout);
  if (!Number.isFinite(budget) || budget < 0) die(`invalid --timeout "${timeout}"`);

  let jobRoot = repoRoot(resolveCommandCwd(opts));
  if (ids.length > 1) return waitForBatchJobs(ids, { root: jobRoot, budget });
  const id = ids[0] || null;
  const findTarget = () => {
    const found = lookupJob(id, jobRoot);
    if (found) jobRoot = found.root;
    return found?.job || null;
  };
  let job = findTarget();
  if (!job) die(id ? `no job "${id}" in this repository` : 'no cospan-local jobs recorded');

  const pollMs = 200;
  const start = Date.now();
  let status = liveJobStatus(job);
  while (status === 'running' && Date.now() - start < budget) {
    await new Promise((r) => setTimeout(r, Math.min(pollMs, budget - (Date.now() - start))));
    job = findTarget();
    if (!job) die('job record disappeared from state.json');
    status = liveJobStatus(job);
  }
  return renderJobResponse(job, { root: jobRoot });
}

export function cmdObserve(opts) {
  const id = opts._[0] || opts.id || null;
  const tailLines = parseTailLines(opts.tail);
  const { job, root } = resolveJob(id, repoRoot(resolveCommandCwd(opts)));
  if (tailLines) {
    const status = liveJobStatus(job);
    const logTail = job.log_file ? tailLinesOfText(readTail(job.log_file, 65536), tailLines) : '';
    const eventsTail =
      job.events_file && fs.existsSync(job.events_file)
        ? tailLinesOfText(readTail(job.events_file, 65536), tailLines)
        : '';
    const payload = {
      job_id: job.id,
      target: job.target,
      status,
      tail_lines: tailLines,
      log_tail: logTail,
      events_tail: eventsTail,
    };
    process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
    process.exitCode = JOB_EXIT_CODES[status] ?? 1;
    return;
  }
  renderJobResponse(job, { observeOnly: true, root });
}

export function cmdResult(opts) {
  const root = repoRoot(resolveCommandCwd(opts));
  const id = opts._[0] || opts.id || null;
  const tailLines = parseTailLines(opts.tail);
  let jobRoot = root;
  let job = null;
  if (id) {
    const found = lookupJob(id, root);
    if (found) {
      job = { ...found.job, status: liveJobStatus(found.job) };
      jobRoot = found.root;
    }
  } else {
    const state = loadState(root);
    refreshJobs(state);
    job = [...(state.jobs || [])].reverse().find((j) => j.status !== 'running') || null;
  }
  if (!job) die(id ? `no job "${id}" in this repository` : 'no finished jobs');
  if (job.status === 'running') die(`job ${job.id} is still running`);
  if (!fs.existsSync(job.result_file)) die(`job ${job.id} (${job.status}) has no stored result`);
  if (tailLines) {
    const body = readTextRetry(job.result_file);
    process.stdout.write(tailLinesOfText(body, tailLines).trimEnd() + '\n');
    process.exitCode = job.status === 'attention' ? 5 : 0;
    return;
  }
  renderJobResponse(job, { root: jobRoot });
  process.exitCode = job.status === 'attention' ? 5 : 0;
}

export function cmdStatus(opts) {
  const root = repoRoot(resolveCommandCwd(opts));
  const id = opts._[0] || opts.id || null;
  const tailLines = parseTailLines(opts.tail);
  if (id) {
    const found = lookupJob(id, root);
    if (!found) die(`no job "${id}" in this repository`);
    const job = { ...found.job, status: liveJobStatus(found.job) };
    if (tailLines) {
      job.log_tail = job.log_file ? tailLinesOfText(readTail(job.log_file, 65536), tailLines) : '';
    }
    process.stdout.write(JSON.stringify(job, null, 2) + '\n');
    process.exitCode = JOB_EXIT_CODES[job.status] ?? 1;
    return;
  }
  const state = loadState(root);
  refreshJobs(state);
  const allJobs = state.jobs || [];
  const jobs = tailLines ? allJobs.slice(-tailLines) : allJobs;
  if (opts.json) {
    process.stdout.write(JSON.stringify({ jobs }, null, 2) + '\n');
    return;
  }
  if (!jobs.length) {
    process.stdout.write('No cospan-local jobs recorded in this repository.\n');
    return;
  }
  const shown = tailLines ? jobs : jobs.slice(-20);
  process.stdout.write('id | type | target | model | effort | speed | status\n');
  for (const j of shown) {
    process.stdout.write(
      `${j.id} | ${j.task_type || '-'} | ${j.target} | ${j.model || 'default'} | ` +
        `${j.effort || 'default'} | ${j.speed || 'standard'} | ${j.status}\n`
    );
  }
}

export function cmdClean(opts) {
  const root = repoRoot(resolveCommandCwd(opts));
  const summary = reconcileDeadJobs(root, {
    removeCrashed: Boolean(opts.crashed),
    removeAllEnded: Boolean(opts.all),
  });
  if (opts.json) {
    process.stdout.write(JSON.stringify({ ok: true, workspace: root, ...summary }, null, 2) + '\n');
    return;
  }
  process.stdout.write(
    `Cleaned workspace ${root}: reconciled=${summary.reconciled}, removed=${summary.removed}, remaining=${summary.total ?? 0}\n`
  );
}

export function requestSafeJobCancellation(id, root, { getProcessIdentity = processIdentity } = {}) {
  const preJob = (loadState(root).jobs || []).find((j) => j.id === id) || null;
  const preChecked =
    preJob?.worker_identity && liveJobStatus(preJob) === 'running'
      ? { pid: preJob.pid, identity: getProcessIdentity(preJob.pid) }
      : null;
  return updateState((state) => {
    const targetJob = state.jobs?.find((j) => j.id === id);
    if (!targetJob) return { ok: false, notFound: true, status: null, error: `no job "${id}"` };
    const status = liveJobStatus(targetJob);
    if (status !== 'running') return { ok: true, changed: false, job: targetJob, status };
    if (!targetJob.spec_file) return { ok: false, status, error: 'job has no spec_file' };
    if (targetJob.worker_identity) {
      const current = preChecked && preChecked.pid === targetJob.pid ? preChecked.identity : null;
      if (targetJob.worker_identity.pid !== targetJob.pid || (current && targetJob.worker_identity.born !== current.born)) {
        return { ok: false, status, error: 'worker identity mismatch' };
      }
    }
    targetJob.cancel_requested_at ||= new Date().toISOString();
    fs.writeFileSync(targetJob.spec_file + '.cancel', targetJob.cancel_requested_at);
    return { ok: true, changed: true, job: targetJob, status };
  }, root);
}

export function terminateVerifiedWorker(job) {
  if (!job.worker_started_at || !job.worker_identity || process.platform === 'win32') return;
  const current = processIdentity(job.pid);
  if (current && current.pid === job.worker_identity.pid && current.born === job.worker_identity.born) {
    try {
      process.kill(current.pid, 'SIGTERM');
    } catch {}
  }
}

export async function cmdCancel(opts) {
  const id = opts._[0] || opts.id;
  if (!id) die('`cancel` requires a job id');
  const found = lookupJob(id, repoRoot(resolveCommandCwd(opts)));
  if (!found) die(`no job "${id}" in this repository`);
  const res = requestSafeJobCancellation(id, found.root);
  if (!res.ok) die(res.error);
  if (!res.changed) {
    process.stdout.write(`Job ${id} is not running (status: ${res.status}).\n`);
    return;
  }
  terminateVerifiedWorker(res.job);
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const current = findJob(id, found.root);
    const status = liveJobStatus(current);
    if (status === 'canceled' && !pidAlive(current.pid)) {
      process.stdout.write(`Canceled job ${id}.\n`);
      return;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  process.stdout.write(`Cancellation requested for job ${id}.\n`);
}
