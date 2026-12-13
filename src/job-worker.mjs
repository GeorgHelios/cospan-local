import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { computePorcelainDelta, gitBranch, gitPorcelain, wrapPrompt } from './envelope.mjs';
import { getDriver } from './drivers/index.mjs';
import { processIdentity, runStreaming } from './stream-worker.mjs';
import {
  buildSpawnCommand,
  loadEffectiveConfig,
  resolveEffectivePermissions,
  resolveJobModelAndEffort,
  resolveTargetBinary,
} from './targets.mjs';
import { die, durationToMs, JOB_EXIT_CODES, setWorkerMode } from './cli-args.mjs';
import { diagnosticPacket, isTimeoutReason, readObservation } from './job-diagnostics.mjs';
import {
  finishJob,
  loadState,
  makeJobId,
  repoRoot,
  syncPlanSubtaskForJob,
  updateJob,
  updateState,
  workspaceStateDir,
} from './job-store.mjs';

const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
export const COSPAN_LOCAL_BIN_PATH = path.resolve(SELF_DIR, '..', 'bin', 'cospan-local.mjs');

function buildJobArtifactPaths(jobsDir, id) {
  return {
    spec_file: path.join(jobsDir, `${id}.spec.json`),
    events_file: path.join(jobsDir, `${id}.events.jsonl`),
    progress_file: path.join(jobsDir, `${id}.progress.json`),
    result_file: path.join(jobsDir, `${id}.result.md`),
    log_file: path.join(jobsDir, `${id}.log`),
  };
}

function spawnDetachedWorkerProcess(id, cwd, logFile) {
  const logFd = fs.openSync(logFile, 'a');
  try {
    const child = spawn(process.execPath, [COSPAN_LOCAL_BIN_PATH, '_worker', id], {
      cwd,
      env: process.env,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', logFd, logFd],
    });
    child.unref();
    return child;
  } finally {
    fs.closeSync(logFd);
  }
}

function prepareJobSpecAndRecord({
  target,
  profileId = null,
  prompt,
  readonly,
  permissions = null,
  explicitConfigPath = null,
  raw = false,
  model,
  effort,
  speed,
  timeout,
  taskType = null,
  planId = null,
  subtaskId = null,
  title = null,
  prior = null,
  conversationId = null,
  continuedFrom = null,
  restartedFrom = null,
  callerSessionId = null,
  cwd = process.cwd(),
  initialPid = null,
}) {
  const driver = getDriver(target);
  const binary = resolveTargetBinary(driver.id);
  if (!binary) {
    die(`target CLI "${driver.id}" is not installed or not found on PATH.\n${driver.installHint || ''}`);
  }
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const root = repoRoot(resolvedCwd);
  const { config } = loadEffectiveConfig({ workspaceRoot: root, explicitConfigPath });
  if (typeof driver.buildEnv === 'function') {
    try {
      driver.buildEnv({ config, workspace: root });
    } catch (err) {
      die(err?.message || `failed to prepare environment for "${driver.id}"`);
    }
  }
  const effectivePermissions = permissions || resolveEffectivePermissions(config, driver.id);
  const resolvedCfg = resolveJobModelAndEffort({ driver, model, effort, speed, config, prior });
  const id = makeJobId(driver.id);
  const paths = buildJobArtifactPaths(path.join(workspaceStateDir(root), 'jobs'), id);

  const baseMeta = {
    readonly: Boolean(readonly),
    quiet_report:
      typeof config?.defaults?.[driver.id]?.quietReport === 'boolean'
        ? config.defaults[driver.id].quietReport
        : driver.id === 'codex' || driver.id === 'openai',
    permissions: effectivePermissions,
    raw: Boolean(raw) || driver.id === 'openai',
    model: resolvedCfg.model,
    effort: resolvedCfg.effort,
    speed: resolvedCfg.speed || 'standard',
    model_inherit: resolvedCfg.model === null,
    effort_inherit: driver.id !== 'agy' && resolvedCfg.effort === null,
    profile_id: profileId || prior?.profile_id || null,
    task_type: taskType || prior?.task_type || null,
    plan_id: planId || prior?.plan_id || null,
    subtask_id: subtaskId || prior?.subtask_id || null,
    title: title || prior?.title || null,
    timeout,
    cwd: resolvedCwd,
    caller_host: process.env.COSPAN_CALLER_HOST || 'agy',
    caller_session_id:
      callerSessionId ||
      process.env.COSPAN_CALLER_SESSION_ID ||
      process.env.ANTIGRAVITY_CONVERSATION_ID ||
      null,
  };

  const spec = {
    id,
    target: driver.id,
    binary,
    prompt,
    ...baseMeta,
    conversation_id: conversationId,
    continued_from: continuedFrom,
    restarted_from: restartedFrom,
    root,
    created_at: new Date().toISOString(),
  };
  fs.writeFileSync(paths.spec_file, JSON.stringify(spec, null, 2) + '\n');

  const record = {
    id,
    target: driver.id,
    ...baseMeta,
    status: 'running',
    pid: initialPid,
    worker_identity: null,
    started_at: new Date().toISOString(),
    conversation_id: conversationId,
    ...(continuedFrom ? { continued_from: continuedFrom } : {}),
    ...(restartedFrom ? { restarted_from: restartedFrom } : {}),
    ...paths,
  };

  updateState((state) => {
    state.jobs.push(record);
    syncPlanSubtaskForJob(state, record);
  }, root);

  return { record, spec, root, cwd: resolvedCwd, paths };
}

export function launchDetachedJob(opts) {
  const { record, root, cwd, paths } = prepareJobSpecAndRecord({ ...opts, initialPid: null });
  let child;
  try {
    child = spawnDetachedWorkerProcess(record.id, cwd, paths.log_file);
  } catch (err) {
    updateJob(record.id, { status: 'error', reason: 'launch_error', finished_at: new Date().toISOString() }, root);
    throw err;
  }
  record.pid = child.pid;
  updateJob(record.id, { pid: child.pid }, root);
  return record;
}

export async function runJobInline(opts, { onStarted = null } = {}) {
  const { record, root } = prepareJobSpecAndRecord({ ...opts, initialPid: process.pid });
  if (typeof onStarted === 'function') onStarted(record);
  const finished = await executeJobWorker(record.id, { root, inlineLogFile: true });
  return { job: finished, root };
}

function appendWorkspaceDeltaReport(baseDeliverable, spec, delta, initialWarnings) {
  let deliverable = baseDeliverable;
  let hasWarnings = initialWarnings;
  if (spec.readonly && delta.length > 0) {
    hasWarnings = true;
    deliverable +=
      '\n\n---\n[cospan-local warning] Job ran with --readonly, but working-tree changes were detected:\n' +
      delta.map((d) => `- ${d}`).join('\n');
  } else if (!spec.readonly && !spec.raw && delta.length > 0) {
    deliverable +=
      `\n\n---\n[cospan-local workspace delta]\n` +
      delta.slice(0, 50).map((d) => `- ${d}`).join('\n');
  }
  return { deliverable, hasWarnings };
}

async function waitForJobRecord(jobId, root, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  const readRecord = () => (loadState(root).jobs || []).find((j) => j.id === jobId) || null;
  let job = readRecord();
  while (!job && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
    job = readRecord();
  }
  if (!job) throw new Error(`Worker could not find job "${jobId}" in state.`);
  return job;
}

export async function executeJobWorker(jobId, { root = repoRoot(), inlineLogFile = false } = {}) {
  setWorkerMode(true);
  const job = await waitForJobRecord(jobId, root);
  const spec = JSON.parse(fs.readFileSync(job.spec_file, 'utf8'));
  const driver = getDriver(spec.target);
  const controller = new AbortController();
  const logFd = inlineLogFile && job.log_file ? fs.openSync(job.log_file, 'a') : null;

  const checkCancel = () => {
    if (fs.existsSync(job.spec_file + '.cancel')) controller.abort();
  };
  const onSignal = () => controller.abort();
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);
  const cancelTimer = setInterval(checkCancel, 100);

  updateJob(
    jobId,
    {
      pid: process.pid,
      worker_identity: processIdentity(process.pid),
      worker_started_at: new Date().toISOString(),
    },
    root
  );

  try {
    checkCancel();
    if (controller.signal.aborted) {
      throw Object.assign(new Error('Execution canceled.'), { reason: 'canceled' });
    }
    const beforePorcelain = gitPorcelain(spec.cwd);
    const wrappedPrompt = wrapPrompt({
      prompt: spec.prompt,
      cwd: spec.cwd,
      branch: gitBranch(spec.cwd),
      readonly: spec.readonly,
      quietReport: Boolean(spec.quiet_report),
      taskType: spec.task_type,
      preExistingPorcelain: beforePorcelain,
      isContinuation: Boolean(spec.conversation_id),
      raw: spec.raw,
    });
    const inv = driver.buildInvocation({
      kind: 'send',
      prompt: wrappedPrompt,
      model: spec.model,
      effort: spec.effort,
      speed: spec.speed || 'standard',
      timeout: spec.timeout,
      workspace: spec.root,
      readonly: spec.readonly,
      permissions: spec.permissions || 'unrestricted',
      conversationId: spec.conversation_id,
    });
    const spawnCmd = buildSpawnCommand(spec.binary, inv.args);
    const { config: workerConfig } = loadEffectiveConfig({ workspaceRoot: spec.root });
    const childEnv =
      typeof driver.buildEnv === 'function'
        ? driver.buildEnv({ config: workerConfig, workspace: spec.root })
        : process.env;
    const rememberSession = (convId) => {
      updateState((state) => {
        const j = state.jobs.find((x) => x.id === jobId);
        if (j) j.conversation_id = convId;
        state.sessions[jobId] = {
          target: driver.id,
          conversation_id: convId,
          updated_at: new Date().toISOString(),
        };
      }, root);
    };

    const runResult = await runStreaming({
      driver,
      binary: spawnCmd.cmd,
      args: spawnCmd.args,
      windowsVerbatimArguments: Boolean(spawnCmd.windowsVerbatimArguments),
      stdinText: inv.stdinText,
      cwd: inv.cwd || spec.cwd,
      env: childEnv,
      job,
      budget: durationToMs(spec.timeout),
      signal: controller.signal,
      update: (fields) => updateJob(jobId, fields, root),
      conversation: rememberSession,
      onStderrChunk: (chunk) => {
        if (logFd !== null) fs.writeSync(logFd, chunk);
        else process.stderr.write(chunk);
      },
    });
    if (runResult.payload?.conversation_id) rememberSession(runResult.payload.conversation_id);
    if (controller.signal.aborted) {
      throw Object.assign(new Error('Execution canceled.'), { reason: 'canceled', native: runResult.native });
    }
    const delta = computePorcelainDelta(beforePorcelain, gitPorcelain(spec.cwd));
    const { deliverable, hasWarnings } = appendWorkspaceDeltaReport(
      (runResult.payload?.response || '').trimEnd(),
      spec,
      delta,
      Boolean(runResult.observationWarnings?.length)
    );
    const finished = finishJob(
      jobId,
      deliverable + '\n',
      {
        status: 'done',
        warnings: hasWarnings,
        native: runResult.native,
        ...(runResult.payload?.usage ? { usage: runResult.payload.usage } : {}),
      },
      root
    );
    if (finished.status === 'done' && !finished.warnings && finished.progress_file) {
      try {
        fs.unlinkSync(finished.progress_file);
      } catch {}
    }
    return finished;
  } catch (error) {
    const existing = loadState(root).jobs?.find((j) => j.id === jobId);
    if (!existing) throw error;
    const reason = existing.cancel_requested_at ? 'canceled' : error.reason || 'target_error';
    const status =
      existing.status === 'canceled' || reason === 'canceled'
        ? 'canceled'
        : isTimeoutReason(reason) && existing.conversation_id
          ? 'attention'
          : 'error';
    const finished = finishJob(
      jobId,
      (completed) => {
        const report = {
          ...diagnosticPacket(completed),
          result_exists: true,
          reason: completed.reason,
          last_snapshot: readObservation(completed),
        };
        const heading = completed.status === 'attention' ? 'Job needs attention' : 'Job failed';
        const detail = completed.reason === 'canceled' ? 'Execution canceled.' : error.message;
        return `${heading}:\n${detail}\n\n${JSON.stringify(report, null, 2)}\n`;
      },
      (current) => ({
        ...(current.cancel_requested_at ? { status: 'canceled', reason: 'canceled' } : { status, reason }),
        ...(error.native ? { native: error.native } : {}),
      }),
      root
    );
    process.exitCode = JOB_EXIT_CODES[finished.status] ?? 1;
    return finished;
  } finally {
    clearInterval(cancelTimer);
    process.removeListener('SIGTERM', onSignal);
    process.removeListener('SIGINT', onSignal);
    if (logFd !== null) {
      try {
        fs.closeSync(logFd);
      } catch {}
    }
    setWorkerMode(false);
  }
}

export async function cmdWorker(jobId) {
  await executeJobWorker(jobId, { root: repoRoot(), inlineLogFile: false });
}
