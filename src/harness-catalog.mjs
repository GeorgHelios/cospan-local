import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Real per-model capability catalog for Codex (live-synced from ~/.codex/models_cache.json),
 * DeepSeek Harness, Claude Code, and Antigravity's native subagents (`invoke_subagent`).
 */

export const HARNESS_IDS = ['codex', 'openai', 'dsh', 'claude'];

export const NATIVE_SUBAGENT_MODEL_TIERS = [
  { value: 'inherit', label: 'Inherit（继承主对话模型）', hintZh: '与当前主对话使用相同模型' },
  { value: 'pro', label: 'Pro（强推理模型）', hintZh: '复杂分析、架构与重任务' },
  { value: 'flash', label: 'Flash（快速均衡模型）', hintZh: '轻量任务与浏览器默认档位' },
  { value: 'flash_lite', label: 'Flash Lite（极速最轻）', hintZh: '简单/高并发琐碎任务' },
];

export const NATIVE_SUBAGENT_WORKSPACES = [
  { value: 'inherit', label: 'Inherit（共享当前工作区）' },
  { value: 'share', label: 'Share（共享仓库独立副本）' },
  { value: 'branch', label: 'Branch（完全隔离克隆）' },
];

export const DEFAULT_NATIVE_SUBAGENTS = {
  self: {
    id: 'self',
    typeName: 'self',
    label: '通用子对话 (self)',
    description: '完整读写与命令工具，独立上下文执行子任务',
    enabled: true,
    model: 'inherit',
    workspace: 'inherit',
    supportsWorkspace: true,
    specialty: '独立模块开发、并行实现子任务、方案细化与本地验证',
  },
  research: {
    id: 'research',
    typeName: 'research',
    label: '只读调研子对话 (research)',
    description: '只读工具集，适合大范围代码扫描、文件阅读与检索',
    enabled: true,
    model: 'flash',
    workspace: 'inherit',
    supportsWorkspace: false,
    specialty: '仓库代码梳理、依赖与调用链调研、多文件只读分析',
  },
  browser: {
    id: 'browser',
    typeName: 'browser',
    label: '浏览器子对话 (browser)',
    description: '内置 Webview 浏览器，可点击、填表、截屏与视觉验证',
    enabled: true,
    model: 'flash',
    workspace: 'inherit',
    supportsWorkspace: false,
    specialty: '打开本地/线上网页实测交互流程、页面视觉与布局检查',
  },
};

export const DEFAULT_CODEX_PROFILES = {
  sol: {
    id: 'sol',
    label: 'Sol · 日常编码与审查',
    enabled: true,
    model: 'gpt-6.2-sol',
    effort: 'high',
    speed: 'fast',
    specialty: '日常核心编码实现、代码审查与漏洞深挖、快速 Bug 排查',
  },
  astra: {
    id: 'astra',
    label: 'Astra · 深度架构与高难推理',
    enabled: true,
    model: 'gpt-6.2-astra',
    effort: 'xhigh',
    speed: 'fast',
    specialty: '复杂架构评审、高难算法/数学推理、疑难根因分析与方案挑刺',
  },
  terra: {
    id: 'terra',
    label: 'Terra · 页面交互与端到端实测',
    enabled: true,
    model: 'gpt-6.1-terra',
    effort: 'medium',
    speed: 'fast',
    specialty: '前端页面实测、Computer Use / 浏览器交互验证、UI 回归排查',
  },
};

const EFFORT_LABELS = {
  inherit: { label: 'Inherit', hintZh: '跟随 CLI 默认配置' },
  off: { label: 'Off', hintZh: '关闭深度思考 · 极速' },
  none: { label: 'None', hintZh: '关闭思考' },
  minimal: { label: 'Minimal', hintZh: '极简思考' },
  low: { label: 'Low', hintZh: '低 · 快速响应' },
  medium: { label: 'Medium', hintZh: '中 · 均衡' },
  high: { label: 'High', hintZh: '高 · 复杂推理' },
  xhigh: { label: 'XHigh', hintZh: '极高 · 深度推理' },
  max: { label: 'Max', hintZh: '最大思考深度' },
  ultra: { label: 'Ultra', hintZh: '极致推理 + 自动委派' },
};

const SPEED_LABELS = {
  inherit: { label: '跟随默认', flagDesc: '跟随 CLI config', hintZh: '不传覆盖参数，沿用本地 CLI 默认速度' },
  standard: { label: 'Standard', flagDesc: 'service_tier="default"', hintZh: '标准速度与基础额度消耗' },
  fast: { label: 'Fast', flagDesc: 'service_tier="fast"', hintZh: '2x 加速响应（额度消耗提高）' },
  ultrafast: { label: 'Ultrafast', flagDesc: 'service_tier="ultrafast"', hintZh: '最高速度档位（延迟敏感任务）' },
};

function makeEffortOption(value, customDesc = null) {
  const meta = EFFORT_LABELS[value] || { label: value, hintZh: value };
  return { value, label: meta.label, hintZh: customDesc || meta.hintZh };
}

function makeSpeedOption(value, customDesc = null, flagOverride = null) {
  const meta = SPEED_LABELS[value] || { label: value, flagDesc: value, hintZh: value };
  return {
    value,
    label: meta.label,
    flagDesc: flagOverride || meta.flagDesc,
    hintZh: customDesc || meta.hintZh,
  };
}

const FALLBACK_CODEX_MODELS = [
  {
    value: 'gpt-6.2-sol',
    label: 'GPT-6.2-Sol (sol)',
    shortcut: 'sol',
    defaultEffort: 'medium',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    speedTiers: ['inherit', 'standard', 'fast', 'ultrafast'],
  },
  {
    value: 'gpt-6.2-astra',
    label: 'GPT-6.2-Astra (astra)',
    shortcut: 'astra',
    defaultEffort: 'medium',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    speedTiers: ['inherit', 'standard', 'fast'],
  },
  {
    value: 'gpt-6.1-terra',
    label: 'GPT-6.1 Terra (terra)',
    shortcut: 'terra',
    defaultEffort: 'medium',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    speedTiers: ['inherit', 'standard', 'fast'],
  },
  {
    value: 'gpt-6-luna',
    label: 'GPT-6-Luna (luna)',
    shortcut: 'luna',
    defaultEffort: 'medium',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    speedTiers: ['inherit', 'standard', 'fast'],
  },
];

function codexHomeDir() {
  return process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

export function detectCodexAuthSummary() {
  const authPath = path.join(codexHomeDir(), 'auth.json');
  const envApiKey = Boolean(process.env.OPENAI_API_KEY);
  try {
    if (fs.existsSync(authPath)) {
      const parsed = JSON.parse(fs.readFileSync(authPath, 'utf8'));
      const mode = parsed?.auth_mode || (parsed?.OPENAI_API_KEY ? 'apikey' : 'unknown');
      if (envApiKey) {
        return { mode: 'api_key_env', labelZh: 'API 额度（OPENAI_API_KEY 环境变量）' };
      }
      if (mode === 'chatgpt') {
        return { mode: 'chatgpt', labelZh: 'ChatGPT 订阅套餐额度（非 API 计费）' };
      }
      if (parsed?.OPENAI_API_KEY || mode === 'apikey') {
        return { mode: 'api_key', labelZh: 'OpenAI API 额度' };
      }
    }
  } catch {}
  if (envApiKey) return { mode: 'api_key_env', labelZh: 'API 额度（OPENAI_API_KEY）' };
  return { mode: 'unknown', labelZh: '跟随 Codex CLI 登录态' };
}

function readLiveCodexModels() {
  const cachePath = path.join(codexHomeDir(), 'models_cache.json');
  try {
    if (!fs.existsSync(cachePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if (!Array.isArray(parsed?.models)) return null;
    const visible = parsed.models.filter((m) => m && m.slug && m.visibility !== 'hide');
    if (!visible.length) return null;

    const models = visible.map((m) => {
      const rawEfforts = Array.isArray(m.supported_reasoning_levels)
        ? m.supported_reasoning_levels.map((x) => String(x.effort || '').toLowerCase()).filter(Boolean)
        : ['low', 'medium', 'high', 'xhigh'];
      const efforts = [...new Set([...rawEfforts, 'inherit'])];

      const speedSet = new Set(['inherit', 'standard']);
      const extraTiers = Array.isArray(m.additional_speed_tiers) ? m.additional_speed_tiers : [];
      for (const tier of extraTiers) {
        const norm = String(tier || '').toLowerCase();
        if (norm === 'priority' || norm === 'fast') speedSet.add('fast');
        else if (norm === 'ultrafast') speedSet.add('ultrafast');
      }
      if (Array.isArray(m.service_tiers)) {
        for (const t of m.service_tiers) {
          const id = String(t?.id || '').toLowerCase();
          if (id === 'priority' || id === 'fast') speedSet.add('fast');
          else if (id === 'ultrafast') speedSet.add('ultrafast');
        }
      }

      return {
        value: m.slug,
        label: m.display_name ? `${m.display_name} (${m.slug})` : m.slug,
        defaultEffort: m.default_reasoning_level || 'medium',
        efforts: efforts.map((e) => makeEffortOption(e)),
        speedTiers: [...speedSet].map((s) => makeSpeedOption(s)),
      };
    });

    models.push({
      value: 'inherit',
      label: 'Inherit（跟随 ~/.codex/config.toml 默认）',
      defaultEffort: 'inherit',
      efforts: ['inherit', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].map((e) =>
        makeEffortOption(e)
      ),
      speedTiers: ['inherit', 'standard', 'fast', 'ultrafast'].map((s) => makeSpeedOption(s)),
    });
    return models;
  } catch {
    return null;
  }
}

function buildFallbackCodexModels() {
  const list = FALLBACK_CODEX_MODELS.map((m) => ({
    value: m.value,
    label: m.label,
    shortcut: m.shortcut,
    defaultEffort: m.defaultEffort,
    efforts: [...m.efforts, 'inherit'].map((e) => makeEffortOption(e)),
    speedTiers: m.speedTiers.map((s) => makeSpeedOption(s)),
  }));
  list.push({
    value: 'inherit',
    label: 'Inherit（跟随 ~/.codex/config.toml 默认）',
    defaultEffort: 'inherit',
    efforts: ['inherit', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].map((e) =>
      makeEffortOption(e)
    ),
    speedTiers: ['inherit', 'standard', 'fast', 'ultrafast'].map((s) => makeSpeedOption(s)),
  });
  return list;
}

const DSH_EFFORTS = ['inherit', 'off', 'low', 'high', 'max'].map((e) => makeEffortOption(e));
const DSH_SPEEDS = [
  makeSpeedOption('standard', '无独立速度档位（将思考强度设为 off 可极速非思考输出）', '无独立速度参数'),
];

const CLAUDE_SPEEDS_FAST = [
  makeSpeedOption('standard', '标准响应速度', '标准模式'),
  makeSpeedOption('fast', '高优先级加速输出（--settings \'{"fastMode":true}\'）', '--settings fastMode'),
];
const CLAUDE_SPEEDS_STD = [makeSpeedOption('standard', '该模型仅支持标准速度', '标准模式')];

const OPENAI_API_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'inherit'].map((e) => makeEffortOption(e));
const OPENAI_API_SPEEDS = [
  makeSpeedOption('standard', '标准 API 速度与常规计费', 'service_tier="default"'),
  makeSpeedOption('fast', 'Priority 加速响应（API 计费提高）', 'service_tier="fast"'),
  makeSpeedOption('inherit', '不传覆盖参数，跟随默认', '跟随默认'),
];

function buildOpenAiApiModels(codexLiveModels) {
  const curated = [
    { value: 'gpt-5.4', label: 'GPT-5.4 (gpt-5.4)', defaultEffort: 'high' },
    { value: 'gpt-5.2-codex', label: 'GPT-5.2 Codex (gpt-5.2-codex)', defaultEffort: 'high' },
    { value: 'gpt-5.1-codex', label: 'GPT-5.1 Codex (gpt-5.1-codex)', defaultEffort: 'high' },
    { value: 'gpt-5', label: 'GPT-5 (gpt-5)', defaultEffort: 'medium' },
    { value: 'gpt-5-mini', label: 'GPT-5 Mini (gpt-5-mini)', defaultEffort: 'low' },
    { value: 'o3', label: 'o3 (o3)', defaultEffort: 'high' },
    { value: 'o4-mini', label: 'o4-mini (o4-mini)', defaultEffort: 'medium' },
    { value: 'gpt-4.1', label: 'GPT-4.1 (gpt-4.1)', defaultEffort: 'medium' },
  ];
  const seen = new Set();
  const out = [];
  for (const m of curated) {
    seen.add(m.value);
    out.push({
      value: m.value,
      label: m.label,
      defaultEffort: m.defaultEffort,
      efforts: OPENAI_API_EFFORTS,
      speedTiers: OPENAI_API_SPEEDS,
    });
  }
  if (Array.isArray(codexLiveModels)) {
    for (const m of codexLiveModels) {
      if (!m?.value || m.value === 'inherit' || seen.has(m.value)) continue;
      seen.add(m.value);
      out.push({
        value: m.value,
        label: m.label,
        defaultEffort: m.defaultEffort || 'medium',
        efforts: m.efforts || OPENAI_API_EFFORTS,
        speedTiers: m.speedTiers || OPENAI_API_SPEEDS,
      });
    }
  }
  return out;
}

export function buildLiveHarnessCatalog() {
  const codexLive = readLiveCodexModels();
  const codexModels = codexLive || buildFallbackCodexModels();
  const codexAuth = detectCodexAuthSummary();
  const openAiApiModels = buildOpenAiApiModels(codexLive);

  return {
    codex: {
      id: 'codex',
      name: 'OpenAI Codex',
      shortName: 'codex',
      vendor: 'OpenAI · GPT（支持按模型细分多档位分工）',
      accent: '#6366F1',
      primaryCallable: true,
      supportsProfiles: true,
      liveCatalogSynced: Boolean(codexLive),
      billingInfoZh: codexAuth.labelZh,
      billingMode: codexAuth.mode,
      supportsSpeed: true,
      models: codexModels,
      defaultConfig: {
        enabled: true,
        model: 'gpt-6.2-sol',
        effort: 'high',
        speed: 'fast',
        quietReport: true,
        permissions: 'unrestricted',
        specialty: '按模型档位分工：Sol 编码审查 / Astra 深度推理 / Terra 交互实测',
        askModel: 'gpt-6.2-sol',
        askEffort: 'low',
        profiles: structuredClone(DEFAULT_CODEX_PROFILES),
      },
    },
    openai: {
      id: 'openai',
      name: 'OpenAI API',
      shortName: 'openai',
      vendor: 'OpenAI API 余额直连（直接调用 HTTP 接口，无需任何 CLI；仅文本问答/审查/方案，不改本地文件）',
      accent: '#10B981',
      primaryCallable: true,
      supportsProfiles: false,
      supportsApiKey: true,
      liveCatalogSynced: false,
      billingInfoZh: 'OpenAI API 余额计费（直连 HTTP，与 Codex 订阅无关）',
      billingMode: 'api_key',
      supportsSpeed: true,
      models: openAiApiModels,
      defaultConfig: {
        enabled: true,
        model: 'gpt-5.2-codex',
        effort: 'high',
        speed: 'standard',
        quietReport: true,
        permissions: 'unrestricted',
        baseUrl: '',
        specialty: '使用个人 OpenAI API 余额做代码审查、方案分析与复杂推理（纯文本，不直接改文件）',
        askModel: 'gpt-5-mini',
        askEffort: 'low',
      },
    },
    dsh: {
      id: 'dsh',
      name: 'DeepSeek Harness',
      shortName: 'dsh',
      vendor: 'DeepSeek & Custom Providers',
      accent: '#2563EB',
      primaryCallable: false,
      supportsProfiles: false,
      liveCatalogSynced: false,
      billingInfoZh: '跟随本地 DeepSeek Harness 登录/Provider 配置',
      supportsSpeed: false,
      models: [
        {
          value: 'inherit',
          label: 'Inherit（跟随 ~/.dsh 默认配置）',
          defaultEffort: 'inherit',
          efforts: DSH_EFFORTS,
          speedTiers: DSH_SPEEDS,
        },
        {
          value: 'deepseek-flash',
          label: 'DeepSeek V4.1 Flash (deepseek-flash)',
          defaultEffort: 'low',
          efforts: DSH_EFFORTS,
          speedTiers: DSH_SPEEDS,
        },
        {
          value: 'deepseek-v4-pro',
          label: 'DeepSeek V4 Pro (deepseek-v4-pro)',
          defaultEffort: 'high',
          efforts: DSH_EFFORTS,
          speedTiers: DSH_SPEEDS,
        },
      ],
      defaultConfig: {
        enabled: true,
        model: 'inherit',
        effort: 'inherit',
        speed: 'standard',
        permissions: 'unrestricted',
        provider: 'deepseek-official',
        specialty: '大范围仓库调研、代码梳理、文档总结、并发轻量核查',
        askModel: 'inherit',
        askEffort: 'inherit',
      },
    },
    claude: {
      id: 'claude',
      name: 'Claude Code',
      shortName: 'claude',
      vendor: 'Anthropic · Claude',
      accent: '#D97757',
      primaryCallable: false,
      supportsProfiles: false,
      liveCatalogSynced: false,
      billingInfoZh: '跟随 Claude Code 登录态',
      supportsSpeed: true,
      models: [
        {
          value: 'sonnet',
          label: 'Claude Sonnet (sonnet)',
          defaultEffort: 'high',
          efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'inherit'].map((e) => makeEffortOption(e)),
          speedTiers: CLAUDE_SPEEDS_STD,
        },
        {
          value: 'opus',
          label: 'Claude Opus (opus)',
          defaultEffort: 'high',
          efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'inherit'].map((e) => makeEffortOption(e)),
          speedTiers: CLAUDE_SPEEDS_FAST,
        },
        {
          value: 'fable',
          label: 'Claude Fable (fable)',
          defaultEffort: 'high',
          efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'inherit'].map((e) => makeEffortOption(e)),
          speedTiers: CLAUDE_SPEEDS_FAST,
        },
        {
          value: 'haiku',
          label: 'Claude Haiku (haiku)',
          defaultEffort: 'low',
          efforts: ['low', 'medium', 'high', 'inherit'].map((e) => makeEffortOption(e)),
          speedTiers: CLAUDE_SPEEDS_STD,
        },
        {
          value: 'inherit',
          label: 'Inherit（跟随 Claude Code 默认）',
          defaultEffort: 'inherit',
          efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'inherit'].map((e) => makeEffortOption(e)),
          speedTiers: CLAUDE_SPEEDS_FAST,
        },
      ],
      defaultConfig: {
        enabled: true,
        model: 'sonnet',
        effort: 'high',
        speed: 'standard',
        permissions: 'unrestricted',
        specialty: '前端页面开发、UI 交互细节与长文代码重构',
        askModel: 'sonnet',
        askEffort: 'low',
      },
    },
  };
}

export const HARNESS_CATALOG = buildLiveHarnessCatalog();

export function getModelCapabilities(harnessId, modelId, catalog = buildLiveHarnessCatalog()) {
  const harness = catalog[harnessId];
  if (!harness) return { efforts: [], speedTiers: [] };
  const exact = harness.models.find((m) => m.value === modelId);
  if (exact) return { efforts: exact.efforts, speedTiers: exact.speedTiers };
  const fallback = harness.models[0];
  return {
    efforts: fallback?.efforts || [],
    speedTiers: fallback?.speedTiers || [],
  };
}

export function normalizeModelEffortAndSpeed(
  harnessId,
  modelId,
  effort,
  speed,
  catalog = buildLiveHarnessCatalog()
) {
  const caps = getModelCapabilities(harnessId, modelId, catalog);
  const validEfforts = caps.efforts.map((e) => e.value);
  const validSpeeds = caps.speedTiers.map((s) => s.value);

  let nextEffort = effort;
  if (validEfforts.length && nextEffort && !validEfforts.includes(nextEffort)) {
    if (nextEffort === 'ultra' && validEfforts.includes('max')) nextEffort = 'max';
    else if (nextEffort === 'max' && validEfforts.includes('xhigh')) nextEffort = 'xhigh';
    else if (nextEffort === 'xhigh' && validEfforts.includes('high')) nextEffort = 'high';
    else nextEffort = validEfforts[0];
  }

  let nextSpeed = speed || 'standard';
  if (validSpeeds.length && !validSpeeds.includes(nextSpeed)) {
    if (nextSpeed === 'ultrafast' && validSpeeds.includes('fast')) nextSpeed = 'fast';
    else if (validSpeeds.includes('standard')) nextSpeed = 'standard';
    else nextSpeed = validSpeeds[0];
  }

  return { effort: nextEffort, speed: nextSpeed };
}

export const TARGET_MODEL_SHORTCUTS = {
  codex: ['sol', 'terra', 'astra', 'luna'],
  openai: ['gpt-5.4', 'gpt-5.2-codex', 'gpt-5.1-codex', 'gpt-5', 'gpt-5-mini', 'o3', 'o4-mini', 'gpt-4.1'],
  claude: ['sonnet', 'opus', 'haiku', 'fable'],
  dsh: ['flash', 'pro', 'v4.1-flash', 'v4-pro'],
};
