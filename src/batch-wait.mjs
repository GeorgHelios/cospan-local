import { die, JOB_EXIT_CODES } from './cli-args.mjs';
import { writeSettledJobResponse } from './job-diagnostics.mjs';
import { liveJobStatus, loadState, lookupJob } from './job-store.mjs';
import { bytes, excerpt } from './observation.mjs';
import { readTextRetry } from './state-lock.mjs';

const BATCH_SUMMARY_MAX_BYTES = 8192;
const BATCH_EXIT_SEVERITY = { 0: 0, 5: 1, 4: 2, 3: 3, 1: 4 };

export function collectUniqueWaitIds(opts) {
  const raw = [];
  if (opts.id) raw.push(opts.id);
  if (Array.isArray(opts._)) raw.push(...opts._);
  const seen = new Set();
  const ids = [];
  for (const token of raw) {
    const id = String(token || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

export function computeBatchExitCode(statuses) {
  let worstCode = 0;
  let worstSeverity = -1;
  for (const status of statuses) {
    const code = JOB_EXIT_CODES[status] ?? 1;
    const severity = BATCH_EXIT_SEVERITY[code] ?? 4;
    if (severity > worstSeverity) {
      worstSeverity = severity;
      worstCode = code;
    }
  }
  return worstCode;
}

function readJsonSafe(filePath) {
  if (!filePath) return null;
  try {
    return JSON.parse(readTextRetry(filePath));
  } catch {
    return null;
  }
}

export function buildBatchRunningSummary(entries) {
  const completedIds = [];
  const pendingIds = [];
  const jobs = [];
  for (const { job, status } of entries) {
    if (status === 'running') pendingIds.push(job.id);
    else completedIds.push(job.id);
    const progress = status === 'running' ? readJsonSafe(job.progress_file) : null;
    jobs.push({
      job_id: job.id,
      target: job.target,
      task_type: job.task_type || null,
      status,
      phase: progress?.phase || null,
    });
  }
  const summary = {
    status: 'running',
    observed_at: new Date().toISOString(),
    completed_ids: completedIds,
    pending_ids: pendingIds,
    jobs,
  };
  if (bytes(summary) + 1 <= BATCH_SUMMARY_MAX_BYTES) return summary;
  return {
    status: 'running',
    completed_ids: completedIds.slice(0, 20),
    pending_ids: pendingIds.slice(0, 20),
    truncated: true,
    note: excerpt(`Waiting on ${pendingIds.length}/${entries.length} jobs.`, 120).text,
  };
}

function readBatchEntries(ids, rootsById, defaultRoot) {
  const stateByRoot = new Map();
  const jobsForRoot = (targetRoot) => {
    if (!stateByRoot.has(targetRoot)) stateByRoot.set(targetRoot, loadState(targetRoot).jobs || []);
    return stateByRoot.get(targetRoot);
  };
  return ids.map((id) => {
    const knownRoot = rootsById.get(id);
    let job = knownRoot ? jobsForRoot(knownRoot).find((j) => j.id === id) || null : null;
    if (!job && !knownRoot) {
      const found = lookupJob(id, defaultRoot);
      if (found) {
        rootsById.set(id, found.root);
        job = found.job;
      }
    }
    if (!job) die(`no job "${id}" in this repository`);
    return { id, job, status: liveJobStatus(job) };
  });
}

export async function waitForBatchJobs(ids, { root, budget, pollMs = 200 }) {
  const rootsById = new Map();
  let entries = readBatchEntries(ids, rootsById, root);
  const start = Date.now();
  while (entries.some((e) => e.status === 'running') && Date.now() - start < budget) {
    await new Promise((r) => setTimeout(r, Math.min(pollMs, budget - (Date.now() - start))));
    entries = readBatchEntries(ids, rootsById, root);
  }
  entries = readBatchEntries(ids, rootsById, root);
  if (entries.some((e) => e.status === 'running')) {
    process.stdout.write(JSON.stringify(buildBatchRunningSummary(entries)) + '\n');
    process.exitCode = 2;
    return;
  }
  let prevEndedWithNewline = true;
  for (let i = 0; i < entries.length; i++) {
    if (i > 0) process.stdout.write(prevEndedWithNewline ? '\n---\n\n' : '\n\n---\n\n');
    prevEndedWithNewline = writeSettledJobResponse(entries[i].job, entries[i].status);
  }
  process.exitCode = computeBatchExitCode(entries.map((e) => e.status));
}
