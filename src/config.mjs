import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  buildLiveHarnessCatalog,
  DEFAULT_NATIVE_SUBAGENTS,
  HARNESS_IDS,
  normalizeModelEffortAndSpeed,
  TARGET_MODEL_SHORTCUTS,
} from './harness-catalog.mjs';
import { replaceFile } from './state-lock.mjs';

export { TARGET_MODEL_SHORTCUTS };

function buildBuiltinDefaults() {
  const catalog = buildLiveHarnessCatalog();
  const out = {};
  for (const id of HARNESS_IDS) {
    out[id] = structuredClone(catalog[id].defaultConfig);
  }
  return out;
}

export const BUILTIN_CONFIG = {
  permissions: 'unrestricted',
  nativeSubagents: structuredClone(DEFAULT_NATIVE_SUBAGENTS),
  defaults: buildBuiltinDefaults(),
  mappings: {
    agy: {
      'gemini-3.8-flash': 'gemini-3.8-flash-medium',
      flash: 'gemini-3.8-flash-medium',
      'gemini-4-neon': 'gemini-4-neon-medium',
      neon: 'gemini-4-neon-medium',
      'gemini-4-carbon': 'gemini-4-carbon-medium',
      carbon: 'gemini-4-carbon-medium',
      'gemini-4-argon': 'gemini-4-argon-medium',
      argon: 'gemini-4-argon-medium',
      'gemini-4-hydrogen': 'gemini-4-hydrogen-medium',
      hydrogen: 'gemini-4-hydrogen-medium',
      'claude-opus-5-5': 'claude-opus-5-5-medium',
      opus: 'claude-opus-5-5-medium',
      'claude-sonnet-5-5': 'claude-sonnet-5-5-medium',
      sonnet: 'claude-sonnet-5-5-medium',
    },
    codex: {
      sol: 'gpt-6.2-sol',
      terra: 'gpt-6.1-terra',
      astra: 'gpt-6.2-astra',
      luna: 'gpt-6-luna',
    },
    openai: {
      '5.4': 'gpt-5.4',
      '5.2-codex': 'gpt-5.2-codex',
      '5.1-codex': 'gpt-5.1-codex',
      '5': 'gpt-5',
      mini: 'gpt-5-mini',
    },
    claude: {
      sonnet: 'sonnet',
      opus: 'opus',
      haiku: 'haiku',
      fable: 'fable',
    },
    dsh: {
      flash: 'deepseek-flash',
      'v4.1-flash': 'deepseek-flash',
      'deepseek-v4.1-flash': 'deepseek-flash',
      pro: 'deepseek-v4-pro',
      'v4-pro': 'deepseek-v4-pro',
    },
  },
};

export function cospanHomeDir() {
  return (
    process.env.COSPAN_LOCAL_HOME ||
    process.env.COSPAN_HOME ||
    path.join(os.homedir(), '.cospan-local')
  );
}

export function legacyCospanHomeDir() {
  return path.join(os.homedir(), '.cospan');
}

export const configDir = cospanHomeDir;

export function targetsFilePath() {
  return path.join(cospanHomeDir(), 'targets.json');
}

export function legacyTargetsFilePath() {
  return path.join(legacyCospanHomeDir(), 'targets.json');
}

export function globalConfigFilePath() {
  return path.join(cospanHomeDir(), 'config.json');
}

export function realpathNative(targetPath) {
  return (fs.realpathSync.native || fs.realpathSync)(targetPath);
}

export function workspaceTrajectoryDir(workspaceRoot) {
  let canonical = workspaceRoot || process.cwd();
  try {
    canonical = realpathNative(canonical);
  } catch {}
  const baseSlug =
    (path.basename(canonical) || 'workspace')
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'workspace';
  const hash = createHash('sha256').update(canonical).digest('hex').slice(0, 16);
  return path.join(cospanHomeDir(), 'trajectories', `${baseSlug}-${hash}`);
}

export function trajectoryConfigFilePath(workspaceRoot) {
  return path.join(workspaceTrajectoryDir(workspaceRoot), 'config.json');
}

export function workspaceConfigCandidates(workspaceRoot) {
  if (!workspaceRoot) return [];
  return [
    path.join(workspaceRoot, '.cospan-local', 'config.json'),
    path.join(workspaceRoot, 'cospan-local.config.json'),
  ];
}

function isPermissionMode(value) {
  return value === 'restricted' || value === 'unrestricted';
}

function readJsonIfExists(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function mergeProfilesMap(baseProfiles, incomingProfiles) {
  const out = structuredClone(baseProfiles || {});
  if (!incomingProfiles || typeof incomingProfiles !== 'object') return out;
  for (const [profileId, patch] of Object.entries(incomingProfiles)) {
    if (patch === null) {
      out[profileId] = null;
      continue;
    }
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) continue;
    const prev = out[profileId] && typeof out[profileId] === 'object' ? out[profileId] : {};
    out[profileId] = { ...prev, ...patch, id: profileId };
  }
  return out;
}

function mergeDefaultsGroup(targetGroup, incomingGroup) {
  if (!incomingGroup || typeof incomingGroup !== 'object') return;
  for (const [key, vals] of Object.entries(incomingGroup)) {
    if (!vals || typeof vals !== 'object' || Array.isArray(vals)) continue;
    const normalized = { ...vals };
    if (normalized.speed === undefined && typeof normalized.fast === 'boolean') {
      normalized.speed = normalized.fast ? 'fast' : 'standard';
    }
    delete normalized.fast;
    const prev = targetGroup[key] || {};
    const mergedProfiles =
      normalized.profiles !== undefined
        ? mergeProfilesMap(prev.profiles, normalized.profiles)
        : prev.profiles;
    targetGroup[key] = { ...prev, ...normalized };
    if (mergedProfiles !== undefined) targetGroup[key].profiles = mergedProfiles;
  }
}

function mergeConfigLayer(base, layer) {
  if (!layer || typeof layer !== 'object') return base;
  const out = structuredClone(base);
  if (isPermissionMode(layer.permissions)) out.permissions = layer.permissions;
  if (layer.nativeSubagents && typeof layer.nativeSubagents === 'object') {
    out.nativeSubagents ||= {};
    for (const [subId, patch] of Object.entries(layer.nativeSubagents)) {
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) continue;
      out.nativeSubagents[subId] = { ...(out.nativeSubagents[subId] || {}), ...patch, id: subId };
    }
  }
  if (layer.defaults && typeof layer.defaults === 'object') {
    out.defaults ||= {};
    mergeDefaultsGroup(out.defaults, layer.defaults);
  }
  if (layer.mappings && typeof layer.mappings === 'object') {
    out.mappings ||= {};
    mergeDefaultsGroup(out.mappings, layer.mappings);
  }
  return out;
}

export function loadEffectiveConfig({
  workspaceRoot = process.cwd(),
  explicitConfigPath = null,
} = {}) {
  let merged = structuredClone(BUILTIN_CONFIG);
  const loadedFiles = [];

  const applyLayer = (filePath, data) => {
    merged = mergeConfigLayer(merged, data);
    loadedFiles.push(filePath);
  };

  const candidates = [
    globalConfigFilePath(),
    workspaceRoot ? trajectoryConfigFilePath(workspaceRoot) : null,
    ...workspaceConfigCandidates(workspaceRoot),
  ].filter(Boolean);

  for (const filePath of candidates) {
    const data = readJsonIfExists(filePath);
    if (data) applyLayer(filePath, data);
  }

  const explicit = explicitConfigPath || process.env.COSPAN_LOCAL_CONFIG || null;
  if (explicit) {
    const resolved = path.resolve(explicit);
    const data = readJsonIfExists(resolved);
    if (!data) throw new Error(`cannot read or parse config file: ${resolved}`);
    applyLayer(resolved, data);
  }

  const liveCatalog = buildLiveHarnessCatalog();
  for (const id of HARNESS_IDS) {
    const cfg = merged.defaults[id];
    if (!cfg) continue;
    const clamped = normalizeModelEffortAndSpeed(id, cfg.model, cfg.effort, cfg.speed, liveCatalog);
    cfg.effort = clamped.effort;
    cfg.speed = clamped.speed;

    if (cfg.profiles && typeof cfg.profiles === 'object') {
      for (const [pid, prof] of Object.entries(cfg.profiles)) {
        if (prof === null || !prof || typeof prof !== 'object') {
          delete cfg.profiles[pid];
          continue;
        }
        const pClamped = normalizeModelEffortAndSpeed(
          id,
          prof.model || cfg.model,
          prof.effort || 'high',
          prof.speed || 'fast',
          liveCatalog
        );
        prof.id = pid;
        prof.effort = pClamped.effort;
        prof.speed = pClamped.speed;
      }
    }
  }

  return { config: merged, loadedFiles };
}

export function saveGlobalConfig(patch, { replace = false } = {}) {
  const filePath = globalConfigFilePath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const existing = replace ? {} : readJsonIfExists(filePath) || {};
  const next = replace ? structuredClone(patch || {}) : mergeConfigLayer(existing, patch || {});
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8');
  replaceFile(tmp, filePath);
  return filePath;
}

export function resetGlobalConfig() {
  const filePath = globalConfigFilePath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, '{}\n', 'utf8');
  replaceFile(tmp, filePath);
  return filePath;
}

export function resolveEffectivePermissions(
  config,
  targetId,
  { restricted = false, unrestricted = false } = {}
) {
  if (restricted) return 'restricted';
  if (unrestricted) return 'unrestricted';
  const targetPerm = targetId ? config?.defaults?.[targetId]?.permissions : null;
  if (isPermissionMode(targetPerm)) return targetPerm;
  if (isPermissionMode(config?.permissions)) return config.permissions;
  return 'unrestricted';
}

export function ensureDefaultGlobalConfig() {
  const file = globalConfigFilePath();
  if (fs.existsSync(file)) return { path: file, created: false };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{}\n', 'utf8');
  return { path: file, created: true };
}

function resolvePriorEffortInput(driver, prior) {
  const priorEffortInherit = prior.effort_inherit ?? (driver.id !== 'agy' && prior.effort == null);
  if (priorEffortInherit) return 'inherit';
  return prior.effort || undefined;
}

export function resolveJobModelAndEffort({
  driver,
  model,
  effort,
  speed,
  config,
  prior = null,
}) {
  const effectiveSpeed =
    speed !== undefined
      ? speed
      : prior?.speed !== undefined
        ? prior.speed
        : config?.defaults?.[driver.id]?.speed;

  if (!prior) {
    return driver.resolveConfig({ kind: 'send', model, effort, speed: effectiveSpeed, config });
  }
  const hasModel = model !== undefined;
  const hasEffort = effort !== undefined;
  if (hasModel && hasEffort) {
    return driver.resolveConfig({ kind: 'send', model, effort, speed: effectiveSpeed, config });
  }
  if (!hasModel && !hasEffort) {
    const resolved = driver.resolveConfig({
      kind: 'send',
      model: prior.model ?? 'inherit',
      effort: resolvePriorEffortInput(driver, prior),
      speed: effectiveSpeed,
      config,
    });
    return {
      model: prior.model ?? null,
      effort: prior.effort ?? null,
      speed: resolved.speed,
    };
  }
  if (hasModel) {
    return driver.resolveConfig({
      kind: 'send',
      model,
      effort: resolvePriorEffortInput(driver, prior),
      speed: effectiveSpeed,
      config,
    });
  }
  const priorModelInherit = prior.model_inherit ?? prior.model == null;
  if (priorModelInherit) {
    const modelInput = driver.id === 'agy' ? undefined : 'inherit';
    return driver.resolveConfig({
      kind: 'send',
      model: modelInput,
      effort,
      speed: effectiveSpeed,
      config,
    });
  }
  const effortOnly = driver.resolveConfig({
    kind: 'send',
    model: 'inherit',
    effort,
    speed: effectiveSpeed,
    config,
  });
  return { model: prior.model, effort: effortOnly.effort, speed: effortOnly.speed };
}
