/* Workspace settings & permissions editor panel (#330). */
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

  register('settings-perms', function (ctx) {
    const {
      $,
      activePanelWorkspaceCwd,
      panelAuthHeaders,
      describeFailure,
      failureOf,
      token,
    } = ctx;

    function settingsIsOwner() {
      const rc = ctx.caps && ctx.caps.remoteControl;
      return !!(rc && rc.ownerScope === true);
    }

    function settingsPanelOn() {
      const rc = ctx.caps && ctx.caps.remoteControl;
      if (!rc) return false;
      const hasSurface =
        rc.workspaceSettingsWrite === true ||
        !!(rc.workspaceControl && rc.workspaceControl.permissions === true);
      if (!hasSurface) return false;
      return rc.ownerScope === true || rc.writeScope === true;
    }

    const spState = {
      tab: 'settings',
      workspace: '',
      note: '',
      noteIsError: false,
      restartRequired: false,
      settingsLoading: false,
      settings: [],
      search: '',
      settingBusyKey: null,
      // Map of setting key -> selected edit scope ('user' | 'workspace')
      scopeByKey: Object.create(null),
      permsLoading: false,
      permScope: 'workspace',
      permData: null,
      permVersion: null,
      permDrafts: { allow: [], ask: [], deny: [] },
      permDirty: { allow: false, ask: false, deny: false },
      permBusyType: null,
      permConflict: null,
    };

    function setSpNote(text, isError) {
      spState.note = text || '';
      spState.noteIsError = !!isError;
      const el = $('sp-note');
      if (!el) return;
      el.textContent = spState.note;
      el.hidden = !spState.note;
      el.classList.toggle('sp-note-err', spState.noteIsError);
    }

    function setRestartBanner(visible, key) {
      spState.restartRequired = !!visible;
      const el = $('sp-restart-banner');
      if (!el) return;
      el.hidden = !spState.restartRequired;
      if (spState.restartRequired) {
        el.textContent = key
          ? 'Setting "' + key + '" saved. Restart the daemon for changes to take effect.'
          : 'One or more saved settings require a daemon restart to take effect.';
      }
    }

    function syncSpWorkspaceOptions() {
      const sel = $('sp-workspace');
      if (!sel) return;
      const seen = [];
      const add = (cwd) => {
        if (typeof cwd === 'string') {
          const c = cwd.trim().replace(/\/+$/, '');
          if (c && !seen.includes(c)) seen.push(c);
        }
      };
      add(activePanelWorkspaceCwd());
      if (Array.isArray(ctx.wsKnownWorkspaces)) {
        for (const w of ctx.wsKnownWorkspaces) add(w);
      }
      if (ctx.caps && ctx.caps.workspaceCwd) add(ctx.caps.workspaceCwd);
      if (
        ctx.caps &&
        ctx.caps.remoteControl &&
        ctx.caps.remoteControl.daemon &&
        Array.isArray(ctx.caps.remoteControl.daemon.workspaces)
      ) {
        for (const w of ctx.caps.remoteControl.daemon.workspaces) {
          if (w && w.cwd) add(w.cwd);
        }
      }
      const current = spState.workspace || seen[0] || '';
      sel.textContent = '';
      if (seen.length === 0) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = 'Default workspace';
        sel.appendChild(opt);
        spState.workspace = '';
        return;
      }
      for (const cwd of seen) {
        const opt = document.createElement('option');
        opt.value = cwd;
        opt.textContent = cwd;
        if (cwd === current) opt.selected = true;
        sel.appendChild(opt);
      }
      spState.workspace = sel.value;
    }

    function targetWorkspace() {
      const sel = $('sp-workspace');
      const v = sel ? sel.value : spState.workspace;
      return v && v.trim() ? v.trim() : '';
    }

    function wsQuery(base) {
      const cwd = targetWorkspace();
      if (!cwd) return base;
      const sep = base.includes('?') ? '&' : '?';
      return base + sep + 'workspace=' + encodeURIComponent(cwd);
    }

    function syncOwnerNotice() {
      const owner = settingsIsOwner();
      const el = $('sp-readonly-note');
      if (el) el.hidden = owner;
    }

    function allowedScopesForSetting(item) {
      if (Array.isArray(item.writableScopes)) {
        return item.writableScopes.filter(
          (s) => s === 'user' || s === 'workspace',
        );
      }
      if (item.scopePolicy === 'user-only') return ['user'];
      return ['workspace', 'user'];
    }

    function activeScopeForSetting(item, allowed) {
      const saved = spState.scopeByKey[item.key];
      if (saved && allowed.includes(saved)) return saved;
      const vals = item.values || {};
      if (vals.workspace !== undefined && allowed.includes('workspace')) {
        return 'workspace';
      }
      if (vals.user !== undefined && allowed.includes('user')) {
        return 'user';
      }
      return allowed[0] || 'user';
    }

    function effectiveScopeLabel(item) {
      const vals = item.values || {};
      if (vals.workspace !== undefined) return 'workspace';
      if (vals.user !== undefined) return 'user';
      return 'default';
    }

    function formatValuePreview(val) {
      if (val === undefined) return '(unset)';
      if (val === null) return 'null';
      if (typeof val === 'string') return val.length > 0 ? val : '""';
      if (typeof val === 'boolean' || typeof val === 'number') {
        return String(val);
      }
      try {
        return JSON.stringify(val);
      } catch {
        return String(val);
      }
    }

    function initialValueForEditor(item, scope) {
      const vals = item.values || {};
      if (scope === 'workspace' && vals.workspace !== undefined) {
        return vals.workspace;
      }
      if (scope === 'user' && vals.user !== undefined) {
        return vals.user;
      }
      if (vals.effective !== undefined) return vals.effective;
      if (item.default !== undefined) return item.default;
      if (item.type === 'boolean' && typeof item.unsetToggleValue === 'boolean') {
        return item.unsetToggleValue;
      }
      return undefined;
    }

    function renderSettingsList() {
      const list = $('sp-settings-list');
      const empty = $('sp-settings-empty');
      if (!list || !empty) return;
      list.textContent = '';

      if (spState.settingsLoading && spState.settings.length === 0) {
        const loading = document.createElement('div');
        loading.className = 'sp-meta';
        loading.textContent = 'Loading workspace settings...';
        list.appendChild(loading);
        empty.hidden = true;
        return;
      }

      const q = spState.search.trim().toLowerCase();
      const filtered = spState.settings.filter((item) => {
        if (!q) return true;
        const hay = [
          item.key || '',
          item.label || '',
          item.category || '',
          item.description || '',
        ]
          .join(' ')
          .toLowerCase();
        return hay.includes(q);
      });

      empty.hidden = filtered.length > 0;
      const owner = settingsIsOwner();

      for (const item of filtered) {
        const card = document.createElement('div');
        card.className = 'sp-item';
        card.dataset.settingKey = item.key;

        const head = document.createElement('div');
        head.className = 'sp-item-head';

        const titleWrap = document.createElement('div');
        const title = document.createElement('div');
        title.className = 'sp-item-title';
        title.textContent = item.label || item.key;
        titleWrap.appendChild(title);

        const keyLine = document.createElement('div');
        keyLine.className = 'sp-key';
        keyLine.textContent = item.key;
        titleWrap.appendChild(keyLine);

        head.appendChild(titleWrap);

        const badges = document.createElement('div');
        badges.className = 'sp-badges';

        const effScope = effectiveScopeLabel(item);
        const scopeBadge = document.createElement('span');
        scopeBadge.className = 'sp-badge sp-badge-scope';
        scopeBadge.textContent = effScope;
        badges.appendChild(scopeBadge);

        const allowed = allowedScopesForSetting(item);
        const isLocked = allowed.length === 0;

        if (item.scopePolicy === 'user-only') {
          const pol = document.createElement('span');
          pol.className = 'sp-badge sp-badge-policy';
          pol.textContent = 'user-only';
          badges.appendChild(pol);
        } else if (item.scopePolicy === 'tighten-only') {
          const pol = document.createElement('span');
          pol.className = 'sp-badge sp-badge-policy';
          pol.textContent = 'tighten-only';
          badges.appendChild(pol);
        }

        if (isLocked || !owner) {
          const lock = document.createElement('span');
          lock.className = 'sp-badge sp-badge-locked';
          lock.textContent = isLocked ? 'Read-only' : 'Owner only';
          badges.appendChild(lock);
        }

        if (item.requiresRestart) {
          const rst = document.createElement('span');
          rst.className = 'sp-badge sp-badge-restart';
          rst.textContent = 'Restart needed';
          badges.appendChild(rst);
        }

        head.appendChild(badges);
        card.appendChild(head);

        if (item.description) {
          const desc = document.createElement('div');
          desc.className = 'sp-meta';
          desc.textContent = item.description;
          card.appendChild(desc);
        }

        const currentLine = document.createElement('div');
        currentLine.className = 'sp-current';
        const curLbl = document.createElement('span');
        curLbl.className = 'sp-meta';
        curLbl.textContent = 'Current: ';
        const curVal = document.createElement('code');
        curVal.textContent = formatValuePreview(
          item.values ? item.values.effective : undefined,
        );
        currentLine.appendChild(curLbl);
        currentLine.appendChild(curVal);
        card.appendChild(currentLine);

        if (owner && !isLocked) {
          const selectedScope = activeScopeForSetting(item, allowed);
          spState.scopeByKey[item.key] = selectedScope;
          const busy = spState.settingBusyKey === item.key;

          const editor = document.createElement('div');
          editor.className = 'sp-editor';

          const scopeSel = document.createElement('select');
          scopeSel.className = 'sp-scope-select';
          scopeSel.setAttribute('aria-label', 'Scope for ' + item.key);
          scopeSel.disabled = busy || allowed.length <= 1;
          for (const sc of allowed) {
            const opt = document.createElement('option');
            opt.value = sc;
            opt.textContent = sc;
            if (sc === selectedScope) opt.selected = true;
            scopeSel.appendChild(opt);
          }
          scopeSel.addEventListener('change', () => {
            spState.scopeByKey[item.key] = scopeSel.value;
            renderSettingsList();
          });
          editor.appendChild(scopeSel);

          const initVal = initialValueForEditor(item, selectedScope);
          let readValue;

          if (Array.isArray(item.options) && item.options.length > 0) {
            const valSel = document.createElement('select');
            valSel.className = 'sp-val-input';
            valSel.setAttribute('aria-label', 'Value for ' + item.key);
            valSel.disabled = busy;
            for (let i = 0; i < item.options.length; i++) {
              const o = item.options[i];
              const opt = document.createElement('option');
              opt.value = String(i);
              opt.textContent = o.label || String(o.value);
              if (o.value === initVal) opt.selected = true;
              valSel.appendChild(opt);
            }
            editor.appendChild(valSel);
            readValue = () => {
              const idx = Number(valSel.value);
              const opt = item.options[idx];
              return { ok: true, value: opt ? opt.value : undefined };
            };
          } else if (item.type === 'boolean') {
            const toggleWrap = document.createElement('label');
            toggleWrap.className = 'sp-bool-toggle';
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = initVal === true;
            cb.disabled = busy;
            cb.setAttribute('aria-label', 'Value for ' + item.key);
            const txt = document.createElement('span');
            txt.textContent = cb.checked ? 'Enabled' : 'Disabled';
            cb.addEventListener('change', () => {
              txt.textContent = cb.checked ? 'Enabled' : 'Disabled';
            });
            toggleWrap.appendChild(cb);
            toggleWrap.appendChild(txt);
            editor.appendChild(toggleWrap);
            readValue = () => ({ ok: true, value: cb.checked });
          } else if (item.type === 'number' || item.type === 'integer') {
            const numInput = document.createElement('input');
            numInput.type = 'number';
            numInput.className = 'sp-val-input';
            numInput.setAttribute('aria-label', 'Value for ' + item.key);
            if (typeof item.minimum === 'number') {
              numInput.min = String(item.minimum);
            }
            if (typeof item.maximum === 'number') {
              numInput.max = String(item.maximum);
            }
            if (item.type === 'integer') numInput.step = '1';
            numInput.value =
              typeof initVal === 'number' && Number.isFinite(initVal)
                ? String(initVal)
                : '';
            numInput.disabled = busy;
            editor.appendChild(numInput);
            readValue = () => {
              const raw = numInput.value.trim();
              if (!raw) return { ok: false, error: 'Enter a valid number.' };
              const n = Number(raw);
              if (!Number.isFinite(n)) {
                return { ok: false, error: 'Enter a valid number.' };
              }
              return { ok: true, value: n };
            };
          } else if (item.type === 'object' || item.type === 'array') {
            const ta = document.createElement('textarea');
            ta.className = 'sp-val-json';
            ta.rows = 3;
            ta.setAttribute('aria-label', 'JSON value for ' + item.key);
            ta.value =
              initVal !== undefined ? JSON.stringify(initVal, null, 2) : '';
            ta.disabled = busy;
            editor.appendChild(ta);
            readValue = () => {
              try {
                return { ok: true, value: JSON.parse(ta.value) };
              } catch {
                return { ok: false, error: 'Invalid JSON value.' };
              }
            };
          } else {
            const txtInput = document.createElement('input');
            txtInput.type = 'text';
            txtInput.className = 'sp-val-input';
            txtInput.setAttribute('aria-label', 'Value for ' + item.key);
            txtInput.value =
              initVal !== undefined && initVal !== null ? String(initVal) : '';
            txtInput.disabled = busy;
            editor.appendChild(txtInput);
            readValue = () => ({ ok: true, value: txtInput.value });
          }

          const actions = document.createElement('div');
          actions.className = 'sp-actions';

          const saveBtn = document.createElement('button');
          saveBtn.type = 'button';
          saveBtn.className = 'sp-btn-save';
          saveBtn.textContent = busy ? 'Saving...' : 'Save';
          saveBtn.disabled = busy;
          saveBtn.addEventListener('click', () => {
            const parsed = readValue();
            if (!parsed.ok) {
              setSpNote(parsed.error, true);
              return;
            }
            void saveSetting(item.key, scopeSel.value, parsed.value);
          });
          actions.appendChild(saveBtn);

          const hasOverride =
            item.values && item.values[selectedScope] !== undefined;
          const resetBtn = document.createElement('button');
          resetBtn.type = 'button';
          resetBtn.className = 'sp-btn-reset';
          resetBtn.textContent = 'Reset';
          resetBtn.disabled = busy || !hasOverride;
          resetBtn.addEventListener('click', () => {
            void unsetSetting(item.key, scopeSel.value);
          });
          actions.appendChild(resetBtn);

          editor.appendChild(actions);
          card.appendChild(editor);
        }

        list.appendChild(card);
      }
    }

    async function loadSettings() {
      if (!token()) return;
      spState.settingsLoading = true;
      renderSettingsList();
      try {
        const res = await fetch(wsQuery('/rc/workspace/settings'), {
          headers: panelAuthHeaders(false),
        });
        const body = await res.json().catch(() => null);
        if (!res.ok) {
          setSpNote(describeFailure(res, body, 'loading settings'), true);
          return;
        }
        spState.settings = Array.isArray(body && body.settings)
          ? body.settings
          : [];
        const valEl = $('more-settings-val');
        if (valEl) {
          valEl.textContent =
            spState.settings.length > 0 ? String(spState.settings.length) : '';
        }
      } catch (e) {
        setSpNote(failureOf(e, 'loading settings'), true);
      } finally {
        spState.settingsLoading = false;
        renderSettingsList();
      }
    }

    async function saveSetting(key, scope, value) {
      if (!token() || !settingsIsOwner()) return;
      spState.settingBusyKey = key;
      setSpNote('');
      renderSettingsList();
      try {
        const cwd = targetWorkspace();
        const payload = { scope, key, value };
        if (cwd) payload.workspace = cwd;
        const res = await fetch('/rc/workspace/settings', {
          method: 'POST',
          headers: panelAuthHeaders(true),
          body: JSON.stringify(payload),
        });
        const body = await res.json().catch(() => null);
        if (!res.ok) {
          const code = body && body.code ? ' [' + body.code + ']' : '';
          setSpNote(
            describeFailure(res, body, 'saving ' + key) + code,
            true,
          );
          return;
        }
        if (body && body.requiresRestart) {
          setRestartBanner(true, key);
        }
        setSpNote('Saved ' + key + ' (' + scope + ').', false);
        await loadSettings();
      } catch (e) {
        setSpNote(failureOf(e, 'saving ' + key), true);
      } finally {
        spState.settingBusyKey = null;
        renderSettingsList();
      }
    }

    async function unsetSetting(key, scope) {
      if (!token() || !settingsIsOwner()) return;
      spState.settingBusyKey = key;
      setSpNote('');
      renderSettingsList();
      try {
        const cwd = targetWorkspace();
        const payload = { scope, key };
        if (cwd) payload.workspace = cwd;
        const res = await fetch('/rc/workspace/settings', {
          method: 'DELETE',
          headers: panelAuthHeaders(true),
          body: JSON.stringify(payload),
        });
        const body = await res.json().catch(() => null);
        if (!res.ok) {
          const code = body && body.code ? ' [' + body.code + ']' : '';
          setSpNote(
            describeFailure(res, body, 'resetting ' + key) + code,
            true,
          );
          return;
        }
        if (body && body.requiresRestart) {
          setRestartBanner(true, key);
        }
        setSpNote('Reset ' + key + ' (' + scope + ').', false);
        await loadSettings();
      } catch (e) {
        setSpNote(failureOf(e, 'resetting ' + key), true);
      } finally {
        spState.settingBusyKey = null;
        renderSettingsList();
      }
    }

    function syncPermissionDraftsFromData() {
      const data = spState.permData;
      const scopeBlock =
        data && data[spState.permScope] && data[spState.permScope].rules
          ? data[spState.permScope].rules
          : {};
      for (const rt of ['allow', 'ask', 'deny']) {
        const list = Array.isArray(scopeBlock[rt]) ? scopeBlock[rt] : [];
        spState.permDrafts[rt] = list.slice();
        spState.permDirty[rt] = false;
      }
    }

    function renderPermissionsPanel() {
      const container = $('sp-perm-sections');
      const conflictEl = $('sp-perm-conflict');
      const trustEl = $('sp-perm-trust');
      if (!container) return;
      container.textContent = '';

      if (trustEl) {
        if (spState.permData && typeof spState.permData.isTrusted === 'boolean') {
          trustEl.textContent = spState.permData.isTrusted
            ? 'Trusted workspace'
            : 'Untrusted workspace';
          trustEl.hidden = false;
        } else {
          trustEl.hidden = true;
        }
      }

      if (conflictEl) {
        conflictEl.textContent = '';
        if (spState.permConflict) {
          conflictEl.hidden = false;
          const msg = document.createElement('span');
          msg.textContent = spState.permConflict.message;
          conflictEl.appendChild(msg);
          if (spState.permConflict.canReload) {
            const reloadBtn = document.createElement('button');
            reloadBtn.type = 'button';
            reloadBtn.textContent = 'Reload permissions';
            reloadBtn.addEventListener('click', () => {
              spState.permConflict = null;
              void loadPermissions();
            });
            conflictEl.appendChild(reloadBtn);
          }
        } else {
          conflictEl.hidden = true;
        }
      }

      if (spState.permsLoading && !spState.permData) {
        const p = document.createElement('div');
        p.className = 'sp-meta';
        p.textContent = 'Loading permission rules...';
        container.appendChild(p);
        return;
      }

      const owner = settingsIsOwner();
      const labels = {
        allow: 'Allow rules',
        ask: 'Ask rules',
        deny: 'Deny rules',
      };

      for (const ruleType of ['allow', 'ask', 'deny']) {
        const section = document.createElement('section');
        section.className = 'sp-perm-card';
        section.dataset.ruleType = ruleType;

        const head = document.createElement('div');
        head.className = 'sp-item-head';

        const h = document.createElement('div');
        h.className = 'sp-item-title';
        h.textContent = labels[ruleType];
        head.appendChild(h);

        const rules = spState.permDrafts[ruleType] || [];
        const countBadge = document.createElement('span');
        countBadge.className = 'sp-badge sp-badge-scope';
        countBadge.textContent = String(rules.length);
        head.appendChild(countBadge);
        section.appendChild(head);

        const listEl = document.createElement('div');
        listEl.className = 'sp-rule-list';
        if (rules.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'sp-meta';
          empty.textContent = 'No ' + ruleType + ' rules in ' + spState.permScope + ' scope.';
          listEl.appendChild(empty);
        } else {
          for (let idx = 0; idx < rules.length; idx++) {
            const rule = rules[idx];
            const row = document.createElement('div');
            row.className = 'sp-rule-row';

            const code = document.createElement('code');
            code.className = 'sp-rule-text';
            code.textContent = rule;
            row.appendChild(code);

            if (owner) {
              const rmBtn = document.createElement('button');
              rmBtn.type = 'button';
              rmBtn.className = 'sp-rule-rm';
              rmBtn.textContent = 'Remove';
              rmBtn.disabled = spState.permBusyType === ruleType;
              rmBtn.setAttribute('aria-label', 'Remove rule ' + rule);
              rmBtn.addEventListener('click', () => {
                spState.permDrafts[ruleType].splice(idx, 1);
                spState.permDirty[ruleType] = true;
                renderPermissionsPanel();
              });
              row.appendChild(rmBtn);
            }
            listEl.appendChild(row);
          }
        }
        section.appendChild(listEl);

        if (owner) {
          const addRow = document.createElement('div');
          addRow.className = 'sp-perm-add';

          const inp = document.createElement('input');
          inp.type = 'text';
          inp.className = 'sp-val-input';
          inp.placeholder = 'Add ' + ruleType + ' rule (e.g. ShellTool(git status))';
          inp.setAttribute('aria-label', 'New ' + ruleType + ' rule');
          inp.disabled = spState.permBusyType === ruleType;

          const addBtn = document.createElement('button');
          addBtn.type = 'button';
          addBtn.textContent = 'Add';
          addBtn.disabled = spState.permBusyType === ruleType;
          const doAdd = () => {
            const val = inp.value.trim();
            if (!val) return;
            spState.permDrafts[ruleType].push(val);
            spState.permDirty[ruleType] = true;
            inp.value = '';
            renderPermissionsPanel();
          };
          addBtn.addEventListener('click', doAdd);
          inp.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              doAdd();
            }
          });

          const saveBtn = document.createElement('button');
          saveBtn.type = 'button';
          saveBtn.className = 'sp-btn-save';
          saveBtn.textContent =
            spState.permBusyType === ruleType
              ? 'Saving...'
              : spState.permDirty[ruleType]
                ? 'Save *'
                : 'Save';
          saveBtn.disabled = spState.permBusyType === ruleType;
          saveBtn.addEventListener('click', () => {
            void savePermissionRules(ruleType);
          });

          addRow.appendChild(inp);
          addRow.appendChild(addBtn);
          addRow.appendChild(saveBtn);
          section.appendChild(addRow);
        }

        container.appendChild(section);
      }

      const merged =
        spState.permData &&
        spState.permData.merged &&
        spState.permData.merged.rules
          ? spState.permData.merged.rules
          : null;
      if (merged) {
        const summary = document.createElement('section');
        summary.className = 'sp-perm-card sp-perm-merged';
        const mh = document.createElement('div');
        mh.className = 'sp-item-title';
        mh.textContent = 'Effective merged rules';
        summary.appendChild(mh);
        for (const rt of ['allow', 'ask', 'deny']) {
          const arr = Array.isArray(merged[rt]) ? merged[rt] : [];
          const line = document.createElement('div');
          line.className = 'sp-meta';
          line.textContent =
            rt + ': ' + (arr.length > 0 ? arr.join(', ') : '(none)');
          summary.appendChild(line);
        }
        container.appendChild(summary);
      }
    }

    async function loadPermissions() {
      if (!token()) return;
      spState.permsLoading = true;
      renderPermissionsPanel();
      try {
        const res = await fetch(wsQuery('/rc/workspace/permissions'), {
          headers: panelAuthHeaders(false),
        });
        const body = await res.json().catch(() => null);
        if (!res.ok) {
          setSpNote(describeFailure(res, body, 'loading permissions'), true);
          return;
        }
        spState.permData = body;
        spState.permVersion =
          body && typeof body.version === 'string' ? body.version : null;
        spState.permConflict = null;
        syncPermissionDraftsFromData();
      } catch (e) {
        setSpNote(failureOf(e, 'loading permissions'), true);
      } finally {
        spState.permsLoading = false;
        renderPermissionsPanel();
      }
    }

    async function savePermissionRules(ruleType) {
      if (!token() || !settingsIsOwner()) return;
      spState.permBusyType = ruleType;
      spState.permConflict = null;
      setSpNote('');
      renderPermissionsPanel();
      try {
        const cwd = targetWorkspace();
        const payload = {
          scope: spState.permScope,
          ruleType,
          rules: spState.permDrafts[ruleType].slice(),
        };
        if (spState.permVersion) payload.baseVersion = spState.permVersion;
        if (cwd) payload.workspace = cwd;
        const res = await fetch('/rc/workspace/permissions', {
          method: 'POST',
          headers: panelAuthHeaders(true),
          body: JSON.stringify(payload),
        });
        const body = await res.json().catch(() => null);
        if (!res.ok) {
          if (res.status === 409 && body && body.code === 'stale_base') {
            spState.permConflict = {
              code: 'stale_base',
              message:
                'Permissions changed elsewhere since you loaded them. Reload to see the latest rules before saving.',
              canReload: true,
            };
          } else if (
            res.status === 409 &&
            body &&
            body.code === 'permission_session_required'
          ) {
            spState.permConflict = {
              code: 'permission_session_required',
              message:
                (body && body.error) ||
                'An active session in this workspace is required before updating permission rules.',
              canReload: true,
            };
          } else {
            setSpNote(
              describeFailure(res, body, 'saving ' + ruleType + ' rules'),
              true,
            );
          }
          return;
        }
        spState.permData = body;
        if (body && typeof body.version === 'string') {
          spState.permVersion = body.version;
        }
        spState.permDirty[ruleType] = false;
        syncPermissionDraftsFromData();
        setSpNote(
          'Saved ' + ruleType + ' rules (' + spState.permScope + ').',
          false,
        );
      } catch (e) {
        setSpNote(failureOf(e, 'saving ' + ruleType + ' rules'), true);
      } finally {
        spState.permBusyType = null;
        renderPermissionsPanel();
      }
    }

    function setSettingsPermsTab(tab) {
      const valid = ['settings', 'permissions'];
      if (!valid.includes(tab)) return;
      spState.tab = tab;
      setSpNote('');
      for (const t of valid) {
        const btn = $('sp-tab-' + t);
        const panel = $('sp-panel-' + t);
        const active = t === tab;
        if (btn) btn.setAttribute('aria-selected', String(active));
        if (panel) panel.hidden = !active;
      }
      if (tab === 'settings') {
        renderSettingsList();
        void loadSettings();
      } else {
        renderPermissionsPanel();
        void loadPermissions();
      }
    }

    function openSettingsPermsPanel() {
      syncSpWorkspaceOptions();
      syncOwnerNotice();
      setSettingsPermsTab(spState.tab);
    }

    // Wire DOM event listeners once
    const tabSettingsBtn = $('sp-tab-settings');
    if (tabSettingsBtn) {
      tabSettingsBtn.addEventListener('click', () =>
        setSettingsPermsTab('settings'),
      );
    }
    const tabPermsBtn = $('sp-tab-permissions');
    if (tabPermsBtn) {
      tabPermsBtn.addEventListener('click', () =>
        setSettingsPermsTab('permissions'),
      );
    }
    const wsSel = $('sp-workspace');
    if (wsSel) {
      wsSel.addEventListener('change', () => {
        spState.workspace = wsSel.value;
        setSpNote('');
        if (spState.tab === 'settings') void loadSettings();
        else void loadPermissions();
      });
    }
    const refreshBtn = $('sp-refresh');
    if (refreshBtn) {
      refreshBtn.addEventListener('click', () => {
        setSpNote('');
        if (spState.tab === 'settings') void loadSettings();
        else void loadPermissions();
      });
    }
    const searchInput = $('sp-settings-search');
    if (searchInput) {
      searchInput.addEventListener('input', () => {
        spState.search = searchInput.value;
        renderSettingsList();
      });
    }
    const permScopeSel = $('sp-perm-scope');
    if (permScopeSel) {
      permScopeSel.addEventListener('change', () => {
        spState.permScope =
          permScopeSel.value === 'user' ? 'user' : 'workspace';
        syncPermissionDraftsFromData();
        renderPermissionsPanel();
      });
    }

    return {
      settingsPanelOn,
      settingsIsOwner,
      openSettingsPermsPanel,
      setSettingsPermsTab,
      loadSettings,
      loadPermissions,
      renderSettingsList,
      renderPermissionsPanel,
      spState,
    };
  });
})();
