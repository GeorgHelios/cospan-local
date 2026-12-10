import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { getDriver } from '../drivers/index.mjs';
import { resolveHarnessProfile } from '../routing.mjs';
import {
  buildSpawnCommand,
  loadEffectiveConfig,
  resolveEffectivePermissions,
  resolveTargetBinary,
} from '../targets.mjs';
import {
  DEFAULT_ASK_TIMEOUT,
  die,
  durationToMs,
  JOB_EXIT_CODES,
  pickExplicitPermission,
  pickExplicitSpeed,
  readTaskPrompt,
  resolveCommandCwd,
  validatePermissionsFlags,
  validateSendTimeout,
} from '../cli-args.mjs';
import { renderJobResponse } from '../job-diagnostics.mjs';
import { liveJobStatus, loadState, repoRoot, resolveJob } from '../job-store.mjs';
import { launchDetachedJob, runJobInline } from '../job-worker.mjs';
import { readTextRetry } from '../state-lock.mjs';

function formatJobStartLine(record) {
  const access = record.readonly ? 'readonly' : 'writable';
  const targetTag = record.profile_id ? `${record.target}:${record.profile_id}` : record.target;
  const extras = [
    record.task_type ? `type=${record.task_type}` : null,
    `target=${targetTag}`,
    `access=${access}`,
    `model=${record.model || 'default'}`,
    record.effort ? `effort=${record.effort}` : null,
    record.speed && record.speed !== 'standard' ? `speed=${record.speed}` : null,
  ]
    .filter(Boolean)
    .join(', ');
  return `Job ${record.id} started (${extras}).`;
}

function printJobStarted(record, asJson = false) {
  if (asJson) {
    process.stdout.write(
      JSON.stringify({
        job_id: record.id,
        target: record.target,
        profile_id: record.profile_id || null,
        task_type: record.task_type,
        plan_id: record.plan_id,
        subtask_id: record.subtask_id,
        status: record.status,
        readonly: record.readonly,
        permissions: record.permissions,
        model: record.model,
        effort: record.effort,
        speed: record.speed,
        timeout: record.timeout,
        started_at: record.started_at,
      }) + '\n'
    );
    return;
  }

  process.stdout.write(`${formatJobStartLine(record)}\nCollect with: cospan-local wait ${record.id}\n`);
}

function printInlineJobFinished(job, root, asJson = false) {
  const status = liveJobStatus(job);
  if (asJson) {
    let resultText = '';
    if (job.result_file && fs.existsSync(job.result_file)) {
      try {
        resultText = readTextRetry(job.result_file);
      } catch {}
    }
    process.stdout.write(
      JSON.stringify(
        {
          job_id: job.id,
          target: job.target,
          profile_id: job.profile_id || null,
          task_type: job.task_type || null,
          plan_id: job.plan_id || null,
          subtask_id: job.subtask_id || null,
          status,
          reason: job.reason || null,
          warnings: Boolean(job.warnings),
          readonly: Boolean(job.readonly),
          permissions: job.permissions || 'unrestricted',
          model: job.model || null,
          effort: job.effort || null,
          speed: job.speed || 'standard',
          conversation_id: job.conversation_id || null,
          started_at: job.started_at || null,
          finished_at: job.finished_at || null,
          result_file: job.result_file || null,
          result_text: resultText,
        },
        null,
        2
      ) + '\n'
    );
    process.exitCode = JOB_EXIT_CODES[status] ?? 1;
    return;
  }
  renderJobResponse(job, { root });
}

export async function cmdSend(opts) {
  if (!opts.to) die('requires `--to <codex[:profile]|openai|dsh|claude|agy>`');
  validatePermissionsFlags(opts);
  const prompt = readTaskPrompt(opts);
  const timeout = validateSendTimeout(opts.timeout);
  const cwd = resolveCommandCwd(opts);
  const root = repoRoot(cwd);
  const { config } = loadEffectiveConfig({ workspaceRoot: root, explicitConfigPath: opts.config });
  const profile = resolveHarnessProfile(opts.to, {
    profileId: opts.profile || null,
    config,
    workspaceRoot: root,
    overrideModel: opts.model,
    overrideEffort: opts.effort,
    overrideSpeed: pickExplicitSpeed(opts),
    overrideReadonly: opts.readonly ? true : false,
  });
  if (!profile.enabled && !opts.force) {
    const label = profile.profile_id ? `${profile.harness}:${profile.profile_id}` : profile.harness;
    die(
      `target "${label}" is disabled in cospan-local config (enable it in the Cospan Local panel or pass --force)`
    );
  }
  const permissions = resolveEffectivePermissions(config, profile.harness, {
    restricted: Boolean(opts.restricted),
    unrestricted: Boolean(opts.unrestricted),
  });
  const jobOpts = {
    target: profile.harness,
    profileId: profile.profile_id || null,
    prompt,
    readonly: Boolean(opts.readonly),
    permissions,
    explicitConfigPath: opts.config,
    raw: Boolean(opts.raw),
    model: profile.model || undefined,
    effort: profile.effort || undefined,
    speed: profile.speed,
    timeout,
    taskType: opts.taskType || null,
    planId: opts.plan || null,
    subtaskId: opts.subtask || null,
    title: opts.title || null,
    cwd,
  };

  if (opts.wait) {
    const { job, root: jobRoot } = await runJobInline(jobOpts, {
      onStarted: (record) => {
        if (!opts.json) process.stderr.write(`[cospan-local] ${formatJobStartLine(record)}\n`);
      },
    });
    printInlineJobFinished(job, jobRoot, Boolean(opts.json));
    return;
  }

  const record = launchDetachedJob(jobOpts);
  printJobStarted(record, Boolean(opts.json));
}

export async function cmdRun(opts) {
  return cmdSend({ ...opts, wait: true });
}

export const cmdDispatch = cmdSend;

export function cmdAsk(opts) {
  if (!opts.to) die('`ask` requires `--to <codex[:profile]|openai|dsh|claude|agy>`');
  validatePermissionsFlags(opts);
  const cwd = resolveCommandCwd(opts);
  const workspace = repoRoot(cwd);
  const { config } = loadEffectiveConfig({ workspaceRoot: workspace, explicitConfigPath: opts.config });
  const profile = resolveHarnessProfile(opts.to, {
    profileId: opts.profile || null,
    config,
    workspaceRoot: workspace,
    overrideModel: opts.model,
    overrideEffort: opts.effort,
    overrideSpeed: pickExplicitSpeed(opts),
    overrideReadonly: true,
  });
  if (!profile.enabled && !opts.force) {
    const label = profile.profile_id ? `${profile.harness}:${profile.profile_id}` : profile.harness;
    die(
      `target "${label}" is disabled in cospan-local config (enable it in the Cospan Local panel or pass --force)`
    );
  }
  const driver = getDriver(profile.harness);
  const binary = resolveTargetBinary(driver.id);
  if (!binary) die(`target CLI "${driver.id}" is not installed.\n${driver.installHint || ''}`);

  const prompt = readTaskPrompt(opts);
  const timeout = opts.timeout || DEFAULT_ASK_TIMEOUT;
  const timeoutMs = durationToMs(timeout);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) die(`invalid --timeout "${timeout}"`);

  const permissions = resolveEffectivePermissions(config, driver.id, {
    restricted: Boolean(opts.restricted),
    unrestricted: Boolean(opts.unrestricted),
  });
  const resolvedCfg = driver.resolveConfig({
    kind: 'ask',
    model: profile.model || opts.model,
    effort: opts.effort !== undefined ? opts.effort : profile.profile_id ? profile.effort : undefined,
    speed: pickExplicitSpeed(opts) ?? (profile.profile_id ? profile.speed : undefined),
    config,
  });
  const inv = driver.buildInvocation({
    kind: 'ask',
    prompt,
    model: resolvedCfg.model,
    effort: resolvedCfg.effort,
    speed: resolvedCfg.speed,
    timeout,
    workspace,
    readonly: true,
    permissions,
  });
  const spawnCmd = buildSpawnCommand(binary, inv.args);
  let childEnv = process.env;
  if (typeof driver.buildEnv === 'function') {
    try {
      childEnv = driver.buildEnv({ config, workspace });
    } catch (err) {
      die(err?.message || `failed to prepare environment for "${driver.id}"`);
    }
  }
  const r = spawnSync(spawnCmd.cmd, spawnCmd.args, {
    cwd: inv.cwd || workspace,
    env: childEnv,
    input: inv.stdinText !== null ? inv.stdinText : undefined,
    encoding: 'utf8',
    timeout: timeoutMs + 15000,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
    windowsVerbatimArguments: Boolean(spawnCmd.windowsVerbatimArguments),
  });
  if (r.error) {
    if (r.error.code === 'ETIMEDOUT') die(`ask timed out after ${timeout}`);
    die(`failed to launch ${driver.id}: ${r.error.message}`);
  }
  const parsed = driver.parseForegroundOutput({
    stdout: r.stdout || '',
    stderr: r.stderr || '',
    exitCode: r.status ?? 1,
  });
  process.stdout.write((parsed.response || '').trimEnd() + '\n');
}

export async function cmdContinue(opts) {
  validatePermissionsFlags(opts);
  const root = repoRoot(resolveCommandCwd(opts));
  let prev;
  let jobRoot = root;
  if (opts.last) {
    const targetFilter = opts.to ? String(opts.to).split(':')[0].toLowerCase() : null;
    const jobs = loadState(root).jobs || [];
    prev = [...jobs]
      .reverse()
      .find(
        (j) =>
          liveJobStatus(j) !== 'running' &&
          j.conversation_id &&
          (!targetFilter || j.target === targetFilter)
      );
    if (!prev) die('no previous resumable job found in this workspace');
  } else {
    const prevId = opts.id || opts._[0];
    if (!prevId) die('`continue` requires `--id <job-id>` or `--last`');
    const resolved = resolveJob(prevId, root);
    prev = resolved.job;
    jobRoot = resolved.root;
  }
  if (liveJobStatus(prev) === 'running') die(`job ${prev.id} is still running`);
  if (!prev.conversation_id) die(`job ${prev.id} has no recorded session ID to continue`);

  const targetCwd = prev.cwd || jobRoot || resolveCommandCwd(opts);
  if (!fs.existsSync(targetCwd)) die(`recorded working directory "${targetCwd}" no longer exists`);

  const prompt = readTaskPrompt(opts);
  const timeout = validateSendTimeout(opts.timeout || prev.timeout);
  const jobOpts = {
    target: prev.target,
    profileId: prev.profile_id || null,
    prompt,
    readonly: opts.readonly ? true : opts.writable ? false : Boolean(prev.readonly),
    permissions: pickExplicitPermission(opts, prev.permissions || null),
    explicitConfigPath: opts.config,
    raw: opts.raw !== undefined ? Boolean(opts.raw) : Boolean(prev.raw),
    model: opts.model,
    effort: opts.effort,
    speed: pickExplicitSpeed(opts),
    prior: prev,
    timeout,
    conversationId: prev.conversation_id,
    continuedFrom: prev.id,
    cwd: targetCwd,
  };

  if (opts.wait) {
    const { job, root: nextRoot } = await runJobInline(jobOpts, {
      onStarted: (record) => {
        if (!opts.json) process.stderr.write(`[cospan-local] ${formatJobStartLine(record)}\n`);
      },
    });
    printInlineJobFinished(job, nextRoot, Boolean(opts.json));
    return;
  }

  const record = launchDetachedJob(jobOpts);
  printJobStarted(record, Boolean(opts.json));
}

export async function cmdRestart(opts) {
  validatePermissionsFlags(opts);
  const prevId = opts._[0] || opts.id;
  if (!prevId) die('`restart` requires `<job-id>`');
  const { job: prev, root: jobRoot } = resolveJob(prevId, repoRoot(resolveCommandCwd(opts)));
  if (liveJobStatus(prev) === 'running') die(`job ${prev.id} is still running`);
  if (!prev.spec_file || !fs.existsSync(prev.spec_file)) die(`job ${prev.id} has no spec_file`);
  const spec = JSON.parse(fs.readFileSync(prev.spec_file, 'utf8'));
  const targetCwd = spec.cwd || prev.cwd || jobRoot || resolveCommandCwd(opts);
  const timeout = validateSendTimeout(opts.timeout || spec.timeout);
  const jobOpts = {
    target: spec.target,
    profileId: spec.profile_id || prev.profile_id || null,
    prompt: spec.prompt,
    readonly: spec.readonly,
    permissions: pickExplicitPermission(opts, spec.permissions || null),
    explicitConfigPath: opts.config,
    raw: spec.raw,
    model: opts.model,
    effort: opts.effort,
    speed: pickExplicitSpeed(opts),
    prior: spec,
    timeout,
    restartedFrom: prev.id,
    cwd: targetCwd,
  };

  if (opts.wait) {
    const { job, root: nextRoot } = await runJobInline(jobOpts, {
      onStarted: (record) => {
        if (!opts.json) process.stderr.write(`[cospan-local] ${formatJobStartLine(record)}\n`);
      },
    });
    printInlineJobFinished(job, nextRoot, Boolean(opts.json));
    return;
  }

  const record = launchDetachedJob(jobOpts);
  printJobStarted(record, Boolean(opts.json));
}
