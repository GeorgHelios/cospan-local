import { buildLiveHarnessCatalog, normalizeModelEffortAndSpeed } from '../harness-catalog.mjs';
import { buildOpenAiApiChildEnv } from '../secrets.mjs';
import { BUILTIN_CONFIG, loadEffectiveConfig } from '../targets.mjs';
import { codexDriver } from './codex.mjs';

const VALID_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const VALID_SPEEDS = new Set(['inherit', 'standard', 'fast', 'ultrafast']);

function normalizeEffort(effort, fallback) {
  if (!effort) return fallback;
  const e = String(effort).toLowerCase();
  if (e === 'inherit') return null;
  if (VALID_EFFORTS.has(e)) return e;
  throw new Error(`invalid --effort "${effort}" for openai (expected low|medium|high|xhigh|inherit)`);
}

function normalizeSpeed(speed, fallback) {
  if (speed === undefined || speed === null || speed === '') return fallback || 'standard';
  const s = String(speed).toLowerCase();
  if (s === 'default') return 'standard';
  if (s === 'priority') return 'fast';
  if (VALID_SPEEDS.has(s)) return s;
  throw new Error(`invalid --speed "${speed}" for openai (expected inherit|standard|fast)`);
}

export function resolveOpenAiModelAndEffort({ kind = 'send', model, effort, speed, config } = {}) {
  const effective = config || loadEffectiveConfig().config;
  const defaults = { ...BUILTIN_CONFIG.defaults.openai, ...(effective?.defaults?.openai || {}) };
  const mappings = { ...(BUILTIN_CONFIG.mappings.openai || {}), ...(effective?.mappings?.openai || {}) };

  const defaultModel =
    kind === 'ask' ? defaults.askModel || defaults.model || 'gpt-5-mini' : defaults.model || 'gpt-5.2-codex';
  const defaultEffort = kind === 'ask' ? defaults.askEffort || 'low' : defaults.effort || 'high';
  const defaultSpeed = defaults.speed || 'standard';

  const rawModel = model || defaultModel;
  const resolvedModel =
    rawModel === 'inherit' ? defaultModel : Object.hasOwn(mappings, rawModel) ? mappings[rawModel] : rawModel;

  const rawEffort = normalizeEffort(effort, defaultEffort === 'inherit' ? null : defaultEffort);
  const rawSpeed = normalizeSpeed(speed, defaultSpeed);

  const catalog = buildLiveHarnessCatalog();
  const clamped = normalizeModelEffortAndSpeed('openai', resolvedModel, rawEffort || 'inherit', rawSpeed, catalog);
  return {
    model: resolvedModel,
    effort: clamped.effort === 'inherit' ? null : clamped.effort,
    speed: clamped.speed,
  };
}

function currentBaseUrl() {
  try {
    return loadEffectiveConfig().config?.defaults?.openai?.baseUrl || '';
  } catch {
    return '';
  }
}

/**
 * OpenAI API driver: talks to the OpenAI HTTP API directly through a bundled Node runner
 * (no Codex CLI / Copilot CLI required). Text-only: it cannot read or modify local files.
 */
export const openaiDriver = {
  ...codexDriver,
  id: 'openai',
  displayName: 'OpenAI API (direct HTTP)',
  supportsSpeed: true,
  installHint: 'OpenAI API mode needs only Node.js and an API key entered in the Cospan Local panel.',

  humanResumeCommand() {
    return null;
  },

  resolveConfig({ kind = 'send', model, effort, speed, config } = {}) {
    return resolveOpenAiModelAndEffort({ kind, model, effort, speed, config });
  },

  buildInvocation({ prompt, model, effort, speed, workspace, conversationId = null }) {
    const args = ['--model', model];
    if (effort) args.push('--effort', effort);
    if (speed && speed !== 'inherit') args.push('--speed', speed);
    if (conversationId) args.push('--thread', conversationId);
    const baseUrl = currentBaseUrl();
    if (baseUrl) args.push('--base-url', baseUrl);
    return { args, stdinText: prompt, cwd: workspace };
  },

  buildEnv({ config } = {}) {
    const effective = config || loadEffectiveConfig().config;
    return buildOpenAiApiChildEnv({ baseUrl: effective?.defaults?.openai?.baseUrl || '' });
  },
};
