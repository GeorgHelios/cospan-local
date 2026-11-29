import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cospan-local-test-'));
process.env.COSPAN_LOCAL_HOME = tmpHome;

const { codexDriver } = await import('../src/drivers/codex.mjs');
const { claudeDriver } = await import('../src/drivers/claude.mjs');
const { wrapPrompt } = await import('../src/envelope.mjs');
const { saveGlobalConfig, resetGlobalConfig } = await import('../src/config.mjs');
const { normalizeModelEffortAndSpeed } = await import('../src/harness-catalog.mjs');
const { resolveHarnessProfile, buildRoutingSummary } = await import('../src/routing.mjs');
const { createPlanRecord, loadState } = await import('../src/job-store.mjs');
const { createSidecarRequestHandler } = await import('../src/sidecar/server.mjs');
const { installForAgyHost } = await import('../src/installer.mjs');

async function invokeHandler(handler, { method = 'GET', url = '/', headers = {}, body = null }) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  req.destroy = () => {};
  const res = {
    status: 200,
    headers: {},
    body: '',
    writeHead(status, hdrs) {
      this.status = status;
      this.headers = hdrs || {};
    },
    end(chunk = '') {
      this.body += String(chunk);
    },
  };
  const promise = handler(req, res);
  if (body !== null) {
    req.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8'));
  }
  req.emit('end');
  await promise;
  return res;
}

test('codex driver maps real efforts (incl. max/ultra) and speed tiers (standard/fast/ultrafast/inherit)', () => {
  const invUltra = codexDriver.buildInvocation({
    kind: 'send',
    prompt: 'code',
    model: 'gpt-6.2-sol',
    effort: 'ultra',
    speed: 'ultrafast',
    workspace: tmpHome,
  });
  assert.ok(invUltra.args.includes('model_reasoning_effort="ultra"'));
  assert.ok(invUltra.args.includes('service_tier="ultrafast"'));

  const invFast = codexDriver.buildInvocation({
    kind: 'send',
    prompt: 'code',
    model: 'gpt-6.2-astra',
    effort: 'max',
    speed: 'fast',
    workspace: tmpHome,
  });
  assert.ok(invFast.args.includes('model_reasoning_effort="max"'));
  assert.ok(invFast.args.includes('service_tier="fast"'));
});

test('per-model clamping enforces real capabilities: sol ultrafast vs astra fast-only vs luna no-ultra', () => {
  const sol = normalizeModelEffortAndSpeed('codex', 'gpt-6.2-sol', 'ultra', 'ultrafast');
  assert.equal(sol.effort, 'ultra');
  assert.equal(sol.speed, 'ultrafast');

  const astra = normalizeModelEffortAndSpeed('codex', 'gpt-6.2-astra', 'ultra', 'ultrafast');
  assert.equal(astra.effort, 'ultra');
  assert.equal(astra.speed, 'fast');

  const luna = normalizeModelEffortAndSpeed('codex', 'gpt-6-luna', 'ultra', 'ultrafast');
  assert.equal(luna.effort, 'max');
  assert.equal(luna.speed, 'fast');
});

test('silent-worker envelope instructs Codex to write code only and emit minimal receipt', () => {
  const wrapped = wrapPrompt({
    prompt: 'Implement retry logic in src/http.js',
    cwd: tmpHome,
    branch: 'main',
    readonly: false,
    quietReport: true,
  });
  assert.ok(wrapped.includes('SILENT WORKER'));
  assert.ok(wrapped.includes('<=5-line receipt'));
});

test('codex multi-model profiles resolve codex:sol, codex:astra, codex:terra independently', () => {
  resetGlobalConfig();
  saveGlobalConfig({
    defaults: {
      dsh: { enabled: false },
      codex: {
        quietReport: true,
        profiles: {
          sol: { model: 'gpt-6.2-sol', effort: 'high', speed: 'ultrafast' },
          astra: { model: 'gpt-6.2-astra', effort: 'xhigh', speed: 'ultrafast' }, // should clamp to fast!
          terra: { model: 'gpt-6.1-terra', effort: 'medium', speed: 'fast' },
        },
      },
    },
  });

  const sol = resolveHarnessProfile('codex:sol', { workspaceRoot: tmpHome });
  assert.equal(sol.harness, 'codex');
  assert.equal(sol.profile_id, 'sol');
  assert.equal(sol.model, 'gpt-6.2-sol');
  assert.equal(sol.speed, 'ultrafast');

  const astra = resolveHarnessProfile('codex:astra', { workspaceRoot: tmpHome });
  assert.equal(astra.profile_id, 'astra');
  assert.equal(astra.model, 'gpt-6.2-astra');
  assert.equal(astra.effort, 'xhigh');
  assert.equal(astra.speed, 'fast');

  const terra = resolveHarnessProfile('codex', { profileId: 'terra', workspaceRoot: tmpHome });
  assert.equal(terra.profile_id, 'terra');
  assert.equal(terra.model, 'gpt-6.1-terra');
});

test('claude driver adds --settings fastMode only when speed=fast', () => {
  const invFast = claudeDriver.buildInvocation({
    kind: 'send',
    prompt: 'ui',
    model: 'opus',
    effort: 'max',
    speed: 'fast',
    workspace: tmpHome,
  });
  assert.equal(invFast.args[invFast.args.indexOf('--settings') + 1], '{"fastMode":true}');
});

test('sidecar HTTP handler saves nativeSubagents, Codex profiles, quietReport, and preserves disabled dsh', async () => {
  const handler = createSidecarRequestHandler({
    token: 'test-tok',
    workspaceFallback: tmpHome,
  });

  const putRes = await invokeHandler(handler, {
    method: 'PUT',
    url: '/api/settings',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'test-tok' },
    body: {
      nativeSubagents: {
        self: { model: 'pro', workspace: 'share', enabled: true },
        research: { model: 'flash_lite', enabled: true },
      },
      harnesses: {
        codex: {
          quietReport: true,
          profiles: {
            sol: { model: 'gpt-6.2-sol', effort: 'ultra', speed: 'ultrafast' },
            luna_fast: {
              label: 'Luna · 极简快写',
              model: 'gpt-6-luna',
              effort: 'ultra', // clamped -> max
              speed: 'ultrafast', // clamped -> fast
              enabled: true,
              specialty: '简单脚本与小改动',
            },
          },
        },
      },
    },
  });
  assert.equal(putRes.status, 200);
  const data = JSON.parse(putRes.body);
  assert.equal(data.native_subagents.self.model, 'pro');
  assert.equal(data.native_subagents.self.workspace, 'share');
  assert.equal(data.native_subagents.self.execution_mode, 'native_invoke_subagent');
  assert.equal(data.harnesses.codex.quietReport, true);
  assert.equal(data.harnesses.codex.profiles.sol.speed, 'ultrafast');
  assert.equal(data.harnesses.codex.profiles.luna_fast.effort, 'max');
  assert.equal(data.harnesses.codex.profiles.luna_fast.speed, 'fast');
  // dsh stays disabled untouched!
  assert.equal(data.harnesses.dsh.enabled, false);

  // Delete custom Codex profile
  const delRes = await invokeHandler(handler, {
    method: 'PUT',
    url: '/api/settings',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'test-tok' },
    body: { harnesses: { codex: { profiles: { luna_fast: null } } } },
  });
  assert.equal(delRes.status, 200);
  const afterDel = JSON.parse(delRes.body);
  assert.equal(afterDel.harnesses.codex.profiles.luna_fast, undefined);
});

test('plan creation and installer bundle verify silent-worker and native subagent rules', () => {
  const plan = createPlanRecord({
    goal: 'Neon 主控 + Codex 静默实现',
    subtasks: [
      { id: 'st-1', title: '梳理调用链', task_type: '调研', harness: 'agy:research', readonly: true },
      { id: 'st-2', title: '核心逻辑实现', task_type: '编码', harness: 'codex:sol', speed: 'ultrafast' },
    ],
    root: tmpHome,
  });
  assert.ok(loadState(tmpHome).plans.some((p) => p.id === plan.id));

  const pluginsDir = path.join(tmpHome, 'agy-plugins');
  const res = installForAgyHost({ pluginsRoot: pluginsDir });
  const rulesText = fs.readFileSync(path.join(res.pluginDir, 'rules', 'AGENTS.md'), 'utf8');
  assert.ok(rulesText.includes('invoke_subagent'));
  assert.ok(rulesText.includes('Silent-Worker'));
  assert.ok(rulesText.includes('codex:sol'));
  const summary = buildRoutingSummary({ workspaceRoot: tmpHome });
  assert.ok(summary.native_subagents.self);
  assert.ok(summary.harnesses.codex.profiles.sol);
});
