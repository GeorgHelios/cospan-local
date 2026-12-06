import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cospanHomeDir } from './config.mjs';
import { requestSafeJobCancellation, terminateVerifiedWorker } from './commands/lifecycle.mjs';
import { buildCrashHint, diagnosticPacket, readTail } from './job-diagnostics.mjs';
import {
  inferFallbackFinishedAt,
  liveJobStatus,
  loadState,
  pidAlive,
  reconcileDeadJobs,
  repoRoot,
} from './job-store.mjs';
import { excerpt } from './observation.mjs';
import { resolveFamilyTrajectories } from './repo-family.mjs';
import { readTextRetry } from './state-lock.mjs';

const PROMPT_PREVIEW_BYTES = 260;
const PROMPT_DETAIL_BYTES = 4096;
const LATEST_TEXT_PREVIEW_BYTES = 320;
const RESULT_MAX_BYTES = 16384;
const LOG_TAIL_MAX_BYTES = 4096;
const specMetaCache = new Map();

export function resolveBoardWorkspace(workspaceInput) {
  let candidate = typeof workspaceInput === 'string' ? workspaceInput.trim() : '';
  if (candidate.startsWith('file://')) {
    try {
      candidate = fileURLToPath(candidate);
    } catch {
      candidate = decodeURIComponent(candidate.replace(/^file:\/\//i, ''));
    }
  }
  if (!candidate) return repoRoot(process.cwd());
  try {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      candidate = path.dirname(candidate);
    }
  } catch {}
  return repoRoot(candidate);
}

function readJsonSafe(filePath) {
  if (!filePath) return null;
  try {
    return JSON.parse(readTextRetry(filePath));
  } catch {
    return null;
  }
}

function readHeadBounded(filePath, byteLimit) {
  if (!filePath) return { text: '', truncated: false };
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const size = fs.fstatSync(fd).size;
    if (size === 0) return { text: '', truncated: false };
    const readCap = Math.min(size, byteLimit * 4);
    const buf = Buffer.alloc(readCap);
    fs.readSync(fd, buf, 0, readCap, 0);
    const ex = excerpt(buf.toString('utf8'), byteLimit);
    return { text: ex.text, truncated: ex.truncated || size > readCap };
  } catch {
    return { text: '', truncated: false };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function extractCleanTaskPrompt(rawPrompt) {
  const text = String(rawPrompt || '').trim();
  if (!text) return '';
  const taskTag = '\n\n[Task]\n';
  const taskIdx = text.indexOf(taskTag);
  if (taskIdx !== -1 && text.startsWith('[cospan-local delegation context]')) {
    return text.slice(taskIdx + taskTag.length).trim();
  }
  return text;
}

function previewText(rawPrompt, byteLimit) {
  const cleaned = extractCleanTaskPrompt(rawPrompt);
  const firstLine = cleaned
    .split(/\r?\n/u)
    .map((l) => l.trim())
    .find((l) => l && !/^#+\s*(context|task|goal|背景|任务|目标)\s*$/iu.test(l));
  const plain = (firstLine || cleaned.replace(/\s+/g, ' ').trim()).replace(/^#+\s*/u, '').trim();
  return plain ? excerpt(plain, byteLimit).text : '';
}

function computeElapsedMs(startedAt, finishedAt, status) {
  const startMs = Date.parse(startedAt || '');
  if (!Number.isFinite(startMs)) return 0;
  if (status === 'running') return Math.max(0, Date.now() - startMs);
  const endMs = Date.parse(finishedAt || '');
  return Number.isFinite(endMs) ? Math.max(0, endMs - startMs) : 0;
}

function readCachedSpecMeta(specFile) {
  if (!specFile) return null;
  if (specMetaCache.has(specFile)) return specMetaCache.get(specFile);
  const spec = readJsonSafe(specFile);
  if (!spec) return null;
  const meta = {
    caller_session_id: spec.caller_session_id || null,
    prompt_preview: previewText(spec.prompt || '', PROMPT_PREVIEW_BYTES),
  };
  if (specMetaCache.size > 500) specMetaCache.clear();
  specMetaCache.set(specFile, meta);
  return meta;
}

function loadTrajectoryState(trajDir) {
  const parsed = readJsonSafe(path.join(trajDir, 'state.json'));
  return {
    jobs: Array.isArray(parsed?.jobs) ? parsed.jobs : [],
    plans: Array.isArray(parsed?.plans) ? parsed.plans : [],
  };
}

function listAllTrajectoryEntries() {
  const root = path.join(cospanHomeDir(), 'trajectories');
  if (!fs.existsSync(root)) return [];
  const entries = [];
  let names = [];
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  for (const name of names) {
    const trajDir = path.join(root, name);
    const stateFile = path.join(trajDir, 'state.json');
    if (!fs.existsSync(stateFile)) continue;
    const state = loadTrajectoryState(trajDir);
    const firstWorkspace = state.jobs.find((j) => j?.cwd)?.cwd || null;
    entries.push({
      workspace_root: firstWorkspace,
      trajectory_dir: trajDir,
      is_primary: false,
    });
  }
  return entries;
}

function findJobInFamily(workspace, jobId) {
  for (const entry of resolveFamilyTrajectories(workspace)) {
    const state = loadTrajectoryState(entry.trajectory_dir);
    const job = state.jobs.find((j) => j.id === jobId);
    if (job) return { job, entry };
  }
  for (const entry of listAllTrajectoryEntries()) {
    const state = loadTrajectoryState(entry.trajectory_dir);
    const job = state.jobs.find((j) => j.id === jobId);
    if (job) return { job, entry };
  }
  return null;
}

function buildBoardJobItem(job, normalizedCallerSessionId, familyEntry = null) {
  const status = liveJobStatus(job);
  const specMeta = readCachedSpecMeta(job.spec_file);
  const progress = readJsonSafe(job.progress_file);
  const final =
    status !== 'running' && job.result_file ? readJsonSafe(`${job.result_file}.status.json`) : null;
  const finishedAt =
    job.finished_at || final?.finished_at || (status !== 'running' ? inferFallbackFinishedAt(job) : null);
  const reason =
    job.reason ||
    final?.reason ||
    (status === 'crashed'
      ? job.worker_started_at
        ? 'worker_crashed'
        : 'worker_terminated_at_startup'
      : null);
  let logBytes = null;
  try {
    if (job.log_file) logBytes = fs.statSync(job.log_file).size;
  } catch {}
  const hint = buildCrashHint(job, status, logBytes);
  const callerSession = job.caller_session_id || specMeta?.caller_session_id || null;
  const rawLatest =
    typeof progress?.latest_text === 'string'
      ? progress.latest_text
      : progress?.latest_text?.text || '';

  return {
    id: job.id,
    target: job.target,
    profile_id: job.profile_id || null,
    task_type: job.task_type || null,
    plan_id: job.plan_id || null,
    subtask_id: job.subtask_id || null,
    title: job.title || null,
    status,
    model: job.model || null,
    effort: job.effort || null,
    speed: job.speed || (job.fast ? 'fast' : 'standard'),
    readonly: Boolean(job.readonly),
    permissions: job.permissions || 'unrestricted',
    started_at: job.started_at || null,
    finished_at: finishedAt,
    elapsed_ms: computeElapsedMs(job.started_at, finishedAt, status),
    caller_session_id: callerSession,
    caller_match: Boolean(normalizedCallerSessionId && callerSession === normalizedCallerSessionId),
    prompt_preview: job.title || specMeta?.prompt_preview || '',
    phase: progress?.phase || null,
    touched_files: Array.isArray(progress?.touched_files) ? progress.touched_files.slice(0, 8) : [],
    recent_activities: Array.isArray(progress?.recent_activities)
      ? progress.recent_activities.slice(-5)
      : [],
    latest_text: rawLatest ? excerpt(rawLatest, LATEST_TEXT_PREVIEW_BYTES).text : '',
    conversation_id: job.conversation_id || null,
    workspace_root: familyEntry?.workspace_root || job.cwd || null,
    reason,
    hint,
    warnings: Boolean(job.warnings || final?.warnings),
    has_result: Boolean(job.result_file && fs.existsSync(job.result_file)),
  };
}

export function listWorkspaceBoard(
  workspaceInput,
  { callerSessionId = null, includeAllFallback = false } = {}
) {
  const workspace = resolveBoardWorkspace(workspaceInput);
  const normalizedCaller =
    typeof callerSessionId === 'string' && callerSessionId.trim() ? callerSessionId.trim() : null;
  const seenJobs = new Set();
  const seenPlans = new Set();
  const jobs = [];
  const rawPlans = [];
  let scope = 'workspace';

  const collectFromEntries = (entries) => {
    for (const entry of entries) {
      const state = loadTrajectoryState(entry.trajectory_dir);
      for (const job of state.jobs) {
        if (!job?.id || seenJobs.has(job.id)) continue;
        seenJobs.add(job.id);
        jobs.push(buildBoardJobItem(job, normalizedCaller, entry));
      }
      for (const plan of state.plans) {
        if (!plan?.id || seenPlans.has(plan.id)) continue;
        seenPlans.add(plan.id);
        rawPlans.push(plan);
      }
    }
  };

  collectFromEntries(resolveFamilyTrajectories(workspace));
  if (includeAllFallback && jobs.length === 0 && rawPlans.length === 0) {
    const allEntries = listAllTrajectoryEntries();
    if (allEntries.length > 0) {
      collectFromEntries(allEntries);
      if (jobs.length > 0 || rawPlans.length > 0) scope = 'all_workspaces';
    }
  }

  jobs.sort((a, b) => {
    const ar = a.status === 'running' ? 0 : 1;
    const br = b.status === 'running' ? 0 : 1;
    if (ar !== br) return ar - br;
    return (Date.parse(b.started_at || '') || 0) - (Date.parse(a.started_at || '') || 0);
  });

  const jobsById = new Map(jobs.map((j) => [j.id, j]));
  const plans = rawPlans
    .map((plan) => {
      const subtasks = (plan.subtasks || []).map((st) => {
        const linked = st.job_id ? jobsById.get(st.job_id) : null;
        return linked
          ? {
              ...st,
              status: linked.status,
              harness: linked.target,
              model: linked.model || st.model,
              effort: linked.effort || st.effort,
              speed: linked.speed || st.speed || 'standard',
              elapsed_ms: linked.elapsed_ms,
              phase: linked.phase,
              recent_activities: linked.recent_activities,
              has_result: linked.has_result,
            }
          : st;
      });
      const callerMatch = Boolean(normalizedCaller && plan.caller_session_id === normalizedCaller);
      return { ...plan, caller_match: callerMatch, subtasks };
    })
    .sort((a, b) => (Date.parse(b.created_at || '') || 0) - (Date.parse(a.created_at || '') || 0));

  return {
    workspace,
    scope,
    caller_session_id: normalizedCaller,
    updated_at: new Date().toISOString(),
    plans,
    jobs,
  };
}

export function cleanBoardCrashedJobs(workspaceInput) {
  const workspace = resolveBoardWorkspace(workspaceInput);
  const visitedRoots = new Set();
  let totalReconciled = 0;
  let totalRemoved = 0;

  const tryCleanRoot = (targetRoot) => {
    if (!targetRoot) return;
    const key = path.resolve(targetRoot);
    if (visitedRoots.has(key)) return;
    visitedRoots.add(key);
    try {
      const res = reconcileDeadJobs(key, { removeCrashed: true });
      totalReconciled += res.reconciled || 0;
      totalRemoved += res.removed || 0;
    } catch {}
  };

  for (const entry of resolveFamilyTrajectories(workspace)) {
    tryCleanRoot(entry.workspace_root);
  }
  if (totalRemoved === 0 && totalReconciled === 0) {
    for (const entry of listAllTrajectoryEntries()) {
      tryCleanRoot(entry.workspace_root);
    }
  }
  return { ok: true, reconciled: totalReconciled, removed: totalRemoved };
}

export function readBoardJobDetail(workspaceInput, jobId) {
  const workspace = resolveBoardWorkspace(workspaceInput);
  const targetId = typeof jobId === 'string' ? jobId.trim() : '';
  if (!targetId) return { ok: false, error: 'Job ID is required.' };
  const found = findJobInFamily(workspace, targetId);
  if (!found) return { ok: false, error: `No job "${targetId}" recorded in this workspace.` };
  const { job: rawJob, entry } = found;
  const item = buildBoardJobItem(rawJob, null, entry);
  const spec = readJsonSafe(rawJob.spec_file);
  const progress = readJsonSafe(rawJob.progress_file);
  const promptEx = excerpt(extractCleanTaskPrompt(spec?.prompt || ''), PROMPT_DETAIL_BYTES);
  const resultEx = readHeadBounded(rawJob.result_file, RESULT_MAX_BYTES);

  return {
    ok: true,
    workspace,
    job_id: item.id,
    job: item,
    prompt: promptEx.text,
    prompt_truncated: promptEx.truncated,
    diagnostics: diagnosticPacket({ ...rawJob, finished_at: item.finished_at, reason: item.reason }),
    progress,
    result_text: resultEx.text,
    result_truncated: resultEx.truncated,
    log_tail: readTail(rawJob.log_file, LOG_TAIL_MAX_BYTES),
  };
}

export async function cancelBoardJob(workspaceInput, jobId) {
  const workspace = resolveBoardWorkspace(workspaceInput);
  const targetId = typeof jobId === 'string' ? jobId.trim() : '';
  if (!targetId) return { ok: false, message: 'Job ID is required.' };
  const found = findJobInFamily(workspace, targetId);
  const targetWorkspace = found?.entry?.workspace_root || workspace;
  const reqResult = requestSafeJobCancellation(targetId, targetWorkspace);
  if (!reqResult.ok) return { ok: false, job_id: targetId, message: reqResult.error };
  if (!reqResult.changed) {
    return {
      ok: true,
      job_id: targetId,
      status: reqResult.status,
      message: `Job ${targetId} is already ${reqResult.status}.`,
    };
  }
  terminateVerifiedWorker(reqResult.job);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const current = (loadState(targetWorkspace).jobs || []).find((j) => j.id === targetId);
    const status = current ? liveJobStatus(current) : 'canceled';
    if (status !== 'running' && !pidAlive(current?.pid)) {
      return { ok: true, job_id: targetId, status, message: `Canceled job ${targetId}.` };
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return { ok: true, job_id: targetId, status: 'running', message: `Cancellation requested for ${targetId}.` };
}
