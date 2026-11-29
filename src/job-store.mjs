import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { workspaceTrajectoryDir } from './config.mjs';
import { sh } from './envelope.mjs';
import { registerRepoTrajectory, resolveFamilyTrajectories } from './repo-family.mjs';
import { readTextRetry, replaceFile, withStateLock } from './state-lock.mjs';
import { atomicJSON } from './stream-worker.mjs';
import { die, MAX_RETAINED_JOBS } from './cli-args.mjs';

const TERMINAL_STATUSES = new Set(['done', 'canceled', 'error', 'attention']);
const MAX_RETAINED_PLANS = 30;
const repoRootCache = new Map();

export function repoRoot(cwd = process.cwd()) {
  if (repoRootCache.has(cwd)) return repoRootCache.get(cwd);
  const r = sh('git', ['rev-parse', '--show-toplevel'], { cwd });
  const root = r.code === 0 && r.out ? path.normalize(r.out) : path.resolve(cwd);
  repoRootCache.set(cwd, root);
  return root;
}

export function workspaceStateDir(root = repoRoot()) {
  const dir = workspaceTrajectoryDir(root);
  fs.mkdirSync(path.join(dir, 'jobs'), { recursive: true });
  return dir;
}

function stateFilePath(root = repoRoot()) {
  return path.join(workspaceStateDir(root), 'state.json');
}

function lockDirPath(root = repoRoot()) {
  return path.join(workspaceStateDir(root), 'state.lock');
}

export function loadState(root = repoRoot()) {
  const file = stateFilePath(root);
  let raw;
  try {
    raw = readTextRetry(file);
  } catch (error) {
    if (error?.code === 'ENOENT') return { jobs: [], plans: [], sessions: {} };
    throw error;
  }
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid cospan-local state file: ${file}`);
  }
  parsed.jobs ||= [];
  parsed.plans ||= [];
  parsed.sessions ||= {};
  return parsed;
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

export function liveJobStatus(job) {
  if (TERMINAL_STATUSES.has(job.status)) return job.status;
  if (job.result_file) {
    try {
      const final = JSON.parse(readTextRetry(job.result_file + '.status.json'));
      if (TERMINAL_STATUSES.has(final.status)) return final.status;
    } catch {}
  }
  if (pidAlive(job.pid)) return 'running';
  return !job.spec_file && fs.existsSync(job.result_file) ? 'done' : 'crashed';
}

export function refreshJobs(state) {
  for (const job of state.jobs || []) job.status = liveJobStatus(job);
}

function unlinkJobArtifacts(old) {
  const artifacts = [
    old.spec_file,
    old.spec_file ? `${old.spec_file}.cancel` : null,
    old.events_file,
    old.progress_file,
    old.result_file,
    old.result_file ? `${old.result_file}.status.json` : null,
    old.log_file,
  ];
  for (const f of artifacts) {
    if (!f) continue;
    try {
      fs.unlinkSync(f);
    } catch {}
  }
}

function pruneOldJobs(jobs) {
  if (!Array.isArray(jobs) || jobs.length <= MAX_RETAINED_JOBS) return jobs || [];
  const evictable = [];
  for (let i = 0; i < jobs.length - MAX_RETAINED_JOBS; i++) {
    if (liveJobStatus(jobs[i]) !== 'running') evictable.push(jobs[i]);
  }
  const evictedIds = new Set(evictable.map((j) => j.id));
  for (const old of evictable) unlinkJobArtifacts(old);
  return jobs.filter((j) => !evictedIds.has(j.id));
}

function pruneOldPlans(plans) {
  if (!Array.isArray(plans) || plans.length <= MAX_RETAINED_PLANS) return plans || [];
  return plans.slice(-MAX_RETAINED_PLANS);
}

export function updateState(mutator, root = repoRoot()) {
  const lock = lockDirPath(root);
  const file = stateFilePath(root);
  return withStateLock(lock, () => {
    const state = loadState(root);
    state.jobs ||= [];
    state.plans ||= [];
    state.sessions ||= {};
    const result = mutator(state);
    state.jobs = pruneOldJobs(state.jobs);
    state.plans = pruneOldPlans(state.plans);
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
    replaceFile(tmp, file);
    try {
      registerRepoTrajectory(root);
    } catch {}
    return result;
  });
}

export function makeJobId(target) {
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(2, 14);
  return `${target}-${stamp}-${randomUUID().slice(0, 6)}`;
}

export function makePlanId() {
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(2, 14);
  return `plan-${stamp}-${randomUUID().slice(0, 5)}`;
}

function loadTrajectoryJobs(trajDir) {
  try {
    const parsed = JSON.parse(readTextRetry(path.join(trajDir, 'state.json')));
    return parsed && Array.isArray(parsed.jobs) ? parsed.jobs : [];
  } catch {
    return [];
  }
}

export function lookupJob(id, root = repoRoot()) {
  const localJobs = loadState(root).jobs || [];
  if (!id) {
    const latest = localJobs.at(-1) || null;
    return latest ? { job: latest, root } : null;
  }
  const localJob = localJobs.find((j) => j.id === id);
  if (localJob) return { job: localJob, root };
  for (const entry of resolveFamilyTrajectories(root)) {
    if (entry.is_primary) continue;
    const siblingJob = loadTrajectoryJobs(entry.trajectory_dir).find((j) => j.id === id);
    if (siblingJob) return { job: siblingJob, root: entry.workspace_root };
  }
  return null;
}

export function resolveJob(id, root = repoRoot()) {
  const found = lookupJob(id, root);
  if (!found) {
    die(id ? `no job "${id}" recorded in this repository` : 'no cospan-local jobs recorded');
  }
  return found;
}

export function findJob(id, root = repoRoot()) {
  return resolveJob(id, root).job;
}

export function updateJob(jobId, fields, root) {
  return updateState((state) => {
    const job = state.jobs.find((j) => j.id === jobId);
    if (job) {
      Object.assign(job, typeof fields === 'function' ? fields(job) : fields);
      syncPlanSubtaskForJob(state, job);
    }
    return job;
  }, root);
}

export function syncPlanSubtaskForJob(state, job) {
  if (!job?.plan_id || !Array.isArray(state.plans)) return;
  const plan = state.plans.find((p) => p.id === job.plan_id);
  if (!plan || !Array.isArray(plan.subtasks)) return;
  const sub =
    plan.subtasks.find((s) => job.subtask_id && s.id === job.subtask_id) ||
    plan.subtasks.find((s) => s.job_id === job.id);
  if (!sub) return;
  sub.job_id = job.id;
  sub.harness = job.target;
  sub.model = job.model || sub.model || null;
  sub.effort = job.effort || sub.effort || null;
  sub.speed = job.speed || sub.speed || 'standard';
  sub.status = liveJobStatus(job);
  plan.updated_at = new Date().toISOString();
}

export function createPlanRecord({ goal, subtasks, callerSessionId = null, root = repoRoot() }) {
  const now = new Date().toISOString();
  const plan = {
    id: makePlanId(),
    goal: String(goal || '').trim(),
    created_at: now,
    updated_at: now,
    caller_session_id: callerSessionId || process.env.ANTIGRAVITY_CONVERSATION_ID || null,
    subtasks: (subtasks || []).map((st, idx) => ({
      id: st.id || `st-${idx + 1}`,
      title: String(st.title || st.prompt || `Subtask ${idx + 1}`).trim(),
      task_type: String(st.task_type || st.taskType || '任务').trim(),
      harness: st.harness || 'antigravity',
      model: st.model || null,
      effort: st.effort || null,
      speed: st.speed || 'standard',
      readonly: Boolean(st.readonly),
      depends_on: Array.isArray(st.depends_on) ? st.depends_on : [],
      prompt: st.prompt || '',
      job_id: st.job_id || null,
      status: st.status || 'pending',
    })),
  };
  updateState((state) => {
    state.plans.push(plan);
  }, root);
  return plan;
}

export function finishJob(jobId, bodyOrBuilder, fieldsOrBuilder, root) {
  const current = findJob(jobId, root);
  const finishedAt = new Date().toISOString();
  const extra = typeof fieldsOrBuilder === 'function' ? fieldsOrBuilder(current) : fieldsOrBuilder;
  const preview = { ...current, ...extra, finished_at: finishedAt };
  const body = typeof bodyOrBuilder === 'function' ? bodyOrBuilder(preview) : bodyOrBuilder;

  atomicJSON(current.result_file + '.status.json', {
    status: preview.status,
    reason: preview.reason || null,
    finished_at: finishedAt,
    warnings: Boolean(preview.warnings),
    ...(preview.native ? { native: preview.native } : {}),
  });
  const tmpResult = `${current.result_file}.tmp-${process.pid}`;
  fs.writeFileSync(tmpResult, body);
  replaceFile(tmpResult, current.result_file);

  return updateJob(jobId, { ...extra, finished_at: finishedAt }, root);
}
