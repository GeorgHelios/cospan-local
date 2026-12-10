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
  throw new Error(
    `invalid --effort "${effort}" for openai (expected low|medium|high|xhigh|max|inherit)`
  );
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

  const defaultModel = kind === 'ask' ? defaults.askModel || defaults.model || 'gpt-5-mini' : defaults.model || 'gpt-5.2-codex';
  const defaultEffort = kind === 'ask' ? defaults.askEffort || 'low' : defaults.effort || 'high';
  const defaultSpeed = defaults.speed || 'standard';

  const rawModel = model || defaultModel;
  const resolvedModel =
    rawModel === 'inherit'
      ? null
      : Object.hasOwn(mappings, rawModel)
        ? mappings[rawModel]
        : rawModel;

  const rawEffort = normalizeEffort(effort, defaultEffort === 'inherit' ? null : defaultEffort);
  const rawSpeed = normalizeSpeed(speed, defaultSpeed);

  if (resolvedModel) {
    const catalog = buildLiveHarnessCatalog();
    const clamped = normalizeModelEffortAndSpeed(
      'openai',
      resolvedModel,
      rawEffort || 'inherit',
      rawSpeed,
      catalog
    );
    return {
      model: resolvedModel,
      effort: clamped.effort === 'inherit' ? null : clamped.effort,
      speed: clamped.speed,
    };
  }
  return { model: null, effort: rawEffort, speed: rawSpeed };
}

export const openaiDriver = {
  ...codexDriver,
  id: 'openai',
  displayName: 'OpenAI API (via Codex CLI)',
  supportsSpeed: true,
  installHint:
    'OpenAI API mode uses Codex CLI as its local coding engine. Install `@openai/codex` or Codex.app and enter your OpenAI API key in the Cospan Local panel.',

  resolveConfig({ kind = 'send', model, effort, speed, config } = {}) {
    return resolveOpenAiModelAndEffort({ kind, model, effort, speed, config });
  },

  buildEnv({ config } = {}) {
    const effective = config || loadEffectiveConfig().config;
    const baseUrl = effective?.defaults?.openai?.baseUrl || '';
    return buildOpenAiApiChildEnv({ baseUrl });
  },
};
