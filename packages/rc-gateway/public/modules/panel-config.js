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
      rc.workspaceSkillsManage === true;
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
  }

  function setConfigTab(tab) {
    const valid = ['models', 'prefs', 'extensions', 'skills'];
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
    }
  }

  function openConfigPanel() {
    syncConfigOwnerControls();
    const initialTab = configIsOwner() ? cfgState.tab : 'extensions';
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
    installConfigSkillFromForm,
    stopExtensionOpPoll,
    openConfigPanel,
  };
  });
})();
