import fs from 'node:fs';
import { die, resolveCommandCwd } from '../cli-args.mjs';
import { createPlanRecord, liveJobStatus, loadState, repoRoot } from '../job-store.mjs';
import { buildRoutingSummary, resolveHarnessProfile } from '../routing.mjs';
import { discoverAllTargets, loadEffectiveConfig } from '../targets.mjs';

export function cmdRoute(opts) {
  const root = repoRoot(resolveCommandCwd(opts));
  const summary = buildRoutingSummary({
    workspaceRoot: root,
    explicitConfigPath: opts.config,
    probeVersion: false,
  });
  if (opts.json) {
    process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
    return;
  }

  process.stdout.write('=== Antigravity 主对话 & 原生子对话 (invoke_subagent，不走外部 CLI) ===\n');
  for (const s of Object.values(summary.native_subagents)) {
    const st = s.enabled ? 'ENABLED ' : 'DISABLED';
    process.stdout.write(
      `  agy:${s.id.padEnd(9)} ${st} model=${String(s.model).padEnd(11)} ` +
        `workspace=${String(s.workspace).padEnd(8)} ${s.specialty}\n`
    );
  }

  process.stdout.write('\n=== Codex 多模型分工档位 (cospan-local send --to codex:<profile>) ===\n');
  const codex = summary.harnesses.codex;
  const codexReady = codex.installed && codex.enabled;
  for (const p of Object.values(codex.profiles || {})) {
    const st = !codex.installed ? 'NOT INSTALLED' : codexReady && p.enabled ? 'READY   ' : 'DISABLED';
    process.stdout.write(
      `  codex:${p.id.padEnd(7)} ${st} model=${String(p.model).padEnd(16)} ` +
        `effort=${String(p.effort).padEnd(8)} speed=${String(p.speed).padEnd(10)} ${p.specialty}\n`
    );
  }

  process.stdout.write('\n=== 其他外部 Harness ===\n');
  for (const h of Object.values(summary.harnesses)) {
    if (h.id === 'codex') continue;
    const status = !h.installed ? 'NOT INSTALLED' : h.enabled ? 'READY' : 'DISABLED';
    process.stdout.write(
      `  ${h.id.padEnd(13)} ${status.padEnd(14)} model=${String(h.model || 'default').padEnd(16)} ` +
        `effort=${String(h.effort || 'default').padEnd(8)} ${h.specialty}\n`
    );
  }
}

function parseSubtasksInput(opts) {
  let rawText = null;
  if (opts.subtasksJson) rawText = opts.subtasksJson;
  else if (opts.subtasksFile) rawText = fs.readFileSync(opts.subtasksFile, 'utf8');
  else if (opts.stdin) rawText = fs.readFileSync(0, 'utf8');
  if (!rawText) die('`plan create` requires `--subtasks-json`, `--subtasks-file`, or `--stdin`');
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    die(`invalid subtasks JSON: ${err.message}`);
  }
  const list = Array.isArray(parsed) ? parsed : parsed?.subtasks;
  if (!Array.isArray(list) || list.length === 0) die('subtasks JSON must be a non-empty array');
  return list;
}

export function cmdPlan(opts) {
  const action = (opts._[0] || 'list').toLowerCase();
  const root = repoRoot(resolveCommandCwd(opts));

  if (action === 'create') {
    const goal = opts.goal || opts.title || '任务拆解计划';
    const rawSubtasks = parseSubtasksInput(opts);
    const { config } = loadEffectiveConfig({ workspaceRoot: root, explicitConfigPath: opts.config });
    const discovered = discoverAllTargets({ probeVersion: false });

    const enriched = rawSubtasks.map((st, idx) => {
      const rawHarness = String(st.harness || st.to || 'antigravity').toLowerCase();
      let model = st.model || null;
      let effort = st.effort || null;
      let speed = st.speed || 'standard';
      let harnessLabel = rawHarness;

      if (rawHarness.startsWith('codex') || ['dsh', 'claude'].includes(rawHarness)) {
        const prof = resolveHarnessProfile(rawHarness, {
          profileId: st.profile || null,
          config,
          discovered,
          workspaceRoot: root,
          overrideModel: st.model,
          overrideEffort: st.effort,
          overrideSpeed: st.speed,
        });
        harnessLabel = prof.profile_id ? `${prof.harness}:${prof.profile_id}` : prof.harness;
        model = prof.model;
        effort = prof.effort;
        speed = prof.speed;
      }
      return {
        id: st.id || `st-${idx + 1}`,
        title: st.title || st.summary || `Subtask ${idx + 1}`,
        task_type: st.task_type || st.taskType || '任务',
        harness: harnessLabel,
        model,
        effort,
        speed,
        readonly: Boolean(st.readonly),
        depends_on: Array.isArray(st.depends_on) ? st.depends_on : [],
        prompt: st.prompt || st.title || '',
        status: st.status || 'pending',
      };
    });

    const plan = createPlanRecord({ goal, subtasks: enriched, root });
    if (opts.json) {
      process.stdout.write(JSON.stringify(plan, null, 2) + '\n');
      return;
    }
    process.stdout.write(`Plan ${plan.id} created (${plan.subtasks.length} subtasks): ${plan.goal}\n`);
    for (const st of plan.subtasks) {
      const speedTag = st.speed && st.speed !== 'standard' ? `/${st.speed}` : '';
      process.stdout.write(
        `  - ${st.id} [${st.task_type}] -> ${st.harness} (${st.model || 'default'}/${st.effort || 'default'}${speedTag}): ${st.title}\n`
      );
    }
    return;
  }

  if (action === 'list') {
    const state = loadState(root);
    const jobsById = new Map((state.jobs || []).map((j) => [j.id, j]));
    const plans = (state.plans || []).map((p) => ({
      ...p,
      subtasks: (p.subtasks || []).map((s) => {
        const linked = s.job_id ? jobsById.get(s.job_id) : null;
        return linked ? { ...s, status: liveJobStatus(linked) } : s;
      }),
    }));
    if (opts.json) {
      process.stdout.write(JSON.stringify({ plans }, null, 2) + '\n');
      return;
    }
    if (!plans.length) {
      process.stdout.write('No task plans recorded in this workspace.\n');
      return;
    }
    for (const p of plans.slice(-10)) {
      process.stdout.write(`${p.id} | ${p.subtasks.length} subtasks | ${p.goal}\n`);
    }
    return;
  }

  die(`unknown plan action "${action}" (expected create|list)`);
}
