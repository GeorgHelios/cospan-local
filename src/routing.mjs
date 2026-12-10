import {
  buildLiveHarnessCatalog,
  DEFAULT_NATIVE_SUBAGENTS,
  getModelCapabilities,
  HARNESS_IDS,
  NATIVE_SUBAGENT_MODEL_TIERS,
  NATIVE_SUBAGENT_WORKSPACES,
  normalizeModelEffortAndSpeed,
} from './harness-catalog.mjs';
import { getOpenAiSecretStatus } from './secrets.mjs';
import { discoverAllTargets, loadEffectiveConfig } from './targets.mjs';

/**
 * Parse `--to codex:astra` or `--to codex --profile astra` cleanly.
 */
export function parseTargetAndProfile(rawTarget, explicitProfile = null) {
  const s = String(rawTarget || '').trim();
  const colonIdx = s.indexOf(':');
  if (colonIdx > 0) {
    return {
      target: s.slice(0, colonIdx).toLowerCase(),
      profileId: explicitProfile || s.slice(colonIdx + 1).trim().toLowerCase(),
    };
  }
  return {
    target: s.toLowerCase(),
    profileId: explicitProfile ? String(explicitProfile).trim().toLowerCase() : null,
  };
}

/**
 * Resolve execution settings for a target harness (and optional named model profile,
 * e.g. `codex:sol`, `codex:astra`, `codex:terra`).
 */
export function resolveHarnessProfile(
  rawTarget,
  {
    profileId: explicitProfile = null,
    config = null,
    discovered = null,
    workspaceRoot = process.cwd(),
    explicitConfigPath = null,
    overrideModel = undefined,
    overrideEffort = undefined,
    overrideSpeed = undefined,
    overrideReadonly = undefined,
  } = {}
) {
  const { target: id, profileId } = parseTargetAndProfile(rawTarget, explicitProfile);
  const catalog = buildLiveHarnessCatalog();
  const effectiveConfig =
    config || loadEffectiveConfig({ workspaceRoot, explicitConfigPath }).config;
  const targets = discovered || discoverAllTargets({ probeVersion: false });
  const meta = catalog[id];
  if (!meta) throw new Error(`unknown harness "${rawTarget}"`);

  const cfg = effectiveConfig?.defaults?.[id] || meta.defaultConfig;
  let activeProfile = null;
  let resolvedProfileId = null;

  if (cfg.profiles && typeof cfg.profiles === 'object') {
    if (profileId) {
      activeProfile = cfg.profiles[profileId] || null;
      if (!activeProfile) {
        const available = Object.keys(cfg.profiles).join(', ') || 'none';
        throw new Error(`unknown profile "${profileId}" for ${id} (available: ${available})`);
      }
      resolvedProfileId = profileId;
    } else if (!overrideModel) {
      // Pick first enabled profile as default when no profile/model override specified
      const firstEnabled = Object.entries(cfg.profiles).find(([, p]) => p && p.enabled !== false);
      if (firstEnabled) {
        resolvedProfileId = firstEnabled[0];
        activeProfile = firstEnabled[1];
      }
    }
  }

  const model =
    overrideModel !== undefined ? overrideModel : activeProfile?.model ?? cfg.model;
  const rawEffort =
    overrideEffort !== undefined ? overrideEffort : activeProfile?.effort ?? cfg.effort;
  const rawSpeed =
    overrideSpeed !== undefined ? overrideSpeed : activeProfile?.speed ?? cfg.speed;
  const clamped = normalizeModelEffortAndSpeed(id, model, rawEffort, rawSpeed, catalog);

  return {
    harness: id,
    profile_id: resolvedProfileId,
    profile_label: activeProfile?.label || null,
    harness_name: meta.name,
    installed: Boolean(targets?.[id]?.installed),
    enabled: cfg.enabled !== false && (activeProfile ? activeProfile.enabled !== false : true),
    model: model || null,
    effort: clamped.effort || null,
    speed: clamped.speed || 'standard',
    specialty: activeProfile?.specialty || cfg.specialty || meta.defaultConfig.specialty || '',
    readonly: Boolean(overrideReadonly),
    permissions: cfg.permissions || effectiveConfig.permissions || 'unrestricted',
  };
}

function buildEnrichedProfilesMap(harnessId, cfg, catalog) {
  if (!cfg.profiles || typeof cfg.profiles !== 'object') return null;
  const out = {};
  for (const [pid, raw] of Object.entries(cfg.profiles)) {
    if (!raw || typeof raw !== 'object') continue;
    const selectedModel = raw.model || cfg.model;
    const caps = getModelCapabilities(harnessId, selectedModel, catalog);
    const clamped = normalizeModelEffortAndSpeed(
      harnessId,
      selectedModel,
      raw.effort,
      raw.speed,
      catalog
    );
    out[pid] = {
      id: pid,
      label: raw.label || pid,
      enabled: raw.enabled !== false,
      model: selectedModel,
      effort: clamped.effort,
      speed: clamped.speed,
      specialty: raw.specialty || '',
      activeEfforts: caps.efforts,
      activeSpeedTiers: caps.speedTiers,
    };
  }
  return out;
}

/**
 * Build live unified orchestration inventory:
 *  - `native_subagents`: Antigravity built-in `invoke_subagent` profiles (no CLI detour!)
 *  - `harnesses`: External CLI harnesses (`codex` with multi-model profiles, `dsh`, `claude`)
 */
export function buildRoutingSummary({
  workspaceRoot = process.cwd(),
  explicitConfigPath = null,
  probeVersion = false,
} = {}) {
  const catalog = buildLiveHarnessCatalog();
  const { config, loadedFiles } = loadEffectiveConfig({ workspaceRoot, explicitConfigPath });
  const discovered = discoverAllTargets({ probeVersion });

  const nativeSubagents = {};
  for (const [subId, def] of Object.entries(DEFAULT_NATIVE_SUBAGENTS)) {
    const saved = config.nativeSubagents?.[subId] || {};
    nativeSubagents[subId] = {
      ...def,
      ...saved,
      id: subId,
      typeName: def.typeName,
      execution_mode: 'native_invoke_subagent',
      enabled: saved.enabled !== undefined ? Boolean(saved.enabled) : def.enabled,
      model: saved.model || def.model,
      workspace: def.supportsWorkspace ? saved.workspace || def.workspace : 'inherit',
      specialty: saved.specialty !== undefined ? saved.specialty : def.specialty,
    };
  }

  const harnesses = {};
  for (const id of HARNESS_IDS) {
    const meta = catalog[id];
    const cfg = config.defaults[id] || meta.defaultConfig;
    const targetInfo = discovered[id] || { installed: false, binary: null, version: null };
    const selectedModel = cfg.model ?? meta.defaultConfig.model;
    const modelCaps = getModelCapabilities(id, selectedModel, catalog);
    const clamped = normalizeModelEffortAndSpeed(id, selectedModel, cfg.effort, cfg.speed, catalog);
    const profiles = meta.supportsProfiles ? buildEnrichedProfilesMap(id, cfg, catalog) : null;
    const apiSecret = id === 'openai' ? getOpenAiSecretStatus() : null;
    const billingInfoZh =
      id === 'openai'
        ? apiSecret?.configured
          ? `🔑 OpenAI API 余额计费（已配置 ${apiSecret.masked}）`
          : '⚠️ 尚未配置 OpenAI API Key（请填写后使用）'
        : meta.billingInfoZh || '';
    const billingMode =
      id === 'openai'
        ? apiSecret?.configured
          ? 'api_key'
          : 'missing_key'
        : meta.billingMode || null;

    harnesses[id] = {
      id,
      name: meta.name,
      vendor: meta.vendor,
      accent: meta.accent,
      primaryCallable: Boolean(meta.primaryCallable),
      supportsProfiles: Boolean(meta.supportsProfiles),
      supportsApiKey: Boolean(meta.supportsApiKey),
      liveCatalogSynced: Boolean(meta.liveCatalogSynced),
      billingInfoZh,
      billingMode,
      installed: targetInfo.installed,
      binary: targetInfo.binary,
      version: targetInfo.version,
      enabled: cfg.enabled !== false,
      model: selectedModel,
      effort: clamped.effort,
      speed: clamped.speed,
      supportsSpeed: Boolean(meta.supportsSpeed),
      quietReport: cfg.quietReport !== undefined ? Boolean(cfg.quietReport) : Boolean(meta.defaultConfig.quietReport),
      permissions: cfg.permissions || config.permissions || 'unrestricted',
      provider: cfg.provider || null,
      ...(id === 'openai'
        ? {
            baseUrl: cfg.baseUrl || '',
            apiKeyConfigured: Boolean(apiSecret?.configured),
            apiKeyMasked: apiSecret?.masked || '',
            apiKeySource: apiSecret?.source || 'none',
          }
        : {}),
      specialty: cfg.specialty ?? meta.defaultConfig.specialty ?? '',
      models: meta.models,
      activeEfforts: modelCaps.efforts,
      activeSpeedTiers: modelCaps.speedTiers,
      ...(profiles ? { profiles } : {}),
    };
  }

  return {
    workspace: workspaceRoot,
    host: 'antigravity',
    orchestration_mode: 'autonomous_main_conversation',
    loaded_files: loadedFiles,
    native_subagent_options: {
      models: NATIVE_SUBAGENT_MODEL_TIERS,
      workspaces: NATIVE_SUBAGENT_WORKSPACES,
    },
    native_subagents: nativeSubagents,
    harnesses,
  };
}
