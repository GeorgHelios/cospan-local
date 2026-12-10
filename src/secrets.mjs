import fs from 'node:fs';
import path from 'node:path';
import { cospanHomeDir } from './config.mjs';
import { replaceFile } from './state-lock.mjs';

export function secretsFilePath() {
  return path.join(cospanHomeDir(), 'secrets.json');
}

export function openAiCodexHomeDir() {
  return path.join(cospanHomeDir(), 'codex-api-home');
}

export function maskApiKey(rawKey) {
  const key = String(rawKey || '').trim();
  if (!key) return '';
  if (key.length <= 10) return '****' + key.slice(-2);
  const prefix = key.slice(0, Math.min(7, key.length - 4));
  const suffix = key.slice(-4);
  return `${prefix}...${suffix}`;
}

function readSecretsRaw() {
  const filePath = secretsFilePath();
  if (!fs.existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeSecretsRaw(data) {
  const filePath = secretsFilePath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  replaceFile(tmp, filePath);
  return filePath;
}

export function getOpenAiApiKey() {
  const data = readSecretsRaw();
  const saved = typeof data?.openai?.apiKey === 'string' ? data.openai.apiKey.trim() : '';
  return saved || '';
}

export function getOpenAiSecretStatus() {
  const saved = getOpenAiApiKey();
  const envKey = typeof process.env.OPENAI_API_KEY === 'string' ? process.env.OPENAI_API_KEY.trim() : '';
  if (saved) {
    return {
      configured: true,
      source: 'secrets_file',
      masked: maskApiKey(saved),
    };
  }
  if (envKey) {
    return {
      configured: true,
      source: 'env',
      masked: maskApiKey(envKey),
    };
  }
  return {
    configured: false,
    source: 'none',
    masked: '',
  };
}

export function syncIsolatedCodexApiHome(apiKey) {
  const homeDir = openAiCodexHomeDir();
  const authPath = path.join(homeDir, 'auth.json');
  const trimmed = String(apiKey || '').trim();
  if (!trimmed) {
    try {
      if (fs.existsSync(authPath)) fs.unlinkSync(authPath);
    } catch {}
    return homeDir;
  }
  fs.mkdirSync(homeDir, { recursive: true });
  const tmp = `${authPath}.tmp-${process.pid}`;
  const payload = {
    auth_mode: 'apikey',
    OPENAI_API_KEY: trimmed,
  };
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  replaceFile(tmp, authPath);
  return homeDir;
}

export function saveOpenAiApiKey(rawKey) {
  const key = String(rawKey || '').trim();
  const data = readSecretsRaw();
  if (!key) {
    delete data.openai;
    writeSecretsRaw(data);
    syncIsolatedCodexApiHome('');
    return getOpenAiSecretStatus();
  }
  data.openai = {
    apiKey: key,
    updatedAt: new Date().toISOString(),
  };
  writeSecretsRaw(data);
  syncIsolatedCodexApiHome(key);
  return getOpenAiSecretStatus();
}

export function resolveEffectiveOpenAiApiKey() {
  const saved = getOpenAiApiKey();
  if (saved) return saved;
  const envKey = typeof process.env.OPENAI_API_KEY === 'string' ? process.env.OPENAI_API_KEY.trim() : '';
  return envKey || '';
}

export function buildOpenAiApiChildEnv({ baseUrl = '' } = {}) {
  const apiKey = resolveEffectiveOpenAiApiKey();
  if (!apiKey) {
    throw new Error(
      'OpenAI API key is not configured. Open the Cospan Local panel and enter your API key in the OpenAI API card.'
    );
  }
  const isolatedHome = syncIsolatedCodexApiHome(apiKey);
  const env = { ...process.env };
  env.CODEX_HOME = isolatedHome;
  env.OPENAI_API_KEY = apiKey;
  const cleanBaseUrl = String(baseUrl || '').trim();
  if (cleanBaseUrl) {
    env.OPENAI_BASE_URL = cleanBaseUrl;
  } else {
    delete env.OPENAI_BASE_URL;
  }
  return env;
}
