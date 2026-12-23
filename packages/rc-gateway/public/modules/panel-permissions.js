/* Workspace target, permission rules/decisions/overlays, trust, config approvals, MCP, and tools. */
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

  register('permissions', function (ctx) {
  const {
    $,
    clean,
    describeFailure,
    failureError,
    failureOf,
    loadWorkspaceFiles,
    renderMoreValues,
    setStatus,
    token,
    wsLastData,
  } = ctx;

  function wsTargetQuery(url) {
    if (!ctx.wsTargetCwd) return url;
    return (
      url +
      (url.includes('?') ? '&' : '?') +
      'workspace=' +
      encodeURIComponent(ctx.wsTargetCwd)
    );
  }

  function wsTargetBody() {
    return ctx.wsTargetCwd ? { workspace: ctx.wsTargetCwd } : {};
  }

  function wsTargetLabel() {
    return ctx.wsTargetCwd || '(default workspace)';
  }

  function renderWsTargetLabels() {
    const label = wsTargetLabel();
    for (const id of [
      'ws-trust-target',
      'ws-mcp-target',
      'ws-tools-target',
      'ws-files-target',
      'perm-rules-target',
    ]) {
      const el = $(id);
      if (el) el.textContent = label;
    }
  }

  function renderWsTargetSelector() {
    const sel = $('ws-target-select');
    if (!sel) return;
    sel.innerHTML = '';
    const opts = [];
    if (ctx.caps && ctx.caps.workspaceCwd) opts.push(ctx.caps.workspaceCwd);
    for (const cwd of ctx.wsKnownWorkspaces) {
      if (cwd && !opts.includes(cwd)) opts.push(cwd);
    }
    if (!opts.length) opts.push('(unknown)');
    for (const cwd of opts) {
      const o = document.createElement('option');
      o.value = cwd === '(unknown)' ? '' : cwd;
      o.textContent = cwd === ctx.caps.workspaceCwd ? cwd + ' (default)' : cwd;
      sel.appendChild(o);
    }
    // Restore the current selection (or the default option for null).
    sel.value = ctx.wsTargetCwd || (opts.length ? opts[0] : '');
    const st = $('ws-target-status');
    if (st)
      st.textContent =
        sel.value && sel.value !== opts[0]
          ? 'controlling a non-default workspace'
          : 'controlling the default workspace';
  }

  async function loadWorkspaceList() {
    try {
      const res = await fetch('/rc/workspaces', {
        headers: { Authorization: 'Bearer ' + token() },
      });
      if (!res.ok) return; // best-effort; the selector still works
      const j = await res.json();
      const seen = [];
      if (Array.isArray(j.workspaces))
        for (const cwd of j.workspaces)
          if (cwd && !seen.includes(cwd)) seen.push(cwd);
      ctx.wsKnownWorkspaces = seen;
      if (j.default) ctx.caps = { ...ctx.caps, workspaceCwd: j.default };
    } catch {
      /* best-effort */
    }
    renderWsTargetSelector();
  }

  // Switch which workspace the sections act on. Resets every cached
  // snapshot and re-seeds each section with its Load placeholder so no
  // section can display another workspace's data.
  function setWsTarget(cwd, auto) {
    cwd = cwd || null;
    ctx.wsTargetAuto = !!auto && cwd !== null;
    if (cwd === ctx.wsTargetCwd) return;
    ctx.wsTargetCwd = cwd;
    if (cwd && !ctx.wsKnownWorkspaces.includes(cwd))
      ctx.wsKnownWorkspaces.push(cwd);
    renderWsTargetSelector();
    wsLastData.trust = null;
    wsLastData.mcp = null;
    wsLastData.tools = null;
    wsLastData.files = null;
    wsLastData.perms = null;
    ctx.wsFilesPath = '.';
    permRulesDirty = false; // another workspace's rules replace these
    renderWsTargetLabels();
    // #173: closed AND emptied. An edit opened for the old workspace posts
    // its set to wsTargetBody(), which is the new one by the time it is
    // saved.
    if ($('ws-mcp-form')) hideMcpServerForm();
    renderWsSectionPlaceholder('ws-trust-body', 'Load', (n) =>
      loadWorkspaceTrust(n),
    );
    renderWsSectionPlaceholder('ws-mcp-body', 'Load', (n) =>
      loadWorkspaceMcp(n),
    );
    renderWsSectionPlaceholder('ws-tools-body', 'Load', (n) =>
      loadWorkspaceTools(n),
    );
    renderWsSectionPlaceholder('ws-files-body', 'Load', (n) =>
      loadWorkspaceFiles(n),
    );
    loadPermRules(false);
  }

  function permRulesGate() {
    const wc =
      ctx.caps && ctx.caps.remoteControl && ctx.caps.remoteControl.workspaceControl;
    return !!(wc && wc.permissions);
  }

  function permRulesStatusEl() {
    let st = $('perm-rules-status');
    if (!st) {
      st = document.createElement('span');
      st.id = 'perm-rules-status';
      st.style.fontSize = '12px';
    }
    return st;
  }

  function renderPermRulesSection() {
    const sec = $('perm-rules');
    if (!sec) return;
    if (!permRulesGate()) {
      sec.hidden = true;
      return;
    }
    sec.hidden = false;
    const body = $('perm-rules-body');
    const prevStatus = $('perm-rules-status');
    const prevStatusText = prevStatus ? prevStatus.textContent : '';
    body.innerHTML = '';

    const scopeRow = document.createElement('div');
    for (const sc of ['workspace', 'user']) {
      const cbl = document.createElement('label');
      const rb = document.createElement('input');
      rb.type = 'radio';
      rb.name = 'perm-scope';
      rb.value = sc;
      rb.checked = ctx.permScope === sc;
      rb.addEventListener('change', () => {
        ctx.permScope = sc;
        renderPermRulesSection();
      });
      cbl.appendChild(rb);
      cbl.appendChild(document.createTextNode(' ' + sc + '   '));
      scopeRow.appendChild(cbl);
    }
    const refresh = document.createElement('button');
    refresh.textContent = 'refresh';
    refresh.style.marginLeft = '12px';
    refresh.addEventListener('click', () => loadPermRules(true));
    const status = permRulesStatusEl();
    status.textContent = prevStatusText;
    scopeRow.append(refresh, document.createTextNode(' '), status);
    body.append(scopeRow);

    if (!ctx.permRules) {
      const note = document.createElement('div');
      note.textContent = 'loading…';
      note.style.fontSize = '12px';
      body.append(note);
      return;
    }
    const src = ctx.permRules[ctx.permScope] || { rules: {} };
    for (const rt of ['allow', 'ask', 'deny']) {
      const rules = Array.isArray(src.rules[rt]) ? src.rules[rt] : [];
      const block = document.createElement('div');
      const head = document.createElement('div');
      const rtLabel = document.createElement('strong');
      rtLabel.textContent = rt;
      head.append(rtLabel);
      block.append(head);
      const list = document.createElement('div');
      list.style.display = 'flex';
      list.style.flexWrap = 'wrap';
      list.style.gap = '4px';
      for (let i = 0; i < rules.length; i++) {
        const chip = document.createElement('span');
        chip.style.cssText =
          'border:1px solid #333;border-radius:10px;padding:1px 8px;font-size:12px;';
        chip.appendChild(document.createTextNode(clean(rules[i])));
        const x = document.createElement('button');
        x.textContent = '×';
        x.style.marginLeft = '4px';
        x.addEventListener('click', () => {
          rules.splice(i, 1);
          permRulesDirty = true;
          renderPermRulesSection();
        });
        chip.appendChild(x);
        list.appendChild(chip);
      }
      if (!rules.length) {
        const empty = document.createElement('span');
        empty.textContent = '(none)';
        empty.style.cssText = 'opacity:0.5;font-size:12px';
        list.appendChild(empty);
      }
      block.append(list);
      const addRow = document.createElement('div');
      addRow.style.display = 'flex';
      addRow.style.flexWrap = 'wrap';
      addRow.style.gap = '6px';
      const inp = document.createElement('input');
      inp.placeholder =
        rt + ' rule, e.g. shell(git status:*) or edit(./docs/**)';
      inp.style.flex = '1';
      const addBtn = document.createElement('button');
      addBtn.textContent = 'add';
      addBtn.addEventListener('click', () => {
        const v = inp.value.trim();
        if (!v) return;
        rules.push(v);
        permRulesDirty = true;
        renderPermRulesSection();
      });
      const save = document.createElement('button');
      save.textContent = 'save ' + rt;
      save.addEventListener('click', () => savePermRuleList(rt));
      addRow.append(inp, addBtn, save);
      block.append(addRow);
      body.append(block);
    }
    if (ctx.permRules.isTrusted === false) {
      const warn = document.createElement('div');
      warn.style.cssText = 'font-size:12px;color:#ca0';
      warn.textContent =
        'workspace is not trusted - workspace-scoped saves will be refused';
      body.append(warn);
    }
  }

  // #173: set while the lists on screen hold an add or a remove that was not
  // saved. A background load (a stream connect, a switch of conversation)
  // leaves them alone; the reader's own Refresh, a save and a switch of
  // workspace replace them.
  let permRulesDirty = false;
  async function loadPermRules(notify) {
    if (!permRulesGate()) return;
    if (permRulesDirty && !notify) return;
    if (notify) permRulesDirty = false;
    try {
      const res = await fetch(wsTargetQuery('/rc/workspace/permissions'), {
        headers: { Authorization: 'Bearer ' + token() },
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        ctx.permRules = null;
        const msg =
          res.status === 401 || res.status === 403
            ? 'requires write scope'
            : (body.error || 'load failed') + ' (' + res.status + ')';
        const st = permRulesStatusEl();
        st.textContent = msg;
        renderPermRulesSection();
        return;
      }
      ctx.permRules = await res.json();
      wsLastData.perms = ctx.permRules;
      const st = permRulesStatusEl();
      st.textContent = '';
      renderPermRulesSection();
    } catch (err) {
      if (notify) setStatus('permission rules load failed: ' + err.message);
    }
  }

  async function savePermRuleList(ruleType) {
    if (!ctx.permRules) return;
    const src = ctx.permRules[ctx.permScope] || { rules: {} };
    const rules = Array.isArray(src.rules[ruleType])
      ? src.rules[ruleType]
      : [];
    const st = permRulesStatusEl();
    st.textContent = 'saving…';
    try {
      const res = await fetch('/rc/workspace/permissions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + token(),
        },
        body: JSON.stringify({
          scope: ctx.permScope,
          ruleType,
          rules,
          baseVersion: ctx.permRules.version,
          ...wsTargetBody(),
        }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        if (res.status === 409 && body.code === 'stale_base') {
          st.textContent = 'conflict - rules changed, reloading…';
          permRulesDirty = false; // the reload is what the reader reviews
          await loadPermRules(false);
          st.textContent = 'rules changed - review and retry';
          setStatus(
            'permission rules changed by another writer - reloaded',
          );
          return;
        }
        let msg = (body.error || 'save failed') + ' (' + res.status + ')';
        if (body.code === 'permission_session_required') {
          msg +=
            ' - start a session in this workspace (send a prompt), then retry';
        } else if (body.code === 'untrusted_workspace') {
          msg += ': trust the workspace first (More, Trust and policy)';
        } else if (res.status === 401 || res.status === 403) {
          msg = 'not authorized - needs an owner token';
        }
        st.textContent = msg;
        setStatus(msg);
        return;
      }
      ctx.permRules = await res.json();
      permRulesDirty = false;
      st.textContent = 'saved';
      renderPermRulesSection();
    } catch (err) {
      const msg = 'save failed: ' + err.message;
      st.textContent = msg;
      setStatus(msg);
    }
  }

  // ---- Permission decisions feed (issue #32) --------------------------
  // Read-only view over the audit log's permission rows: `policy_decision`
  // (rule-based gateway decisions - the row now carries the tool and the
  // ruleId that fired) and `permission_voted` (human votes on ask/default
  // requests). Filterable by tool and rule so a user can verify that a
  // rule they set actually behaves. Daemon-local rule short-circuits
  // (allow/deny decided inside the daemon) never reach the gateway, so
  // this feed shows gateway-visible decisions only (the section note).
  // Rows are built with createElement/textContent only - never innerHTML
  // (server-sourced tool names / rule ids must not inject markup).
  let permDecisionTool = '';
  let permDecisionRule = '';
  // ACP tool kinds a policy rule can match (loader.ts POLICY_KINDS);
  // tool names not in the list can still be filtered by typing them.
  const PERM_DECISION_TOOLS = [
    'read',
    'search',
    'edit',
    'execute',
    'fetch',
    'other',
  ];

  function permDecisionsStatusEl() {
    let st = $('perm-decisions-status');
    if (!st) {
      st = document.createElement('span');
      st.id = 'perm-decisions-status';
      st.style.fontSize = '12px';
    }
    return st;
  }

  function renderPermDecisionsSection() {
    const sec = $('perm-decisions');
    if (!sec) return;
    if (!permRulesGate()) {
      sec.hidden = true;
      return;
    }
    sec.hidden = false;
    const body = $('perm-decisions-body');
    body.innerHTML = '';

    const row = document.createElement('div');
    row.style.display = 'flex';
    row.style.flexWrap = 'wrap';
    row.style.alignItems = 'center';
    row.style.gap = '6px';
    const sel = document.createElement('select');
    sel.title = 'filter by tool';
    const anyOpt = document.createElement('option');
    anyOpt.value = '';
    anyOpt.textContent = '(any tool)';
    sel.appendChild(anyOpt);
    for (const t of PERM_DECISION_TOOLS) {
      const o = document.createElement('option');
      o.value = t;
      o.textContent = t;
      sel.appendChild(o);
    }
    sel.value = permDecisionTool;
    sel.addEventListener('change', () => {
      permDecisionTool = sel.value;
      void loadPermDecisions();
    });
    const inp = document.createElement('input');
    inp.placeholder = 'rule id (optional)';
    inp.value = permDecisionRule;
    inp.style.flex = '1';
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        permDecisionRule = inp.value.trim();
        void loadPermDecisions();
      }
    });
    const query = document.createElement('button');
    query.textContent = 'query';
    query.addEventListener('click', () => {
      permDecisionRule = inp.value.trim();
      void loadPermDecisions();
    });
    const st = permDecisionsStatusEl();
    row.append(sel, inp, query, document.createTextNode(' '), st);
    body.append(row);

    const rows = document.createElement('div');
    rows.id = 'perm-decisions-rows';
    body.append(rows);
  }

  async function loadPermDecisions() {
    if (!permRulesGate()) return;
    const st = permDecisionsStatusEl();
    st.textContent = 'querying…';
    try {
      const fetchRows = async (action) => {
        const params = new URLSearchParams();
        params.set('action', action);
        if (permDecisionTool) params.set('tool', permDecisionTool);
        if (permDecisionRule) params.set('rule', permDecisionRule);
        params.set('limit', '50');
        const res = await fetch('/rc/audit?' + params.toString(), {
          headers: { Authorization: 'Bearer ' + token() },
        });
        if (res.status === 401 || res.status === 403) {
          st.textContent = 'not authorized - needs an owner token';
          throw new Error('unauthorized');
        }
        if (!res.ok) {
          throw failureError(res, await res.json().catch(() => null), 'the query');
        }
        const rows = await res.json();
        return Array.isArray(rows) ? rows : [];
      };
      // permission_voted rows never carry detail.tool/ruleId (the vote
      // route has no frame data), so under a tool/rule filter the second
      // query is guaranteed empty - skip it.
      const [pol, votes] = await Promise.all([
        fetchRows('policy_decision'),
        !permDecisionTool && !permDecisionRule
          ? fetchRows('permission_voted')
          : Promise.resolve([]),
      ]);
      const rows = pol.concat(votes).sort((a, b) => b.ts - a.ts);
      const rowsEl = $('perm-decisions-rows');
      if (rowsEl) rowsEl.innerHTML = '';
      if (!rows.length) {
        st.textContent = '';
        if (rowsEl) {
          const empty = document.createElement('div');
          empty.textContent = '(no matching decisions)';
          empty.style.cssText = 'font-size:12px;opacity:0.6';
          rowsEl.appendChild(empty);
        }
        return;
      }
      st.textContent = '';
      if (!rowsEl) return;
      for (const rec of rows) {
        const d =
          typeof rec.detail === 'object' && rec.detail !== null
            ? rec.detail
            : {};
        const parts = [
          new Date(rec.ts).toISOString().replace('T', ' ').slice(0, 19),
        ];
        if (rec.action === 'policy_decision') {
          parts.push(d.action || '?');
          if (d.tool) parts.push('tool=' + d.tool);
          if (d.ruleId) parts.push('rule=' + d.ruleId);
          if (d.decisionSource) parts.push('source=' + d.decisionSource);
          if (d.reason) parts.push('why=' + d.reason);
          if (d.voted) parts.push('voted');
        } else {
          parts.push('vote:' + (d.outcome || '?'));
          if (d.decisionSource) parts.push('source=' + d.decisionSource);
          parts.push(d.accepted ? 'accepted' : 'not accepted');
        }
        if (rec.target) parts.push('session=' + rec.target);
        const line = document.createElement('div');
        line.style.cssText =
          'font-family:ui-monospace,monospace;font-size:12px;color:#c8ccd4;white-space:pre-wrap;word-break:break-all;';
        line.textContent = parts.join('  ');
        rowsEl.appendChild(line);
      }
    } catch (e) {
      if (st.textContent !== 'not authorized - needs an owner token') {
        st.textContent = failureOf(e, 'the query');
      }
    }
  }

  // ---- Session-scoped permission overlays (issue #33) ----------------
  // Ephemeral TTL-bound rules set from the dashboard; they live only in
  // the gateway process and are lost on restart. A blank session id means
  // "applies to all sessions".
  const OVERLAY_TTLS = [
    [60, '1 min'],
    [300, '5 min'],
    [900, '15 min'],
    [3600, '1 hour'],
    [14400, '4 hours'],
    [43200, '12 hours'],
    [86400, '24 hours'],
  ];
  let permOverlays = null; // null = not loaded yet

  function permOverlaysStatusEl() {
    let st = $('perm-overlays-status');
    if (!st) {
      st = document.createElement('span');
      st.id = 'perm-overlays-status';
      st.style.fontSize = '12px';
    }
    return st;
  }

  function overlayExpiryLabel(ov) {
    const abs = new Date(ov.expiresAt)
      .toISOString()
      .replace('T', ' ')
      .slice(0, 19);
    const mins = Math.max(
      0,
      Math.round((ov.expiresAt - Date.now()) / 60000),
    );
    return mins >= 90
      ? abs + ' (in ~' + Math.round(mins / 60) + 'h)'
      : abs + ' (in ~' + mins + 'm)';
  }

  function renderPermOverlaysSection() {
    const sec = $('perm-overlays');
    if (!sec) return;
    if (!permRulesGate()) {
      sec.hidden = true;
      return;
    }
    sec.hidden = false;
    const body = $('perm-overlays-body');
    body.innerHTML = '';

    const form = document.createElement('div');
    form.style.cssText =
      'display:flex;flex-wrap:wrap;gap:6px;align-items:center;';
    const sess = document.createElement('input');
    sess.placeholder = 'session id (blank = all sessions)';
    sess.style.flex = '2';
    sess.value = ctx.watchedSessionId || '';
    const toolSel = document.createElement('select');
    const anyTool = document.createElement('option');
    anyTool.value = '';
    anyTool.textContent = '(any tool)';
    toolSel.appendChild(anyTool);
    for (const t of PERM_DECISION_TOOLS) {
      const o = document.createElement('option');
      o.value = t;
      o.textContent = t;
      toolSel.appendChild(o);
    }
    const actSel = document.createElement('select');
    for (const a of ['allow', 'deny', 'prompt']) {
      const o = document.createElement('option');
      o.value = a;
      o.textContent = a;
      actSel.appendChild(o);
    }
    actSel.value = 'deny';
    const ttlSel = document.createElement('select');
    for (const [secs, label] of OVERLAY_TTLS) {
      const o = document.createElement('option');
      o.value = String(secs);
      o.textContent = label;
      ttlSel.appendChild(o);
    }
    ttlSel.value = '300';
    const reason = document.createElement('input');
    reason.placeholder = 'reason (optional)';
    reason.style.flex = '2';
    const setBtn = document.createElement('button');
    setBtn.textContent = 'set';
    setBtn.addEventListener('click', () => {
      void setPermOverlay({
        sessionId: sess.value.trim(),
        tool: toolSel.value,
        action: actSel.value,
        ttlSeconds: Number(ttlSel.value),
        reason: reason.value.trim(),
      });
    });
    form.append(sess, toolSel, actSel, ttlSel, reason, setBtn);
    body.append(form);

    const row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:6px;align-items:center;';
    const refresh = document.createElement('button');
    refresh.textContent = 'refresh';
    refresh.addEventListener('click', () => void loadPermOverlays(true));
    row.append(refresh, permOverlaysStatusEl());
    body.append(row);

    const rows = document.createElement('div');
    rows.id = 'perm-overlays-rows';
    body.append(rows);
    renderPermOverlaysRows();
  }

  function renderPermOverlaysRows() {
    const rowsEl = $('perm-overlays-rows');
    if (!rowsEl) return;
    rowsEl.innerHTML = '';
    if (permOverlays === null) {
      const note = document.createElement('div');
      note.textContent = 'loading…';
      note.style.cssText = 'font-size:12px;opacity:0.6';
      rowsEl.appendChild(note);
      return;
    }
    if (!permOverlays.length) {
      const note = document.createElement('div');
      note.textContent = '(no active overrides)';
      note.style.cssText = 'font-size:12px;opacity:0.6';
      rowsEl.appendChild(note);
      return;
    }
    for (const ov of permOverlays) {
      const parts = [
        ov.tool || '(any tool)',
        ov.action,
        ov.sessionId ? 'session=' + ov.sessionId : 'all sessions',
        'expires ' + overlayExpiryLabel(ov),
      ];
      if (ov.reason) parts.push('why=' + ov.reason);
      const line = document.createElement('div');
      line.style.cssText = 'display:flex;gap:6px;align-items:baseline;';
      const txt = document.createElement('span');
      txt.textContent = parts.join('  ');
      txt.style.cssText =
        'font-family:ui-monospace,monospace;font-size:12px;color:#c8ccd4;word-break:break-all;';
      const revoke = document.createElement('button');
      revoke.textContent = 'revoke';
      revoke.addEventListener('click', () => void revokePermOverlay(ov.id));
      line.append(txt, revoke);
      rowsEl.appendChild(line);
    }
  }

  async function loadPermOverlays(notify) {
    if (!permRulesGate()) return;
    const st = permOverlaysStatusEl();
    st.textContent = 'loading…';
    try {
      const res = await fetch('/rc/permission-overlays', {
        headers: { Authorization: 'Bearer ' + token() },
      });
      if (res.status === 401 || res.status === 403) {
        st.textContent = 'not authorized - needs an owner token';
        return;
      }
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        st.textContent =
          (body.error || 'load failed') + ' (' + res.status + ')';
        if (notify) setStatus(st.textContent);
        return;
      }
      const data = await res.json();
      permOverlays = Array.isArray(data.overlays) ? data.overlays : [];
      st.textContent = '';
      renderPermOverlaysRows();
    } catch (e) {
      st.textContent = failureOf(e, 'loading the permission overlays');
      if (notify) setStatus(st.textContent);
    }
  }

  async function setPermOverlay(ov) {
    const st = permOverlaysStatusEl();
    st.textContent = 'setting…';
    const payload = { action: ov.action, ttlSeconds: ov.ttlSeconds };
    if (ov.sessionId) payload.sessionId = ov.sessionId;
    if (ov.tool) payload.tool = ov.tool;
    if (ov.reason) payload.reason = ov.reason;
    try {
      const res = await fetch('/rc/permission-overlays', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      if (res.status === 401 || res.status === 403) {
        st.textContent = 'not authorized - needs an owner token';
        return;
      }
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = (body.error || 'set failed') + ' (' + res.status + ')';
        st.textContent = msg;
        setStatus(msg);
        return;
      }
      st.textContent = 'set';
      await loadPermOverlays(false);
    } catch (e) {
      st.textContent = failureOf(e, 'setting the permission overlay');
      setStatus(st.textContent);
    }
  }

  async function revokePermOverlay(id) {
    const st = permOverlaysStatusEl();
    st.textContent = 'revoking…';
    try {
      const res = await fetch(
        '/rc/permission-overlays/' + encodeURIComponent(id),
        {
          method: 'DELETE',
          headers: { Authorization: 'Bearer ' + token() },
        },
      );
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg =
          body.code === 'overlay_not_found'
            ? 'already expired'
            : describeFailure(res, body, 'revoking the permission overlay');
        st.textContent = msg;
        setStatus(msg);
        return;
      }
      st.textContent = 'revoked';
      await loadPermOverlays(false);
    } catch (e) {
      st.textContent = failureOf(e, 'revoking the permission overlay');
      setStatus(st.textContent);
    }
  }

  // ---- Workspace trust / MCP / tools (task #27, Settings tab) ---------
  // Capability-gated (applyWorkspaceControlGating). Reads need WRITE,
  // mutations OWNER. Trust changes are 202-async - the LOCAL operator on
  // the daemon host applies them, so we poll the status for a bounded
  // window and report "still pending" when it elapses. MCP rows show
  // name + status + transport only, never config values (secrets).
  function wsSectionStatusEl(id) {
    let st = $(id);
    if (!st) {
      st = document.createElement('span');
      st.id = id;
      st.style.fontSize = '12px';
    }
    return st;
  }

  function renderWsSectionPlaceholder(bodyId, label, loader) {
    const body = $(bodyId);
    if (!body) return;
    body.innerHTML = '';
    const btn = document.createElement('button');
    btn.textContent = label;
    btn.addEventListener('click', () => loader(true));
    body.appendChild(btn);
  }

  // GET /rc/workspace/trust - v2 preferred, v1 fallback for daemons that
  // reject statusVersion=2 (400 invalid_status_version).
  async function fetchWorkspaceTrust() {
    let res = await fetch(
      wsTargetQuery('/rc/workspace/trust?statusVersion=2'),
      { headers: { Authorization: 'Bearer ' + token() } },
    );
    if (res.status === 400) {
      const body = await res.json().catch(() => ({}));
      if (body.code === 'invalid_status_version') {
        res = await fetch(wsTargetQuery('/rc/workspace/trust'), {
          headers: { Authorization: 'Bearer ' + token() },
        });
      }
    }
    return res;
  }

  async function loadWorkspaceTrust(notify) {
    const body = $('ws-trust-body');
    const status = wsSectionStatusEl('ws-trust-status');
    try {
      const res = await fetchWorkspaceTrust();
      if (!res.ok) {
        const e = await res.json().catch(() => ({}));
        body.innerHTML = '';
        status.textContent =
          res.status === 401 || res.status === 403
            ? 'requires write scope'
            : (e.error || 'load failed') + ' (' + res.status + ')';
        body.append(status);
        return;
      }
      const data = await res.json();
      wsLastData.trust = data;
      body.innerHTML = '';
      const v2 = data.v === 2;
      const eff = data.effective || {};
      const lines = document.createElement('div');
      lines.style.cssText =
        'font-family:ui-monospace,monospace;font-size:0.8rem;white-space:pre-line';
      let txt =
        'folder trust: ' +
        (data.folderTrustEnabled ? 'enabled' : 'disabled') +
        '\n';
      if (v2) {
        const cfg = data.configured || {};
        txt +=
          'configured: ' +
          (cfg.state || '?') +
          (cfg.explicitTrustLevel
            ? ' (' + cfg.explicitTrustLevel + ')'
            : '') +
          '\n';
        txt += 'effective: ' + (eff.state || '?') + '\n';
        const rec = data.reconciliation;
        if (rec) {
          txt +=
            'reconciliation: ' +
            rec.state +
            ' (rev ' +
            String(rec.revision == null ? '?' : rec.revision) +
            '/' +
            String(
              rec.appliedRevision == null ? '?' : rec.appliedRevision,
            ) +
            ')' +
            (rec.error ? ' - ' + rec.error : '') +
            '\n';
        }
      } else {
        txt += 'effective: ' + (eff.state || '?') + '\n';
        if (data.explicitTrustLevel)
          txt += 'explicit: ' + data.explicitTrustLevel + '\n';
        txt += 'changes require a daemon restart\n';
      }
      lines.textContent = txt;
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;gap:6px';
      const reason = document.createElement('input');
      reason.placeholder = 'reason (optional)';
      reason.style.flex = '1';
      const trustBtn = document.createElement('button');
      trustBtn.textContent = 'trust';
      const untrustBtn = document.createElement('button');
      untrustBtn.textContent = 'untrust';
      trustBtn.addEventListener('click', () =>
        requestTrust('trusted', reason.value),
      );
      untrustBtn.addEventListener('click', () =>
        requestTrust('untrusted', reason.value),
      );
      const refresh = document.createElement('button');
      refresh.textContent = 'refresh';
      refresh.addEventListener('click', () => loadWorkspaceTrust(false));
      row.append(reason, trustBtn, untrustBtn, refresh);
      body.append(lines, row);

      const effTrusted = eff.trusted === true || eff.state === 'trusted';
      const isOwner = !!(
        ctx.caps &&
        ctx.caps.remoteControl &&
        ctx.caps.remoteControl.ownerScope === true
      );
      if (data.folderTrustEnabled && !effTrusted && isOwner) {
        const grantRow = document.createElement('div');
        grantRow.className = 'ws-trust-grant-row';
        const grantBtn = document.createElement('button');
        grantBtn.type = 'button';
        grantBtn.id = 'ws-trust-grant-btn';
        grantBtn.textContent = 'Grant workspace trust';
        grantBtn.addEventListener('click', () => {
          void grantTrust(grantBtn);
        });
        grantRow.appendChild(grantBtn);
        body.appendChild(grantRow);
      }
      body.append(status);
    } catch (err) {
      body.textContent = '';
      status.textContent = 'load failed: ' + err.message;
      body.append(status);
      if (notify) setStatus('workspace trust load failed: ' + err.message);
    }
  }

  async function grantTrust(btn) {
    if (
      typeof confirm === 'function' &&
      !confirm(
        'Grant trust to this workspace in the daemon host trusted-folders file?',
      )
    ) {
      return;
    }
    const status = wsSectionStatusEl('ws-trust-status');
    if (btn) btn.disabled = true;
    status.textContent = 'granting workspace trust...';
    try {
      const res = await fetch('/rc/workspace/trust/grant', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + token(),
        },
        body: JSON.stringify(wsTargetBody()),
      });
      if (!res.ok) {
        const e = await res.json().catch(() => ({}));
        const msg =
          res.status === 401 || res.status === 403
            ? 'not authorized - needs an owner token'
            : (e.error || e.code || 'trust grant failed') +
              ' (' +
              res.status +
              ')';
        status.textContent = msg;
        setStatus(msg);
        return;
      }
      status.textContent = 'workspace trust granted';
      await loadWorkspaceTrust(false);
    } catch (err) {
      status.textContent = 'trust grant failed: ' + err.message;
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function requestTrust(desiredState, reason) {
    const status = wsSectionStatusEl('ws-trust-status');
    status.textContent =
      'requested - waiting for the local operator on the daemon host…';
    try {
      const payload = { desiredState, ...wsTargetBody() };
      if (reason && reason.trim()) payload.reason = reason.trim();
      const res = await fetch('/rc/workspace/trust/request', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + token(),
        },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const e = await res.json().catch(() => ({}));
        // The daemon's passthrough is 403 folder_trust_disabled (not 409).
        if (e.code === 'folder_trust_disabled') {
          status.textContent =
            'folder trust is disabled on the daemon host - nothing to request';
          return;
        }
        const msg =
          res.status === 401 || res.status === 403
            ? 'not authorized - needs an owner token'
            : (e.error || 'request failed') + ' (' + res.status + ')';
        status.textContent = msg;
        setStatus(msg);
        return;
      }
      // 202: accepted; the flip happens on the daemon host. Poll for it.
      status.textContent =
        'accepted - pending operator confirmation on the daemon host';
      await pollTrustFlip(desiredState, status);
    } catch (err) {
      status.textContent = 'request failed: ' + err.message;
    }
  }

  async function pollTrustFlip(desiredState, status) {
    const wantTrusted = desiredState === 'trusted';
    for (let attempt = 0; attempt < 10; attempt++) {
      await new Promise((r) => setTimeout(r, 2000));
      try {
        const res = await fetchWorkspaceTrust();
        if (!res.ok) continue;
        const data = await res.json();
        const eff = data.effective || {};
        const flipped =
          data.v === 2
            ? eff.trusted === wantTrusted
            : eff.state === desiredState;
        if (flipped) {
          status.textContent = 'workspace is now ' + desiredState;
          loadWorkspaceTrust(false); // re-render with the fresh state
          return;
        }
      } catch {
        /* transient - keep polling */
      }
    }
    status.textContent =
      'still pending after ~20s - the local operator on the daemon host has not applied it yet';
  }

  // #242: owner-approved SHA-256 records for watched workspace
  // .qwen/policy.yaml and .qwen/routing.yaml files.
  let wsConfigApprovalsData = null;
  function wsConfigApprovalsOn() {
    const rc = ctx.caps && ctx.caps.remoteControl;
    return !!(rc && rc.workspaceConfigApprovals === true);
  }
  function wsConfigApprovalsHeldCount() {
    if (!wsConfigApprovalsData || !Array.isArray(wsConfigApprovalsData.files)) {
      return 0;
    }
    return wsConfigApprovalsData.files.filter(
      (f) => f && f.status === 'held',
    ).length;
  }
  function renderWorkspaceConfigApprovals(statusMsg) {
    const sec = $('ws-config-approvals');
    const body = $('ws-config-approvals-body');
    if (!sec || !body) return;
    const on = wsConfigApprovalsOn();
    sec.hidden = !on;
    if (!on) return;
    body.replaceChildren();
    const statusEl = wsSectionStatusEl('ws-config-approvals-status');
    if (statusMsg) statusEl.textContent = statusMsg;

    if (!wsConfigApprovalsData) {
      statusEl.textContent = statusMsg || 'loading...';
      body.append(statusEl);
      return;
    }
    const files = Array.isArray(wsConfigApprovalsData.files)
      ? wsConfigApprovalsData.files
      : [];
    if (files.length === 0) {
      const empty = document.createElement('div');
      empty.style.cssText = 'font-size:0.85rem;color:#888';
      empty.textContent = 'no watched workspace directory is bound';
      body.append(empty);
    } else {
      for (const f of files) {
        const item = document.createElement('div');
        item.className = 'ws-cfg-item';
        item.dataset.kind = f.kind || '';
        item.dataset.status = f.status || '';
        item.style.cssText =
          'border:1px solid #30363d;border-radius:8px;padding:10px;display:flex;flex-direction:column;gap:6px';

        const head = document.createElement('div');
        head.style.cssText =
          'display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap';
        const nameEl = document.createElement('strong');
        nameEl.style.fontFamily = 'ui-monospace,monospace';
        nameEl.textContent = '.qwen/' + f.kind + '.yaml';

        const badge = document.createElement('span');
        badge.className = 'ws-cfg-badge';
        badge.style.cssText = 'font-size:0.8rem;font-family:ui-monospace,monospace';
        if (f.status === 'held') {
          badge.style.color = '#d29922';
          badge.textContent =
            f.heldPhase === 'boot'
              ? 'held at boot (unapproved)'
              : f.heldPhase === 'reload'
                ? 'held on reload (unapproved)'
                : 'held (unapproved)';
        } else if (f.status === 'approved') {
          badge.style.color = '#3fb950';
          badge.textContent =
            'approved (' + String(f.sha256 || '').slice(0, 12) + ')';
        } else if (f.status === 'invalid') {
          badge.style.color = '#f85149';
          badge.textContent = 'invalid';
        } else {
          badge.style.color = '#8b949e';
          badge.textContent = 'absent';
        }
        head.append(nameEl, badge);
        item.append(head);

        if (f.sha256) {
          const shaEl = document.createElement('div');
          shaEl.style.cssText =
            'font-family:ui-monospace,monospace;font-size:0.75rem;color:#8b949e;word-break:break-all';
          shaEl.textContent = 'sha256: ' + f.sha256;
          item.append(shaEl);
        }
        if (f.approved && f.approved.approvedBy) {
          const metaEl = document.createElement('div');
          metaEl.style.cssText = 'font-size:0.78rem;color:#8b949e';
          metaEl.textContent =
            'last approved by ' +
            f.approved.approvedBy +
            (f.status === 'held'
              ? ' (' + String(f.approved.sha256 || '').slice(0, 12) + ')'
              : '');
          item.append(metaEl);
        }
        if (f.error) {
          const errEl = document.createElement('div');
          errEl.style.cssText = 'font-size:0.8rem;color:#f85149';
          errEl.textContent = f.error;
          item.append(errEl);
        }
        if (Array.isArray(f.violations) && f.violations.length > 0) {
          const vEl = document.createElement('div');
          vEl.style.cssText = 'font-size:0.78rem;color:#d29922';
          vEl.textContent = 'ignored out-of-bounds: ' + f.violations.join('; ');
          item.append(vEl);
        }
        if (f.status === 'held' && typeof f.preview === 'string') {
          const pre = document.createElement('pre');
          pre.className = 'ws-cfg-preview';
          pre.style.cssText =
            'margin:0;max-height:180px;overflow:auto;padding:8px;background:#0d1117;border-radius:6px;font-size:0.78rem;white-space:pre-wrap;word-break:break-word';
          pre.textContent =
            f.preview + (f.previewTruncated ? '\n... (truncated)' : '');
          item.append(pre);

          const approveBtn = document.createElement('button');
          approveBtn.type = 'button';
          approveBtn.className = 'ws-cfg-approve';
          approveBtn.dataset.kind = f.kind;
          approveBtn.style.cssText = 'min-height:44px;font-size:16px';
          approveBtn.textContent = 'Approve .qwen/' + f.kind + '.yaml';
          approveBtn.addEventListener('click', () => {
            void approveWorkspaceConfig(f.kind, f.sha256, approveBtn);
          });
          item.append(approveBtn);
        }
        body.append(item);
      }
    }
    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;gap:8px;align-items:center';
    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.id = 'ws-config-approvals-refresh';
    refreshBtn.style.cssText = 'min-height:44px;font-size:16px';
    refreshBtn.textContent = 'Refresh';
    refreshBtn.addEventListener('click', () => {
      void loadWorkspaceConfigApprovals(true);
    });
    actions.append(refreshBtn);
    body.append(actions, statusEl);
  }

  async function loadWorkspaceConfigApprovals(notify) {
    const sec = $('ws-config-approvals');
    if (!wsConfigApprovalsOn()) {
      if (sec) sec.hidden = true;
      return;
    }
    if (sec) sec.hidden = false;
    if (!token()) return;
    try {
      const res = await fetch('/rc/workspace-config-approvals', {
        headers: { Authorization: 'Bearer ' + token() },
      });
      if (!res.ok) {
        const e = await res.json().catch(() => ({}));
        wsConfigApprovalsData = null;
        const msg =
          res.status === 401 || res.status === 403
            ? 'not authorized - needs an owner token'
            : (e.error || 'load failed') + ' (' + res.status + ')';
        const body = $('ws-config-approvals-body');
        if (body) {
          body.replaceChildren();
          const st = wsSectionStatusEl('ws-config-approvals-status');
          st.textContent = msg;
          body.append(st);
        }
        renderMoreValues();
        return;
      }
      wsConfigApprovalsData = await res.json();
      renderWorkspaceConfigApprovals('');
      renderMoreValues();
    } catch (err) {
      if (notify) {
        setStatus('watched workspace config load failed: ' + err.message);
      }
    }
  }

  async function approveWorkspaceConfig(kind, sha256, btn) {
    if (btn) btn.disabled = true;
    try {
      const res = await fetch('/rc/workspace-config-approvals/approve', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + token(),
        },
        body: JSON.stringify({ kind, sha256 }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg =
          res.status === 401 || res.status === 403
            ? 'not authorized - needs an owner token'
            : (body.error || 'approval failed') + ' (' + res.status + ')';
        await loadWorkspaceConfigApprovals(false);
        renderWorkspaceConfigApprovals(msg);
        setStatus(msg);
        return;
      }
      await loadWorkspaceConfigApprovals(false);
      renderWorkspaceConfigApprovals('approved .qwen/' + kind + '.yaml');
    } catch (err) {
      if (btn) btn.disabled = false;
      renderWorkspaceConfigApprovals('approval failed: ' + err.message);
    }
  }

  function mcpOriginLabel(origin) {
    switch (origin) {
      case 'workspace_settings':
        return 'workspace settings';
      case 'user_settings':
        return "the daemon host's user settings";
      case 'project_mcp_json':
        return 'the project .mcp.json';
      case 'system_settings':
        return 'system settings';
      case 'runtime':
        return 'runtime config';
      case 'extension':
        return 'an extension';
      default:
        return origin || 'unknown origin';
    }
  }

  async function loadWorkspaceMcp(notify) {
    const body = $('ws-mcp-body');
    const status = wsSectionStatusEl('ws-mcp-status');
    try {
      const res = await fetch(wsTargetQuery('/rc/workspace/mcp'), {
        headers: { Authorization: 'Bearer ' + token() },
      });
      if (!res.ok) {
        const e = await res.json().catch(() => ({}));
        body.innerHTML = '';
        status.textContent =
          res.status === 401 || res.status === 403
            ? 'requires write scope'
            : (e.error || 'load failed') + ' (' + res.status + ')';
        body.append(status);
        return;
      }
      const data = await res.json();
      wsLastData.mcp = data;
      body.innerHTML = '';
      const head = document.createElement('div');
      head.style.cssText = 'font-size:12px;opacity:0.6';
      head.textContent =
        (data.initialized ? 'initialized' : 'not initialized') +
        (data.discoveryState ? ' · ' + data.discoveryState : '');
      const list = document.createElement('div');
      list.style.cssText = 'display:flex;flex-direction:column;gap:6px';
      const servers = Array.isArray(data.servers) ? data.servers : [];
      if (!servers.length) {
        const none = document.createElement('div');
        none.textContent = '(no MCP servers)';
        none.style.cssText = 'font-size:12px;opacity:0.5';
        list.appendChild(none);
      }
      for (const s of servers) {
        if (!s || typeof s.name !== 'string') continue;
        const row = document.createElement('div');
        row.style.cssText = 'display:flex;align-items:center;gap:8px';
        const name = document.createElement('strong');
        name.textContent = s.name;
        const meta = document.createElement('span');
        meta.style.cssText = 'font-size:12px;opacity:0.6';
        meta.textContent =
          (s.mcpStatus || 'unknown') +
          (s.transport ? ' · ' + s.transport : '') +
          (s.configOrigin ? ' · ' + mcpOriginLabel(s.configOrigin) : '') +
          (s.disabled
            ? ' · disabled' +
              (s.disabledReason ? ' (' + s.disabledReason + ')' : '')
            : '');
        const btn = document.createElement('button');
        btn.textContent = s.disabled ? 'enable' : 'disable';
        btn.addEventListener('click', () => toggleMcpServer(s, btn));
        // Edit config is only offered for workspace-scope servers: the
        // set mutation writes workspace settings, and the daemon's
        // __redacted__ secret restore compares against the workspace
        // scope, so only there is a no-op edit lossless.
        if (s.configOrigin === 'workspace_settings') {
          const editBtn = document.createElement('button');
          editBtn.textContent = 'edit config';
          editBtn.title = "Edit this server's config in workspace settings";
          editBtn.addEventListener('click', () =>
            showMcpServerForm({ mode: 'edit', server: s }),
          );
          row.append(name, meta, editBtn, btn);
        } else {
          row.append(name, meta, btn);
        }
        list.appendChild(row);
      }
      const row = document.createElement('div');
      const addBtn = document.createElement('button');
      addBtn.textContent = 'add MCP server';
      addBtn.addEventListener('click', () =>
        showMcpServerForm({ mode: 'add' }),
      );
      const reloadBtn = document.createElement('button');
      reloadBtn.textContent = 'reload MCP servers';
      reloadBtn.addEventListener('click', () => reloadMcpServers());
      const refresh = document.createElement('button');
      refresh.textContent = 'refresh';
      refresh.style.marginLeft = '6px';
      refresh.addEventListener('click', () => loadWorkspaceMcp(false));
      row.append(addBtn, reloadBtn, refresh);
      body.append(head, list, row, status);
    } catch (err) {
      body.innerHTML = '';
      status.textContent = 'load failed: ' + err.message;
      body.append(status);
      if (notify) setStatus('workspace MCP load failed: ' + err.message);
    }
  }

  async function toggleMcpServer(server, btn) {
    btn.disabled = true;
    const status = wsSectionStatusEl('ws-mcp-status');
    try {
      // The remove mutation rewrites workspace-scope settings only. For a
      // server defined elsewhere (user/system settings, .mcp.json, an
      // extension) it is a no-op and the reload resurrects the server, so
      // explain instead of issuing it. Daemons that don't report
      // configOrigin keep the legacy remove+reload behavior.
      if (
        !server.disabled &&
        server.configOrigin &&
        server.configOrigin !== 'workspace_settings'
      ) {
        status.textContent =
          '"' +
          server.name +
          '" is defined in ' +
          mcpOriginLabel(server.configOrigin) +
          ' - a workspace-level remove has no effect; remove it on the daemon host (or add a workspace override)';
        btn.disabled = false;
        return;
      }
      // 'set' re-assigns the server; 'remove' deletes the named entry. The
      // daemon rewrites the whole mcpServers map, so a reload follows.
      let payload;
      if (!server.disabled) {
        // #173: removing drops the entry and its env, headers and secrets
        // with it, so it is asked first, by name.
        if (
          !window.confirm(
            'Disable "' +
              server.name +
              '"? Its entry is removed from the workspace settings, ' +
              'including its env, headers and tool lists.',
          )
        ) {
          btn.disabled = false;
          return;
        }
        payload = {
          operation: 'remove',
          name: server.name,
          ...wsTargetBody(),
        };
      } else {
        // #173: the status config is a five-field subset, and 'set'
        // replaces the whole entry, so sending it alone deleted the env,
        // headers, oauth, timeout, trust and tool lists. The stored entry
        // (secrets still redacted, which the daemon restores when saved
        // unchanged) is what the status fields are laid over.
        const stored = await fetchMcpServerConfig(server.name);
        if (stored.source === 'none') {
          status.textContent =
            'could not read the current config of "' +
            server.name +
            '", so nothing was written (enable would replace it with a partial copy); use edit config';
          btn.disabled = false;
          return;
        }
        payload = {
          operation: 'set',
          name: server.name,
          config: { ...(server.config || {}), ...stored.config },
          ...wsTargetBody(),
        };
      }
      // Send the version from the last GET so the gateway can reject a
      // stale write (another writer changed the server list in the
      // window) instead of silently clobbering it.
      if (wsLastData.mcp && wsLastData.mcp.version) {
        payload.baseVersion = wsLastData.mcp.version;
      }
      const res = await fetch('/rc/workspace/mcp/servers', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + token(),
        },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const e = await res.json().catch(() => ({}));
        if (res.status === 409 && e.code === 'stale_base') {
          status.textContent = 'conflict - server list changed, reloading…';
          await loadWorkspaceMcp(false);
          btn.disabled = false;
          setStatus('MCP server list changed by another writer - reloaded');
          return;
        }
        status.textContent =
          res.status === 401 || res.status === 403
            ? 'not authorized - needs an owner token'
            : (e.error || 'change failed') + ' (' + res.status + ')';
        btn.disabled = false;
        return;
      }
      await reloadMcpServers();
      // #173: enabling writes the server's entry; it does not touch the
      // exclusion list, so a server listed there stays off. Said rather
      // than left looking like a success.
      if (server.disabled && wsLastData.mcp) {
        const after = (wsLastData.mcp.servers || []).find(
          (x) => x && x.name === server.name,
        );
        if (after && after.disabled) {
          wsSectionStatusEl('ws-mcp-status').textContent =
            '"' +
            server.name +
            '" is still disabled: it is switched off by a setting this page does not edit (' +
            (after.disabledReason || 'unknown reason') +
            ')';
        }
      }
    } catch (err) {
      status.textContent = 'change failed: ' + err.message;
      btn.disabled = false;
    }
  }

  async function reloadMcpServers() {
    const status = wsSectionStatusEl('ws-mcp-status');
    status.textContent = 'reloading…';
    try {
      const res = await fetch('/rc/workspace/mcp/reload', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + token(),
        },
        body: JSON.stringify(wsTargetBody()),
      });
      if (!res.ok) {
        const e = await res.json().catch(() => ({}));
        status.textContent =
          (e.error || 'reload failed') + ' (' + res.status + ')';
        return;
      }
      status.textContent = 'reloaded';
      await loadWorkspaceMcp(false);
    } catch (err) {
      status.textContent = 'reload failed: ' + err.message;
    }
  }

  // #31 - add / edit MCP server config. Both paths reuse the persisted
  // `set` mutation. The config is a JSON object the operator types: the
  // schema is wide (command/args/env/cwd, url/headers, oauth, tool
  // allowlists, …), so a JSON editor is the only form that cannot lose
  // fields on save. Edit prefills from the REDACTED config
  // (GET /rc/workspace/settings): secrets render as __redacted__, and
  // the daemon restores any value saved unchanged, so an unedited
  // secret round-trips. Status text carries the server name and the
  // operation only - never config values.
  const MCP_CONFIG_HINT =
    'config is the server JSON object - stdio: "command", "args", ' +
    '"env", "cwd"; HTTP: "url" or "httpUrl", "headers"; plus "timeout", ' +
    '"trust", "description", "includeTools", "excludeTools". Written to ' +
    'workspace settings.';
  const MCP_REDACTED_HINT =
    'Secrets are shown as __redacted__ - saving __redacted__ unchanged ' +
    'keeps the current secret; replace it to set a new value.';

  function hideMcpServerForm() {
    const form = $('ws-mcp-form');
    form.hidden = true;
    form.innerHTML = '';
  }

  // Redacted config for `name`, most-specific source first. The
  // settings read returns the full persisted config with secrets
  // redacted; the server-status config is a partial fallback (no
  // env/headers) for daemons without the settings read.
  async function fetchMcpServerConfig(name) {
    try {
      const res = await fetch(wsTargetQuery('/rc/workspace/settings'), {
        headers: { Authorization: 'Bearer ' + token() },
      });
      if (res.ok) {
        const data = await res.json();
        const desc = (
          Array.isArray(data.settings) ? data.settings : []
        ).find((s) => s && s.key === 'mcpServers');
        const ws =
          desc && desc.values && desc.values.workspace
            ? desc.values.workspace[name]
            : undefined;
        if (ws && typeof ws === 'object' && !Array.isArray(ws)) {
          return { config: ws, source: 'workspace settings' };
        }
        const eff =
          desc && desc.values && desc.values.effective
            ? desc.values.effective[name]
            : undefined;
        if (eff && typeof eff === 'object' && !Array.isArray(eff)) {
          return { config: eff, source: 'effective (merged) config' };
        }
      }
    } catch {
      /* fall through to the status-subset fallback */
    }
    return { config: {}, source: 'none' };
  }

  function showMcpServerForm({ mode, server }) {
    hideMcpServerForm();
    const form = $('ws-mcp-form');
    const status = wsSectionStatusEl('ws-mcp-status');
    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.placeholder = 'server name';
    nameInput.style.cssText = 'font-family:monospace;font-size:12px';
    if (mode === 'edit') {
      nameInput.value = server.name;
      nameInput.disabled = true;
      nameInput.title =
        'the name is the settings key - remove and re-add to rename';
    }
    const configText = document.createElement('textarea');
    configText.rows = 10;
    configText.spellcheck = false;
    configText.style.cssText =
      'font-family:monospace;font-size:12px;width:100%';
    configText.value =
      mode === 'edit' ? '' : '{\n  "command": "",\n  "args": []\n}';
    const hint = document.createElement('div');
    hint.style.cssText = 'font-size:12px;opacity:0.6';
    const formStatus = document.createElement('div');
    formStatus.style.cssText = 'font-size:12px;opacity:0.7';
    const save = document.createElement('button');
    save.textContent = mode === 'edit' ? 'save config' : 'add server';
    const cancel = document.createElement('button');
    cancel.textContent = 'cancel';
    cancel.style.marginLeft = '6px';
    cancel.addEventListener('click', () => hideMcpServerForm());
    form.append(nameInput, configText, hint, formStatus, save, cancel);

    if (mode === 'edit') {
      hint.textContent = MCP_CONFIG_HINT;
      formStatus.textContent = 'loading current config…';
      fetchMcpServerConfig(server.name).then(({ config, source }) => {
        if (form.hidden) return; // closed while loading
        configText.value = JSON.stringify(config, null, 2);
        if (source === 'workspace settings') {
          hint.textContent = MCP_CONFIG_HINT + ' ' + MCP_REDACTED_HINT;
          formStatus.textContent = 'prefilled from workspace settings';
        } else {
          hint.textContent =
            MCP_CONFIG_HINT +
            ' Saving writes workspace settings (an override for a ' +
            'server defined elsewhere).';
          formStatus.textContent =
            source === 'none'
              ? 'no current config readable - enter the full config'
              : 'note: prefilled from ' + source + ' (may be partial)';
        }
      });
    } else {
      hint.textContent = MCP_CONFIG_HINT;
    }

    save.addEventListener('click', async () => {
      const serverName = nameInput.value.trim();
      if (!serverName) {
        formStatus.textContent = 'name is required';
        return;
      }
      let config;
      try {
        config = JSON.parse(configText.value);
      } catch {
        // Fixed message on purpose - a parse error can quote a
        // fragment of the config, which may carry a secret.
        formStatus.textContent = 'config is not valid JSON';
        return;
      }
      if (!config || typeof config !== 'object' || Array.isArray(config)) {
        formStatus.textContent = 'config must be a JSON object';
        return;
      }
      save.disabled = true;
      try {
        const payload = {
          operation: 'set',
          name: serverName,
          config,
          ...wsTargetBody(),
        };
        // Send the version from the last GET so the gateway can reject
        // a stale write (another writer changed the server list in the
        // window) instead of silently clobbering it.
        if (wsLastData.mcp && wsLastData.mcp.version) {
          payload.baseVersion = wsLastData.mcp.version;
        }
        const res = await fetch('/rc/workspace/mcp/servers', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + token(),
          },
          body: JSON.stringify(payload),
        });
        if (!res.ok) {
          const e = await res.json().catch(() => ({}));
          if (res.status === 409 && e.code === 'stale_base') {
            // The list changed under us; re-read it so the next save
            // carries the fresh version. Keep the form open.
            status.textContent =
              'conflict - server list changed, reloading…';
            formStatus.textContent =
              'conflict - the server list changed; try saving again';
            await loadWorkspaceMcp(false);
            save.disabled = false;
            return;
          }
          status.textContent =
            res.status === 401 || res.status === 403
              ? 'not authorized - needs an owner token'
              : (e.error || 'save failed') + ' (' + res.status + ')';
          save.disabled = false;
          return;
        }
        status.textContent = 'saved "' + serverName + '" - reloading';
        hideMcpServerForm();
        await reloadMcpServers();
      } catch (err) {
        status.textContent = 'save failed: ' + err.message;
        save.disabled = false;
      }
    });
    form.hidden = false;
  }

  async function loadWorkspaceTools(notify) {
    const body = $('ws-tools-body');
    const status = wsSectionStatusEl('ws-tools-status');
    try {
      const res = await fetch(wsTargetQuery('/rc/workspace/tools'), {
        headers: { Authorization: 'Bearer ' + token() },
      });
      if (!res.ok) {
        const e = await res.json().catch(() => ({}));
        body.innerHTML = '';
        status.textContent =
          res.status === 401 || res.status === 403
            ? 'requires write scope'
            : (e.error || 'load failed') + ' (' + res.status + ')';
        body.append(status);
        return;
      }
      const data = await res.json();
      wsLastData.tools = data;
      const tools = Array.isArray(data.tools) ? data.tools : [];
      body.innerHTML = '';
      const list = document.createElement('div');
      list.style.cssText = 'display:flex;flex-direction:column;gap:6px';
      if (!tools.length) {
        const none = document.createElement('div');
        none.textContent = '(no tools reported)';
        none.style.cssText = 'font-size:12px;opacity:0.5';
        list.appendChild(none);
      }
      const rows = [];
      for (const tool of tools) {
        if (!tool || typeof tool.name !== 'string') continue;
        const row = document.createElement('div');
        row.style.cssText = 'display:flex;align-items:center;gap:8px';
        const name = document.createElement('strong');
        name.textContent = tool.name;
        const note = document.createElement('span');
        note.style.cssText = 'font-size:12px;opacity:0.6';
        const parts = [];
        if (tool.source && tool.source !== 'builtin')
          parts.push(tool.source);
        if (tool.displayName && tool.displayName !== tool.name) {
          parts.push(tool.displayName);
        }
        // #141: three states. An older gateway sends no `state`.
        const state =
          tool.state || (tool.disabled ? 'disabled' : 'enabled');
        const isOn = state === 'on' || state === 'enabled';
        parts.push(
          state === 'optIn'
            ? 'off by default (opt-in)'
            : state === 'disabled'
              ? 'disabled'
              : 'enabled',
        );
        note.textContent = parts.join(' - ');
        row.dataset.state = state;
        const btn = document.createElement('button');
        btn.textContent = isOn ? 'disable' : 'enable';
        btn.addEventListener('click', () =>
          setToolEnabled(tool.name, !isOn, btn),
        );
        row.append(name, note, btn);
        if (tool.optIn && tool.optIn.setting) {
          // The switch is a setting, not the disabled list, and it
          // reaches conversations started after it.
          row.style.flexWrap = 'wrap';
          const gate = document.createElement('span');
          gate.className = 'ws-tool-optin-note';
          gate.style.cssText = 'flex-basis:100%;font-size:12px;opacity:0.6';
          gate.textContent =
            'Switched by ' +
            tool.optIn.setting +
            '. Applies to new conversations; ones already running keep their tools.';
          row.append(gate);
        }
        row.dataset.filter = (
          tool.name +
          ' ' +
          (tool.displayName || '')
        ).toLowerCase();
        list.appendChild(row);
        rows.push(row);
      }
      const addRow = document.createElement('div');
      addRow.style.cssText = 'display:flex;gap:6px';
      const filter = document.createElement('input');
      filter.placeholder = 'filter tools by name';
      filter.style.flex = '1';
      filter.addEventListener('input', () => {
        const q = filter.value.trim().toLowerCase();
        for (const row of rows) {
          row.style.display = row.dataset.filter.includes(q) ? '' : 'none';
        }
      });
      const refresh = document.createElement('button');
      refresh.textContent = 'refresh';
      refresh.addEventListener('click', () => loadWorkspaceTools(false));
      addRow.append(filter, refresh);
      body.append(list, addRow, status);
    } catch (err) {
      body.innerHTML = '';
      status.textContent = 'load failed: ' + err.message;
      body.append(status);
      if (notify) setStatus('workspace tools load failed: ' + err.message);
    }
  }

  async function setToolEnabled(toolName, enabled, btn) {
    btn.disabled = true;
    const status = wsSectionStatusEl('ws-tools-status');
    try {
      const res = await fetch(
        '/rc/workspace/tools/' + encodeURIComponent(toolName) + '/enable',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + token(),
          },
          body: JSON.stringify({ enabled, ...wsTargetBody() }),
        },
      );
      if (!res.ok) {
        const e = await res.json().catch(() => ({}));
        status.textContent =
          res.status === 401 || res.status === 403
            ? 'not authorized - needs an owner token'
            : (e.error || 'change failed') +
              ' (' +
              res.status +
              ')' +
              (e.code === 'unknown_tool' ? ' - check the tool name' : '');
        btn.disabled = false;
        return;
      }
      const done = await res.json().catch(() => ({}));
      status.textContent =
        'tool ' +
        toolName +
        (enabled ? ' enabled' : ' disabled') +
        (done && done.optIn && done.optIn.note
          ? '. ' + done.optIn.note
          : '');
      await loadWorkspaceTools(false); // re-read catalog
    } catch (err) {
      status.textContent = 'change failed: ' + err.message;
      btn.disabled = false;
    }
  }

  // -- Workspace files (add-capability-parity #107) --------------------
  // The gateway always mounts these four reads, so the gateway cannot say
  // whether they answer; only the daemon can. The gate therefore reads the
  // daemon's own list, passed through verbatim under remoteControl.daemon
  // (#96), rather than the gateway's static workspaceControl block.

  return {
    fetchWorkspaceTrust,
    loadPermDecisions,
    loadPermOverlays,
    loadPermRules,
    loadWorkspaceConfigApprovals,
    loadWorkspaceList,
    loadWorkspaceMcp,
    loadWorkspaceTools,
    loadWorkspaceTrust,
    permRulesGate,
    permRulesStatusEl,
    renderPermDecisionsSection,
    renderPermOverlaysSection,
    renderPermRulesSection,
    renderWsSectionPlaceholder,
    renderWsTargetLabels,
    renderWsTargetSelector,
    setWsTarget,
    wsConfigApprovalsHeldCount,
    wsSectionStatusEl,
    wsTargetBody,
    wsTargetQuery,
  };
  });
})();
