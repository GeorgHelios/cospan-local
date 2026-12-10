/* global window, document, fetch, URLSearchParams */
(function () {
  const params = new URLSearchParams(window.location.search);
  const token = params.get('token') || '';
  let currentWorkspace = params.get('workspace') || '';
  let currentConversationId = params.get('conversationId') || null;
  const listeners = new Set();

  function parseLuminance(rawColor) {
    const c = String(rawColor || '').trim();
    const hexMatch = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(c);
    if (hexMatch) {
      const hex = hexMatch[1];
      const full =
        hex.length === 3
          ? hex.split('').map((ch) => ch + ch).join('')
          : hex.slice(0, 6);
      const r = parseInt(full.slice(0, 2), 16);
      const g = parseInt(full.slice(2, 4), 16);
      const b = parseInt(full.slice(4, 6), 16);
      return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    }
    const rgbMatch = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(c);
    if (rgbMatch) {
      return (0.299 * Number(rgbMatch[1]) + 0.587 * Number(rgbMatch[2]) + 0.114 * Number(rgbMatch[3])) / 255;
    }
    return null;
  }

  function applyThemeVariables(cssVariables) {
    if (!cssVariables || typeof cssVariables !== 'object') return;
    for (const [key, value] of Object.entries(cssVariables)) {
      if (typeof key === 'string' && key.startsWith('--') && typeof value === 'string') {
        document.documentElement.style.setProperty(key, value);
      }
    }
    const bg =
      cssVariables['--background'] ||
      cssVariables['--editor-background'] ||
      cssVariables['--vscode-editor-background'] ||
      cssVariables['--vscode-sideBar-background'] ||
      '';
    const lum = parseLuminance(bg);
    if (lum !== null) {
      document.documentElement.dataset.theme = lum < 0.5 ? 'dark' : 'light';
    }
  }

  window.addEventListener('message', (event) => {
    const data = event && event.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'theme-change') {
      applyThemeVariables(data.payload && data.payload.cssVariables);
      return;
    }
    if (data.type === 'workspace-change') {
      const uris = data.payload && data.payload.workspaceUris;
      const nextWorkspace = Array.isArray(uris) && uris.length > 0 ? String(uris[0] || '') : '';
      const nextConv = (data.payload && data.payload.conversationId) || currentConversationId || null;
      if (nextWorkspace !== currentWorkspace || nextConv !== currentConversationId) {
        currentWorkspace = nextWorkspace;
        currentConversationId = nextConv;
        for (const fn of listeners) {
          try {
            fn({ workspace: currentWorkspace, conversationId: currentConversationId });
          } catch {}
        }
      }
    }
  });

  function buildHeaders(extra) {
    const headers = Object.assign({}, extra || {});
    if (token) headers['X-Sidecar-Token'] = token;
    return headers;
  }

  async function fetchJson(url, options) {
    const res = await fetch(url, options);
    let data = null;
    try {
      data = await res.json();
    } catch {}
    if (!res.ok) {
      throw new Error((data && (data.error || data.message)) || `HTTP ${res.status}`);
    }
    return data || {};
  }

  function withWorkspaceQuery(basePath, extraParams = {}) {
    const q = new URLSearchParams(extraParams);
    if (currentWorkspace) q.set('workspace', currentWorkspace);
    if (currentConversationId) q.set('conversationId', currentConversationId);
    const qs = q.toString();
    return qs ? `${basePath}?${qs}` : basePath;
  }

  window.CospanLocalBridge = {
    getContext() {
      return { workspace: currentWorkspace, conversationId: currentConversationId };
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    getSettings() {
      return fetchJson(withWorkspaceQuery('/api/settings'), { headers: buildHeaders() });
    },
    saveSettings(patch) {
      return fetchJson(withWorkspaceQuery('/api/settings'), {
        method: 'PUT',
        headers: buildHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(patch),
      });
    },
    saveOpenAiApiKey(apiKey) {
      return fetchJson(withWorkspaceQuery('/api/secrets/openai'), {
        method: 'PUT',
        headers: buildHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ apiKey: String(apiKey || '') }),
      });
    },
    resetSettings() {
      return fetchJson(withWorkspaceQuery('/api/settings/reset'), {
        method: 'POST',
        headers: buildHeaders({ 'Content-Type': 'application/json' }),
        body: '{}',
      });
    },
    rediscoverTargets() {
      return fetchJson(withWorkspaceQuery('/api/targets/rediscover'), {
        method: 'POST',
        headers: buildHeaders({ 'Content-Type': 'application/json' }),
        body: '{}',
      });
    },
    getBoard() {
      return fetchJson(withWorkspaceQuery('/api/board'), { headers: buildHeaders() });
    },
    getJobDetail(jobId) {
      return fetchJson(withWorkspaceQuery('/api/job', { id: jobId }), { headers: buildHeaders() });
    },
    cancelJob(jobId) {
      return fetchJson('/api/cancel', {
        method: 'POST',
        headers: buildHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ workspace: currentWorkspace, id: jobId }),
      });
    },
    cleanCrashedJobs() {
      return fetchJson(withWorkspaceQuery('/api/board/clean-crashed'), {
        method: 'POST',
        headers: buildHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ workspace: currentWorkspace }),
      });
    },
  };
})();
