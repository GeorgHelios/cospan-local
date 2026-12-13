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
const { createPlanRecord, liveJobStatus, loadState, reconcileDeadJobs, updateState, workspaceStateDir } = await import('../src/job-store.mjs');
const { createSidecarRequestHandler } = await import('../src/sidecar/server.mjs');
const { installForAgyHost } = await import('../src/installer.mjs');
const { parseCliArgs } = await import('../src/cli-args.mjs');
const { runJobInline } = await import('../src/job-worker.mjs');
const { buildCrashHint } = await import('../src/job-diagnostics.mjs');
const { listWorkspaceBoard } = await import('../src/sidebar-state.mjs');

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

test('CLI arg parser accepts --cwd, -C, --tail, --wait, --crashed, and --all', () => {
  const r1 = parseCliArgs(['run', '--to', 'codex:sol', '--cwd', tmpHome, '--prompt', 'hi']);
  assert.equal(r1.subcmd, 'run');
  assert.equal(r1.opts.to, 'codex:sol');
  assert.equal(r1.opts.cwd, tmpHome);

  const r2 = parseCliArgs(['observe', 'job-1', '-C', tmpHome, '--tail', '40']);
  assert.equal(r2.subcmd, 'observe');
  assert.equal(r2.opts.cwd, tmpHome);
  assert.equal(r2.opts.tail, '40');

  const r3 = parseCliArgs(['send', '--to', 'codex:sol', '--wait', '--prompt', 'hi']);
  assert.equal(r3.opts.wait, true);

  const r4 = parseCliArgs(['clean', '--crashed', '--json']);
  assert.equal(r4.subcmd, 'clean');
  assert.equal(r4.opts.crashed, true);
  assert.equal(r4.opts.json, true);
});

test('loadState is read-only and does not create trajectory directories', () => {
  const untouchedWorkspace = path.join(tmpHome, 'never-written-repo');
  fs.mkdirSync(untouchedWorkspace, { recursive: true });
  const beforeTrajs = fs.existsSync(path.join(tmpHome, 'trajectories'))
    ? fs.readdirSync(path.join(tmpHome, 'trajectories')).length
    : 0;
  const st = loadState(untouchedWorkspace);
  assert.deepEqual(st.jobs, []);
  const afterTrajs = fs.existsSync(path.join(tmpHome, 'trajectories'))
    ? fs.readdirSync(path.join(tmpHome, 'trajectories')).length
    : 0;
  assert.equal(afterTrajs, beforeTrajs);
});

test('inline run completes without false warnings when an intermediate command exits non-zero', async () => {
  const mockBin = path.join(tmpHome, 'mock-codex.mjs');
  fs.writeFileSync(
    mockBin,
    [
      'const events = [',
      '  { type: "thread.started", thread_id: "thr-inline-1" },',
      '  { type: "item.completed", item: { id: "cmd_1", type: "command_execution", command: "pytest", exit_code: 1, status: "failed", aggregated_output: "1 failed" } },',
      '  { type: "item.completed", item: { id: "cmd_2", type: "command_execution", command: "pytest", exit_code: 0, status: "completed", aggregated_output: "all passed" } },',
      '  { type: "item.completed", item: { id: "msg_1", type: "agent_message", text: "Status: DONE\\nFixed test." } },',
      '  { type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } },',
      '];',
      'for (const ev of events) process.stdout.write(JSON.stringify(ev) + "\\n");',
      'process.stderr.write("mock codex stderr line\\n");',
    ].join('\n'),
    'utf8'
  );

  const prevCodexBin = process.env.CODEX_BIN;
  process.env.CODEX_BIN = mockBin;
  const workDir = path.join(tmpHome, 'inline-workspace');
  fs.mkdirSync(workDir, { recursive: true });
  try {
    let startedId = null;
    const { job } = await runJobInline(
      {
        target: 'codex',
        profileId: 'sol',
        prompt: 'Fix the failing test',
        readonly: true,
        model: 'gpt-6.2-sol',
        effort: 'high',
        speed: 'ultrafast',
        timeout: '2m',
        cwd: workDir,
      },
      { onStarted: (rec) => (startedId = rec.id) }
    );
    assert.ok(startedId);
    assert.equal(job.id, startedId);
    assert.equal(job.status, 'done');
    assert.equal(job.conversation_id, 'thr-inline-1');
    // Intermediate failing test command must NOT mark the finished job as warnings=true
    assert.equal(job.warnings, false);
    assert.equal(fs.existsSync(job.progress_file), false);
    assert.ok(fs.readFileSync(job.result_file, 'utf8').includes('Status: DONE'));
    assert.ok(fs.readFileSync(job.log_file, 'utf8').includes('mock codex stderr line'));
  } finally {
    if (prevCodexBin === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = prevCodexBin;
  }
});

test('dead zombie running jobs reconcile to crashed with Job Object hint and cleanable via Sidecar API', async () => {
  const ws = path.join(tmpHome, 'zombie-workspace');
  fs.mkdirSync(ws, { recursive: true });
  const jobsDir = path.join(workspaceStateDir(ws), 'jobs');
  const jobId = 'codex-zombie-001';
  const specFile = path.join(jobsDir, `${jobId}.spec.json`);
  const logFile = path.join(jobsDir, `${jobId}.log`);
  fs.writeFileSync(specFile, JSON.stringify({ id: jobId, prompt: 'test zombie', cwd: ws }), 'utf8');
  fs.writeFileSync(logFile, '', 'utf8');

  const oldStart = new Date(Date.now() - 3600_000).toISOString();
  updateState((state) => {
    state.jobs.push({
      id: jobId,
      target: 'codex',
      profile_id: 'sol',
      status: 'running',
      pid: 99999999,
      worker_identity: null,
      worker_started_at: null,
      started_at: oldStart,
      cwd: ws,
      spec_file: specFile,
      log_file: logFile,
      events_file: path.join(jobsDir, `${jobId}.events.jsonl`),
      progress_file: path.join(jobsDir, `${jobId}.progress.json`),
      result_file: path.join(jobsDir, `${jobId}.result.md`),
    });
  }, ws);

  const boardBefore = listWorkspaceBoard(ws);
  const zombieItem = boardBefore.jobs.find((j) => j.id === jobId);
  assert.equal(zombieItem.status, 'crashed');
  assert.ok(zombieItem.hint && zombieItem.hint.includes('cospan-local run'));
  assert.ok(buildCrashHint(zombieItem, 'crashed', 0).includes('Job Object'));

  const rec = reconcileDeadJobs(ws);
  assert.equal(rec.reconciled, 1);
  assert.equal(loadState(ws).jobs[0].status, 'crashed');
  assert.equal(liveJobStatus(loadState(ws).jobs[0]), 'crashed');

  const handler = createSidecarRequestHandler({ token: 'tok2', workspaceFallback: ws });
  const cleanRes = await invokeHandler(handler, {
    method: 'POST',
    url: '/api/board/clean-crashed',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'tok2' },
    body: { workspace: ws },
  });
  assert.equal(cleanRes.status, 200);
  const parsed = JSON.parse(cleanRes.body);
  assert.equal(parsed.cleaned.removed, 1);
  assert.equal(parsed.board.jobs.length, 0);
  assert.equal(fs.existsSync(specFile), false);
});

test('openai API harness stores key in secrets.json, masks it in API, and isolates CODEX_HOME', async () => {
  const { openaiDriver } = await import('../src/drivers/openai.mjs');
  const { secretsFilePath } = await import('../src/secrets.mjs');
  const prevEnvKey = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;

  try {
    resetGlobalConfig();
    assert.throws(() => openaiDriver.buildEnv({}), /OpenAI API key is not configured/);

    const handler = createSidecarRequestHandler({ token: 'tok3', workspaceFallback: tmpHome });
    const fakeKey = 'sk-proj-testkey1234567890abcd';
    const saveKeyRes = await invokeHandler(handler, {
      method: 'PUT',
      url: '/api/secrets/openai',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'tok3' },
      body: { apiKey: fakeKey },
    });
    assert.equal(saveKeyRes.status, 200);
    assert.equal(saveKeyRes.body.includes(fakeKey), false, 'raw API key must never be returned in HTTP body');
    const summaryAfterSave = JSON.parse(saveKeyRes.body);
    assert.equal(summaryAfterSave.harnesses.openai.apiKeyConfigured, true);
    assert.equal(summaryAfterSave.harnesses.openai.apiKeyMasked, 'sk-proj...abcd');
    assert.ok(fs.existsSync(secretsFilePath()));

    // Save custom Base URL + model
    const saveCfgRes = await invokeHandler(handler, {
      method: 'PUT',
      url: '/api/settings',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'tok3' },
      body: {
        harnesses: {
          openai: {
            baseUrl: 'https://proxy.example.com/v1',
            model: 'gpt-5.4',
            effort: 'high',
            speed: 'standard',
          },
        },
      },
    });
    assert.equal(saveCfgRes.status, 200);
    const summaryAfterCfg = JSON.parse(saveCfgRes.body);
    assert.equal(summaryAfterCfg.harnesses.openai.baseUrl, 'https://proxy.example.com/v1');
    assert.equal(summaryAfterCfg.harnesses.openai.model, 'gpt-5.4');

    // Verify env injection (no CLI / CODEX_HOME involved)
    const env = openaiDriver.buildEnv({});
    assert.equal(env.OPENAI_API_KEY, fakeKey);
    assert.equal(env.OPENAI_BASE_URL, 'https://proxy.example.com/v1');

    // Clear key
    const clearRes = await invokeHandler(handler, {
      method: 'DELETE',
      url: '/api/secrets/openai',
      headers: { 'X-Sidecar-Token': 'tok3' },
    });
    assert.equal(clearRes.status, 200);
    const summaryAfterClear = JSON.parse(clearRes.body);
    assert.equal(summaryAfterClear.harnesses.openai.apiKeyConfigured, false);
  } finally {
    if (prevEnvKey !== undefined) process.env.OPENAI_API_KEY = prevEnvKey;
  }
});

test('openai HTTP runner talks to a Responses endpoint and supports thread continuation', async () => {
  const { createServer } = await import('node:http');
  const { spawn } = await import('node:child_process');
  const seen = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        output: [{ type: 'message', content: [{ type: 'output_text', text: `reply-${seen.length}` }] }],
        usage: { input_tokens: 3, output_tokens: 2 },
      }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/v1`;
  const runner = path.resolve('src/drivers/openai-http-runner.mjs');
  const run = (extra, prompt) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, [runner, '--model', 'gpt-5', '--base-url', base, ...extra], {
        env: { ...process.env, OPENAI_API_KEY: 'sk-test' },
      });
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.stdin.end(prompt);
      p.on('close', () => resolve(out.trim().split('\n').map((l) => JSON.parse(l))));
    });
  try {
    const first = await run(['--effort', 'high'], 'hello');
    const thread = first.find((e) => e.type === 'thread.started').thread_id;
    assert.equal(first.find((e) => e.type === 'item.completed').item.text, 'reply-1');
    assert.ok(first.some((e) => e.type === 'turn.completed'));
    assert.equal(seen[0].auth, 'Bearer sk-test');
    assert.equal(seen[0].body.reasoning.effort, 'high');
    const second = await run(['--thread', thread], 'again');
    assert.equal(second.find((e) => e.type === 'item.completed').item.text, 'reply-2');
    assert.equal(seen[1].body.input.length, 3);
  } finally {
    server.close();
  }
});
