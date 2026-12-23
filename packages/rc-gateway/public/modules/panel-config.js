/* Models, preferences, extensions, and skills management panel (#325). */
(function () {
  'use strict';
  function register(name, factory) {
    if (typeof window === 'undefined') return;
    if (typeof window.__rcRegisterModule === 'function') {
      window.__rcRegisterModule(name, factory);
    } else {
      window.__rcModules = window.__rcModules || Object.create(null);
      window.__rcModules[name] = factory;
    }
  }

  register("config", function (ctx) {
  const {
    $,
    activePanelWorkspaceCwd,
    panelAuthHeaders,
    describeFailure,
    failureOf,
    token,
  } = ctx;

  // #325: Model configuration & preferences, extensions, and skills management panel.
  function configIsOwner() {
    const rc = ctx.caps && ctx.caps.remoteControl;
    return !!(rc && rc.ownerScope === true);
  }

  function configPanelOn() {
    const rc = ctx.caps && ctx.caps.remoteControl;
    if (!rc) return false;
    const hasAny =
      rc.workspaceModels === true ||
      rc.workspaceExtensions === true ||
      rc.workspaceSkillsManage === true ||
      rc.workspaceMcpControl === true;
    if (!hasAny) return false;
    return rc.ownerScope === true || rc.writeScope === true;
  }

  const cfgState = {
    tab: 'models',
    note: '',
    modelsLoading: false,
    models: [],
    editingModelKey: null,
    confirmDeleteModelKey: null,
    modelTestResults: {},
    modelBusyKey: null,
    prefsLoading: false,
    prefsScope: 'workspace',
    prefsWritable: true,
    prefsModels: [],
    prefsDrafts: {},
    prefsSaving: false,
    extLoading: false,
    extensions: [],
    extBusyId: null,
    confirmUninstallExtId: null,
    extOpTimer: null,
    extOpId: null,
    extOpStatus: null,
    skillsLoading: false,
    skills: [],
    skillBusyName: null,
    confirmDeleteSkillKey: null,
    mcpLoading: false,
    mcpServers: [],
    mcpVersion: null,
    mcpSummary: null,
    mcpBusyName: null,
    mcpGlobalBusy: false,
    mcpExpanded: {},
    mcpInspect: {},
    mcpConfirmRemoveName: null,
    mcpAuthLinks: {},
  };

  function setCfgNote(text) {
    cfgState.note = text || '';
    const el = $('cfg-note');
    if (!el) return;
    el.textContent = cfgState.note;
    el.hidden = !cfgState.note;
  }

  function stopExtensionOpPoll() {
    if (cfgState.extOpTimer !== null) {
      clearTimeout(cfgState.extOpTimer);
      cfgState.extOpTimer = null;
    }
  }

  function syncConfigOwnerControls() {
    const owner = configIsOwner();
    const modelsNote = $('cfg-models-owner-note');
    if (modelsNote) modelsNote.hidden = owner;
    const prefsNote = $('cfg-prefs-owner-note');
    if (prefsNote) prefsNote.hidden = owner;
    const extNote = $('cfg-ext-readonly-note');
    if (extNote) extNote.hidden = owner;
    const skillsNote = $('cfg-skills-readonly-note');
    if (skillsNote) skillsNote.hidden = owner;
    const mcpNote = $('cfg-mcp-readonly-note');
    if (mcpNote) mcpNote.hidden = owner;

    const reloadBtn = $('cfg-models-reload');
    if (reloadBtn) reloadBtn.disabled = !owner;
    const savePrefsBtn = $('cfg-prefs-save');
    if (savePrefsBtn) savePrefsBtn.disabled = !owner || cfgState.prefsSaving;
    const checkBtn = $('cfg-ext-check-updates');
    if (checkBtn) checkBtn.disabled = !owner;
    const extRefBtn = $('cfg-ext-refresh-runtime');
    if (extRefBtn) extRefBtn.disabled = !owner;
    const extCard = $('cfg-ext-install-card');
    if (extCard) extCard.hidden = !owner;
    const skillRefBtn = $('cfg-skills-refresh-runtime');
    if (skillRefBtn) skillRefBtn.disabled = !owner;
    const skillCard = $('cfg-skill-install-card');
    if (skillCard) skillCard.hidden = !owner;
    const mcpInitBtn = $('cfg-mcp-init');
    if (mcpInitBtn) mcpInitBtn.disabled = !owner || cfgState.mcpGlobalBusy;
    const mcpReloadBtn = $('cfg-mcp-reload');
    if (mcpReloadBtn) mcpReloadBtn.disabled = !owner || cfgState.mcpGlobalBusy;
    const mcpForceBtn = $('cfg-mcp-force-reconnect');
    if (mcpForceBtn) mcpForceBtn.disabled = !owner || cfgState.mcpGlobalBusy;
    const mcpAddCard = $('cfg-mcp-add-card');
    if (mcpAddCard) mcpAddCard.hidden = !owner;
  }

  function setConfigTab(tab) {
    const valid = ['models', 'prefs', 'extensions', 'skills', 'mcp'];
    if (!valid.includes(tab)) return;
    cfgState.tab = tab;
    setCfgNote('');
    for (const t of valid) {
      const btn = $('cfg-tab-' + t);
      const panel = $('cfg-panel-' + t);
      const active = t === tab;
      if (btn) btn.setAttribute('aria-selected', String(active));
      if (panel) panel.hidden = !active;
    }
    syncConfigOwnerControls();
    if (tab === 'models') {
      renderConfigModels();
      if (configIsOwner()) void loadConfigModels();
    } else if (tab === 'prefs') {
      renderConfigPreferences();
      if (configIsOwner()) void loadConfigPreferences();
    } else if (tab === 'extensions') {
      renderConfigExtensions();
      void loadConfigExtensions();
    } else if (tab === 'skills') {
      renderConfigSkills();
      void loadConfigSkills();
    } else if (tab === 'mcp') {
      renderConfigMcp();
      void loadConfigMcp();
    }
  }

  function openConfigPanel() {
    syncConfigOwnerControls();
    const readOnlyTabs = ['extensions', 'skills', 'mcp'];
    const initialTab =
      configIsOwner() || readOnlyTabs.includes(cfgState.tab)
        ? cfgState.tab
        : 'extensions';
    setConfigTab(initialTab);
  }

  function renderConfigModels() {
    const list = $('cfg-models-list');
    const empty = $('cfg-models-empty');
    if (!list || !empty) return;
    list.textContent = '';
    const owner = configIsOwner();
    if (!owner) {
      empty.hidden = true;
      return;
    }
    if (cfgState.modelsLoading && cfgState.models.length === 0) {
      const p = document.createElement('div');
      p.className = 'cfg-meta';
      p.textContent = 'Loading model configurations...';
      list.appendChild(p);
      empty.hidden = true;
      return;
    }
    empty.hidden = cfgState.models.length > 0;
    for (const m of cfgState.models) {
      const card = document.createElement('div');
      card.className = 'cfg-item';

      const head = document.createElement('div');
      head.className = 'cfg-head';
      const titleWrap = document.createElement('div');
      const title = document.createElement('div');
      title.className = 'cfg-title';
      title.textContent =
        (typeof m.name === 'string' && m.name.trim() ? m.name.trim() : '') ||
        String(m.modelId || m.key);
      titleWrap.appendChild(title);

      const meta = document.createElement('div');
      meta.className = 'cfg-meta';
      const metaParts = [String(m.modelId || '')];
      if (m.authType) metaParts.push(String(m.authType));
      if (m.purpose) metaParts.push(String(m.purpose));
      if (typeof m.contextWindowSize === 'number') {
        metaParts.push(String(m.contextWindowSize) + ' ctx');
      }
      meta.textContent = metaParts.filter(Boolean).join(' | ');
      titleWrap.appendChild(meta);

      if (m.baseUrl) {
        const urlLine = document.createElement('div');
        urlLine.className = 'cfg-meta';
        urlLine.textContent =
          String(m.baseUrl) + (m.envKey ? ' (' + String(m.envKey) + ')' : '');
        titleWrap.appendChild(urlLine);
      }
      head.appendChild(titleWrap);
      card.appendChild(head);

      const testRes = cfgState.modelTestResults[m.key];
      if (testRes) {
        const badges = document.createElement('div');
        badges.className = 'cfg-badges';
        const badge = document.createElement('span');
        badge.className = 'cfg-badge ' + (testRes.ok ? 'ok' : 'bad');
        const parts = [testRes.ok ? 'OK' : String(testRes.code || 'FAIL')];
        if (typeof testRes.httpStatus === 'number') {
          parts.push('HTTP ' + String(testRes.httpStatus));
        }
        if (typeof testRes.latencyMs === 'number') {
          parts.push(String(Math.round(testRes.latencyMs)) + 'ms');
        }
        badge.textContent = parts.join(' - ');
        badges.appendChild(badge);
        card.appendChild(badges);
        if (testRes.message) {
          const msg = document.createElement('div');
          msg.className = 'cfg-meta';
          msg.textContent = String(testRes.message);
          card.appendChild(msg);
        }
      }

      const actions = document.createElement('div');
      actions.className = 'cfg-actions';
      const busy = cfgState.modelBusyKey === m.key;

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.textContent =
        cfgState.editingModelKey === m.key ? 'Close edit' : 'Edit';
      editBtn.disabled = busy;
      editBtn.addEventListener('click', () => {
        cfgState.editingModelKey =
          cfgState.editingModelKey === m.key ? null : m.key;
        cfgState.confirmDeleteModelKey = null;
        renderConfigModels();
      });
      actions.appendChild(editBtn);

      const testBtn = document.createElement('button');
      testBtn.type = 'button';
      testBtn.textContent = busy ? 'Testing...' : 'Test connection';
      testBtn.disabled = busy;
      testBtn.addEventListener('click', () => {
        void testConfigModel(m.key);
      });
      actions.appendChild(testBtn);

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      const confirming = cfgState.confirmDeleteModelKey === m.key;
      delBtn.textContent = confirming ? 'Confirm delete' : 'Delete';
      delBtn.disabled = busy;
      delBtn.addEventListener('click', () => {
        if (!confirming) {
          cfgState.confirmDeleteModelKey = m.key;
          renderConfigModels();
        } else {
          void deleteConfigModel(m);
        }
      });
      actions.appendChild(delBtn);

      if (confirming) {
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.textContent = 'Cancel';
        cancelBtn.addEventListener('click', () => {
          cfgState.confirmDeleteModelKey = null;
          renderConfigModels();
        });
        actions.appendChild(cancelBtn);
      }

      card.appendChild(actions);

      if (cfgState.editingModelKey === m.key) {
        const box = document.createElement('form');
        box.className = 'cfg-edit-box cfg-form';

        const addField = (labelText, name, value, type) => {
          const lbl = document.createElement('label');
          lbl.textContent = labelText;
          const inp = document.createElement('input');
          inp.type = type || 'text';
          inp.name = name;
          inp.value = value == null ? '' : String(value);
          lbl.appendChild(inp);
          box.appendChild(lbl);
          return inp;
        };

        const nameInp = addField('Display name', 'name', m.name, 'text');
        const baseUrlInp = addField('Base URL', 'baseUrl', m.baseUrl, 'text');
        const envKeyInp = addField('Env key', 'envKey', m.envKey, 'text');
        const ctxInp = addField(
          'Context window size',
          'contextWindowSize',
          m.contextWindowSize,
          'number',
        );

        const wireLbl = document.createElement('label');
        wireLbl.textContent = 'Wire API';
        const wireSel = document.createElement('select');
        wireSel.name = 'wireApi';
        for (const optVal of ['', 'chat-completions', 'responses']) {
          const opt = document.createElement('option');
          opt.value = optVal;
          opt.textContent = optVal || '(default)';
          if ((m.wireApi || '') === optVal) opt.selected = true;
          wireSel.appendChild(opt);
        }
        wireLbl.appendChild(wireSel);
        box.appendChild(wireLbl);

        const purpLbl = document.createElement('label');
        purpLbl.textContent = 'Purpose';
        const purpSel = document.createElement('select');
        purpSel.name = 'purpose';
        for (const pVal of ['chat', 'fast', 'vision', 'video', 'image', 'voice']) {
          const opt = document.createElement('option');
          opt.value = pVal;
          opt.textContent = pVal;
          if (m.purpose === pVal) opt.selected = true;
          purpSel.appendChild(opt);
        }
        purpLbl.appendChild(purpSel);
        box.appendChild(purpLbl);

        const editActions = document.createElement('div');
        editActions.className = 'cfg-actions';
        const saveBtn = document.createElement('button');
        saveBtn.type = 'submit';
        saveBtn.textContent = 'Save model';
        saveBtn.disabled = busy;
        editActions.appendChild(saveBtn);
        box.appendChild(editActions);

        box.addEventListener('submit', (e) => {
          e.preventDefault();
          const patch = {
            name: nameInp.value.trim() || null,
            baseUrl: baseUrlInp.value.trim() || null,
            envKey: envKeyInp.value.trim() || null,
            wireApi: wireSel.value || null,
            purpose: purpSel.value,
          };
          const ctxRaw = ctxInp.value.trim();
          if (ctxRaw === '') {
            patch.contextWindowSize = null;
          } else {
            const n = Number(ctxRaw);
            if (!Number.isSafeInteger(n) || n < 1) {
              setCfgNote('Context window size must be a positive integer.');
              return;
            }
            patch.contextWindowSize = n;
          }
          void saveConfigModel(m.key, patch);
        });

        card.appendChild(box);
      }

      list.appendChild(card);
    }
  }

  async function loadConfigModels() {
    if (!token() || !configIsOwner()) return;
    cfgState.modelsLoading = true;
    renderConfigModels();
    const cwd = activePanelWorkspaceCwd();
    const qs = cwd ? '?workspace=' + encodeURIComponent(cwd) : '';
    try {
      const res = await fetch('/rc/workspace/models' + qs, {
        headers: panelAuthHeaders(false),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setCfgNote(describeFailure(res, body, 'loading models'));
      } else {
        cfgState.models = Array.isArray(body && body.models)
          ? body.models
          : [];
      }
    } catch (e) {
      setCfgNote(failureOf(e, 'loading models'));
    } finally {
      cfgState.modelsLoading = false;
      renderConfigModels();
    }
  }

  async function saveConfigModel(key, patch) {
    if (!token() || !configIsOwner()) return;
    cfgState.modelBusyKey = key;
    renderConfigModels();
    const cwd = activePanelWorkspaceCwd();
    const payload = Object.assign({ key }, patch);
    if (cwd) payload.workspace = cwd;
    try {
      const res = await fetch('/rc/workspace/models', {
        method: 'PATCH',
        headers: panelAuthHeaders(true),
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setCfgNote(describeFailure(res, body, 'updating model'));
      } else {
        cfgState.editingModelKey = null;
        setCfgNote(
          body && body.requiresRestart
            ? 'Model saved (restart required to apply).'
            : 'Model configuration saved.',
        );
        await loadConfigModels();
      }
    } catch (e) {
      setCfgNote(failureOf(e, 'updating model'));
    } finally {
      cfgState.modelBusyKey = null;
      renderConfigModels();
    }
  }

  async function testConfigModel(key) {
    if (!token() || !configIsOwner()) return;
    cfgState.modelBusyKey = key;
    renderConfigModels();
    const cwd = activePanelWorkspaceCwd();
    const payload = { key };
    if (cwd) payload.workspace = cwd;
    try {
      const res = await fetch('/rc/workspace/models/test', {
        method: 'POST',
        headers: panelAuthHeaders(true),
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setCfgNote(describeFailure(res, body, 'testing model connection'));
      } else {
        cfgState.modelTestResults[key] = body;
      }
    } catch (e) {
      setCfgNote(failureOf(e, 'testing model connection'));
    } finally {
      cfgState.modelBusyKey = null;
      renderConfigModels();
    }
  }

  async function deleteConfigModel(m) {
    if (!token() || !configIsOwner()) return;
    cfgState.modelBusyKey = m.key;
    renderConfigModels();
    const cwd = activePanelWorkspaceCwd();
    const payload = {
      authType: m.authType,
      modelId: m.modelId,
      key: m.key,
    };
    if (m.baseUrl) payload.baseUrl = m.baseUrl;
    if (cwd) payload.workspace = cwd;
    try {
      const res = await fetch('/rc/workspace/models', {
        method: 'DELETE',
        headers: panelAuthHeaders(true),
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setCfgNote(describeFailure(res, body, 'deleting model'));
      } else {
        cfgState.confirmDeleteModelKey = null;
        cfgState.editingModelKey = null;
        setCfgNote('Model removed.');
        await loadConfigModels();
      }
    } catch (e) {
      setCfgNote(failureOf(e, 'deleting model'));
    } finally {
      cfgState.modelBusyKey = null;
      renderConfigModels();
    }
  }

  async function reloadConfigModelProviders() {
    if (!token() || !configIsOwner()) return;
    const btn = $('cfg-models-reload');
    if (btn) btn.disabled = true;
    const cwd = activePanelWorkspaceCwd();
    const refreshModels = !!($('cfg-models-reload-fetch') && $('cfg-models-reload-fetch').checked);
    const payload = { refreshModels };
    if (cwd) payload.workspace = cwd;
    try {
      const res = await fetch('/rc/workspace/models/reload', {
        method: 'POST',
        headers: panelAuthHeaders(true),
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setCfgNote(describeFailure(res, body, 'reloading model providers'));
      } else {
        const st = body && body.status ? String(body.status) : 'done';
        setCfgNote('Model providers reloaded (' + st + ').');
        await loadConfigModels();
      }
    } catch (e) {
      setCfgNote(failureOf(e, 'reloading model providers'));
    } finally {
      if (btn) btn.disabled = !configIsOwner();
    }
  }

  function renderConfigPreferences() {
    const list = $('cfg-prefs-list');
    const empty = $('cfg-prefs-empty');
    const writableNote = $('cfg-prefs-writable-note');
    const saveBtn = $('cfg-prefs-save');
    if (!list || !empty) return;
    list.textContent = '';
    const owner = configIsOwner();
    if (!owner) {
      empty.hidden = true;
      if (writableNote) writableNote.hidden = true;
      return;
    }
    const scope = cfgState.prefsScope;
    const readOnlyWorkspace = scope === 'workspace' && !cfgState.prefsWritable;
    if (writableNote) writableNote.hidden = !readOnlyWorkspace;
    if (saveBtn) {
      saveBtn.disabled = cfgState.prefsSaving || readOnlyWorkspace || cfgState.prefsModels.length === 0;
    }
    if (cfgState.prefsLoading && cfgState.prefsModels.length === 0) {
      const p = document.createElement('div');
      p.className = 'cfg-meta';
      p.textContent = 'Loading model preferences...';
      list.appendChild(p);
      empty.hidden = true;
      return;
    }
    empty.hidden = cfgState.prefsModels.length > 0;
    for (const row of cfgState.prefsModels) {
      const card = document.createElement('div');
      card.className = 'cfg-item cfg-pref-row';
      const locked = new Set(Array.isArray(row.locked) ? row.locked : []);
      const scopedVal =
        (row.values && row.values[scope]) || {};
      const effVal =
        (row.values && row.values.effective) || {};
      const draft = cfgState.prefsDrafts[row.key] || {};

      const head = document.createElement('div');
      head.className = 'cfg-head';
      const titleWrap = document.createElement('div');
      const title = document.createElement('div');
      title.className = 'cfg-title';
      title.textContent = String(row.name || row.modelId || row.key);
      titleWrap.appendChild(title);
      const meta = document.createElement('div');
      meta.className = 'cfg-meta';
      meta.textContent =
        String(row.modelId || '') +
        (row.authType ? ' | ' + String(row.authType) : '') +
        (row.isCurrent ? ' | current' : '');
      titleWrap.appendChild(meta);
      head.appendChild(titleWrap);
      card.appendChild(head);

      if (locked.size > 0) {
        const badges = document.createElement('div');
        badges.className = 'cfg-badges';
        for (const f of locked) {
          const b = document.createElement('span');
          b.className = 'cfg-badge locked';
          b.textContent = 'locked: ' + String(f);
          badges.appendChild(b);
        }
        card.appendChild(badges);
      }

      const controls = document.createElement('div');
      controls.className = 'cfg-pref-controls cfg-form';

      const cwLbl = document.createElement('label');
      cwLbl.textContent = 'Context window';
      const cwInp = document.createElement('input');
      cwInp.type = 'number';
      cwInp.min = '1';
      cwInp.placeholder =
        typeof row.contextLimit === 'number'
          ? String(row.contextLimit)
          : 'default';
      const curCw =
        'contextWindow' in draft
          ? draft.contextWindow
          : scopedVal.contextWindow;
      cwInp.value = curCw == null ? '' : String(curCw);
      cwInp.disabled = readOnlyWorkspace || locked.has('contextWindow');
      cwInp.addEventListener('input', () => {
        const d = (cfgState.prefsDrafts[row.key] =
          cfgState.prefsDrafts[row.key] || {});
        const raw = cwInp.value.trim();
        d.contextWindow = raw === '' ? null : Number(raw);
      });
      cwLbl.appendChild(cwInp);
      controls.appendChild(cwLbl);

      if (row.reasoning) {
        const enLbl = document.createElement('label');
        enLbl.textContent = 'Reasoning enabled';
        const enSel = document.createElement('select');
        const curEn =
          draft.reasoning && 'enabled' in draft.reasoning
            ? draft.reasoning.enabled
            : scopedVal.reasoning && 'enabled' in scopedVal.reasoning
              ? scopedVal.reasoning.enabled
              : null;
        for (const pair of [
          ['', 'Inherit (' + (effVal.reasoning && effVal.reasoning.enabled ? 'on' : 'off') + ')'],
          ['true', 'Enabled'],
          ['false', 'Disabled'],
        ]) {
          const opt = document.createElement('option');
          opt.value = pair[0];
          opt.textContent = pair[1];
          if (
            (pair[0] === '' && curEn === null) ||
            (pair[0] === 'true' && curEn === true) ||
            (pair[0] === 'false' && curEn === false)
          ) {
            opt.selected = true;
          }
          enSel.appendChild(opt);
        }
        enSel.disabled = readOnlyWorkspace || locked.has('enabled');
        enSel.addEventListener('change', () => {
          const d = (cfgState.prefsDrafts[row.key] =
            cfgState.prefsDrafts[row.key] || {});
          d.reasoning = d.reasoning || {};
          d.reasoning.enabled =
            enSel.value === '' ? null : enSel.value === 'true';
        });
        enLbl.appendChild(enSel);
        controls.appendChild(enLbl);

        if (Array.isArray(row.reasoning.efforts) && row.reasoning.efforts.length > 0) {
          const efLbl = document.createElement('label');
          efLbl.textContent = 'Reasoning effort';
          const efSel = document.createElement('select');
          const curEf =
            draft.reasoning && 'effort' in draft.reasoning
              ? draft.reasoning.effort
              : scopedVal.reasoning && 'effort' in scopedVal.reasoning
                ? scopedVal.reasoning.effort
                : null;
          const inhOpt = document.createElement('option');
          inhOpt.value = '';
          inhOpt.textContent =
            'Inherit' +
            (effVal.reasoning && effVal.reasoning.effort
              ? ' (' + String(effVal.reasoning.effort) + ')'
              : '');
          if (curEf == null) inhOpt.selected = true;
          efSel.appendChild(inhOpt);
          for (const ef of row.reasoning.efforts) {
            const opt = document.createElement('option');
            opt.value = String(ef);
            opt.textContent = String(ef);
            if (curEf === ef) opt.selected = true;
            efSel.appendChild(opt);
          }
          efSel.disabled = readOnlyWorkspace || locked.has('effort');
          efSel.addEventListener('change', () => {
            const d = (cfgState.prefsDrafts[row.key] =
              cfgState.prefsDrafts[row.key] || {});
            d.reasoning = d.reasoning || {};
            d.reasoning.effort = efSel.value === '' ? null : efSel.value;
          });
          efLbl.appendChild(efSel);
          controls.appendChild(efLbl);
        }
      }

      card.appendChild(controls);
      list.appendChild(card);
    }
  }

  async function loadConfigPreferences() {
    if (!token() || !configIsOwner()) return;
    cfgState.prefsLoading = true;
    cfgState.prefsDrafts = {};
    renderConfigPreferences();
    const cwd = activePanelWorkspaceCwd();
    const qs = cwd ? '?workspace=' + encodeURIComponent(cwd) : '';
    try {
      const res = await fetch('/rc/workspace/model-preferences' + qs, {
        headers: panelAuthHeaders(false),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setCfgNote(describeFailure(res, body, 'loading model preferences'));
        cfgState.prefsModels = [];
      } else {
        cfgState.prefsWritable = body && body.workspaceWritable !== false;
        cfgState.prefsModels = Array.isArray(body && body.models)
          ? body.models
          : [];
      }
    } catch (e) {
      setCfgNote(failureOf(e, 'loading model preferences'));
    } finally {
      cfgState.prefsLoading = false;
      renderConfigPreferences();
    }
  }

  async function saveConfigPreferences() {
    if (!token() || !configIsOwner()) return;
    const changes = [];
    for (const key of Object.keys(cfgState.prefsDrafts)) {
      const d = cfgState.prefsDrafts[key];
      if (!d) continue;
      const entry = { key };
      let hasAny = false;
      if ('contextWindow' in d) {
        if (
          d.contextWindow !== null &&
          (!Number.isSafeInteger(d.contextWindow) || d.contextWindow < 1)
        ) {
          setCfgNote('Context window must be a positive integer.');
          return;
        }
        entry.contextWindow = d.contextWindow;
        hasAny = true;
      }
      if (d.reasoning && Object.keys(d.reasoning).length > 0) {
        entry.reasoning = d.reasoning;
        hasAny = true;
      }
      if (hasAny) changes.push(entry);
    }
    if (changes.length === 0) {
      setCfgNote('No preference changes to save.');
      return;
    }
    cfgState.prefsSaving = true;
    renderConfigPreferences();
    const cwd = activePanelWorkspaceCwd();
    const payload = { scope: cfgState.prefsScope, changes };
    if (cwd) payload.workspace = cwd;
    try {
      const res = await fetch('/rc/workspace/model-preferences', {
        method: 'PATCH',
        headers: panelAuthHeaders(true),
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setCfgNote(describeFailure(res, body, 'saving model preferences'));
      } else {
        cfgState.prefsDrafts = {};
        cfgState.prefsWritable = body && body.workspaceWritable !== false;
        cfgState.prefsModels = Array.isArray(body && body.models)
          ? body.models
          : cfgState.prefsModels;
        setCfgNote('Model preferences saved.');
      }
    } catch (e) {
      setCfgNote(failureOf(e, 'saving model preferences'));
    } finally {
      cfgState.prefsSaving = false;
      renderConfigPreferences();
    }
  }

  function renderExtensionOpBanner() {
    const banner = $('cfg-ext-op');
    if (!banner) return;
    const op = cfgState.extOpStatus;
    if (!op) {
      banner.hidden = true;
      banner.textContent = '';
      return;
    }
    banner.hidden = false;
    const parts = [
      'Operation ' + String(op.operation || op.operationId || ''),
      String(op.status || 'running'),
    ];
    if (op.phase) parts.push(String(op.phase));
    if (op.error) parts.push(String(op.error));
    banner.textContent = parts.join(' - ');
  }

  function startExtensionOpPoll(operationId) {
    if (!operationId || !configIsOwner()) return;
    stopExtensionOpPoll();
    cfgState.extOpId = operationId;
    cfgState.extOpStatus = { operationId, status: 'queued' };
    renderExtensionOpBanner();

    const poll = async () => {
      if (ctx.openPanelKey !== 'config' || !token()) {
        stopExtensionOpPoll();
        return;
      }
      try {
        const res = await fetch(
          '/rc/workspace/extensions/operations/' +
            encodeURIComponent(operationId),
          { headers: panelAuthHeaders(false) },
        );
        const body = await res.json().catch(() => null);
        if (!res.ok) {
          setCfgNote(describeFailure(res, body, 'polling extension operation'));
          stopExtensionOpPoll();
          return;
        }
        cfgState.extOpStatus = body;
        renderExtensionOpBanner();
        const st = body && body.status;
        if (
          st === 'succeeded' ||
          st === 'succeeded_with_warnings' ||
          st === 'succeeded_with_refresh_error' ||
          st === 'failed'
        ) {
          stopExtensionOpPoll();
          await loadConfigExtensions();
          return;
        }
      } catch (e) {
        setCfgNote(failureOf(e, 'polling extension operation'));
        stopExtensionOpPoll();
        return;
      }
      cfgState.extOpTimer = setTimeout(poll, 1200);
    };
    cfgState.extOpTimer = setTimeout(poll, 600);
  }

  function renderConfigExtensions() {
    const list = $('cfg-ext-list');
    const empty = $('cfg-ext-empty');
    if (!list || !empty) return;
    list.textContent = '';
    renderExtensionOpBanner();
    if (cfgState.extLoading && cfgState.extensions.length === 0) {
      const p = document.createElement('div');
      p.className = 'cfg-meta';
      p.textContent = 'Loading extensions...';
      list.appendChild(p);
      empty.hidden = true;
      return;
    }
    empty.hidden = cfgState.extensions.length > 0;
    const owner = configIsOwner();
    for (const ext of cfgState.extensions) {
      const extId = String(ext.extensionId || ext.id || ext.name || '');
      const card = document.createElement('div');
      card.className = 'cfg-item';

      const head = document.createElement('div');
      head.className = 'cfg-head';
      const titleWrap = document.createElement('div');
      const title = document.createElement('div');
      title.className = 'cfg-title';
      title.textContent = String(ext.name || extId);
      titleWrap.appendChild(title);
      const meta = document.createElement('div');
      meta.className = 'cfg-meta';
      const mParts = [];
      if (ext.version) mParts.push('v' + String(ext.version));
      if (ext.installType) mParts.push(String(ext.installType));
      if (ext.activationSource) mParts.push('source: ' + String(ext.activationSource));
      meta.textContent = mParts.join(' | ');
      titleWrap.appendChild(meta);
      head.appendChild(titleWrap);
      card.appendChild(head);

      const badges = document.createElement('div');
      badges.className = 'cfg-badges';
      const eff = ext.effectiveActivation || ext.defaultActivation || 'enabled';
      const effBadge = document.createElement('span');
      effBadge.className = 'cfg-badge ' + (eff === 'enabled' ? 'ok' : 'warn');
      effBadge.textContent = 'effective: ' + String(eff);
      badges.appendChild(effBadge);

      if (ext.defaultActivation) {
        const defBadge = document.createElement('span');
        defBadge.className = 'cfg-badge';
        defBadge.textContent = 'default: ' + String(ext.defaultActivation);
        badges.appendChild(defBadge);
      }
      const wsAct = ext.workspaceActivation == null ? 'inherit' : String(ext.workspaceActivation);
      const wsBadge = document.createElement('span');
      wsBadge.className = 'cfg-badge';
      wsBadge.textContent = 'workspace: ' + wsAct;
      badges.appendChild(wsBadge);
      card.appendChild(badges);

      if (owner) {
        const actions = document.createElement('div');
        actions.className = 'cfg-actions';
        const busy = cfgState.extBusyId === extId;

        const wsSel = document.createElement('select');
        wsSel.setAttribute('aria-label', 'Workspace activation for ' + String(ext.name || extId));
        wsSel.disabled = busy;
        for (const pair of [
          ['inherit', 'WS: inherit'],
          ['enabled', 'WS: enabled'],
          ['disabled', 'WS: disabled'],
        ]) {
          const opt = document.createElement('option');
          opt.value = pair[0];
          opt.textContent = pair[1];
          if (wsAct === pair[0]) opt.selected = true;
          wsSel.appendChild(opt);
        }
        wsSel.addEventListener('change', () => {
          void setConfigExtensionActivation(extId, 'workspace', wsSel.value);
        });
        actions.appendChild(wsSel);

        const defBtn = document.createElement('button');
        defBtn.type = 'button';
        const nextDefault = ext.defaultActivation === 'enabled' ? 'disabled' : 'enabled';
        defBtn.textContent =
          ext.defaultActivation === 'enabled' ? 'Disable default' : 'Enable default';
        defBtn.disabled = busy;
        defBtn.addEventListener('click', () => {
          void setConfigExtensionActivation(extId, 'user', nextDefault);
        });
        actions.appendChild(defBtn);

        const updBtn = document.createElement('button');
        updBtn.type = 'button';
        updBtn.textContent = 'Update';
        updBtn.disabled = busy;
        updBtn.addEventListener('click', () => {
          void updateConfigExtension(extId);
        });
        actions.appendChild(updBtn);

        const confirming = cfgState.confirmUninstallExtId === extId;
        const unBtn = document.createElement('button');
        unBtn.type = 'button';
        unBtn.textContent = confirming ? 'Confirm uninstall' : 'Uninstall';
        unBtn.disabled = busy;
        unBtn.addEventListener('click', () => {
          if (!confirming) {
            cfgState.confirmUninstallExtId = extId;
            renderConfigExtensions();
          } else {
            void uninstallConfigExtension(extId);
          }
        });
        actions.appendChild(unBtn);

        if (confirming) {
          const cancelBtn = document.createElement('button');
          cancelBtn.type = 'button';
          cancelBtn.textContent = 'Cancel';
          cancelBtn.addEventListener('click', () => {
            cfgState.confirmUninstallExtId = null;
            renderConfigExtensions();
          });
          actions.appendChild(cancelBtn);
        }

        card.appendChild(actions);
      }

      list.appendChild(card);
    }
  }

  async function loadConfigExtensions() {
    if (!token() || !configPanelOn()) return;
    cfgState.extLoading = true;
    renderConfigExtensions();
    const cwd = activePanelWorkspaceCwd();
    const qs = cwd ? '?workspace=' + encodeURIComponent(cwd) : '';
    try {
      const res = await fetch('/rc/workspace/extensions' + qs, {
        headers: panelAuthHeaders(false),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setCfgNote(describeFailure(res, body, 'loading extensions'));
      } else {
        cfgState.extensions = Array.isArray(body && body.extensions)
          ? body.extensions
          : [];
      }
    } catch (e) {
      setCfgNote(failureOf(e, 'loading extensions'));
    } finally {
      cfgState.extLoading = false;
      renderConfigExtensions();
    }
  }

  async function setConfigExtensionActivation(extId, scope, state) {
    if (!token() || !configIsOwner()) return;
    cfgState.extBusyId = extId;
    renderConfigExtensions();
    const cwd = activePanelWorkspaceCwd();
    const payload = { scope, state };
    if (scope === 'workspace' && cwd) payload.workspace = cwd;
    try {
      const res = await fetch(
        '/rc/workspace/extensions/' + encodeURIComponent(extId) + '/activation',
        {
          method: 'PUT',
          headers: panelAuthHeaders(true),
          body: JSON.stringify(payload),
        },
      );
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setCfgNote(describeFailure(res, body, 'updating extension activation'));
      } else if (body && body.operationId) {
        startExtensionOpPoll(body.operationId);
      } else {
        await loadConfigExtensions();
      }
    } catch (e) {
      setCfgNote(failureOf(e, 'updating extension activation'));
    } finally {
      cfgState.extBusyId = null;
      renderConfigExtensions();
    }
  }

  async function updateConfigExtension(extId) {
    if (!token() || !configIsOwner()) return;
    cfgState.extBusyId = extId;
    renderConfigExtensions();
    try {
      const res = await fetch(
        '/rc/workspace/extensions/' + encodeURIComponent(extId) + '/update',
        {
          method: 'POST',
          headers: panelAuthHeaders(true),
          body: '{}',
        },
      );
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setCfgNote(describeFailure(res, body, 'updating extension'));
      } else if (body && body.operationId) {
        startExtensionOpPoll(body.operationId);
      } else {
        await loadConfigExtensions();
      }
    } catch (e) {
      setCfgNote(failureOf(e, 'updating extension'));
    } finally {
      cfgState.extBusyId = null;
      renderConfigExtensions();
    }
  }

  async function uninstallConfigExtension(extId) {
    if (!token() || !configIsOwner()) return;
    cfgState.extBusyId = extId;
    renderConfigExtensions();
    try {
      const res = await fetch(
        '/rc/workspace/extensions/' + encodeURIComponent(extId),
        {
          method: 'DELETE',
          headers: panelAuthHeaders(false),
        },
      );
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setCfgNote(describeFailure(res, body, 'uninstalling extension'));
      } else {
        cfgState.confirmUninstallExtId = null;
        if (body && body.operationId) {
          startExtensionOpPoll(body.operationId);
        } else {
          setCfgNote('Extension uninstalled.');
          await loadConfigExtensions();
        }
      }
    } catch (e) {
      setCfgNote(failureOf(e, 'uninstalling extension'));
    } finally {
      cfgState.extBusyId = null;
      renderConfigExtensions();
    }
  }

  function renderConfigSkills() {
    const list = $('cfg-skills-list');
    const empty = $('cfg-skills-empty');
    if (!list || !empty) return;
    list.textContent = '';
    if (cfgState.skillsLoading && cfgState.skills.length === 0) {
      const p = document.createElement('div');
      p.className = 'cfg-meta';
      p.textContent = 'Loading skills...';
      list.appendChild(p);
      empty.hidden = true;
      return;
    }
    empty.hidden = cfgState.skills.length > 0;
    const owner = configIsOwner();
    for (const sk of cfgState.skills) {
      const skName = String(sk.name || '');
      const scope = sk.level === 'user' || sk.level === 'global' ? 'global' : 'workspace';
      const deleteKey = scope + ':' + skName;
      const disabled = !!sk.disabledReason || sk.status === 'disabled';
      const card = document.createElement('div');
      card.className = 'cfg-item';

      const head = document.createElement('div');
      head.className = 'cfg-head';
      const titleWrap = document.createElement('div');
      const title = document.createElement('div');
      title.className = 'cfg-title';
      title.textContent = skName;
      titleWrap.appendChild(title);
      if (sk.description) {
        const desc = document.createElement('div');
        desc.className = 'cfg-meta';
        desc.textContent = String(sk.description);
        titleWrap.appendChild(desc);
      }
      head.appendChild(titleWrap);
      card.appendChild(head);

      const badges = document.createElement('div');
      badges.className = 'cfg-badges';
      const stateBadge = document.createElement('span');
      stateBadge.className = 'cfg-badge ' + (disabled ? 'warn' : 'ok');
      stateBadge.textContent = disabled
        ? 'disabled (' + String(sk.disabledReason || 'off') + ')'
        : 'enabled';
      badges.appendChild(stateBadge);

      if (sk.level) {
        const lvlBadge = document.createElement('span');
        lvlBadge.className = 'cfg-badge';
        lvlBadge.textContent = String(sk.level);
        badges.appendChild(lvlBadge);
      }
      if (sk.extensionName) {
        const extBadge = document.createElement('span');
        extBadge.className = 'cfg-badge';
        extBadge.textContent = 'ext: ' + String(sk.extensionName);
        badges.appendChild(extBadge);
      }
      if (sk.lockedScope) {
        const lockBadge = document.createElement('span');
        lockBadge.className = 'cfg-badge locked';
        lockBadge.textContent = 'locked: ' + String(sk.lockedScope);
        badges.appendChild(lockBadge);
      }
      card.appendChild(badges);

      if (owner) {
        const actions = document.createElement('div');
        actions.className = 'cfg-actions';
        const busy = cfgState.skillBusyName === skName;

        const toggleBtn = document.createElement('button');
        toggleBtn.type = 'button';
        toggleBtn.textContent = disabled ? 'Enable' : 'Disable';
        toggleBtn.disabled = busy || !!sk.lockedScope;
        toggleBtn.addEventListener('click', () => {
          void toggleConfigSkill(skName, disabled);
        });
        actions.appendChild(toggleBtn);

        if (!sk.extensionName && (sk.level === 'user' || sk.level === 'project' || sk.level === 'workspace' || sk.level === 'global')) {
          const confirming = cfgState.confirmDeleteSkillKey === deleteKey;
          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.textContent = confirming ? 'Confirm delete' : 'Delete';
          delBtn.disabled = busy;
          delBtn.addEventListener('click', () => {
            if (!confirming) {
              cfgState.confirmDeleteSkillKey = deleteKey;
              renderConfigSkills();
            } else {
              void deleteConfigSkill(skName, scope);
            }
          });
          actions.appendChild(delBtn);

          if (confirming) {
            const cancelBtn = document.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.textContent = 'Cancel';
            cancelBtn.addEventListener('click', () => {
              cfgState.confirmDeleteSkillKey = null;
              renderConfigSkills();
            });
            actions.appendChild(cancelBtn);
          }
        }

        card.appendChild(actions);
      }

      list.appendChild(card);
    }
  }

  async function loadConfigSkills() {
    if (!token() || !configPanelOn()) return;
    cfgState.skillsLoading = true;
    renderConfigSkills();
    const cwd = activePanelWorkspaceCwd();
    const qs = cwd ? '?workspace=' + encodeURIComponent(cwd) : '';
    try {
      const res = await fetch('/rc/workspace/skills/config' + qs, {
        headers: panelAuthHeaders(false),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setCfgNote(describeFailure(res, body, 'loading skills'));
      } else {
        cfgState.skills = Array.isArray(body && body.skills)
          ? body.skills
          : [];
      }
    } catch (e) {
      setCfgNote(failureOf(e, 'loading skills'));
    } finally {
      cfgState.skillsLoading = false;
      renderConfigSkills();
    }
  }

  async function toggleConfigSkill(skillName, enabled) {
    if (!token() || !configIsOwner()) return;
    cfgState.skillBusyName = skillName;
    renderConfigSkills();
    const cwd = activePanelWorkspaceCwd();
    const payload = { enabled };
    if (cwd) payload.workspace = cwd;
    try {
      const res = await fetch(
        '/rc/workspace/skills/' + encodeURIComponent(skillName) + '/enable',
        {
          method: 'POST',
          headers: panelAuthHeaders(true),
          body: JSON.stringify(payload),
        },
      );
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setCfgNote(describeFailure(res, body, 'toggling skill'));
      } else {
        setCfgNote(
          enabled
            ? 'Skill "' + skillName + '" enabled.'
            : 'Skill "' + skillName + '" disabled.',
        );
        await loadConfigSkills();
      }
    } catch (e) {
      setCfgNote(failureOf(e, 'toggling skill'));
    } finally {
      cfgState.skillBusyName = null;
      renderConfigSkills();
    }
  }

  async function deleteConfigSkill(skillName, scope) {
    if (!token() || !configIsOwner()) return;
    cfgState.skillBusyName = skillName;
    renderConfigSkills();
    const cwd = activePanelWorkspaceCwd();
    const params = new URLSearchParams({ scope });
    if (cwd) params.set('workspace', cwd);
    try {
      const res = await fetch(
        '/rc/workspace/skills/' +
          encodeURIComponent(skillName) +
          '?' +
          params.toString(),
        {
          method: 'DELETE',
          headers: panelAuthHeaders(false),
        },
      );
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setCfgNote(describeFailure(res, body, 'deleting skill'));
      } else {
        cfgState.confirmDeleteSkillKey = null;
        setCfgNote('Skill "' + skillName + '" deleted.');
        await loadConfigSkills();
      }
    } catch (e) {
      setCfgNote(failureOf(e, 'deleting skill'));
    } finally {
      cfgState.skillBusyName = null;
      renderConfigSkills();
    }
  }

  async function installConfigSkillFromForm() {
    if (!token() || !configIsOwner()) return;
    const name = ($('cfg-skill-name').value || '').trim();
    const scope = $('cfg-skill-scope').value;
    const sourceType = $('cfg-skill-source-type').value;
    if (!name) {
      setCfgNote('Skill name is required.');
      return;
    }
    const btn = $('cfg-skill-install-btn');
    if (btn) btn.disabled = true;
    const cwd = activePanelWorkspaceCwd();
    try {
      let res;
      if (sourceType === 'archive') {
        const fileInput = $('cfg-skill-file');
        const file = fileInput && fileInput.files && fileInput.files[0];
        if (!file) {
          setCfgNote('Select a .zip archive file to upload.');
          return;
        }
        const buf = await file.arrayBuffer();
        const params = new URLSearchParams({ name, scope });
        if (cwd) params.set('workspace', cwd);
        res = await fetch(
          '/rc/workspace/skills/install-archive?' + params.toString(),
          {
            method: 'POST',
            headers: {
              Authorization: 'Bearer ' + token(),
              'Content-Type': 'application/octet-stream',
            },
            body: buf,
          },
        );
      } else {
        const url = ($('cfg-skill-url').value || '').trim();
        if (!url) {
          setCfgNote('GitHub URL is required.');
          return;
        }
        const payload = {
          name,
          scope,
          source: { type: 'github', url },
        };
        if (cwd) payload.workspace = cwd;
        res = await fetch('/rc/workspace/skills/install', {
          method: 'POST',
          headers: panelAuthHeaders(true),
          body: JSON.stringify(payload),
        });
      }
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setCfgNote(describeFailure(res, body, 'installing skill'));
      } else {
        setCfgNote('Skill "' + name + '" installed.');
        $('cfg-skill-install-form').reset();
        $('cfg-skill-url-wrap').hidden = false;
        $('cfg-skill-file-wrap').hidden = true;
        await loadConfigSkills();
      }
    } catch (e) {
      setCfgNote(failureOf(e, 'installing skill'));
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  document.querySelectorAll('#panel-config .cfg-subtab').forEach((btn) => {
    btn.addEventListener('click', () => {
      setConfigTab(btn.dataset.cfgTab);
    });
  });

  $('cfg-models-refresh').addEventListener('click', () => {
    void loadConfigModels();
  });
  $('cfg-models-reload').addEventListener('click', () => {
    void reloadConfigModelProviders();
  });

  $('cfg-prefs-scope').addEventListener('change', () => {
    cfgState.prefsScope = $('cfg-prefs-scope').value;
    cfgState.prefsDrafts = {};
    renderConfigPreferences();
  });
  $('cfg-prefs-refresh').addEventListener('click', () => {
    void loadConfigPreferences();
  });
  $('cfg-prefs-save').addEventListener('click', () => {
    void saveConfigPreferences();
  });

  $('cfg-ext-refresh-list').addEventListener('click', () => {
    void loadConfigExtensions();
  });
  $('cfg-ext-check-updates').addEventListener('click', async () => {
    if (!token() || !configIsOwner()) return;
    try {
      const res = await fetch('/rc/workspace/extensions/check-updates', {
        method: 'POST',
        headers: panelAuthHeaders(true),
        body: '{}',
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setCfgNote(describeFailure(res, body, 'checking extension updates'));
      } else if (body && body.operationId) {
        startExtensionOpPoll(body.operationId);
      }
    } catch (e) {
      setCfgNote(failureOf(e, 'checking extension updates'));
    }
  });
  $('cfg-ext-refresh-runtime').addEventListener('click', async () => {
    if (!token() || !configIsOwner()) return;
    const cwd = activePanelWorkspaceCwd();
    try {
      const res = await fetch('/rc/workspace/extensions/refresh', {
        method: 'POST',
        headers: panelAuthHeaders(true),
        body: JSON.stringify(cwd ? { workspace: cwd } : {}),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setCfgNote(describeFailure(res, body, 'refreshing extension runtime'));
      } else if (body && body.operationId) {
        startExtensionOpPoll(body.operationId);
      } else {
        setCfgNote('Extension runtime refreshed.');
      }
    } catch (e) {
      setCfgNote(failureOf(e, 'refreshing extension runtime'));
    }
  });
  $('cfg-ext-install-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!token() || !configIsOwner()) return;
    const source = ($('cfg-ext-source').value || '').trim();
    if (!source) return;
    const btn = $('cfg-ext-install-btn');
    if (btn) btn.disabled = true;
    const cwd = activePanelWorkspaceCwd();
    const payload = {
      source,
      activation: $('cfg-ext-activation').value,
      autoUpdate: $('cfg-ext-autoupdate').checked,
      allowPreRelease: $('cfg-ext-prerelease').checked,
    };
    const ref = ($('cfg-ext-ref').value || '').trim();
    if (ref) payload.ref = ref;
    if (cwd) payload.workspace = cwd;
    try {
      const res = await fetch('/rc/workspace/extensions/install', {
        method: 'POST',
        headers: panelAuthHeaders(true),
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setCfgNote(describeFailure(res, body, 'installing extension'));
      } else {
        $('cfg-ext-install-form').reset();
        if (body && body.operationId) {
          startExtensionOpPoll(body.operationId);
        } else {
          await loadConfigExtensions();
        }
      }
    } catch (e2) {
      setCfgNote(failureOf(e2, 'installing extension'));
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  $('cfg-skills-refresh-list').addEventListener('click', () => {
    void loadConfigSkills();
  });
  $('cfg-skills-refresh-runtime').addEventListener('click', async () => {
    if (!token() || !configIsOwner()) return;
    const cwd = activePanelWorkspaceCwd();
    try {
      const res = await fetch('/rc/workspace/skills/refresh', {
        method: 'POST',
        headers: panelAuthHeaders(true),
        body: JSON.stringify(cwd ? { workspace: cwd } : {}),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setCfgNote(describeFailure(res, body, 'refreshing skills'));
      } else {
        setCfgNote('Skills runtime refreshed.');
        await loadConfigSkills();
      }
    } catch (e) {
      setCfgNote(failureOf(e, 'refreshing skills'));
    }
  });
  $('cfg-skill-source-type').addEventListener('change', () => {
    const isArchive = $('cfg-skill-source-type').value === 'archive';
    $('cfg-skill-url-wrap').hidden = isArchive;
    $('cfg-skill-file-wrap').hidden = !isArchive;
  });
  $('cfg-skill-install-form').addEventListener('submit', (e) => {
    e.preventDefault();
    void installConfigSkillFromForm();
  });

  // #329: MCP Server Control sub-tab inside #panel-config.
  function mcpServerBadgeInfo(srv) {
    if (srv && srv.disabled) {
      return { label: 'disabled', cls: 'locked' };
    }
    const status = srv && (srv.mcpStatus || srv.status);
    if (status === 'connected') {
      return { label: 'connected', cls: 'ok' };
    }
    if (status === 'connecting') {
      return { label: 'connecting', cls: 'warn' };
    }
    if (
      (srv && srv.authenticationState === 'failed') ||
      (srv && srv.errorKind) ||
      (srv && typeof srv.error === 'string' && srv.error)
    ) {
      return { label: 'error', cls: 'bad' };
    }
    return { label: 'disconnected', cls: 'bad' };
  }

  function renderConfigMcp() {
    const list = $('cfg-mcp-list');
    const empty = $('cfg-mcp-empty');
    const summaryEl = $('cfg-mcp-summary');
    if (!list || !empty) return;
    list.textContent = '';
    const owner = configIsOwner();

    if (summaryEl) {
      const sum = cfgState.mcpSummary;
      if (sum) {
        const parts = [];
        if (sum.discoveryState) parts.push('Discovery: ' + String(sum.discoveryState));
        else parts.push(sum.initialized ? 'Initialized' : 'Not initialized');
        if (typeof sum.clientCount === 'number') {
          parts.push(
            typeof sum.clientBudget === 'number'
              ? 'Live clients: ' +
                  String(sum.clientCount) +
                  ' / ' +
                  String(sum.clientBudget)
              : 'Live clients: ' + String(sum.clientCount),
          );
        }
        summaryEl.textContent = parts.join(' | ');
        summaryEl.hidden = parts.length === 0;
      } else {
        summaryEl.textContent = '';
        summaryEl.hidden = true;
      }
    }

    if (cfgState.mcpLoading && cfgState.mcpServers.length === 0) {
      const p = document.createElement('div');
      p.className = 'cfg-meta';
      p.textContent = 'Loading MCP servers...';
      list.appendChild(p);
      empty.hidden = true;
      return;
    }

    empty.hidden = cfgState.mcpServers.length > 0;
    for (const srv of cfgState.mcpServers) {
      const name = String((srv && srv.name) || '');
      const card = document.createElement('div');
      card.className = 'cfg-item';

      const head = document.createElement('div');
      head.className = 'cfg-head';
      const titleWrap = document.createElement('div');
      const title = document.createElement('div');
      title.className = 'cfg-title';
      title.textContent = name;
      titleWrap.appendChild(title);

      const metaParts = [];
      if (srv.description) metaParts.push(String(srv.description));
      if (srv.config && srv.config.command) {
        const args = Array.isArray(srv.config.args)
          ? ' ' + srv.config.args.join(' ')
          : '';
        metaParts.push(String(srv.config.command) + args);
      } else if (srv.config && (srv.config.httpUrl || srv.config.url)) {
        metaParts.push(String(srv.config.httpUrl || srv.config.url));
      }
      if (metaParts.length > 0) {
        const meta = document.createElement('div');
        meta.className = 'cfg-meta';
        meta.textContent = metaParts.join(' | ');
        titleWrap.appendChild(meta);
      }
      head.appendChild(titleWrap);
      card.appendChild(head);

      const badges = document.createElement('div');
      badges.className = 'cfg-badges';
      const statusInfo = mcpServerBadgeInfo(srv);
      const statusBadge = document.createElement('span');
      statusBadge.className = 'cfg-badge ' + statusInfo.cls;
      statusBadge.textContent = statusInfo.label;
      badges.appendChild(statusBadge);

      if (srv.transportState === 'standby') {
        const sb = document.createElement('span');
        sb.className = 'cfg-badge';
        sb.textContent = 'standby';
        badges.appendChild(sb);
      }
      if (srv.transport) {
        const tb = document.createElement('span');
        tb.className = 'cfg-badge';
        tb.textContent = String(srv.transport);
        badges.appendChild(tb);
      }
      if (srv.configOrigin) {
        const ob = document.createElement('span');
        ob.className = 'cfg-badge';
        ob.textContent = String(srv.configOrigin);
        badges.appendChild(ob);
      }
      const inspect = cfgState.mcpInspect[name];
      if (inspect && Array.isArray(inspect.tools)) {
        const toolBadge = document.createElement('span');
        toolBadge.className = 'cfg-badge';
        toolBadge.textContent = String(inspect.tools.length) + ' tools';
        badges.appendChild(toolBadge);
      }
      if (typeof srv.resourceCount === 'number') {
        const resBadge = document.createElement('span');
        resBadge.className = 'cfg-badge';
        resBadge.textContent = String(srv.resourceCount) + ' resources';
        badges.appendChild(resBadge);
      }
      if (srv.requiresAuth) {
        const authBadge = document.createElement('span');
        authBadge.className = 'cfg-badge warn';
        authBadge.textContent = 'auth required';
        badges.appendChild(authBadge);
      }
      if (srv.approvalState === 'pending') {
        const appBadge = document.createElement('span');
        appBadge.className = 'cfg-badge warn';
        appBadge.textContent = 'approval pending';
        badges.appendChild(appBadge);
      }
      card.appendChild(badges);

      if (srv.authenticationError || srv.disabledReason) {
        const detail = document.createElement('div');
        detail.className = 'cfg-meta';
        const lines = [];
        if (srv.disabledReason) {
          lines.push('Disabled reason: ' + String(srv.disabledReason));
        }
        if (srv.authenticationError) {
          lines.push('Auth error: ' + String(srv.authenticationError));
        }
        detail.textContent = lines.join(' | ');
        card.appendChild(detail);
      }

      const authInfo = cfgState.mcpAuthLinks[name];
      if (authInfo) {
        const authBox = document.createElement('div');
        authBox.className = 'cfg-meta';
        if (
          typeof authInfo.url === 'string' &&
          (authInfo.url.startsWith('https://') ||
            authInfo.url.startsWith('http://'))
        ) {
          const link = document.createElement('a');
          link.href = authInfo.url;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          link.textContent = 'Open authentication URL';
          authBox.appendChild(link);
        }
        if (Array.isArray(authInfo.messages) && authInfo.messages.length > 0) {
          const msg = document.createElement('div');
          msg.textContent = authInfo.messages.map(String).join(' ');
          authBox.appendChild(msg);
        }
        card.appendChild(authBox);
      }

      const actions = document.createElement('div');
      actions.className = 'cfg-actions';
      const busy = cfgState.mcpBusyName === name || cfgState.mcpGlobalBusy;
      const expanded = !!cfgState.mcpExpanded[name];

      const inspectBtn = document.createElement('button');
      inspectBtn.type = 'button';
      inspectBtn.textContent = expanded
        ? 'Hide tools / resources'
        : 'Tools / resources';
      inspectBtn.addEventListener('click', () => {
        cfgState.mcpExpanded[name] = !expanded;
        renderConfigMcp();
        if (cfgState.mcpExpanded[name] && !cfgState.mcpInspect[name]) {
          void loadConfigMcpInspect(name);
        }
      });
      actions.appendChild(inspectBtn);

      if (owner) {
        const restartBtn = document.createElement('button');
        restartBtn.type = 'button';
        restartBtn.textContent = busy ? 'Working...' : 'Restart';
        restartBtn.disabled = busy;
        restartBtn.addEventListener('click', () => {
          void restartConfigMcpServer(name);
        });
        actions.appendChild(restartBtn);

        const toggleBtn = document.createElement('button');
        toggleBtn.type = 'button';
        toggleBtn.textContent = srv.disabled ? 'Enable' : 'Disable';
        toggleBtn.disabled = busy;
        toggleBtn.addEventListener('click', () => {
          void runConfigMcpAction(name, srv.disabled ? 'enable' : 'disable');
        });
        actions.appendChild(toggleBtn);

        if (srv.approvalState === 'pending') {
          const approveBtn = document.createElement('button');
          approveBtn.type = 'button';
          approveBtn.textContent = 'Approve';
          approveBtn.disabled = busy;
          approveBtn.addEventListener('click', () => {
            void runConfigMcpAction(name, 'approve');
          });
          actions.appendChild(approveBtn);
        }

        if (
          srv.requiresAuth ||
          srv.authenticationState === 'pending' ||
          srv.authenticationState === 'failed'
        ) {
          const authBtn = document.createElement('button');
          authBtn.type = 'button';
          authBtn.textContent = 'Authenticate';
          authBtn.disabled = busy;
          authBtn.addEventListener('click', () => {
            void runConfigMcpAction(name, 'authenticate');
          });
          actions.appendChild(authBtn);
        }

        if (srv.hasOAuthTokens) {
          const clearAuthBtn = document.createElement('button');
          clearAuthBtn.type = 'button';
          clearAuthBtn.textContent = 'Clear auth';
          clearAuthBtn.disabled = busy;
          clearAuthBtn.addEventListener('click', () => {
            void runConfigMcpAction(name, 'clear-auth');
          });
          actions.appendChild(clearAuthBtn);
        }

        const removable =
          srv.removable !== false &&
          srv.configOrigin !== 'bundled' &&
          srv.configOrigin !== 'extension';
        if (removable) {
          if (cfgState.mcpConfirmRemoveName === name) {
            const confirmBtn = document.createElement('button');
            confirmBtn.type = 'button';
            confirmBtn.className = 'danger';
            confirmBtn.textContent = 'Confirm remove';
            confirmBtn.disabled = busy;
            confirmBtn.addEventListener('click', () => {
              void removeConfigMcpServer(name);
            });
            const cancelBtn = document.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.textContent = 'Cancel';
            cancelBtn.disabled = busy;
            cancelBtn.addEventListener('click', () => {
              cfgState.mcpConfirmRemoveName = null;
              renderConfigMcp();
            });
            actions.appendChild(confirmBtn);
            actions.appendChild(cancelBtn);
          } else {
            const rmBtn = document.createElement('button');
            rmBtn.type = 'button';
            rmBtn.textContent = 'Remove';
            rmBtn.disabled = busy;
            rmBtn.addEventListener('click', () => {
              cfgState.mcpConfirmRemoveName = name;
              renderConfigMcp();
            });
            actions.appendChild(rmBtn);
          }
        }
      }
      card.appendChild(actions);

      if (expanded) {
        const drawer = document.createElement('div');
        drawer.className = 'cfg-mcp-drawer';

        const drawerHead = document.createElement('div');
        drawerHead.className = 'cfg-mcp-drawer-head';
        const drawerLbl = document.createElement('span');
        drawerLbl.className = 'cfg-meta';
        drawerLbl.textContent = 'Tools & resources';
        const refBtn = document.createElement('button');
        refBtn.type = 'button';
        refBtn.textContent =
          inspect && inspect.loading ? 'Refreshing...' : 'Refresh';
        refBtn.disabled = !!(inspect && inspect.loading);
        refBtn.addEventListener('click', () => {
          void loadConfigMcpInspect(name);
        });
        drawerHead.appendChild(drawerLbl);
        drawerHead.appendChild(refBtn);
        drawer.appendChild(drawerHead);

        if (!inspect || inspect.loading) {
          const loading = document.createElement('div');
          loading.className = 'cfg-meta';
          loading.textContent = 'Loading tools and resources...';
          drawer.appendChild(loading);
        } else {
          const toolsHead = document.createElement('div');
          toolsHead.className = 'cfg-mcp-subhead';
          toolsHead.textContent =
            'Tools (' +
            String(Array.isArray(inspect.tools) ? inspect.tools.length : 0) +
            ')';
          drawer.appendChild(toolsHead);
          if (inspect.toolsError) {
            const errEl = document.createElement('div');
            errEl.className = 'cfg-meta';
            errEl.textContent = inspect.toolsError;
            drawer.appendChild(errEl);
          } else if (!inspect.tools || inspect.tools.length === 0) {
            const noneEl = document.createElement('div');
            noneEl.className = 'cfg-meta';
            noneEl.textContent = 'No tools reported.';
            drawer.appendChild(noneEl);
          } else {
            for (const t of inspect.tools) {
              const row = document.createElement('div');
              row.className = 'cfg-mcp-entry';
              const tn = document.createElement('div');
              tn.className = 'cfg-mcp-entry-name';
              tn.textContent = String(t.name || t.serverToolName || '');
              row.appendChild(tn);
              if (t.description) {
                const td = document.createElement('div');
                td.className = 'cfg-meta';
                td.textContent = String(t.description);
                row.appendChild(td);
              }
              if (t.isValid === false && t.invalidReason) {
                const inv = document.createElement('div');
                inv.className = 'cfg-meta';
                inv.textContent = 'Invalid: ' + String(t.invalidReason);
                row.appendChild(inv);
              }
              drawer.appendChild(row);
            }
          }

          const resHead = document.createElement('div');
          resHead.className = 'cfg-mcp-subhead';
          resHead.textContent =
            'Resources (' +
            String(
              Array.isArray(inspect.resources) ? inspect.resources.length : 0,
            ) +
            ')';
          drawer.appendChild(resHead);
          if (inspect.resourcesError) {
            const errEl = document.createElement('div');
            errEl.className = 'cfg-meta';
            errEl.textContent = inspect.resourcesError;
            drawer.appendChild(errEl);
          } else if (!inspect.resources || inspect.resources.length === 0) {
            const noneEl = document.createElement('div');
            noneEl.className = 'cfg-meta';
            noneEl.textContent = 'No resources advertised.';
            drawer.appendChild(noneEl);
          } else {
            for (const r of inspect.resources) {
              const row = document.createElement('div');
              row.className = 'cfg-mcp-entry';
              const rn = document.createElement('div');
              rn.className = 'cfg-mcp-entry-name';
              rn.textContent = String(r.title || r.name || r.uri || '');
              row.appendChild(rn);
              const metaLine = [r.uri, r.mimeType].filter(Boolean).join(' | ');
              if (metaLine) {
                const rm = document.createElement('div');
                rm.className = 'cfg-meta';
                rm.textContent = metaLine;
                row.appendChild(rm);
              }
              drawer.appendChild(row);
            }
          }
        }
        card.appendChild(drawer);
      }

      list.appendChild(card);
    }
  }

  async function loadConfigMcp() {
    if (!token()) return;
    cfgState.mcpLoading = true;
    renderConfigMcp();
    try {
      const cwd = activePanelWorkspaceCwd();
      const qs = cwd ? '?workspace=' + encodeURIComponent(cwd) : '';
      const res = await fetch('/rc/workspace/mcp' + qs, {
        headers: panelAuthHeaders(false),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setCfgNote(describeFailure(res, body, 'loading MCP servers'));
        return;
      }
      cfgState.mcpServers =
        body && Array.isArray(body.servers) ? body.servers : [];
      cfgState.mcpVersion =
        body && typeof body.version === 'string' ? body.version : null;
      cfgState.mcpSummary = body
        ? {
            initialized: !!body.initialized,
            discoveryState: body.discoveryState,
            clientCount: body.clientCount,
            clientBudget: body.clientBudget,
            budgetMode: body.budgetMode,
          }
        : null;
    } catch (e) {
      setCfgNote(failureOf(e, 'loading MCP servers'));
    } finally {
      cfgState.mcpLoading = false;
      renderConfigMcp();
    }
  }

  async function loadConfigMcpInspect(serverName) {
    if (!token() || !serverName) return;
    cfgState.mcpInspect[serverName] = {
      loading: true,
      tools: [],
      toolsError: '',
      resources: [],
      resourcesError: '',
    };
    renderConfigMcp();
    const cwd = activePanelWorkspaceCwd();
    const qs = cwd ? '?workspace=' + encodeURIComponent(cwd) : '';
    const enc = encodeURIComponent(serverName);
    const next = {
      loading: false,
      tools: [],
      toolsError: '',
      resources: [],
      resourcesError: '',
    };
    await Promise.all([
      fetch('/rc/workspace/mcp/' + enc + '/tools' + qs, {
        headers: panelAuthHeaders(false),
      })
        .then(async (res) => {
          const body = await res.json().catch(() => null);
          if (!res.ok) {
            next.toolsError = describeFailure(res, body, 'loading MCP tools');
          } else {
            next.tools = body && Array.isArray(body.tools) ? body.tools : [];
          }
        })
        .catch((e) => {
          next.toolsError = failureOf(e, 'loading MCP tools');
        }),
      fetch('/rc/workspace/mcp/' + enc + '/resources' + qs, {
        headers: panelAuthHeaders(false),
      })
        .then(async (res) => {
          const body = await res.json().catch(() => null);
          if (!res.ok) {
            next.resourcesError = describeFailure(
              res,
              body,
              'loading MCP resources',
            );
          } else {
            next.resources =
              body && Array.isArray(body.resources) ? body.resources : [];
          }
        })
        .catch((e) => {
          next.resourcesError = failureOf(e, 'loading MCP resources');
        }),
    ]);
    cfgState.mcpInspect[serverName] = next;
    renderConfigMcp();
  }

  async function initializeConfigMcp() {
    if (!token() || !configIsOwner()) return;
    cfgState.mcpGlobalBusy = true;
    syncConfigOwnerControls();
    setCfgNote('');
    try {
      const cwd = activePanelWorkspaceCwd();
      const res = await fetch('/rc/workspace/mcp/initialize', {
        method: 'POST',
        headers: panelAuthHeaders(true),
        body: JSON.stringify(cwd ? { workspace: cwd } : {}),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setCfgNote(describeFailure(res, body, 'initializing MCP'));
      } else {
        setCfgNote(
          body && body.accepted
            ? 'MCP initialization started.'
            : 'MCP is already initialized.',
        );
        await loadConfigMcp();
      }
    } catch (e) {
      setCfgNote(failureOf(e, 'initializing MCP'));
    } finally {
      cfgState.mcpGlobalBusy = false;
      syncConfigOwnerControls();
    }
  }

  async function reloadConfigMcp(forceReconnectAll) {
    if (!token() || !configIsOwner()) return;
    cfgState.mcpGlobalBusy = true;
    syncConfigOwnerControls();
    setCfgNote('');
    try {
      const cwd = activePanelWorkspaceCwd();
      const payload = {};
      if (forceReconnectAll) payload.forceReconnectAll = true;
      if (cwd) payload.workspace = cwd;
      const res = await fetch('/rc/workspace/mcp/reload', {
        method: 'POST',
        headers: panelAuthHeaders(true),
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setCfgNote(describeFailure(res, body, 'reloading MCP servers'));
      } else {
        setCfgNote(
          forceReconnectAll
            ? 'Force reconnect all MCP servers requested.'
            : 'MCP reload requested.',
        );
        await loadConfigMcp();
      }
    } catch (e) {
      setCfgNote(failureOf(e, 'reloading MCP servers'));
    } finally {
      cfgState.mcpGlobalBusy = false;
      syncConfigOwnerControls();
    }
  }

  async function restartConfigMcpServer(serverName) {
    if (!token() || !configIsOwner() || !serverName) return;
    cfgState.mcpBusyName = serverName;
    renderConfigMcp();
    setCfgNote('');
    try {
      const cwd = activePanelWorkspaceCwd();
      const res = await fetch(
        '/rc/workspace/mcp/' + encodeURIComponent(serverName) + '/restart',
        {
          method: 'POST',
          headers: panelAuthHeaders(true),
          body: JSON.stringify(cwd ? { workspace: cwd } : {}),
        },
      );
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setCfgNote(describeFailure(res, body, 'restarting ' + serverName));
      } else if (body && body.skipped) {
        setCfgNote(
          'Restart skipped for "' +
            serverName +
            '" (' +
            String(body.reason || 'skipped') +
            ').',
        );
      } else {
        setCfgNote('Restarted MCP server "' + serverName + '".');
        await loadConfigMcp();
      }
    } catch (e) {
      setCfgNote(failureOf(e, 'restarting ' + serverName));
    } finally {
      cfgState.mcpBusyName = null;
      renderConfigMcp();
    }
  }

  async function runConfigMcpAction(serverName, action) {
    if (!token() || !configIsOwner() || !serverName) return;
    cfgState.mcpBusyName = serverName;
    renderConfigMcp();
    setCfgNote('');
    try {
      const cwd = activePanelWorkspaceCwd();
      const payload = { action };
      if (cwd) payload.workspace = cwd;
      const res = await fetch(
        '/rc/workspace/mcp/' + encodeURIComponent(serverName) + '/action',
        {
          method: 'POST',
          headers: panelAuthHeaders(true),
          body: JSON.stringify(payload),
        },
      );
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        if (
          res.status === 409 &&
          body &&
          body.code === 'mcp_excluded_by_pattern' &&
          Array.isArray(body.patterns)
        ) {
          setCfgNote(
            'Cannot ' +
              action +
              ' "' +
              serverName +
              '": excluded by pattern (' +
              body.patterns.join(', ') +
              ').',
          );
        } else {
          setCfgNote(
            describeFailure(res, body, action + ' on ' + serverName),
          );
        }
      } else {
        if (body && (body.authUrl || (body.messages && body.messages.length))) {
          cfgState.mcpAuthLinks[serverName] = {
            url: body.authUrl || null,
            messages: Array.isArray(body.messages) ? body.messages : [],
          };
        } else if (action === 'clear-auth') {
          delete cfgState.mcpAuthLinks[serverName];
        }
        setCfgNote(
          'Action "' + action + '" applied to "' + serverName + '".',
        );
        await loadConfigMcp();
      }
    } catch (e) {
      setCfgNote(failureOf(e, action + ' on ' + serverName));
    } finally {
      cfgState.mcpBusyName = null;
      renderConfigMcp();
    }
  }

  async function removeConfigMcpServer(serverName) {
    if (!token() || !configIsOwner() || !serverName) return;
    cfgState.mcpBusyName = serverName;
    cfgState.mcpConfirmRemoveName = null;
    renderConfigMcp();
    setCfgNote('');
    try {
      const cwd = activePanelWorkspaceCwd();
      const payload = { operation: 'remove', name: serverName };
      if (cfgState.mcpVersion) payload.baseVersion = cfgState.mcpVersion;
      if (cwd) payload.workspace = cwd;
      const res = await fetch('/rc/workspace/mcp/servers', {
        method: 'POST',
        headers: panelAuthHeaders(true),
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        if (res.status === 409 && body && body.code === 'stale_base') {
          setCfgNote(
            'MCP server list changed elsewhere; refreshed. Please try removing "' +
              serverName +
              '" again.',
          );
          await loadConfigMcp();
        } else {
          setCfgNote(describeFailure(res, body, 'removing ' + serverName));
        }
      } else {
        setCfgNote('Removed MCP server "' + serverName + '".');
        await loadConfigMcp();
      }
    } catch (e) {
      setCfgNote(failureOf(e, 'removing ' + serverName));
    } finally {
      cfgState.mcpBusyName = null;
      renderConfigMcp();
    }
  }

  async function addConfigMcpServerFromForm() {
    if (!token() || !configIsOwner()) return;
    const name = ($('cfg-mcp-name').value || '').trim();
    const transport = $('cfg-mcp-transport').value || 'stdio';
    if (!name) {
      setCfgNote('MCP server name is required.');
      return;
    }
    const config = {};
    if (transport === 'stdio') {
      const command = ($('cfg-mcp-command').value || '').trim();
      if (!command) {
        setCfgNote('Command is required for stdio MCP servers.');
        return;
      }
      config.command = command;
      const rawArgs = ($('cfg-mcp-args').value || '').trim();
      if (rawArgs) {
        if (rawArgs.startsWith('[')) {
          try {
            const parsed = JSON.parse(rawArgs);
            if (!Array.isArray(parsed) || parsed.some((a) => typeof a !== 'string')) {
              setCfgNote('Args JSON must be an array of strings.');
              return;
            }
            config.args = parsed;
          } catch {
            setCfgNote('Invalid JSON in Args field.');
            return;
          }
        } else {
          config.args = rawArgs.split(/\s+/).filter(Boolean);
        }
      }
      const rawEnv = ($('cfg-mcp-env').value || '').trim();
      if (rawEnv) {
        try {
          const parsed = JSON.parse(rawEnv);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            setCfgNote('Env JSON must be a JSON object.');
            return;
          }
          config.env = parsed;
        } catch {
          setCfgNote('Invalid JSON in Env field.');
          return;
        }
      }
    } else {
      const url = ($('cfg-mcp-url').value || '').trim();
      if (!url) {
        setCfgNote('URL is required for HTTP / SSE MCP servers.');
        return;
      }
      if (transport === 'http') config.httpUrl = url;
      else config.url = url;
      const rawHeaders = ($('cfg-mcp-headers').value || '').trim();
      if (rawHeaders) {
        try {
          const parsed = JSON.parse(rawHeaders);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            setCfgNote('Headers JSON must be a JSON object.');
            return;
          }
          config.headers = parsed;
        } catch {
          setCfgNote('Invalid JSON in Headers field.');
          return;
        }
      }
    }

    const btn = $('cfg-mcp-add-btn');
    if (btn) btn.disabled = true;
    setCfgNote('');
    try {
      const cwd = activePanelWorkspaceCwd();
      const payload = { operation: 'set', name, config };
      if (cfgState.mcpVersion) payload.baseVersion = cfgState.mcpVersion;
      if (cwd) payload.workspace = cwd;
      const res = await fetch('/rc/workspace/mcp/servers', {
        method: 'POST',
        headers: panelAuthHeaders(true),
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        if (res.status === 409 && body && body.code === 'stale_base') {
          setCfgNote(
            'MCP server list changed elsewhere; refreshed. Review and submit again.',
          );
          await loadConfigMcp();
        } else {
          setCfgNote(describeFailure(res, body, 'saving MCP server'));
        }
      } else {
        setCfgNote('Saved MCP server "' + name + '".');
        const form = $('cfg-mcp-add-form');
        if (form) form.reset();
        const stdioWrap = $('cfg-mcp-stdio-wrap');
        const urlWrap = $('cfg-mcp-url-wrap');
        if (stdioWrap) stdioWrap.hidden = false;
        if (urlWrap) urlWrap.hidden = true;
        await loadConfigMcp();
      }
    } catch (e) {
      setCfgNote(failureOf(e, 'saving MCP server'));
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  const mcpRefreshBtn = $('cfg-mcp-refresh');
  if (mcpRefreshBtn) {
    mcpRefreshBtn.addEventListener('click', () => {
      void loadConfigMcp();
    });
  }
  const mcpInitBtnEl = $('cfg-mcp-init');
  if (mcpInitBtnEl) {
    mcpInitBtnEl.addEventListener('click', () => {
      void initializeConfigMcp();
    });
  }
  const mcpReloadBtnEl = $('cfg-mcp-reload');
  if (mcpReloadBtnEl) {
    mcpReloadBtnEl.addEventListener('click', () => {
      void reloadConfigMcp(false);
    });
  }
  const mcpForceBtnEl = $('cfg-mcp-force-reconnect');
  if (mcpForceBtnEl) {
    mcpForceBtnEl.addEventListener('click', () => {
      void reloadConfigMcp(true);
    });
  }
  const mcpTransportEl = $('cfg-mcp-transport');
  if (mcpTransportEl) {
    mcpTransportEl.addEventListener('change', () => {
      const isStdio = mcpTransportEl.value === 'stdio';
      const stdioWrap = $('cfg-mcp-stdio-wrap');
      const urlWrap = $('cfg-mcp-url-wrap');
      if (stdioWrap) stdioWrap.hidden = !isStdio;
      if (urlWrap) urlWrap.hidden = isStdio;
    });
  }
  const mcpAddFormEl = $('cfg-mcp-add-form');
  if (mcpAddFormEl) {
    mcpAddFormEl.addEventListener('submit', (e) => {
      e.preventDefault();
      void addConfigMcpServerFromForm();
    });
  }

  return {
    configIsOwner,
    configPanelOn,
    cfgState,
    setCfgNote,
    syncConfigOwnerControls,
    renderConfigModels,
    renderConfigPreferences,
    renderExtensionOpBanner,
    renderConfigExtensions,
    renderConfigSkills,
    renderConfigMcp,
    loadConfigMcp,
    loadConfigMcpInspect,
    initializeConfigMcp,
    reloadConfigMcp,
    restartConfigMcpServer,
    runConfigMcpAction,
    removeConfigMcpServer,
    addConfigMcpServerFromForm,
    installConfigSkillFromForm,
    stopExtensionOpPoll,
    openConfigPanel,
  };
  });
})();
