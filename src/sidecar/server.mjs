#!/usr/bin/env node
import fs from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildLiveHarnessCatalog,
  HARNESS_IDS,
  normalizeModelEffortAndSpeed,
} from '../harness-catalog.mjs';
import { buildRoutingSummary } from '../routing.mjs';
import { saveOpenAiApiKey } from '../secrets.mjs';
import {
  cancelBoardJob,
  cleanBoardCrashedJobs,
  listWorkspaceBoard,
  readBoardJobDetail,
  resolveBoardWorkspace,
} from '../sidebar-state.mjs';
import {
  loadEffectiveConfig,
  rediscoverAndPinTargets,
  resetGlobalConfig,
  saveGlobalConfig,
} from '../targets.mjs';

const SIDECAR_DIR = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(SIDECAR_DIR, '..', 'ui');
const BIND_HOST = '127.0.0.1';
const MAX_JSON_BODY_BYTES = 128 * 1024;

const STATIC_FILES = {
  '/': { file: path.join(UI_DIR, 'index.html'), type: 'text/html; charset=utf-8' },
  '/app.css': { file: path.join(UI_DIR, 'app.css'), type: 'text/css; charset=utf-8' },
  '/app.js': { file: path.join(UI_DIR, 'app.js'), type: 'application/javascript; charset=utf-8' },
  '/sidecar-bridge.js': {
    file: path.join(SIDECAR_DIR, 'sidecar-bridge.js'),
    type: 'application/javascript; charset=utf-8',
  },
};

function sendResponse(res, status, contentType, body) {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendJson(res, status, payload) {
  sendResponse(res, status, 'application/json; charset=utf-8', JSON.stringify(payload));
}

function isAuthorizedRequest(req, url, expectedToken) {
  if (req.method === 'GET' || !expectedToken) return true;
  const headerTok = req.headers['x-sidecar-token'];
  const provided = Array.isArray(headerTok)
    ? headerTok[0]
    : headerTok || url.searchParams.get('token');
  return provided === expectedToken;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_JSON_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function sanitizeSettingsPatch(body, workspace) {
  const catalog = buildLiveHarnessCatalog();
  const currentConfig = loadEffectiveConfig({ workspaceRoot: workspace }).config;
  const patch = {};

  if (body?.nativeSubagents && typeof body.nativeSubagents === 'object') {
    patch.nativeSubagents = {};
    const validModels = new Set(['inherit', 'pro', 'flash', 'flash_lite']);
    const validWorkspaces = new Set(['inherit', 'share', 'branch']);
    for (const [subId, incoming] of Object.entries(body.nativeSubagents)) {
      if (!['self', 'research', 'browser'].includes(subId) || !incoming || typeof incoming !== 'object') {
        continue;
      }
      const next = {};
      if (typeof incoming.enabled === 'boolean') next.enabled = incoming.enabled;
      if (validModels.has(incoming.model)) next.model = incoming.model;
      if (subId === 'self' && validWorkspaces.has(incoming.workspace)) next.workspace = incoming.workspace;
      if (typeof incoming.specialty === 'string') next.specialty = incoming.specialty.trim().slice(0, 200);
      patch.nativeSubagents[subId] = next;
    }
  }

  if (body?.harnesses && typeof body.harnesses === 'object') {
    patch.defaults = {};
    for (const id of HARNESS_IDS) {
      const incoming = body.harnesses[id];
      if (!incoming || typeof incoming !== 'object') continue;
      const current = currentConfig.defaults[id] || catalog[id].defaultConfig;
      const next = {};
      if (typeof incoming.enabled === 'boolean') next.enabled = incoming.enabled;
      const nextModel =
        typeof incoming.model === 'string' && incoming.model.trim()
          ? incoming.model.trim()
          : current.model;
      if (typeof incoming.model === 'string' && incoming.model.trim()) next.model = nextModel;

      const desiredEffort =
        typeof incoming.effort === 'string' && incoming.effort.trim()
          ? incoming.effort.trim()
          : current.effort;
      const desiredSpeed =
        typeof incoming.speed === 'string' && incoming.speed.trim()
          ? incoming.speed.trim().toLowerCase()
          : current.speed;

      const clamped = normalizeModelEffortAndSpeed(id, nextModel, desiredEffort, desiredSpeed, catalog);
      if (incoming.model !== undefined || incoming.effort !== undefined) next.effort = clamped.effort;
      if (incoming.model !== undefined || incoming.speed !== undefined) next.speed = clamped.speed;

      if (incoming.permissions === 'restricted' || incoming.permissions === 'unrestricted') {
        next.permissions = incoming.permissions;
      }
      if (typeof incoming.quietReport === 'boolean') {
        next.quietReport = incoming.quietReport;
      }
      if (typeof incoming.specialty === 'string') {
        next.specialty = incoming.specialty.trim().slice(0, 200);
      }
      if (id === 'dsh' && typeof incoming.provider === 'string' && incoming.provider.trim()) {
        next.provider = incoming.provider.trim();
      }
      if (id === 'openai' && typeof incoming.baseUrl === 'string') {
        const trimmedUrl = incoming.baseUrl.trim();
        if (!trimmedUrl) {
          next.baseUrl = '';
        } else if (/^https?:\/\/\S+$/i.test(trimmedUrl)) {
          next.baseUrl = trimmedUrl.slice(0, 300);
        } else {
          throw new Error('OpenAI Base URL must start with http:// or https://');
        }
      }

      if (incoming.profiles && typeof incoming.profiles === 'object' && catalog[id]?.supportsProfiles) {
        next.profiles = {};
        const curProfiles = current.profiles || {};
        for (const [rawPid, pIn] of Object.entries(incoming.profiles)) {
          const pid = String(rawPid || '')
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9_-]+/g, '_');
          if (!pid) continue;
          if (pIn === null) {
            next.profiles[pid] = null;
            continue;
          }
          if (!pIn || typeof pIn !== 'object') continue;
          const prevP = curProfiles[pid] || {};
          const pModel =
            typeof pIn.model === 'string' && pIn.model.trim()
              ? pIn.model.trim()
              : prevP.model || nextModel;
          const pEffort =
            typeof pIn.effort === 'string' && pIn.effort.trim()
              ? pIn.effort.trim()
              : prevP.effort || 'high';
          const pSpeed =
            typeof pIn.speed === 'string' && pIn.speed.trim()
              ? pIn.speed.trim().toLowerCase()
              : prevP.speed || 'fast';
          const pClamped = normalizeModelEffortAndSpeed(id, pModel, pEffort, pSpeed, catalog);

          const pOut = { id: pid };
          if (typeof pIn.label === 'string' && pIn.label.trim()) pOut.label = pIn.label.trim().slice(0, 64);
          if (typeof pIn.enabled === 'boolean') pOut.enabled = pIn.enabled;
          if (pIn.model !== undefined) pOut.model = pModel;
          if (pIn.model !== undefined || pIn.effort !== undefined) pOut.effort = pClamped.effort;
          if (pIn.model !== undefined || pIn.speed !== undefined) pOut.speed = pClamped.speed;
          if (typeof pIn.specialty === 'string') pOut.specialty = pIn.specialty.trim().slice(0, 200);
          next.profiles[pid] = pOut;
        }
      }

      patch.defaults[id] = next;
    }
  }
  return patch;
}

export function createSidecarRequestHandler({ token, workspaceFallback } = {}) {
  const expectedToken =
    token !== undefined
      ? String(token || '')
      : String(process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '');

  return async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${BIND_HOST}`);
      if (!isAuthorizedRequest(req, url, expectedToken)) {
        sendJson(res, 401, { ok: false, error: 'unauthorized' });
        return;
      }

      if (req.method === 'GET' && Object.prototype.hasOwnProperty.call(STATIC_FILES, url.pathname)) {
        const asset = STATIC_FILES[url.pathname];
        sendResponse(res, 200, asset.type, fs.readFileSync(asset.file, 'utf8'));
        return;
      }

      const rawWorkspaceParam = url.searchParams.get('workspace');
      const hasExplicitWorkspace = Boolean(rawWorkspaceParam && rawWorkspaceParam.trim());
      const workspace = resolveBoardWorkspace(
        rawWorkspaceParam || workspaceFallback || process.cwd()
      );

      if (req.method === 'GET' && url.pathname === '/api/board') {
        const conv =
          url.searchParams.get('conversationId') || process.env.ANTIGRAVITY_CONVERSATION_ID || null;
        const includeAllFallback = !hasExplicitWorkspace || url.searchParams.get('scope') === 'all';
        sendJson(res, 200, {
          ok: true,
          ...listWorkspaceBoard(workspace, { callerSessionId: conv, includeAllFallback }),
        });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/job') {
        const id = String(url.searchParams.get('id') || '').trim();
        if (!id) {
          sendJson(res, 400, { ok: false, error: 'Missing job id' });
          return;
        }
        const detail = readBoardJobDetail(workspace, id);
        sendJson(res, detail.ok ? 200 : 404, detail);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/settings') {
        const summary = buildRoutingSummary({ workspaceRoot: workspace, probeVersion: false });
        sendJson(res, 200, { ok: true, ...summary });
        return;
      }

      if (req.method === 'PUT' && url.pathname === '/api/settings') {
        const body = await readJsonBody(req);
        const patch = sanitizeSettingsPatch(body, workspace);
        saveGlobalConfig(patch);
        const summary = buildRoutingSummary({ workspaceRoot: workspace, probeVersion: false });
        sendJson(res, 200, { ok: true, saved: true, ...summary });
        return;
      }

      if (req.method === 'PUT' && url.pathname === '/api/secrets/openai') {
        const body = await readJsonBody(req);
        const apiKey = typeof body?.apiKey === 'string' ? body.apiKey.trim() : '';
        saveOpenAiApiKey(apiKey);
        const summary = buildRoutingSummary({ workspaceRoot: workspace, probeVersion: false });
        sendJson(res, 200, { ok: true, saved: true, cleared: !apiKey, ...summary });
        return;
      }

      if (req.method === 'DELETE' && url.pathname === '/api/secrets/openai') {
        saveOpenAiApiKey('');
        const summary = buildRoutingSummary({ workspaceRoot: workspace, probeVersion: false });
        sendJson(res, 200, { ok: true, cleared: true, ...summary });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/settings/reset') {
        resetGlobalConfig();
        const summary = buildRoutingSummary({ workspaceRoot: workspace, probeVersion: false });
        sendJson(res, 200, { ok: true, reset: true, ...summary });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/targets/rediscover') {
        rediscoverAndPinTargets();
        const summary = buildRoutingSummary({ workspaceRoot: workspace, probeVersion: false });
        sendJson(res, 200, { ok: true, ...summary });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/cancel') {
        const body = await readJsonBody(req);
        const id = String(body?.id || body?.jobId || '').trim();
        if (!id) {
          sendJson(res, 400, { ok: false, error: 'Missing job id' });
          return;
        }
        const result = await cancelBoardJob(body?.workspace || workspace, id);
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/board/clean-crashed') {
        const body = await readJsonBody(req);
        const targetWorkspace = body?.workspace || workspace;
        const cleaned = cleanBoardCrashedJobs(targetWorkspace);
        const conv =
          url.searchParams.get('conversationId') || process.env.ANTIGRAVITY_CONVERSATION_ID || null;
        sendJson(res, 200, {
          ok: true,
          cleaned,
          board: listWorkspaceBoard(targetWorkspace, { callerSessionId: conv }),
        });
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not Found' });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err?.message || 'Internal server error' });
    }
  };
}

export function startSidecarServer({ port, token, workspaceFallback, quiet = false } = {}) {
  const listenPort =
    port !== undefined ? Number(port) : Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0);
  const server = createServer(createSidecarRequestHandler({ token, workspaceFallback }));

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, BIND_HOST, () => {
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : listenPort;
      if (!quiet) process.stdout.write(`[cospan-local-sidecar] listening on ${BIND_HOST}:${actualPort}\n`);
      resolve({
        server,
        host: BIND_HOST,
        port: actualPort,
        url: `http://${BIND_HOST}:${actualPort}`,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

function parseCliPortArg(argv) {
  const idx = argv.indexOf('--port');
  if (idx >= 0 && argv[idx + 1] !== undefined) return Number(argv[idx + 1]);
  return undefined;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const cliPort = parseCliPortArg(process.argv.slice(2));
  const started = await startSidecarServer({ port: cliPort });
  const shutdown = () => {
    void started.close().then(() => {
      process.exitCode = 0;
    });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
