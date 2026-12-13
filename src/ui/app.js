/* global window, document, setTimeout, setInterval */
(function () {
  const bridge = window.CospanLocalBridge;
  const appEl = document.getElementById('app');

  const BUILTIN_CODEX_PROFILES = new Set(['sol', 'astra', 'terra']);

  const state = {
    tab: 'harnesses', // 'harnesses' | 'board'
    settings: null,
    board: { plans: [], jobs: [], workspace: '' },
    loading: true,
    saving: false,
    rediscovering: false,
    showOtherHarnesses: false,
    addProfileOpen: false,
    newProfile: { id: '', label: '', model: 'gpt-6-luna', specialty: '' },
    error: '',
    toastTimer: null,
    expandedJobs: new Set(),
    jobDetails: new Map(),
    customModelInputs: {},
    openAiKeyDraft: '',
    collapsed: new Set(
      (() => {
        try {
          return JSON.parse(window.localStorage.getItem('cl-collapsed') || '[]');
        } catch {
          return [];
        }
      })()
    ),
  };

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function showToast(msg) {
    let toast = document.getElementById('cl-toast');
    if (!toast) {
      toast = el('div', 'cl-toast');
      toast.id = 'cl-toast';
      document.body.appendChild(toast);
    }
    toast.textContent = msg;
    toast.classList.add('show');
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => toast.classList.remove('show'), 1800);
  }

  function formatDuration(ms) {
    const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    return `${m}:${String(s % 60).padStart(2, '0')}`;
  }

  function speedBadge(speed) {
    if (!speed || speed === 'standard' || speed === 'inherit') return null;
    if (speed === 'ultrafast') return el('span', 'cl-pill cl-pill-err', '⚡⚡ Ultrafast');
    if (speed === 'fast') return el('span', 'cl-pill cl-pill-fast', '⚡ Fast');
    return el('span', 'cl-pill cl-pill-info', speed);
  }

  function statusBadge(status) {
    const s = String(status || 'pending').toLowerCase();
    const map = {
      running: { cls: 'cl-pill-info', text: '运行中' },
      done: { cls: 'cl-pill-ok', text: '已完成' },
      error: { cls: 'cl-pill-err', text: '失败' },
      crashed: { cls: 'cl-pill-err', text: '异常退出' },
      canceled: { cls: 'cl-pill-miss', text: '已取消' },
      attention: { cls: 'cl-pill-warn', text: '超时待续' },
      pending: { cls: 'cl-pill-miss', text: '待派发' },
    };
    const cfg = map[s] || { cls: 'cl-pill-miss', text: s };
    return el('span', `cl-pill ${cfg.cls}`, cfg.text);
  }

  async function loadAll() {
    try {
      const [settings, board] = await Promise.all([bridge.getSettings(), bridge.getBoard()]);
      state.settings = settings;
      state.board = board;
      state.error = '';
    } catch (err) {
      state.error = err?.message || '加载失败';
    } finally {
      state.loading = false;
      render();
    }
  }

  function isUserEditingField() {
    const active = document.activeElement;
    if (!active || !active.tagName) return false;
    return active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT';
  }

  function syncBoardTabBadge() {
    const badgeEl = document.getElementById('cl-board-tab-badge');
    if (!badgeEl) return;
    const runningCount = (state.board?.jobs || []).filter((j) => j.status === 'running').length;
    const totalJobs = (state.board?.jobs || []).length;
    const val = runningCount > 0 ? `${runningCount} 运行` : totalJobs > 0 ? String(totalJobs) : '';
    badgeEl.textContent = val;
    badgeEl.style.display = val ? '' : 'none';
  }

  async function refreshBoardOnly({ forceRender = false } = {}) {
    try {
      state.board = await bridge.getBoard();
      if (state.tab === 'board') {
        for (const jobId of state.expandedJobs) {
          const j = (state.board.jobs || []).find((x) => x.id === jobId);
          if (j && j.status === 'running') {
            const detail = await bridge.getJobDetail(jobId);
            if (detail?.ok) state.jobDetails.set(jobId, detail);
          }
        }
      }
      if (!forceRender && (state.tab !== 'board' || isUserEditingField())) {
        syncBoardTabBadge();
        return;
      }
      render();
    } catch {}
  }

  async function handleCleanCrashed() {
    try {
      const res = await bridge.cleanCrashedJobs();
      if (res?.board) state.board = res.board;
      const removed = res?.cleaned?.removed || 0;
      const reconciled = res?.cleaned?.reconciled || 0;
      showToast(removed > 0 ? `✓ 已清理 ${removed} 条异常记录` : `✓ 已收敛 ${reconciled} 条僵尸记录`);
      render();
    } catch (err) {
      state.error = err?.message || '清理失败';
      render();
    }
  }

  async function savePatch(patch, toastMsg = '已保存配置') {
    state.saving = true;
    try {
      state.settings = await bridge.saveSettings(patch);
      state.error = '';
      showToast(`✓ ${toastMsg}`);
    } catch (err) {
      state.error = err?.message || '保存失败';
    } finally {
      state.saving = false;
      render();
    }
  }

  async function handleRediscover() {
    state.rediscovering = true;
    render();
    try {
      state.settings = await bridge.rediscoverTargets();
      showToast('✓ 已刷新本地 CLI 与模型目录');
    } catch (err) {
      state.error = err?.message || '检测失败';
    } finally {
      state.rediscovering = false;
      render();
    }
  }

  async function handleReset() {
    try {
      state.settings = await bridge.resetSettings();
      showToast('✓ 已恢复默认配置');
      render();
    } catch (err) {
      state.error = err?.message || '重置失败';
      render();
    }
  }

  async function toggleJobExpand(jobId) {
    if (!jobId) return;
    if (state.expandedJobs.has(jobId)) {
      state.expandedJobs.delete(jobId);
      render();
      return;
    }
    state.expandedJobs.add(jobId);
    render();
    try {
      const detail = await bridge.getJobDetail(jobId);
      if (detail?.ok) state.jobDetails.set(jobId, detail);
    } catch {}
    render();
  }

  async function handleCancelJob(jobId) {
    try {
      await bridge.cancelJob(jobId);
      showToast('已发送停止信号');
      await refreshBoardOnly({ forceRender: true });
    } catch (err) {
      state.error = err?.message || '停止任务失败';
      render();
    }
  }

  function renderSwitch(checked, onChange) {
    const label = el('label', 'cl-switch');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = Boolean(checked);
    input.addEventListener('change', () => onChange(input.checked));
    const slider = el('span', 'cl-slider');
    label.append(input, slider);
    return label;
  }

  function renderHeader() {
    const header = el('div', 'cl-header');
    const top = el('div', 'cl-header-top');

    const brand = el('div', 'cl-brand');
    brand.appendChild(el('div', 'cl-brand-icon', 'CL'));
    const textWrap = el('div');
    textWrap.appendChild(el('div', 'cl-brand-title', 'Cospan Local'));

    const nativeCount = Object.values(state.settings?.native_subagents || {}).filter((s) => s.enabled).length;
    const codex = state.settings?.harnesses?.codex;
    const codexProfileCount =
      codex && codex.installed && codex.enabled
        ? Object.values(codex.profiles || {}).filter((p) => p.enabled).length
        : 0;
    const openai = state.settings?.harnesses?.openai;
    const openAiReady = Boolean(openai && openai.installed && openai.enabled && openai.apiKeyConfigured);
    textWrap.appendChild(
      el(
        'div',
        'cl-brand-sub',
        `原生子对话 ${nativeCount} 档 · Codex ${codexProfileCount} 档${openAiReady ? ' · OpenAI API 就绪' : ''}`
      )
    );
    brand.appendChild(textWrap);

    const actions = el('div', 'cl-header-actions');
    const detectBtn = el('button', 'cl-btn cl-btn-sm', state.rediscovering ? '刷新中…' : '刷新检测');
    detectBtn.type = 'button';
    detectBtn.disabled = state.rediscovering;
    detectBtn.addEventListener('click', handleRediscover);
    actions.appendChild(detectBtn);
    top.append(brand, actions);

    const runningCount = (state.board?.jobs || []).filter((j) => j.status === 'running').length;
    const totalJobs = (state.board?.jobs || []).length;
    const boardBadgeText = runningCount > 0 ? `${runningCount} 运行` : totalJobs > 0 ? String(totalJobs) : '';
    const tabs = el('div', 'cl-tabs');
    for (const d of [
      { id: 'harnesses', label: '编排配置', badge: '', badgeId: '' },
      { id: 'board', label: '任务看板', badge: boardBadgeText, badgeId: 'cl-board-tab-badge' },
    ]) {
      const btn = el('button', `cl-tab ${state.tab === d.id ? 'active' : ''}`);
      btn.type = 'button';
      btn.appendChild(el('span', '', d.label));
      if (d.badgeId) {
        const badgeEl = el('span', 'cl-tab-badge cl-mono', d.badge);
        badgeEl.id = d.badgeId;
        if (!d.badge) badgeEl.style.display = 'none';
        btn.appendChild(badgeEl);
      } else if (d.badge) {
        btn.appendChild(el('span', 'cl-tab-badge cl-mono', d.badge));
      }
      btn.addEventListener('click', () => {
        state.tab = d.id;
        render();
      });
      tabs.appendChild(btn);
    }

    header.append(top, tabs);
    return header;
  }

  function renderNativeSubagentsSection(body) {
    const hostCard = el('div', 'cl-host-card');
    const hostHead = el('div', 'cl-card-head');
    hostHead.append(
      el('div', 'cl-h-name', 'Antigravity 主对话 + 原生子对话'),
      el('span', 'cl-pill cl-pill-info', '直连 invoke_subagent')
    );
    hostCard.append(
      hostHead,
      el(
        'div',
        'cl-h-vendor',
        '主对话（如 Neon）负责理解需求、自主拆解、看项目验收与人话收尾；下方原生子对话直接走内置 invoke_subagent，不走外部 CLI 绕路。'
      )
    );

    const opts = state.settings?.native_subagent_options || { models: [], workspaces: [] };
    const subList = el('div', 'cl-subcard-list');
    for (const sub of Object.values(state.settings?.native_subagents || {})) {
      const subCard = el('div', `cl-subcard ${sub.enabled ? '' : 'disabled-card'}`);
      const sHead = el('div', 'cl-card-head');
      const sLeft = el('div');
      const titleRow = el('div', 'cl-meta-row');
      titleRow.append(
        el('span', 'cl-h-name', sub.label),
        el('span', 'cl-pill cl-pill-purple cl-mono', `agy:${sub.id}`)
      );
      sLeft.append(titleRow, el('div', 'cl-h-vendor', sub.description || ''));
      sHead.append(
        sLeft,
        renderSwitch(sub.enabled, (checked) => {
          savePatch(
            { nativeSubagents: { [sub.id]: { enabled: checked } } },
            `原生子对话 ${sub.id} 已${checked ? '启用' : '禁用'}`
          );
        })
      );
      subCard.appendChild(sHead);

      // Model tier + optional Workspace selector
      const grid = el('div', sub.supportsWorkspace ? 'cl-grid-2' : 'cl-field');
      const mField = el('div', 'cl-field');
      mField.appendChild(el('label', 'cl-label', '子对话模型档位'));
      const mSel = el('select', 'cl-select');
      for (const m of opts.models || []) {
        const o = document.createElement('option');
        o.value = m.value;
        o.textContent = m.label;
        if (sub.model === m.value) o.selected = true;
        mSel.appendChild(o);
      }
      mSel.addEventListener('change', () => {
        savePatch(
          { nativeSubagents: { [sub.id]: { model: mSel.value } } },
          `agy:${sub.id} 模型档位设为 ${mSel.value}`
        );
      });
      mField.appendChild(mSel);
      grid.appendChild(mField);

      if (sub.supportsWorkspace) {
        const wField = el('div', 'cl-field');
        wField.appendChild(el('label', 'cl-label', '工作区隔离模式'));
        const wSel = el('select', 'cl-select');
        for (const w of opts.workspaces || []) {
          const o = document.createElement('option');
          o.value = w.value;
          o.textContent = w.label;
          if (sub.workspace === w.value) o.selected = true;
          wSel.appendChild(o);
        }
        wSel.addEventListener('change', () => {
          savePatch(
            { nativeSubagents: { [sub.id]: { workspace: wSel.value } } },
            `agy:${sub.id} 工作区模式设为 ${wSel.value}`
          );
        });
        wField.appendChild(wSel);
        grid.appendChild(wField);
      }
      subCard.appendChild(grid);

      // Specialty input
      const spField = el('div', 'cl-field');
      spField.appendChild(el('label', 'cl-label', '分工参考（主对话编排时参考）'));
      const spInput = el('input', 'cl-input');
      spInput.value = sub.specialty || '';
      spInput.addEventListener('change', () => {
        savePatch(
          { nativeSubagents: { [sub.id]: { specialty: spInput.value } } },
          `agy:${sub.id} 分工已更新`
        );
      });
      spField.appendChild(spInput);
      subCard.appendChild(spField);

      subList.appendChild(subCard);
    }

    hostCard.appendChild(subList);
    makeCollapsible(hostCard, 'native');
    body.appendChild(hostCard);
  }

  function renderEffortAndSpeedControls({
    container,
    efforts,
    selectedEffort,
    speedTiers,
    selectedSpeed,
    onEffortChange,
    onSpeedChange,
  }) {
    const effortField = el('div', 'cl-field');
    effortField.appendChild(el('label', 'cl-label', '思考强度（按当前模型真实档位联动）'));
    const effortGroup = el('div', 'cl-effort-group');
    for (const ef of efforts || []) {
      const btn = el('button', `cl-effort-btn ${selectedEffort === ef.value ? 'active' : ''}`, ef.label);
      btn.type = 'button';
      btn.title = ef.hintZh || ef.label;
      btn.addEventListener('click', () => onEffortChange(ef.value, ef.label));
      effortGroup.appendChild(btn);
    }
    effortField.appendChild(effortGroup);
    container.appendChild(effortField);

    const speedField = el('div', 'cl-field');
    speedField.appendChild(el('label', 'cl-label', '速度档位（按当前模型真实能力联动）'));
    if ((speedTiers || []).length > 1) {
      const speedGroup = el('div', 'cl-effort-group');
      for (const sp of speedTiers) {
        const extra =
          sp.value === 'ultrafast' ? 'is-ultrafast' : sp.value === 'fast' ? 'is-fast' : '';
        const label =
          sp.value === 'ultrafast' ? '⚡⚡ Ultrafast' : sp.value === 'fast' ? '⚡ Fast' : sp.label;
        const btn = el(
          'button',
          `cl-speed-btn ${extra} ${selectedSpeed === sp.value ? 'active' : ''}`,
          label
        );
        btn.type = 'button';
        btn.title = `${sp.hintZh || ''} (${sp.flagDesc || ''})`;
        btn.addEventListener('click', () => onSpeedChange(sp.value, label));
        speedGroup.appendChild(btn);
      }
      speedField.appendChild(speedGroup);
      const activeSp = speedTiers.find((s) => s.value === selectedSpeed);
      if (activeSp?.hintZh) {
        speedField.appendChild(el('div', 'cl-fast-desc', `${activeSp.hintZh} · ${activeSp.flagDesc}`));
      }
    } else {
      const info = (speedTiers || [])[0];
      speedField.appendChild(el('div', 'cl-fast-desc', info?.hintZh || '该模型无独立速度档位'));
    }
    container.appendChild(speedField);
  }

  function renderCodexProfilesCard(body, codex) {
    const card = el('div', `cl-card ${codex.enabled ? '' : 'disabled-card'}`);

    const head = el('div', 'cl-card-head');
    const titleBox = el('div', 'cl-harness-title');
    const dot = el('span', 'cl-dot');
    dot.style.background = codex.accent || '#6366F1';
    const names = el('div');
    names.appendChild(el('div', 'cl-h-name', 'OpenAI Codex（多模型细分分工）'));
    names.appendChild(el('div', 'cl-h-vendor', '按任务特性精准派给不同 Codex 模型，静默写代码'));
    titleBox.append(dot, names);

    const rightBox = el('div', 'cl-header-actions');
    const statusEl = el(
      'span',
      `cl-pill ${codex.installed ? 'cl-pill-ok' : 'cl-pill-miss'}`,
      codex.installed
        ? codex.version
          ? `就绪 · ${codex.version.replace(/^[a-z-]+ /i, '')}`
          : '已就绪'
        : '未安装'
    );
    rightBox.append(
      statusEl,
      renderSwitch(codex.enabled, (checked) => {
        savePatch({ harnesses: { codex: { enabled: checked } } }, `Codex 已${checked ? '启用' : '禁用'}`);
      })
    );
    head.append(titleBox, rightBox);
    card.appendChild(head);

    // Billing & live sync strip
    const metaRow = el('div', 'cl-meta-row');
    if (codex.billingInfoZh) {
      metaRow.appendChild(
        el(
          'span',
          `cl-pill ${codex.billingMode === 'chatgpt' ? 'cl-pill-ok' : 'cl-pill-info'}`,
          codex.billingInfoZh
        )
      );
    }
    if (codex.liveCatalogSynced) {
      metaRow.appendChild(el('span', 'cl-pill cl-pill-purple', '✓ 实时同步本地模型目录'));
    }
    card.appendChild(metaRow);

    // Silent Worker Mode Toggle (Core UX for Pro 200 Codex + Neon Main Conversation!)
    const quietBox = el('div', `cl-quiet-box ${codex.quietReport ? '' : 'is-off'}`);
    const quietMeta = el('div', 'cl-fast-meta');
    quietMeta.append(
      el('div', 'cl-fast-title', '🤫 静默干活模式（推荐开启）'),
      el(
        'div',
        'cl-fast-desc',
        codex.quietReport
          ? 'Codex 只管写代码与跑验证，仅回 ≤5 行极简回执；主对话亲自看项目验收、返工与人话收尾。'
          : '已关闭：Codex 会返回常规详细文本报告。'
      )
    );
    quietBox.append(
      quietMeta,
      renderSwitch(codex.quietReport, (checked) => {
        savePatch(
          { harnesses: { codex: { quietReport: checked } } },
          `Codex 静默干活模式已${checked ? '开启' : '关闭'}`
        );
      })
    );
    card.appendChild(quietBox);

    // Permissions + Add profile button
    const topControls = el('div', 'cl-field-row');
    const permSel = el('select', 'cl-select');
    permSel.style.width = 'auto';
    for (const [val, label] of [
      ['unrestricted', 'Unrestricted (免确认执行)'],
      ['restricted', 'Restricted (受限沙箱)'],
    ]) {
      const o = document.createElement('option');
      o.value = val;
      o.textContent = label;
      if (codex.permissions === val) o.selected = true;
      permSel.appendChild(o);
    }
    permSel.addEventListener('change', () => {
      savePatch({ harnesses: { codex: { permissions: permSel.value } } }, 'Codex 权限模式已更新');
    });
    const addBtn = el('button', 'cl-btn cl-btn-primary cl-btn-sm', state.addProfileOpen ? '收起' : '+ 新增模型档位');
    addBtn.type = 'button';
    addBtn.addEventListener('click', () => {
      state.addProfileOpen = !state.addProfileOpen;
      render();
    });
    topControls.append(permSel, addBtn);
    card.appendChild(topControls);

    // Optional Add New Codex Profile Inline Form
    if (state.addProfileOpen) {
      const f = el('div', 'cl-subcard');
      f.appendChild(el('div', 'cl-h-name', '新增 Codex 模型分工档位'));
      const g = el('div', 'cl-grid-2');
      const idIn = el('input', 'cl-input cl-mono');
      idIn.placeholder = '档位 ID (如 luna / review)';
      idIn.value = state.newProfile.id;
      idIn.addEventListener('input', () => (state.newProfile.id = idIn.value));

      const lblIn = el('input', 'cl-input');
      lblIn.placeholder = '显示名称 (如 Luna · 轻量快写)';
      lblIn.value = state.newProfile.label;
      lblIn.addEventListener('input', () => (state.newProfile.label = lblIn.value));
      g.append(idIn, lblIn);

      const mSel = el('select', 'cl-select');
      for (const m of codex.models || []) {
        const o = document.createElement('option');
        o.value = m.value;
        o.textContent = m.label;
        if (state.newProfile.model === m.value) o.selected = true;
        mSel.appendChild(o);
      }
      mSel.addEventListener('change', () => (state.newProfile.model = mSel.value));

      const spIn = el('input', 'cl-input');
      spIn.placeholder = '擅长任务描述（供主对话派活参考）';
      spIn.value = state.newProfile.specialty;
      spIn.addEventListener('input', () => (state.newProfile.specialty = spIn.value));

      const submit = el('button', 'cl-btn cl-btn-primary cl-btn-sm', '保存新档位');
      submit.type = 'button';
      submit.addEventListener('click', () => {
        const pid = state.newProfile.id.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '_');
        if (!pid) {
          showToast('请填写档位 ID');
          return;
        }
        savePatch(
          {
            harnesses: {
              codex: {
                profiles: {
                  [pid]: {
                    label: state.newProfile.label.trim() || pid,
                    model: state.newProfile.model,
                    effort: 'medium',
                    speed: 'fast',
                    enabled: true,
                    specialty: state.newProfile.specialty.trim(),
                  },
                },
              },
            },
          },
          `已新增 Codex 档位 codex:${pid}`
        );
        state.newProfile = { id: '', label: '', model: 'gpt-6-luna', specialty: '' };
        state.addProfileOpen = false;
      });
      f.append(g, mSel, spIn, submit);
      card.appendChild(f);
    }

    // Render each Codex model profile subcard
    const profList = el('div', 'cl-subcard-list');
    for (const prof of Object.values(codex.profiles || {})) {
      const pCard = el('div', `cl-subcard ${prof.enabled ? '' : 'disabled-card'}`);
      const pHead = el('div', 'cl-card-head');
      const pTitle = el('div', 'cl-meta-row');
      pTitle.append(
        el('span', 'cl-h-name', prof.label || prof.id),
        el('span', 'cl-pill cl-pill-info cl-mono', `codex:${prof.id}`)
      );

      const pRight = el('div', 'cl-header-actions');
      if (!BUILTIN_CODEX_PROFILES.has(prof.id)) {
        const delBtn = el('button', 'cl-btn cl-btn-danger cl-btn-sm', '删除');
        delBtn.type = 'button';
        delBtn.addEventListener('click', () => {
          savePatch(
            { harnesses: { codex: { profiles: { [prof.id]: null } } } },
            `已删除档位 codex:${prof.id}`
          );
        });
        pRight.appendChild(delBtn);
      }
      pRight.appendChild(
        renderSwitch(prof.enabled, (checked) => {
          savePatch(
            { harnesses: { codex: { profiles: { [prof.id]: { enabled: checked } } } } },
            `codex:${prof.id} 已${checked ? '启用' : '禁用'}`
          );
        })
      );
      pHead.append(pTitle, pRight);
      pCard.appendChild(pHead);

      // Model dropdown for this Codex profile
      const mField = el('div', 'cl-field');
      mField.appendChild(el('label', 'cl-label', '绑定模型'));
      const mSel = el('select', 'cl-select');
      for (const m of codex.models || []) {
        const o = document.createElement('option');
        o.value = m.value;
        o.textContent = m.label;
        if (prof.model === m.value) o.selected = true;
        mSel.appendChild(o);
      }
      mSel.addEventListener('change', () => {
        savePatch(
          { harnesses: { codex: { profiles: { [prof.id]: { model: mSel.value } } } } },
          `codex:${prof.id} 模型切换为 ${mSel.value}`
        );
      });
      mField.appendChild(mSel);
      pCard.appendChild(mField);

      // Dynamic Effort & Speed strictly matched to this profile's model!
      renderEffortAndSpeedControls({
        container: pCard,
        efforts: prof.activeEfforts,
        selectedEffort: prof.effort,
        speedTiers: prof.activeSpeedTiers,
        selectedSpeed: prof.speed,
        onEffortChange: (val, lbl) => {
          savePatch(
            { harnesses: { codex: { profiles: { [prof.id]: { effort: val } } } } },
            `codex:${prof.id} 思考强度设为 ${lbl}`
          );
        },
        onSpeedChange: (val, lbl) => {
          savePatch(
            { harnesses: { codex: { profiles: { [prof.id]: { speed: val } } } } },
            `codex:${prof.id} 速度设为 ${lbl}`
          );
        },
      });

      // Specialty hint for this Codex model profile
      const spField = el('div', 'cl-field');
      spField.appendChild(el('label', 'cl-label', '适用任务（主对话据此决定何时派给此模型）'));
      const spInput = el('input', 'cl-input');
      spInput.value = prof.specialty || '';
      spInput.addEventListener('change', () => {
        savePatch(
          { harnesses: { codex: { profiles: { [prof.id]: { specialty: spInput.value } } } } },
          `codex:${prof.id} 分工已更新`
        );
      });
      spField.appendChild(spInput);
      pCard.appendChild(spField);

      profList.appendChild(pCard);
    }

    card.appendChild(profList);
    makeCollapsible(card, 'codex');
    body.appendChild(card);
  }

  function renderSimpleHarnessCard(h) {
    const card = el('div', `cl-card ${h.enabled ? '' : 'disabled-card'}`);
    const head = el('div', 'cl-card-head');
    const titleBox = el('div', 'cl-harness-title');
    const dot = el('span', 'cl-dot');
    dot.style.background = h.accent || '#3b82f6';
    const names = el('div');
    names.appendChild(el('div', 'cl-h-name', `${h.name} (${h.id})`));
    names.appendChild(el('div', 'cl-h-vendor', h.vendor));
    titleBox.append(dot, names);

    const rightBox = el('div', 'cl-header-actions');
    const statusEl = el(
      'span',
      `cl-pill ${h.installed ? 'cl-pill-ok' : 'cl-pill-miss'}`,
      h.installed ? (h.enabled ? '已就绪' : '已禁用') : '未安装'
    );
    rightBox.append(
      statusEl,
      renderSwitch(h.enabled, (checked) => {
        savePatch({ harnesses: { [h.id]: { enabled: checked } } }, `${h.name} 已${checked ? '启用' : '禁用'}`);
      })
    );
    head.append(titleBox, rightBox);
    card.appendChild(head);

    const mField = el('div', 'cl-field');
    mField.appendChild(el('label', 'cl-label', '模型 (Model)'));
    const mSel = el('select', 'cl-select');
    for (const m of h.models || []) {
      const o = document.createElement('option');
      o.value = m.value;
      o.textContent = m.label;
      if (h.model === m.value) o.selected = true;
      mSel.appendChild(o);
    }
    mSel.addEventListener('change', () => {
      savePatch({ harnesses: { [h.id]: { model: mSel.value } } }, `${h.id} 模型切换为 ${mSel.value}`);
    });
    mField.appendChild(mSel);
    card.appendChild(mField);

    renderEffortAndSpeedControls({
      container: card,
      efforts: h.activeEfforts,
      selectedEffort: h.effort,
      speedTiers: h.activeSpeedTiers,
      selectedSpeed: h.speed,
      onEffortChange: (val, lbl) => {
        savePatch({ harnesses: { [h.id]: { effort: val } } }, `${h.id} 思考强度设为 ${lbl}`);
      },
      onSpeedChange: (val, lbl) => {
        savePatch({ harnesses: { [h.id]: { speed: val } } }, `${h.id} 速度设为 ${lbl}`);
      },
    });
    return makeCollapsible(card, h.id);
  }

  async function handleSaveOpenAiKey(apiKey, toastMsg) {
    state.saving = true;
    try {
      state.settings = await bridge.saveOpenAiApiKey(apiKey);
      state.openAiKeyDraft = '';
      state.error = '';
      showToast(`✓ ${toastMsg}`);
    } catch (err) {
      state.error = err?.message || '保存 API Key 失败';
    } finally {
      state.saving = false;
      render();
    }
  }

  function renderOpenAiApiCard(body, openai) {
    const card = el('div', `cl-card ${openai.enabled ? '' : 'disabled-card'}`);

    const head = el('div', 'cl-card-head');
    const titleBox = el('div', 'cl-harness-title');
    const dot = el('span', 'cl-dot');
    dot.style.background = openai.accent || '#10B981';
    const names = el('div');
    names.appendChild(el('div', 'cl-h-name', 'OpenAI API（独立 API 余额直连）'));
    names.appendChild(el('div', 'cl-h-vendor', '直连 OpenAI HTTP 接口，直接消耗 API 余额；无需 CLI，仅文本问答/审查，不改本地文件'));
    titleBox.append(dot, names);

    const rightBox = el('div', 'cl-header-actions');
    const pillClass = !openai.installed
      ? 'cl-pill-miss'
      : openai.apiKeyConfigured
        ? 'cl-pill-ok'
        : 'cl-pill-warn';
    const pillText = !openai.installed
      ? '无需 CLI'
      : openai.apiKeyConfigured
        ? '已就绪 · API Key'
        : '待填 API Key';
    rightBox.append(
      el('span', `cl-pill ${pillClass}`, pillText),
      renderSwitch(openai.enabled, (checked) => {
        savePatch({ harnesses: { openai: { enabled: checked } } }, `OpenAI API 已${checked ? '启用' : '禁用'}`);
      })
    );
    head.append(titleBox, rightBox);
    card.appendChild(head);

    // Billing status badge
    const metaRow = el('div', 'cl-meta-row');
    if (openai.billingInfoZh) {
      metaRow.appendChild(
        el(
          'span',
          `cl-pill ${openai.apiKeyConfigured ? 'cl-pill-ok' : 'cl-pill-warn'}`,
          openai.billingInfoZh
        )
      );
    }
    metaRow.appendChild(el('span', 'cl-pill cl-pill-info cl-mono', '--to openai'));
    card.appendChild(metaRow);

    // API Key & Base URL subcard
    const credBox = el('div', 'cl-subcard');
    const keyField = el('div', 'cl-field');
    keyField.appendChild(
      el(
        'label',
        'cl-label',
        openai.apiKeyConfigured
          ? `OpenAI API Key（当前：${openai.apiKeyMasked}${openai.apiKeySource === 'env' ? ' · 来自环境变量' : ' · 已安全存于本机 secrets.json'}）`
          : 'OpenAI API Key（仅存于本机 ~/.cospan-local/secrets.json，绝不写入项目仓库）'
      )
    );
    const keyRow = el('div', 'cl-field-row');
    const keyInput = el('input', 'cl-input cl-mono');
    keyInput.type = 'password';
    keyInput.autocomplete = 'off';
    keyInput.placeholder = openai.apiKeyConfigured
      ? '输入新的 sk-... 可覆盖当前 Key'
      : '粘贴你的 OpenAI API Key (sk-...)';
    keyInput.value = state.openAiKeyDraft;
    keyInput.addEventListener('input', () => {
      state.openAiKeyDraft = keyInput.value;
    });

    const saveKeyBtn = el('button', 'cl-btn cl-btn-primary cl-btn-sm', '保存 Key');
    saveKeyBtn.type = 'button';
    saveKeyBtn.disabled = state.saving;
    saveKeyBtn.addEventListener('click', () => {
      const val = state.openAiKeyDraft.trim();
      if (!val) {
        showToast('请先粘贴 OpenAI API Key');
        return;
      }
      void handleSaveOpenAiKey(val, 'OpenAI API Key 已保存');
    });
    keyRow.append(keyInput, saveKeyBtn);

    if (openai.apiKeyConfigured && openai.apiKeySource === 'secrets_file') {
      const clearKeyBtn = el('button', 'cl-btn cl-btn-danger cl-btn-sm', '清除');
      clearKeyBtn.type = 'button';
      clearKeyBtn.disabled = state.saving;
      clearKeyBtn.addEventListener('click', () => {
        void handleSaveOpenAiKey('', '已清除本地 OpenAI API Key');
      });
      keyRow.appendChild(clearKeyBtn);
    }
    keyField.appendChild(keyRow);
    credBox.appendChild(keyField);

    const urlField = el('div', 'cl-field');
    urlField.appendChild(el('label', 'cl-label', 'Base URL（可选，留空直连官方 https://api.openai.com/v1）'));
    const urlInput = el('input', 'cl-input cl-mono');
    urlInput.placeholder = 'https://api.openai.com/v1（或中转站 URL）';
    urlInput.value = openai.baseUrl || '';
    urlInput.addEventListener('change', () => {
      savePatch(
        { harnesses: { openai: { baseUrl: urlInput.value.trim() } } },
        urlInput.value.trim() ? 'OpenAI Base URL 已更新' : '已恢复官方 API 地址'
      );
    });
    urlField.appendChild(urlInput);
    credBox.appendChild(urlField);
    card.appendChild(credBox);

    // Silent Worker Mode Toggle
    const quietBox = el('div', `cl-quiet-box ${openai.quietReport ? '' : 'is-off'}`);
    const quietMeta = el('div', 'cl-fast-meta');
    quietMeta.append(
      el('div', 'cl-fast-title', '🤫 静默干活模式（推荐开启）'),
      el(
        'div',
        'cl-fast-desc',
        openai.quietReport
          ? '专注写代码与跑验证，仅回 ≤5 行极简回执，减少输出 token 消耗。'
          : '已关闭：返回常规详细文本报告。'
      )
    );
    quietBox.append(
      quietMeta,
      renderSwitch(openai.quietReport, (checked) => {
        savePatch(
          { harnesses: { openai: { quietReport: checked } } },
          `OpenAI API 静默模式已${checked ? '开启' : '关闭'}`
        );
      })
    );
    card.appendChild(quietBox);

    // Model selector + custom model ID input
    const mField = el('div', 'cl-field');
    mField.appendChild(el('label', 'cl-label', '绑定模型 (OpenAI API Model)'));
    const mSel = el('select', 'cl-select');
    const knownModels = openai.models || [];
    const hasCurrent = knownModels.some((m) => m.value === openai.model);
    if (openai.model && !hasCurrent) {
      const customOpt = document.createElement('option');
      customOpt.value = openai.model;
      customOpt.textContent = `${openai.model} (自定义)`;
      customOpt.selected = true;
      mSel.appendChild(customOpt);
    }
    for (const m of knownModels) {
      const o = document.createElement('option');
      o.value = m.value;
      o.textContent = m.label;
      if (openai.model === m.value) o.selected = true;
      mSel.appendChild(o);
    }
    mSel.addEventListener('change', () => {
      savePatch({ harnesses: { openai: { model: mSel.value } } }, `OpenAI API 模型切换为 ${mSel.value}`);
    });
    mField.appendChild(mSel);

    const customRow = el('div', 'cl-field-row');
    const customIn = el('input', 'cl-input cl-mono');
    customIn.placeholder = '或输入任意自定义 Model ID（如 gpt-5.4 / o3）';
    customIn.value = state.customModelInputs.openai || '';
    customIn.addEventListener('input', () => {
      state.customModelInputs.openai = customIn.value;
    });
    const applyModelBtn = el('button', 'cl-btn cl-btn-sm', '应用模型');
    applyModelBtn.type = 'button';
    applyModelBtn.addEventListener('click', () => {
      const val = (state.customModelInputs.openai || '').trim();
      if (!val) return;
      state.customModelInputs.openai = '';
      savePatch({ harnesses: { openai: { model: val } } }, `OpenAI API 模型设为 ${val}`);
    });
    customRow.append(customIn, applyModelBtn);
    mField.appendChild(customRow);
    card.appendChild(mField);

    renderEffortAndSpeedControls({
      container: card,
      efforts: openai.activeEfforts,
      selectedEffort: openai.effort,
      speedTiers: openai.activeSpeedTiers,
      selectedSpeed: openai.speed,
      onEffortChange: (val, lbl) => {
        savePatch({ harnesses: { openai: { effort: val } } }, `OpenAI API 思考强度设为 ${lbl}`);
      },
      onSpeedChange: (val, lbl) => {
        savePatch({ harnesses: { openai: { speed: val } } }, `OpenAI API 速度设为 ${lbl}`);
      },
    });

    // Permissions
    const permField = el('div', 'cl-field');
    permField.appendChild(el('label', 'cl-label', '执行权限'));
    const permSel = el('select', 'cl-select');
    for (const [val, label] of [
      ['unrestricted', 'Unrestricted (免确认执行)'],
      ['restricted', 'Restricted (受限沙箱)'],
    ]) {
      const o = document.createElement('option');
      o.value = val;
      o.textContent = label;
      if (openai.permissions === val) o.selected = true;
      permSel.appendChild(o);
    }
    permSel.addEventListener('change', () => {
      savePatch({ harnesses: { openai: { permissions: permSel.value } } }, 'OpenAI API 权限模式已更新');
    });
    permField.appendChild(permSel);
    card.appendChild(permField);

    // Specialty
    const spField = el('div', 'cl-field');
    spField.appendChild(el('label', 'cl-label', '适用任务（主对话据此决定何时派给 OpenAI API）'));
    const spInput = el('input', 'cl-input');
    spInput.value = openai.specialty || '';
    spInput.addEventListener('change', () => {
      savePatch({ harnesses: { openai: { specialty: spInput.value } } }, 'OpenAI API 分工已更新');
    });
    spField.appendChild(spInput);
    card.appendChild(spField);

    makeCollapsible(card, 'openai');
    body.appendChild(card);
  }

  function makeCollapsible(card, key) {
    const head = card.querySelector(':scope > .cl-card-head');
    if (!head) return card;
    const wrap = el('div', 'cl-collapse-body');
    for (const n of Array.from(card.childNodes).filter((x) => x !== head)) wrap.appendChild(n);
    const isCollapsed = state.collapsed.has(key);
    wrap.style.display = isCollapsed ? 'none' : '';
    const btn = el('button', 'cl-btn cl-btn-sm', isCollapsed ? '展开 ▾' : '折叠 ▴');
    btn.type = 'button';
    btn.addEventListener('click', () => {
      if (state.collapsed.has(key)) state.collapsed.delete(key);
      else state.collapsed.add(key);
      try {
        window.localStorage.setItem('cl-collapsed', JSON.stringify([...state.collapsed]));
      } catch {}
      render();
    });
    const actions = head.querySelector('.cl-header-actions');
    if (actions) actions.insertBefore(btn, actions.firstChild);
    else head.appendChild(btn);
    card.appendChild(wrap);
    return card;
  }

  function renderHarnessesTab(body) {
    renderNativeSubagentsSection(body);

    const harnesses = state.settings?.harnesses || {};
    if (harnesses.codex) {
      renderCodexProfilesCard(body, harnesses.codex);
    }
    if (harnesses.openai) {
      renderOpenAiApiCard(body, harnesses.openai);
    }

    // Other external harnesses (dsh, claude) — collapsed when disabled or not installed
    const others = Object.values(harnesses).filter((h) => h.id !== 'codex' && h.id !== 'openai');
    if (others.length) {
      const summaryLabels = others
        .map((h) => `${h.id} · ${!h.installed ? '未安装' : h.enabled ? '已启用' : '已禁用'}`)
        .join(', ');
      const toggle = el('button', 'cl-collapse-toggle');
      toggle.type = 'button';
      toggle.append(
        el('span', '', `其他外部 Harness (${summaryLabels})`),
        el('span', '', state.showOtherHarnesses ? '收起 ▴' : '展开 ▾')
      );
      toggle.addEventListener('click', () => {
        state.showOtherHarnesses = !state.showOtherHarnesses;
        render();
      });
      body.appendChild(toggle);

      if (state.showOtherHarnesses) {
        for (const h of others) {
          body.appendChild(renderSimpleHarnessCard(h));
        }
      }
    }

    const footer = el('div', 'cl-field-row');
    footer.appendChild(el('span', 'cl-h-vendor', '配置实时保存至 ~/.cospan-local/config.json'));
    const resetBtn = el('button', 'cl-btn cl-btn-danger cl-btn-sm', '恢复默认');
    resetBtn.type = 'button';
    resetBtn.addEventListener('click', handleReset);
    footer.appendChild(resetBtn);
    body.appendChild(footer);
  }

  function renderJobDetail(jobId, status) {
    const detail = state.jobDetails.get(jobId);
    const box = el('div', 'cl-detail-box');
    if (!detail) {
      box.appendChild(el('div', 'cl-h-vendor', '正在加载执行详情…'));
      return box;
    }

    const reason = detail.job?.reason || detail.diagnostics?.reason || '';
    const hint = detail.diagnostics?.hint || detail.job?.hint || '';
    if (status === 'crashed' || status === 'error' || status === 'attention') {
      const diagLines = [];
      if (reason) diagLines.push(`原因: ${reason}`);
      if (hint) diagLines.push(hint);
      if (diagLines.length) {
        box.appendChild(el('div', 'cl-banner cl-banner-err', diagLines.join('\n')));
      }
    }

    if (detail.prompt) {
      box.appendChild(el('div', 'cl-label', '派发指令 (Prompt)'));
      box.appendChild(el('pre', 'cl-pre', detail.prompt));
    }

    const activities = detail.progress?.recent_activities || detail.job?.recent_activities || [];
    if (activities.length > 0) {
      box.appendChild(el('div', 'cl-label', `最近执行活动 (${detail.progress?.phase || 'active'})`));
      const lines = activities.map((a) => {
        const tag = a.status === 'error' ? 'ERR' : a.status === 'done' ? 'OK ' : 'RUN';
        const preview = a.input_preview ? `: ${a.input_preview}` : '';
        return `[${tag}] ${a.tool || 'tool'}${preview}`;
      });
      box.appendChild(el('pre', 'cl-pre', lines.join('\n')));
    }

    const touched = detail.progress?.touched_files || detail.job?.touched_files || [];
    if (touched.length > 0) {
      box.appendChild(el('div', 'cl-label', `涉及文件 (${touched.length})`));
      box.appendChild(el('pre', 'cl-pre', touched.join('\n')));
    }

    const replyText =
      detail.result_text || detail.progress?.latest_text?.text || detail.progress?.latest_text || '';
    if (replyText || status === 'running' || status === 'done') {
      box.appendChild(el('div', 'cl-label', '极简回执 / 输出'));
      box.appendChild(el('pre', 'cl-pre', replyText || '等待执行回执…'));
    }

    if (detail.log_tail && detail.log_tail.trim()) {
      box.appendChild(el('div', 'cl-label', '运行 / 错误日志 (stderr)'));
      box.appendChild(el('pre', 'cl-pre', detail.log_tail.trim()));
    }

    if (status === 'running') {
      const cancelBtn = el('button', 'cl-btn cl-btn-danger cl-btn-sm', '停止任务');
      cancelBtn.type = 'button';
      cancelBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        handleCancelJob(jobId);
      });
      box.appendChild(cancelBtn);
    }
    return box;
  }

  function renderBoardTab(body) {
    const plans = state.board?.plans || [];
    const jobs = state.board?.jobs || [];
    const crashedCount = jobs.filter((j) => j.status === 'crashed').length;
    const linkedJobIds = new Set();

    const bar = el('div', 'cl-field-row');
    const titleWrap = el('div', 'cl-meta-row');
    titleWrap.appendChild(el('div', 'cl-h-name', `外部委派记录 (${jobs.length})`));
    if (state.board?.scope === 'all_workspaces') {
      titleWrap.appendChild(el('span', 'cl-pill cl-pill-purple', '全部历史项目'));
    }
    bar.appendChild(titleWrap);

    const barActions = el('div', 'cl-header-actions');
    if (crashedCount > 0) {
      const cleanBtn = el('button', 'cl-btn cl-btn-danger cl-btn-sm', `清理异常 (${crashedCount})`);
      cleanBtn.type = 'button';
      cleanBtn.addEventListener('click', handleCleanCrashed);
      barActions.appendChild(cleanBtn);
    }
    const refreshBtn = el('button', 'cl-btn cl-btn-sm', '刷新');
    refreshBtn.type = 'button';
    refreshBtn.addEventListener('click', () => refreshBoardOnly({ forceRender: true }));
    barActions.appendChild(refreshBtn);
    bar.appendChild(barActions);
    body.appendChild(bar);

    if (!plans.length && !jobs.length) {
      body.appendChild(
        el(
          'div',
          'cl-empty',
          '暂无外部委派任务。在主对话直接交代你的任务即可——主对话会按需把编码/重活静默派给 Codex 对应模型，自己验收收尾。'
        )
      );
      return;
    }

    for (const plan of plans) {
      const pCard = el('div', 'cl-plan-card');
      const head = el('div', 'cl-card-head');
      head.appendChild(el('div', 'cl-plan-goal', plan.goal));
      const doneCount = (plan.subtasks || []).filter((s) => s.status === 'done').length;
      head.appendChild(
        el('span', 'cl-pill cl-pill-info cl-mono', `${doneCount}/${(plan.subtasks || []).length}`)
      );
      pCard.appendChild(head);

      const list = el('div', 'cl-subtask-list');
      for (const st of plan.subtasks || []) {
        if (st.job_id) linkedJobIds.add(st.job_id);
        const item = el('div', 'cl-subtask');
        const stHead = el('div', 'cl-subtask-head');
        stHead.append(el('span', 'cl-subtask-title', st.title), statusBadge(st.status));
        if (st.job_id) stHead.addEventListener('click', () => toggleJobExpand(st.job_id));

        const meta = el('div', 'cl-meta-row');
        if (st.task_type) meta.appendChild(el('span', 'cl-pill cl-pill-purple', st.task_type));
        meta.appendChild(el('span', 'cl-pill cl-pill-info cl-mono', st.harness || 'antigravity'));
        if (st.model || st.effort) {
          meta.appendChild(
            el('span', 'cl-h-vendor cl-mono', `${st.model || 'default'} · ${st.effort || 'default'}`)
          );
        }
        const spBadge = speedBadge(st.speed);
        if (spBadge) meta.appendChild(spBadge);
        if (st.elapsed_ms) meta.appendChild(el('span', 'cl-h-vendor cl-mono', formatDuration(st.elapsed_ms)));

        item.append(stHead, meta);
        if (st.job_id && state.expandedJobs.has(st.job_id)) {
          item.appendChild(renderJobDetail(st.job_id, st.status));
        }
        list.appendChild(item);
      }
      pCard.appendChild(list);
      body.appendChild(pCard);
    }

    const standalone = jobs.filter((j) => !linkedJobIds.has(j.id));
    if (standalone.length) {
      if (plans.length) body.appendChild(el('div', 'cl-h-name', `单次委派 (${standalone.length})`));
      for (const j of standalone) {
        const item = el('div', 'cl-subtask');
        const jHead = el('div', 'cl-subtask-head');
        jHead.append(el('span', 'cl-subtask-title', j.prompt_preview || j.id), statusBadge(j.status));
        jHead.addEventListener('click', () => toggleJobExpand(j.id));
        const meta = el('div', 'cl-meta-row');
        if (j.task_type) meta.appendChild(el('span', 'cl-pill cl-pill-purple', j.task_type));
        const targetLabel = j.profile_id ? `${j.target}:${j.profile_id}` : j.target;
        meta.appendChild(el('span', 'cl-pill cl-pill-info cl-mono', targetLabel));
        meta.appendChild(
          el('span', 'cl-h-vendor cl-mono', `${j.model || 'default'} · ${j.effort || 'default'}`)
        );
        const spBadge = speedBadge(j.speed);
        if (spBadge) meta.appendChild(spBadge);
        if (j.status === 'running' && j.phase) {
          meta.appendChild(el('span', 'cl-pill cl-pill-warn cl-mono', j.phase));
        }
        meta.appendChild(el('span', 'cl-h-vendor cl-mono', formatDuration(j.elapsed_ms)));
        item.append(jHead, meta);
        if (state.expandedJobs.has(j.id)) {
          item.appendChild(renderJobDetail(j.id, j.status));
        }
        body.appendChild(item);
      }
    }
  }

  function render() {
    const prevBody = appEl.querySelector('.cl-body');
    const prevScroll = prevBody ? prevBody.scrollTop : 0;
    const prevTab = appEl.dataset.tab;
    appEl.textContent = '';
    if (state.loading) {
      appEl.appendChild(el('div', 'cl-loading', '正在加载 Cospan Local 控制面板…'));
      return;
    }
    appEl.appendChild(renderHeader());
    const body = el('div', 'cl-body');
    if (state.error) body.appendChild(el('div', 'cl-banner cl-banner-err', state.error));
    if (state.tab === 'harnesses') renderHarnessesTab(body);
    else renderBoardTab(body);
    appEl.appendChild(body);
    appEl.dataset.tab = state.tab;
    if (prevTab === state.tab && prevScroll) body.scrollTop = prevScroll;
  }

  bridge.subscribe(() => {
    void loadAll();
  });

  void loadAll();
  setInterval(() => {
    if (state.tab === 'board' || (state.board?.jobs || []).some((j) => j.status === 'running')) {
      void refreshBoardOnly();
    }
  }, 3000);
})();
