/* Tokens, session tree/import, push prefs/digest, cross-session search, shares, commands, and snooze. */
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

  register('access-search', function (ctx) {
  const {
    $,
    TOKEN_ID_KEY,
    aggTimeoutMs,
    daemonPill,
    describeFailure,
    failureDetailLine,
    failureOf,
    manifestDaemons,
    moreFacts,
    noteConversationSwitch,
    openConversationById,
    openListSearch,
    peerErrorLabel,
    relTime,
    setStatus,
    token,
  } = ctx;

  // Token management (cycle 56): GET /rc/tokens list + DELETE revoke. The
  // first UI with a mutating action. Rows are built with createElement +
  // textContent (a server-set `label`/`scopes` can't inject markup) -
  // mirrors renderPermissionCard, never innerHTML. Self-contained.
  async function revokeToken(id, row, btn) {
    // #173: the page's own token is the one it signs in with.
    const own = id === localStorage.getItem(TOKEN_ID_KEY);
    if (
      !window.confirm(
        own
          ? 'Revoke the token this device signs in with? This page is signed out and has to pair again.'
          : 'Revoke token ' + id + '? Whatever uses it stops working.',
      )
    )
      return;
    btn.disabled = true;
    try {
      const res = await fetch('/rc/tokens/' + encodeURIComponent(id), {
        method: 'DELETE',
        headers: { Authorization: 'Bearer ' + token() },
      });
      if (res.status === 204) row.textContent = 'revoked: ' + id;
      else if (res.status === 404) row.textContent = 'already gone: ' + id;
      else {
        btn.disabled = false;
        setStatus(
          describeFailure(res, await res.json().catch(() => null), 'revoking the token'),
        );
      }
    } catch (e) {
      btn.disabled = false;
      setStatus(failureOf(e, 'revoking'));
    }
  }
  $('list-tokens').onclick = async () => {
    if (!token()) return setStatus('pair first');
    const out = $('tokens');
    out.textContent = 'loading…';
    try {
      const res = await fetch('/rc/tokens', {
        headers: { Authorization: 'Bearer ' + token() },
      });
      if (!res.ok) {
        out.textContent =
          res.status === 401 || res.status === 403
            ? 'not authorized - needs an owner token'
            : describeFailure(res, await res.json().catch(() => null), 'the list');
        return;
      }
      const list = await res.json();
      // #187: More's Paired devices and tokens row counts them.
      moreFacts.tokens = Array.isArray(list) ? list.length : 0;
      out.textContent = '';
      if (!Array.isArray(list) || list.length === 0) {
        out.textContent = '(no tokens)';
        return;
      }
      for (const t of list) {
        const row = document.createElement('div');
        row.className = 'token-row';
        const info = document.createElement('span');
        info.textContent =
          (t.label || 'unnamed') +
          '  [' +
          (t.scopes || []).join(',') +
          ']  ' +
          t.id +
          (t.id === localStorage.getItem(TOKEN_ID_KEY)
            ? '  (this device)'
            : '');
        const btn = document.createElement('button');
        btn.textContent = 'Revoke';
        btn.onclick = () => revokeToken(t.id, row, btn);
        row.appendChild(info);
        row.appendChild(btn);
        out.appendChild(row);
      }
    } catch (e) {
      out.textContent = failureOf(e, 'the list');
    }
  };

  // Session fork tree (cycle 57): GET /rc/sessions (cycle 50) returns a FLAT
  // list with a forward forks[] index; render it as an indented text tree.
  // A node not appearing in any forks[] is top-level (a true root or an
  // orphan whose parent isn't listed). A `visited` set guards a hand-crafted
  // cycle (the server's lineage walk is acyclic by construction, but the
  // renderer must never loop). textContent-only (ids are server hex).
  function buildSessionTree(sessions, truncated) {
    const byId = new Map(sessions.map((s) => [s.sessionId, s]));
    const isChild = new Set();
    for (const s of sessions) for (const f of s.forks || []) isChild.add(f);
    const lines = [];
    const visited = new Set();
    const walk = (s, depth) => {
      if (!s || visited.has(s.sessionId)) return;
      visited.add(s.sessionId);
      const orphan =
        s.parentSessionId && !byId.has(s.parentSessionId)
          ? ' (forked from ' + s.parentSessionId + ', not listed)'
          : '';
      // Show the human title (cycle 85) when set, with an "(auto)" marker
      // for an auto-generated title vs a manual /rename (cycle 95);
      // textContent-safe (the whole tree string renders via textContent).
      const title = s.title
        ? ' - ' + s.title + (s.titleSource === 'auto' ? ' (auto)' : '')
        : '';
      lines.push(
        '  '.repeat(depth) +
          (depth ? '└ ' : '') +
          s.sessionId +
          title +
          orphan,
      );
      for (const f of s.forks || []) walk(byId.get(f), depth + 1);
    };
    for (const s of sessions) if (!isChild.has(s.sessionId)) walk(s, 0);
    // Any node not reached (e.g. only reachable via a cycle) - list flat.
    for (const s of sessions) if (!visited.has(s.sessionId)) walk(s, 0);
    if (truncated) lines.push('… list truncated (scan cap hit)');
    return lines.length ? lines.join('\n') : '(no sessions)';
  }
  $('list-sessions').onclick = async () => {
    if (!token()) return setStatus('pair first');
    const out = $('sessions');
    out.textContent = 'loading…';
    try {
      const res = await fetch('/rc/sessions', {
        headers: { Authorization: 'Bearer ' + token() },
      });
      if (!res.ok) {
        out.textContent =
          res.status === 401 || res.status === 403
            ? 'not authorized - needs an owner token'
            : res.status === 502
              ? 'no workspace (daemon unavailable)'
              : describeFailure(res, await res.json().catch(() => null), 'the list');
        return;
      }
      const body = await res.json();
      const sessions = Array.isArray(body.sessions) ? body.sessions : [];
      // #187: More's All sessions row counts what this read returned.
      moreFacts.sessions = body.truncated
        ? sessions.length + '+'
        : sessions.length;
      out.textContent = buildSessionTree(sessions, !!body.truncated);
    } catch (e) {
      out.textContent = failureOf(e, 'the list');
    }
  };

  // #321/#334: resumable session ZIP preview & import (owner-only).
  let stagedImport = null;

  function canImportBundleFiles() {
    if (
      typeof ctx.daemonHasFeature === 'function' &&
      ctx.daemonHasFeature('workspace_session_import_files_v1')
    ) {
      return true;
    }
    return !!(
      ctx.caps &&
      ctx.caps.remoteControl &&
      ctx.caps.remoteControl.sessionBundleImportFiles === true
    );
  }

  function clearStagedImport(clearStatus) {
    stagedImport = null;
    const previewEl = $('session-import-preview');
    const filesEl = $('session-import-preview-files');
    const titleEl = $('session-import-preview-title');
    const metaEl = $('session-import-preview-meta');
    const cb = $('session-import-include-files');
    const noteEl = $('session-import-files-note');
    if (previewEl) previewEl.hidden = true;
    if (filesEl) {
      filesEl.textContent = '';
      filesEl.hidden = true;
    }
    if (titleEl) titleEl.textContent = '';
    if (metaEl) metaEl.textContent = '';
    if (cb) {
      cb.checked = false;
      cb.disabled = true;
    }
    if (noteEl) {
      noteEl.textContent = '';
      noteEl.hidden = true;
    }
    if (clearStatus && $('session-import-status')) {
      $('session-import-status').textContent = '';
      $('session-import-status').hidden = true;
    }
  }

  function renderImportPreview(summary) {
    const previewEl = $('session-import-preview');
    const titleEl = $('session-import-preview-title');
    const metaEl = $('session-import-preview-meta');
    const filesEl = $('session-import-preview-files');
    const cb = $('session-import-include-files');
    const noteEl = $('session-import-files-note');
    if (!previewEl) return;

    const artifacts = Array.isArray(summary && summary.artifacts)
      ? summary.artifacts
      : [];
    const includedArtifacts = artifacts.filter(
      (a) => a && a.status === 'included',
    );
    const title =
      summary && typeof summary.title === 'string' && summary.title.trim()
        ? summary.title
        : '(untitled session)';
    const sourceId =
      summary && typeof summary.sourceSessionId === 'string'
        ? summary.sourceSessionId
        : 'unknown';
    const mode =
      summary && typeof summary.artifactMode === 'string'
        ? summary.artifactMode
        : 'excluded';

    if (titleEl) titleEl.textContent = title;
    if (metaEl) {
      metaEl.textContent =
        'Source: ' +
        sourceId +
        ' | Files: ' +
        mode +
        ' (' +
        includedArtifacts.length +
        '/' +
        artifacts.length +
        ' included)';
    }
    if (filesEl) {
      filesEl.textContent = '';
      for (const a of artifacts) {
        if (!a || typeof a !== 'object') continue;
        const li = document.createElement('li');
        const label =
          (typeof a.relativePath === 'string' && a.relativePath) ||
          (typeof a.title === 'string' && a.title) ||
          (typeof a.artifactId === 'string' && a.artifactId) ||
          'file';
        const st = typeof a.status === 'string' ? a.status : 'unknown';
        li.textContent = label + ' [' + st + ']';
        filesEl.appendChild(li);
      }
      filesEl.hidden = filesEl.childNodes.length === 0;
    }

    const importFilesCap = canImportBundleFiles();
    const canRestore = includedArtifacts.length > 0 && importFilesCap;
    if (cb) {
      cb.checked = false;
      cb.disabled = !canRestore;
    }
    if (noteEl) {
      if (includedArtifacts.length === 0) {
        noteEl.textContent = 'No restorable files are included in this bundle.';
      } else if (!importFilesCap) {
        noteEl.textContent =
          'Daemon does not support restoring session files (history-only import available).';
      } else {
        noteEl.textContent =
          includedArtifacts.length +
          ' included file' +
          (includedArtifacts.length === 1 ? '' : 's') +
          ' can be restored into the workspace.';
      }
      noteEl.hidden = false;
    }
    previewEl.hidden = false;
  }

  function formatImportArtifactsSummary(artifacts) {
    if (!Array.isArray(artifacts) || artifacts.length === 0) return '';
    let restored = 0;
    let omitted = 0;
    for (const a of artifacts) {
      const st = a && typeof a.status === 'string' ? a.status : '';
      if (st === 'restored' || st === 'included' || st === 'written') {
        restored += 1;
      } else {
        omitted += 1;
      }
    }
    return (
      ' Files: ' +
      restored +
      ' restored, ' +
      omitted +
      ' omitted (' +
      artifacts.length +
      ' total).'
    );
  }

  async function executeStagedImport() {
    if (!stagedImport || !token()) return;
    const btn = $('session-import-btn');
    const confirmBtn = $('session-import-confirm');
    const statusEl = $('session-import-status');
    const cb = $('session-import-include-files');
    const includeFiles = !!(cb && cb.checked && !cb.disabled);
    const { file, bytes } = stagedImport;
    if (btn) btn.disabled = true;
    if (confirmBtn) confirmBtn.disabled = true;
    if (statusEl) {
      statusEl.hidden = false;
      statusEl.textContent = 'Importing ' + file.name + '...';
    }
    try {
      const idem =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : 'imp-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
      const headers = {
        Authorization: 'Bearer ' + token(),
        'Content-Type': 'application/zip',
        'Idempotency-Key': idem,
        'X-Filename': file.name,
      };
      if (ctx.pastConvosCwd) headers['X-Workspace-Cwd'] = ctx.pastConvosCwd;
      const qs = includeFiles ? '?includeArtifacts=1' : '';
      const res = await fetch('/rc/sessions/import' + qs, {
        method: 'POST',
        headers,
        body: bytes,
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        if (statusEl) {
          statusEl.textContent =
            res.status === 401 || res.status === 403
              ? 'Import requires an owner token.'
              : 'Import failed: ' +
                String((body && (body.error || body.code)) || res.status);
        }
        return;
      }
      if (body && body.status === 'failed') {
        if (statusEl) {
          statusEl.textContent =
            'Import failed: ' +
            String(
              (body.error && (body.error.message || body.error.code)) ||
                'unknown error',
            );
        }
        return;
      }
      const sid =
        body && typeof body.sessionId === 'string' ? body.sessionId : '';
      const ws =
        body && typeof body.workspaceCwd === 'string'
          ? body.workspaceCwd
          : '';
      const artSummary = formatImportArtifactsSummary(body && body.artifacts);
      clearStagedImport(false);
      if (statusEl) {
        statusEl.hidden = false;
        statusEl.textContent =
          'Imported' +
          (sid ? ' session ' + sid : ' bundle') +
          (ws ? ' into ' + ws : '') +
          '.' +
          artSummary;
      }
      if (typeof $('list-sessions').onclick === 'function') {
        void $('list-sessions').onclick();
      }
      if (typeof window.loadPastConversations === 'function') {
        void window.loadPastConversations(ctx.pastConvosCwd);
      }
    } catch (e) {
      if (statusEl) {
        statusEl.textContent =
          'Import failed: ' + (e && e.message ? e.message : 'network error');
      }
    } finally {
      if (btn) btn.disabled = false;
      if (confirmBtn) confirmBtn.disabled = false;
    }
  }

  $('session-import-btn').addEventListener('click', () => {
    if (!token()) return setStatus('pair first');
    $('session-import-file').value = '';
    $('session-import-file').click();
  });
  if ($('session-import-confirm')) {
    $('session-import-confirm').addEventListener('click', () => {
      void executeStagedImport();
    });
  }
  if ($('session-import-cancel')) {
    $('session-import-cancel').addEventListener('click', () => {
      clearStagedImport(true);
    });
  }
  $('session-import-file').addEventListener('change', async (ev) => {
    const input = ev.target;
    const file = input && input.files && input.files[0];
    if (!file || !token()) return;
    const btn = $('session-import-btn');
    const statusEl = $('session-import-status');
    clearStagedImport(false);
    btn.disabled = true;
    statusEl.hidden = false;
    statusEl.textContent = 'Inspecting ' + file.name + '...';
    try {
      const bytes = await file.arrayBuffer();
      const res = await fetch('/rc/sessions/import/preview', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token(),
          'Content-Type': 'application/zip',
        },
        body: bytes,
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        statusEl.textContent =
          res.status === 401 || res.status === 403
            ? 'Import requires an owner token.'
            : 'Preview failed: ' +
              String((body && (body.error || body.code)) || res.status);
        return;
      }
      stagedImport = { file, bytes, summary: body };
      renderImportPreview(body);
      statusEl.textContent = '';
      statusEl.hidden = true;
    } catch (e) {
      statusEl.textContent =
        'Preview failed: ' + (e && e.message ? e.message : 'network error');
    } finally {
      btn.disabled = false;
      input.value = '';
    }
  });


  // Send test push (cycle 73): POST /rc/push/test (OWNER) fans a synthetic
  // task.completed to the caller's OWN subscriptions. `sent` is the count
  // ATTEMPTED (delivery is best-effort). textContent-only.
  $('test-push-btn').onclick = async () => {
    const out = $('test-push-result');
    if (!token()) {
      out.textContent = ' pair first';
      return;
    }
    out.textContent = ' sending…';
    try {
      const res = await fetch('/rc/push/test', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + token(),
        },
        body: JSON.stringify({}),
      });
      if (!res.ok) {
        out.textContent =
          res.status === 401 || res.status === 403
            ? ' not authorized - needs an owner token'
            : ' ' + describeFailure(res, await res.json().catch(() => null), 'the test notification');
        return;
      }
      const b = await res.json();
      out.textContent = ' test push sent to ' + b.sent + ' subscription(s)';
    } catch (e) {
      out.textContent = ' ' + failureOf(e, 'the test notification');
    }
  };

  // Push preferences (cycle 58): GET /rc/push/subscriptions?all=true
  // (OWNER) + PATCH /rc/push/subscriptions/:id. The /ui is an owner
  // console, so an OWNER token's OWN subscriptions are ~always empty
  // (push targets the phone, not this laptop) -> list ?all=true. The raw
  // `endpoint` is a sensitive capability URL and is NEVER rendered. Only
  // the unambiguous quietHours + maxPerHour are editable here; the prefs
  // kind-allowlist is shown read-only (prefs:[]="mute all" vs
  // prefs:null="receive all" is a footgun deferred to a future toggle).
  // createElement + textContent / input.value only (server fields are
  // hex/enum/number) - never innerHTML.
  function subRow(s) {
    const row = document.createElement('div');
    row.className = 'token-row';
    const head = document.createElement('div');
    // Guard a hand-corrupted store: a bad createdAt must degrade THIS row,
    // not throw and blank the whole list (the loop runs inside one try).
    const d = new Date(s.createdAt);
    const date = Number.isNaN(d.getTime())
      ? '?'
      : d.toISOString().slice(0, 16);
    head.textContent = s.id + '  created ' + date;
    // Prefs kind-allowlist editor (cycle 60). KNOWN_PUSH_KINDS mirrors the
    // notifier's KIND_SCOPES (src/webpush/notifier.ts) as a UI constant.
    // The explicit all-vs-custom toggle resolves the prefs:[] (mute all)
    // vs prefs:null (receive all) footgun: a mute is ONLY ever an explicit
    // Custom + nothing-checked choice, never a silent deselect side effect.
    const prefsBox = document.createElement('div');
    const mode = document.createElement('select');
    for (const [val, lbl] of [
      ['all', 'Receive all'],
      ['custom', 'Custom'],
    ]) {
      const o = document.createElement('option');
      o.value = val;
      o.textContent = lbl;
      mode.appendChild(o);
    }
    const kinds = document.createElement('span');
    const boxes = {};
    for (const k of ['permission.required', 'task.completed']) {
      const lbl = document.createElement('label');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      boxes[k] = cb;
      lbl.appendChild(cb);
      lbl.appendChild(document.createTextNode(' ' + k + ' '));
      kinds.appendChild(lbl);
    }
    const isCustom = Array.isArray(s.prefs);
    mode.value = isCustom ? 'custom' : 'all';
    if (isCustom)
      for (const k of Object.keys(boxes))
        boxes[k].checked = s.prefs.includes(k);
    kinds.style.display = isCustom ? '' : 'none';
    mode.onchange = () => {
      kinds.style.display = mode.value === 'custom' ? '' : 'none';
    };
    prefsBox.appendChild(mode);
    prefsBox.appendChild(kinds);
    const qh = s.quietHours || {};
    const from = document.createElement('input');
    from.placeholder = 'from HH:MM';
    from.value = qh.from || '';
    const to = document.createElement('input');
    to.placeholder = 'to HH:MM';
    to.value = qh.to || '';
    const tz = document.createElement('input');
    tz.placeholder = 'IANA timezone';
    tz.value = qh.timezone || '';
    const max = document.createElement('input');
    max.type = 'number';
    max.placeholder = 'maxPerHour';
    max.value = s.maxPerHour != null ? String(s.maxPerHour) : '';
    const note = document.createElement('span');
    const save = document.createElement('button');
    save.textContent = 'Save';
    save.onclick = () =>
      saveSub(s.id, { from, to, tz, max, mode, boxes }, save, note);
    const unsub = document.createElement('button');
    unsub.textContent = 'Unsubscribe';
    unsub.onclick = () => unsubscribeSub(s.id, row, unsub);
    for (const el of [head, prefsBox, from, to, tz, max, save, unsub, note])
      row.appendChild(el);
    return row;
  }
  // Cycle 59: OWNER prunes a subscription via the existing DELETE route
  // (owner scope bypasses ownership). Mirrors cycle-56 revokeToken: disable
  // sync before the await, collapse the row to text on success (destroys
  // the detached buttons -> no dangling handler), re-enable on error.
  async function unsubscribeSub(id, row, btn) {
    if (
      !window.confirm(
        'Unsubscribe ' + id + '? That device stops getting notifications.',
      )
    )
      return;
    btn.disabled = true;
    try {
      const res = await fetch(
        '/rc/push/subscriptions/' + encodeURIComponent(id),
        {
          method: 'DELETE',
          headers: { Authorization: 'Bearer ' + token() },
        },
      );
      if (res.status === 204) row.textContent = 'unsubscribed: ' + id;
      else if (res.status === 404) row.textContent = 'already gone: ' + id;
      else {
        btn.disabled = false;
        setStatus(
          describeFailure(res, await res.json().catch(() => null), 'unsubscribing'),
        );
      }
    } catch (e) {
      btn.disabled = false;
      setStatus(failureOf(e, 'unsubscribing'));
    }
  }
  async function saveSub(id, fields, btn, note) {
    const f = fields.from.value.trim();
    const t = fields.to.value.trim();
    const z = fields.tz.value.trim();
    const m = fields.max.value.trim();
    // All three quiet-hours inputs blank -> clear (null); otherwise send
    // verbatim so the backend's parseTimeOfDay validates a partial window
    // and the 400 surfaces (vs the UI silently dropping the field).
    const quietHours =
      !f && !t && !z ? null : { from: f, to: t, timezone: z };
    const maxPerHour = m === '' ? null : Number(m);
    // prefs (cycle 60): mode 'all' -> null (clear = receive all); 'custom'
    // -> the checked kinds (possibly [] = an EXPLICIT mute, never a silent
    // one). Sent alongside quietHours/maxPerHour; backend applies each.
    const prefs =
      fields.mode.value === 'all'
        ? null
        : Object.keys(fields.boxes).filter((k) => fields.boxes[k].checked);
    btn.disabled = true;
    note.textContent = ' saving…';
    try {
      const res = await fetch(
        '/rc/push/subscriptions/' + encodeURIComponent(id),
        {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + token(),
          },
          body: JSON.stringify({ prefs, quietHours, maxPerHour }),
        },
      );
      if (res.ok) {
        note.textContent = ' saved';
      } else {
        let code = res.status;
        try {
          const body = await res.json();
          if (body && body.code) code = body.code;
        } catch {
          /* non-JSON error body */
        }
        note.textContent = ' failed: ' + code;
      }
    } catch (e) {
      note.textContent = ' ' + failureOf(e, 'the request');
    } finally {
      btn.disabled = false;
    }
  }
  $('list-subs').onclick = async () => {
    if (!token()) return setStatus('pair first');
    const out = $('subs');
    out.textContent = 'loading…';
    try {
      const res = await fetch('/rc/push/subscriptions?all=true', {
        headers: { Authorization: 'Bearer ' + token() },
      });
      if (!res.ok) {
        out.textContent =
          res.status === 401 || res.status === 403
            ? 'not authorized - needs an owner token'
            : res.status === 404
              ? 'push not configured on this gateway'
              : describeFailure(res, await res.json().catch(() => null), 'the list');
        return;
      }
      const body = await res.json();
      const subs = Array.isArray(body.subscriptions)
        ? body.subscriptions
        : [];
      out.textContent = '';
      if (subs.length === 0) {
        out.textContent = '(no subscriptions)';
        return;
      }
      for (const s of subs) out.appendChild(subRow(s));
    } catch (e) {
      out.textContent = failureOf(e, 'the list');
    }
  };

  // Cross-session search (cycle 61): consumer of the OWNER-only GET
  // /rc/search (an earlier cycle's backend: query operators, snippets,
  // recency sort, timeout). THE riskiest line is rendering hit.snippet -
  // it is arbitrary transcript text (user/model/tool), so it goes through
  // textContent ONLY (never innerHTML), like every other server field.
  // #173: where another daemon opens a conversation named by id: its own
  // page, on the deep link (/ui/ serves no per-session path).
  function openOnDaemonUrl(daemonUrl, sessionId) {
    return (
      daemonUrl.replace(/\/+$/, '') +
      '/ui/?session=' +
      encodeURIComponent(sessionId)
    );
  }
  // #173: `daemon` is the manifest entry the hit came from, or undefined
  // for this gateway's own.
  function searchHitRow(h, daemon) {
    const row = document.createElement('div');
    // Dedicated column layout (not .token-row's space-between flex) so the
    // snippet sits BENEATH the header and a long unbroken snippet wraps.
    row.className = 'search-row';
    const head = document.createElement('div');
    // Multi-daemon fan-out (spec 4.7): tag each hit with its source
    // daemon. Omitted for the local (origin) daemon - its results stay
    // authoritative and render exactly as before.
    if (daemon) head.appendChild(daemonPill(daemon.name));
    const label = document.createElement('span');
    label.textContent = h.kind + '  ' + h.ts + '  ' + h.sessionId;
    // Open (cycle 65): reuse the existing watch panel - hand straight to
    // startWatch so the hit's session streams.
    const open = document.createElement('button');
    open.textContent = 'Open';
    open.onclick = () => {
      // #173: the hit names no folder, so the open goes the way a deep link
      // does (find the folder and resume, else replay from 0) rather than
      // startWatch with no cursor, which blanked the transcript and
      // replayed nothing. Nothing is torn down first: startWatch replaces
      // the live stream itself, and a stop here left the page empty while
      // the probe was still reading.
      if (daemon) {
        // Another daemon's conversation lives on that daemon: this page
        // would watch the id on THIS gateway (a 404) after tearing down
        // the current watch. Its own page opens it from the deep link.
        location.assign(openOnDaemonUrl(daemon.url, h.sessionId));
        return;
      }
      if (!token()) return setStatus('pair first');
      noteConversationSwitch();
      void openConversationById(h.sessionId);
    };
    head.appendChild(label);
    head.appendChild(open);
    const snip = document.createElement('div');
    snip.textContent = h.snippet; // transcript text -> textContent (XSS-safe)
    row.appendChild(head);
    row.appendChild(snip);
    return row;
  }
  // Monotonic guard: a slow earlier search must not clobber a newer one's
  // results (last-issued wins, not last-to-resolve).
  let searchSeq = 0;
  let searchStreamAbort = null;
  function searchStreamHitRow(ev) {
    const row = document.createElement('div');
    row.className = 'search-row';
    const head = document.createElement('div');
    const wsCwd = typeof ev.workspaceCwd === 'string' ? ev.workspaceCwd : '';
    if (wsCwd) {
      const pill = document.createElement('span');
      pill.className = 'search-stream-ws';
      pill.textContent = wsCwd.replace(/\/+$/, '').split('/').pop() || wsCwd;
      pill.title = wsCwd;
      head.appendChild(pill);
    }
    const sess = ev.session && typeof ev.session === 'object' ? ev.session : {};
    const sid = typeof sess.sessionId === 'string' ? sess.sessionId : '';
    const title =
      (typeof sess.displayName === 'string' && sess.displayName) || sid;
    const label = document.createElement('span');
    label.textContent =
      (ev.type === 'metadata_hits' ? 'title  ' : 'content  ') + title;
    head.appendChild(label);
    if (sid) {
      const open = document.createElement('button');
      open.type = 'button';
      open.textContent = 'Open';
      open.onclick = () => {
        if (!token()) return setStatus('pair first');
        noteConversationSwitch();
        void openConversationById(sid);
      };
      head.appendChild(open);
    }
    row.appendChild(head);
    if (typeof ev.snippet === 'string' && ev.snippet) {
      const snip = document.createElement('div');
      snip.textContent = ev.snippet;
      row.appendChild(snip);
    }
    return row;
  }
  async function runSearchStream(q, seq, out) {
    if (searchStreamAbort) {
      try {
        searchStreamAbort.abort();
      } catch {
        /* ignore */
      }
    }
    const controller = new AbortController();
    searchStreamAbort = controller;
    out.textContent = '';
    const statusLine = document.createElement('div');
    statusLine.textContent = 'Streaming across workspaces...';
    out.appendChild(statusLine);
    const listBox = document.createElement('div');
    out.appendChild(listBox);
    const notesBox = document.createElement('div');
    notesBox.className = 'ops-note';
    out.appendChild(notesBox);
    let hitCount = 0;
    const seenKeys = new Set();
    const wsNotes = [];
    try {
      const res = await fetch('/rc/sessions/search/stream', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token(),
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify({ q, maxResults: 50 }),
        signal: controller.signal,
      });
      if (seq !== searchSeq) return;
      if (!res.ok) {
        const b = await res.json().catch(() => null);
        statusLine.textContent =
          res.status === 401 || res.status === 403
            ? 'not authorized - needs an owner token'
            : 'stream search failed: ' +
              String((b && (b.error || b.code)) || res.status);
        return;
      }
      if (!res.body) {
        statusLine.textContent = 'stream search failed: empty response';
        return;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      const handleFrame = (rawFrame) => {
        if (seq !== searchSeq) return;
        const lines = rawFrame.split(/\r?\n/);
        let evName = 'message';
        const dataLines = [];
        for (const line of lines) {
          if (line.startsWith('event:')) {
            evName = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trimStart());
          }
        }
        if (!dataLines.length) return;
        let payload;
        try {
          payload = JSON.parse(dataLines.join('\n'));
        } catch {
          return;
        }
        const type =
          (payload && typeof payload.type === 'string' && payload.type) ||
          evName;
        if (type === 'start') {
          const total = Number(payload.totalWorkspaces) || 0;
          statusLine.textContent =
            'Searching ' +
            total +
            ' workspace' +
            (total === 1 ? '' : 's') +
            '...';
        } else if (type === 'progress') {
          const done = Number(payload.completedWorkspaces) || 0;
          const total = Number(payload.totalWorkspaces) || 0;
          statusLine.textContent =
            hitCount +
            ' hit' +
            (hitCount === 1 ? '' : 's') +
            ' (' +
            String(payload.stage || 'search') +
            ' ' +
            done +
            '/' +
            total +
            ')...';
        } else if (type === 'metadata_hits' || type === 'content_hit') {
          const sid =
            payload.session && typeof payload.session.sessionId === 'string'
              ? payload.session.sessionId
              : '';
          const key =
            type +
            '\n' +
            String(payload.workspaceCwd || '') +
            '\n' +
            sid +
            '\n' +
            String(payload.snippet || '');
          if (seenKeys.has(key)) return;
          seenKeys.add(key);
          hitCount += 1;
          listBox.appendChild(searchStreamHitRow({ ...payload, type }));
          statusLine.textContent =
            hitCount + ' hit' + (hitCount === 1 ? '' : 's') + ' (streaming...)';
        } else if (type === 'workspace_done') {
          if (payload.error && payload.error.message) {
            wsNotes.push(
              String(payload.workspaceCwd || 'workspace') +
                ': ' +
                String(payload.error.message),
            );
            notesBox.textContent = wsNotes.join(' · ');
          }
        } else if (type === 'error') {
          wsNotes.push(String(payload.message || payload.code || 'stream error'));
          notesBox.textContent = wsNotes.join(' · ');
        } else if (type === 'done') {
          statusLine.textContent =
            hitCount +
            ' hit' +
            (hitCount === 1 ? '' : 's') +
            ' across workspaces';
        }
      };
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (seq !== searchSeq) {
          void reader.cancel().catch(() => {});
          return;
        }
        buf += decoder.decode(value, { stream: true });
        const parts = buf.split(/\r?\n\r?\n/);
        buf = parts.pop() || '';
        for (const part of parts) {
          if (part.trim()) handleFrame(part);
        }
      }
      if (buf.trim()) handleFrame(buf);
      if (seq === searchSeq) {
        statusLine.textContent =
          hitCount +
          ' hit' +
          (hitCount === 1 ? '' : 's') +
          ' across workspaces';
        if (hitCount === 0 && listBox.childNodes.length === 0) {
          const none = document.createElement('div');
          none.textContent = '(no hits)';
          listBox.appendChild(none);
        }
      }
    } catch (e) {
      if (e && e.name === 'AbortError') return;
      if (seq === searchSeq) {
        statusLine.textContent = failureOf(e, 'the search stream');
      }
    } finally {
      if (searchStreamAbort === controller) searchStreamAbort = null;
    }
  }
  async function runSearch() {
    if (!token()) return setStatus('pair first');
    const q = $('search-q').value.trim();
    const out = $('search-results');
    if (!q) {
      out.textContent = '(enter a query)';
      return;
    }
    const seq = ++searchSeq;
    if ($('search-mode-stream') && $('search-mode-stream').checked) {
      return runSearchStream(q, seq, out);
    }
    if (searchStreamAbort) {
      try {
        searchStreamAbort.abort();
      } catch {
        /* ignore */
      }
      searchStreamAbort = null;
    }
    const kind = $('search-kind').value;
    out.textContent = 'searching…';
    try {
      const params = new URLSearchParams({ q, kind, limit: '50' });
      // Optional time-range bounds (cycle 87, surfaces the cycle-79 backend
      // ?since/?until). A datetime-local value is tz-less local time; resolve
      // it against the CLIENT's tz and send unambiguous UTC ISO so a phone in
      // another tz than the workstation filters by the instant the user meant
      // (raw send would have the server's Date.parse assume its own tz).
      const since = $('search-since').value;
      const until = $('search-until').value;
      if (since) params.set('since', new Date(since).toISOString());
      if (until) params.set('until', new Date(until).toISOString());
      // Opt-in BM25 ranked mode (slice 2). The server reports the EFFECTIVE
      // mode in body.mode - a requested rank that's unavailable falls back
      // to the scan, so the footer reflects what actually ran.
      if ($('search-rank').checked) params.set('rank', 'bm25');
      const res = await fetch('/rc/search?' + params.toString(), {
        headers: { Authorization: 'Bearer ' + token() },
      });
      if (seq !== searchSeq) return; // a newer search superseded this one
      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          out.textContent = 'not authorized - needs an owner token';
        } else if (res.status === 503) {
          out.textContent = 'search timed out (narrow the query)';
        } else {
          let code = res.status;
          try {
            const b = await res.json();
            if (b && b.code) code = b.code;
          } catch {
            /* non-JSON error body */
          }
          out.textContent = 'search failed: ' + code;
        }
        return;
      }
      const body = await res.json();
      if (seq !== searchSeq) return; // superseded during body parse
      const hits = Array.isArray(body.hits) ? body.hits : [];
      out.textContent = '';
      const footer = document.createElement('div');
      footer.textContent =
        hits.length +
        ' hits in ' +
        (body.elapsedMs || 0) +
        'ms' +
        (body.mode === 'bm25' ? ' (ranked)' : '') +
        (body.truncated ? ' (truncated)' : '');
      out.appendChild(footer);
      if (hits.length === 0) {
        const none = document.createElement('div');
        none.textContent = '(no hits)';
        out.appendChild(none);
      } else {
        for (const h of hits) out.appendChild(searchHitRow(h));
      }
      // add-multi-workspace-client task 4.8 (spec 4.7): opt-in fan-out to
      // the OTHER daemons in the registry - PARALLEL (Promise.allSettled,
      // so one dead/slow daemon never blocks the section), each hit row
      // tagged with its daemon name (pill), one footer note per daemon
      // ("B: 0 hits" / failure state). NO merged global ranking (spec
      // 4.7); the local results above stay authoritative. Per-daemon
      // fetch capped by aggTimeoutMs (spec 4.6 config; default 5 s).
      if ($('search-all-daemons').checked) {
        const other = manifestDaemons().filter(
          (d) => new URL(d.url).origin !== location.origin,
        );
        if (other.length > 0) {
          const head = document.createElement('div');
          head.textContent = '- other daemons -';
          head.style.marginTop = '8px';
          out.appendChild(head);
          // The mapper never rejects (network/CORS/timeout are classified
          // inside), so allSettled is belt-and-braces for the section.
          const settled = await Promise.allSettled(
            other.map(async (d) => {
              const base = d.url.replace(/\/+$/, '');
              try {
                const p2 = new URLSearchParams({ q, kind, limit: '10' });
                const res2 = await fetch(
                  base + '/rc/search?' + p2.toString(),
                  {
                    headers: { Authorization: 'Bearer ' + token() },
                    signal: AbortSignal.timeout(aggTimeoutMs()),
                  },
                );
                if (!res2.ok) {
                  return {
                    d,
                    status: res2.status,
                    detail: failureDetailLine(
                      res2,
                      await res2.json().catch(() => null),
                    ),
                  };
                }
                const b2 = await res2.json();
                return { d, hits: Array.isArray(b2.hits) ? b2.hits : [] };
              } catch (e2) {
                // Browsers surface BOTH a refused CORS preflight and a
                // dead network as TypeError('Failed to fetch') - the
                // note covers both readings (spec 4.7 origin isolation).
                return {
                  d,
                  kind:
                    e2 && e2.name === 'TimeoutError'
                      ? 'timeout'
                      : 'network',
                  error: peerErrorLabel(e2),
                };
              }
            }),
          );
          if (seq !== searchSeq) return; // superseded while fanning out
          // Hits first (each row pill-tagged with its daemon)…
          const notes = [];
          for (const r of settled) {
            if (r.status !== 'fulfilled') continue; // allSettled: defensive
            const v = r.value;
            if (v.status !== undefined) continue; // failure -> footer note
            if (v.hits.length === 0) {
              notes.push(v.d.name + ': 0 hits');
              continue;
            }
            for (const h2 of v.hits)
              out.appendChild(searchHitRow(h2, v.d));
          }
          // …then one footer note per failed / empty daemon (spec 4.7:
          // a daemon's absence must NOT fail the modal).
          for (const r of settled) {
            if (r.status !== 'fulfilled') continue;
            const v = r.value;
            const base = v.d.url.replace(/\/+$/, '');
            if (v.status === 401) {
              notes.push(v.d.name + ': 401 not paired · ');
              notes.push({
                link: base + '/ui/',
                text: 're-pair to include',
              });
            } else if (v.status === 403) {
              notes.push(v.d.name + ': 403 - token lacks owner scope · ');
              notes.push({
                link: base + '/ui/',
                text: 'pair an owner token',
              });
            } else if (v.status !== undefined) {
              notes.push(
                v.d.name +
                  ': ERROR - daemon returned ' +
                  (v.detail || v.status),
              );
            } else if (v.kind) {
              const seen =
                ctx.lastSeen[v.d.url] !== undefined
                  ? relTime(Date.now() - ctx.lastSeen[v.d.url])
                  : 'never';
              notes.push(
                v.d.name +
                  ': UNREACHABLE - ' +
                  (v.error ? v.error + ' reaching ' + v.d.url + ' · ' : '') +
                  'last seen ' +
                  seen +
                  (v.kind === 'timeout' ? ' (timeout)' : '') +
                  ' · origin not admitted on ' +
                  v.d.name +
                  ' - owner action required: qwen-rc cors add ' +
                  location.origin,
              );
            }
          }
          if (notes.length > 0) {
            const footer = document.createElement('div');
            footer.style.cssText =
              'margin-top:6px;color:#9aa0a6;font-size:0.8rem';
            notes.forEach((n, i) => {
              if (i > 0) footer.appendChild(document.createTextNode(' · '));
              if (typeof n === 'string') {
                footer.appendChild(document.createTextNode(n));
              } else {
                const a = document.createElement('a');
                a.href = n.link;
                a.textContent = n.text;
                footer.appendChild(a);
              }
            });
            out.appendChild(footer);
          }
        }
      }
    } catch (e) {
      out.textContent = failureOf(e, 'the search');
    }
  }
  $('search-btn').onclick = runSearch;
  $('search-q').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') runSearch();
  });
  // Command-palette shortcut: ⌘K / Ctrl-K from anywhere on the page.
  // #185 (h1): it opens the List screen with its search field focused,
  // which is where the parity table puts search; the search across
  // sessions above is More's Search across conversations (#187), and the
  // bar's search row (#bar-search) is retired with the tab bar it came
  // from. preventDefault stops the browser's own ⌘K (the address bar),
  // and only once the app is up: the pairing form leaves the key alone.
  document.addEventListener('keydown', (e) => {
    if (!(e.metaKey || e.ctrlKey) || (e.key !== 'k' && e.key !== 'K')) return;
    if ($('app-body').hidden) return;
    e.preventDefault();
    openListSearch();
  });
  $('search-q').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') $('search-q').blur();
  });

  // Create share link (cycle 64): owner mints a /ui/share/<token> link via
  // POST /rc/share, completing the round-trip with the cycle-62 guest page.
  // The token (in the URL) is shown to the OWNER who is creating it - that
  // is the point. textContent-only.
  $('share-create-btn').onclick = async () => {
    const out = $('share-result');
    if (!token()) {
      out.textContent = 'pair first';
      return;
    }
    const sessionId = $('share-session').value.trim();
    const ttlSec = Number($('share-ttl').value);
    if (!sessionId) {
      out.textContent = 'enter a session id';
      return;
    }
    if (!Number.isFinite(ttlSec) || ttlSec <= 0) {
      out.textContent = 'enter a ttl in seconds (> 0)';
      return;
    }
    const scope = $('share-scope').value;
    const maxRaw = $('share-max').value.trim();
    const body = { sessionId, ttlSec, scope };
    if (maxRaw !== '') body.maxUses = Number(maxRaw);
    out.textContent = 'creating…';
    try {
      const res = await fetch('/rc/share', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + token(),
        },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          out.textContent = 'not authorized - needs an owner token';
        } else {
          let code = res.status;
          try {
            const b = await res.json();
            if (b && b.code) code = b.code;
          } catch {
            /* non-JSON error body */
          }
          out.textContent = 'create failed: ' + code;
        }
        return;
      }
      const data = await res.json();
      out.textContent = '';
      const fullUrl = location.origin + data.url;
      const link = document.createElement('div');
      link.style.userSelect = 'all';
      link.textContent = fullUrl; // server hex token
      const exp = document.createElement('div');
      exp.textContent = data.expiresAt
        ? 'expires ' + new Date(data.expiresAt).toISOString()
        : '';
      // Copy-to-clipboard (cycle 82). Needs a secure context; falls back to
      // a "select manually" hint. The URL is rendered (link div) regardless.
      const copyBtn = document.createElement('button');
      copyBtn.textContent = 'Copy link';
      const copyNote = document.createElement('span');
      copyNote.style.marginLeft = '0.5rem';
      copyNote.style.fontSize = '0.85rem';
      copyBtn.onclick = () => {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(fullUrl).then(
            () => {
              copyNote.textContent = 'copied';
            },
            () => {
              copyNote.textContent = 'copy failed - select the link';
            },
          );
        } else {
          copyNote.textContent = 'clipboard unavailable - select the link';
        }
      };
      out.appendChild(link);
      out.appendChild(exp);
      out.appendChild(copyBtn);
      out.appendChild(copyNote);
    } catch (e) {
      out.textContent = failureOf(e, 'creating');
    }
  };

  // Manage shares (cycle 66): GET /rc/share list + DELETE /rc/share/:id
  // revoke (story L3). Mirrors cycle-56 token management; ShareInfo carries
  // NO token value. textContent/createElement only.
  async function revokeShare(id, row, btn) {
    if (
      !window.confirm(
        'Revoke share ' + id + '? The link stops working for whoever holds it.',
      )
    )
      return;
    btn.disabled = true;
    try {
      const res = await fetch('/rc/share/' + encodeURIComponent(id), {
        method: 'DELETE',
        headers: { Authorization: 'Bearer ' + token() },
      });
      if (res.status === 204) row.textContent = 'revoked: ' + id;
      else if (res.status === 404) row.textContent = 'already gone: ' + id;
      else {
        btn.disabled = false;
        setStatus(
          describeFailure(res, await res.json().catch(() => null), 'revoking the token'),
        );
      }
    } catch (e) {
      btn.disabled = false;
      setStatus(failureOf(e, 'revoking'));
    }
  }
  $('list-shares').onclick = async () => {
    if (!token()) return setStatus('pair first');
    const out = $('shares-list');
    out.textContent = 'loading…';
    try {
      const res = await fetch('/rc/share', {
        headers: { Authorization: 'Bearer ' + token() },
      });
      if (!res.ok) {
        out.textContent =
          res.status === 401 || res.status === 403
            ? 'not authorized - needs an owner token'
            : describeFailure(res, await res.json().catch(() => null), 'the list');
        return;
      }
      const body = await res.json();
      const shares = Array.isArray(body.shares) ? body.shares : [];
      out.textContent = '';
      if (shares.length === 0) {
        out.textContent = '(no shares)';
        return;
      }
      for (const s of shares) {
        const row = document.createElement('div');
        row.className = 'token-row';
        const info = document.createElement('span');
        const scope = (s.scopes || []).includes('approve')
          ? 'approve'
          : 'view';
        const uses =
          s.usesRemaining != null
            ? 'uses=' +
              s.usesRemaining +
              (s.maxUses != null ? '/' + s.maxUses : '')
            : '';
        info.textContent =
          (s.label || 'share') +
          '  [' +
          scope +
          ']  session=' +
          s.sessionLockId +
          '  ' +
          uses +
          (s.expired ? '  (expired)' : '') +
          '  ' +
          s.id;
        const btn = document.createElement('button');
        btn.textContent = 'Revoke';
        btn.onclick = () => revokeShare(s.id, row, btn);
        row.appendChild(info);
        row.appendChild(btn);
        out.appendChild(row);
      }
    } catch (e) {
      out.textContent = failureOf(e, 'the list');
    }
  };

  // Commands palette (cycle 67; widened for #95): lists BOTH sources and tags
  // every row with the one it came from, because the two lists mean
  // different things and a merged list without the tag reads as one set of
  // facts. File rows come from the gateway's own loader (GET /rc/commands);
  // session rows come from the watched session (GET
  // /session/:id/supported-commands). Rows the caller cannot run are LISTED
  // grayed + disabled rather than hidden, the backend's list-don't-hide
  // design. The session list carries no scope, so only file rows show
  // [scope]. textContent/createElement only (names and descriptions are
  // command-file / model-supplied text).
  //
  // `route` is the gateway path segment, 'command' for a file row and
  // 'supported-commands' for a session row. Both target the WATCHED session
  // (watchedSessionId), so invoke lands on the same session as the
  // composer/log, which is what the section label promises.
  async function invokeCommand(name, btn, note, route) {
    // Use the WATCHED session (watchedSessionId), so invoke targets the
    // same session as the composer/log (the section label promises
    // "the watched session").
    const id = ctx.watchedSessionId;
    if (!id) {
      note.textContent = ' watch a session first';
      return;
    }
    btn.disabled = true;
    note.textContent = ' invoking…';
    try {
      const res = await fetch(
        '/session/' +
          encodeURIComponent(id) +
          '/' +
          route +
          '/' +
          encodeURIComponent(name),
        { method: 'POST', headers: { Authorization: 'Bearer ' + token() } },
      );
      if (res.ok) {
        let stop = '';
        try {
          const b = await res.json();
          stop = b && b.stopReason ? ' (' + b.stopReason + ')' : '';
        } catch {
          /* no body */
        }
        note.textContent = ' invoked' + stop;
      } else {
        let code = res.status;
        try {
          const b = await res.json();
          if (b && b.code) code = b.code;
        } catch {
          /* non-JSON */
        }
        note.textContent = ' failed: ' + code;
      }
    } catch (e) {
      note.textContent = ' ' + failureOf(e, 'the request');
    } finally {
      btn.disabled = false;
    }
  }
  // The two command sources, in one place, because two consumers read them:
  // the Commands panel below and the composer's slash picker (#240). Two
  // copies of these two fetches is exactly how a picker and a panel start
  // telling different stories about what is available, and the panel's own
  // promise (what the watched session actually supports) is the picker's.
  //
  // Each source is read on its own and reports its own failure, so a daemon
  // that is down cannot hide the gateway's file commands (or vice versa). A
  // short list must never look like a complete one, so a failure comes back
  // in `notes` for the caller to print rather than being swallowed.
  //
  // `route` is the gateway path segment an invoke uses, 'command' for a file
  // row and 'supported-commands' for a session row; both target the WATCHED
  // session. A session row carries no scope because the daemon's payload has
  // none, and its Invoke gate is the whole list's, not the row's.
  async function loadCommandSources(watched) {
    let fileCmds = [];
    let sessionCmds = [];
    let sessionInvocable = false;
    const notes = [];
    try {
      const res = await fetch('/rc/commands', {
        headers: { Authorization: 'Bearer ' + token() },
      });
      if (res.ok) {
        const body = await res.json();
        fileCmds = Array.isArray(body.commands) ? body.commands : [];
      } else {
        notes.push(
          'gateway commands: ' +
            (res.status === 401 || res.status === 403
              ? 'not authorized'
              : failureDetailLine(res, await res.json().catch(() => null))),
        );
      }
    } catch (e) {
      notes.push('gateway commands: error ' + e);
    }
    if (!watched) {
      notes.push('session commands: no session watched');
    } else {
      try {
        const res = await fetch(
          '/session/' +
            encodeURIComponent(watched) +
            '/supported-commands',
          { headers: { Authorization: 'Bearer ' + token() } },
        );
        if (res.ok) {
          const body = await res.json();
          sessionCmds = Array.isArray(body.availableCommands)
            ? body.availableCommands
            : [];
          sessionInvocable = body.invocableByYou === true;
        } else {
          notes.push(
            'session commands: ' +
              (res.status === 401 || res.status === 403
                ? 'not authorized'
                : failureDetailLine(res, await res.json().catch(() => null))),
          );
        }
      } catch (e) {
        notes.push('session commands: error ' + e);
      }
    }
    // Session rows first: they act on the session the reader is looking at.
    const rows = [];
    for (const c of sessionCmds) {
      rows.push({
        kind: 'session',
        name: c.name,
        description: c.description || '',
        tag: (c._meta && c._meta.sourceLabel) || 'unknown',
        invocable: sessionInvocable,
        route: 'supported-commands',
      });
    }
    for (const c of fileCmds) {
      rows.push({
        kind: 'file',
        name: c.name,
        description: c.description || '',
        tag: c.scope,
        source: c.source,
        invocable: c.invocableByYou === true,
        route: 'command',
      });
    }
    return {
      rows,
      notes,
      sessionCount: sessionCmds.length,
      fileCount: fileCmds.length,
    };
  }

  // The panel's row text. The picker (#240) shows the same parts on one line
  // of its own, so both consumers print the same name and description rather
  // than two formattings that could drift.
  function commandRowLabel(r) {
    const head = '/' + r.name + '  -  ' + (r.description || '');
    return r.kind === 'session'
      ? head + '  (' + r.tag + ')'
      : head + '  [' + r.tag + ']  (' + r.source + ')';
  }

  $('list-commands').onclick = async () => {
    if (!token()) return setStatus('pair first');
    const out = $('commands-list');
    const count = $('commands-count');
    out.textContent = 'loading…';
    if (count) count.textContent = '';
    const watched = ctx.watchedSessionId;
    const got = await loadCommandSources(watched);
    const rows = got.rows;
    const notes = got.notes;
    out.textContent = '';
    for (const r of rows) {
      const row = document.createElement('div');
      row.className = 'token-row';
      const info = document.createElement('span');
      const kind = document.createElement('span');
      kind.className = 'cmd-kind';
      kind.textContent = r.kind;
      info.appendChild(kind);
      info.appendChild(document.createTextNode(commandRowLabel(r)));
      if (!r.invocable) info.style.color = '#999';
      const note = document.createElement('span');
      const btn = document.createElement('button');
      btn.textContent = 'Invoke';
      btn.disabled = !r.invocable;
      btn.onclick = () => invokeCommand(r.name, btn, note, r.route);
      row.appendChild(info);
      row.appendChild(btn);
      row.appendChild(note);
      out.appendChild(row);
    }
    if (rows.length === 0) {
      out.textContent = notes.length ? notes.join('; ') : '(no commands)';
    } else if (notes.length) {
      const missing = document.createElement('div');
      missing.className = 'ops-note';
      missing.textContent = notes.join('; ');
      out.appendChild(missing);
    }
    if (count) {
      count.textContent =
        ' ' +
        rows.length +
        ' rows, ' +
        got.sessionCount +
        ' session, ' +
        got.fileCount +
        ' file';
    }
  };

  // Push digest (cycle 72): GET /rc/push/digest (OWNER) - what quiet hours
  // suppressed, per subscription ("while you were away"). textContent-only.
  $('digest-btn').onclick = async () => {
    if (!token()) return setStatus('pair first');
    const out = $('digest-list');
    out.textContent = 'loading…';
    try {
      const res = await fetch('/rc/push/digest', {
        headers: { Authorization: 'Bearer ' + token() },
      });
      if (!res.ok) {
        out.textContent =
          res.status === 401 || res.status === 403
            ? 'not authorized - needs an owner token'
            : describeFailure(res, await res.json().catch(() => null), 'the digest');
        return;
      }
      const body = await res.json();
      const digests = Array.isArray(body.digests) ? body.digests : [];
      out.textContent = '';
      if (digests.length === 0) {
        out.textContent = '(nothing missed)';
        return;
      }
      for (const d of digests) {
        const row = document.createElement('div');
        row.className = 'token-row';
        const byKind = Object.keys(d.byKind || {})
          .map((k) => k + ':' + d.byKind[k])
          .join(', ');
        row.textContent =
          d.subscriptionId +
          '  total=' +
          d.total +
          (byKind ? '  (' + byKind + ')' : '');
        out.appendChild(row);
      }
    } catch (e) {
      out.textContent = failureOf(e, 'the digest');
    }
  };

  // Snooze notifications (cycle 70): /rc/routing/snooze POST/GET/DELETE
  // (OWNER). Snooze ALL (or one kind of) push for a window. textContent-only.
  async function refreshSnooze() {
    const el = $('snooze-status');
    try {
      const res = await fetch('/rc/routing/snooze', {
        headers: { Authorization: 'Bearer ' + token() },
      });
      if (!res.ok) {
        el.textContent =
          res.status === 401 || res.status === 403
            ? 'not authorized - needs owner token'
            : describeFailure(res, await res.json().catch(() => null), 'reading the status');
        return;
      }
      const s = await res.json();
      el.textContent = s.active
        ? 'snoozed (' +
          s.scope +
          ') until ' +
          new Date(s.until).toISOString()
        : 'no snooze active';
      // Per-scope list with per-kind Unsnooze (cycle 84; consumes the
      // cycle-77 snoozes[] from GET). textContent-only; one Unsnooze per
      // scope → DELETE ?scope, leaving the others active.
      const list = $('snooze-list');
      list.textContent = '';
      const arr = Array.isArray(s.snoozes) ? s.snoozes : [];
      for (const entry of arr) {
        const row = document.createElement('div');
        row.className = 'token-row';
        const label = document.createElement('span');
        label.textContent =
          entry.scope +
          ' until ' +
          new Date(entry.until).toISOString() +
          '  ';
        const btn = document.createElement('button');
        btn.textContent = 'Unsnooze';
        btn.onclick = () => unsnoozeScope(entry.scope);
        row.appendChild(label);
        row.appendChild(btn);
        list.appendChild(row);
      }
    } catch (e) {
      el.textContent = failureOf(e, 'reading the status');
    }
  }

  // Clear ONE snooze scope (cycle 84): DELETE /rc/routing/snooze?scope=<s>
  // leaves the other scopes' windows active. Distinct from the global
  // Unsnooze button (no ?scope → clears all).
  async function unsnoozeScope(scope) {
    if (!token()) return;
    try {
      const res = await fetch(
        '/rc/routing/snooze?scope=' + encodeURIComponent(scope),
        {
          method: 'DELETE',
          headers: { Authorization: 'Bearer ' + token() },
        },
      );
      if (!res.ok && res.status !== 204) {
        $('snooze-status').textContent =
          describeFailure(res, await res.json().catch(() => null), 'the unsnooze');
        return;
      }
      await refreshSnooze();
    } catch (e) {
      $('snooze-status').textContent = failureOf(e, 'unsnoozing');
    }
  }
  $('snooze-status-btn').onclick = () => {
    if (!token()) return setStatus('pair first');
    refreshSnooze();
  };
  $('snooze-btn').onclick = async () => {
    if (!token()) return setStatus('pair first');
    const durationSec = Number($('snooze-dur').value);
    if (!Number.isFinite(durationSec) || durationSec <= 0) {
      $('snooze-status').textContent = 'enter a duration in seconds (> 0)';
      return;
    }
    try {
      const res = await fetch('/rc/routing/snooze', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + token(),
        },
        body: JSON.stringify({
          durationSec,
          scope: $('snooze-scope').value,
        }),
      });
      if (!res.ok) {
        let code = res.status;
        try {
          const b = await res.json();
          if (b && b.code) code = b.code;
        } catch {
          /* non-JSON */
        }
        $('snooze-status').textContent =
          res.status === 401 || res.status === 403
            ? 'not authorized - needs owner token'
            : 'snooze failed: ' + code;
        return;
      }
      await refreshSnooze();
    } catch (e) {
      $('snooze-status').textContent = failureOf(e, 'snoozing');
    }
  };
  $('unsnooze-btn').onclick = async () => {
    if (!token()) return setStatus('pair first');
    try {
      const res = await fetch('/rc/routing/snooze', {
        method: 'DELETE',
        headers: { Authorization: 'Bearer ' + token() },
      });
      if (!res.ok && res.status !== 204) {
        $('snooze-status').textContent =
          describeFailure(res, await res.json().catch(() => null), 'the unsnooze');
        return;
      }
      await refreshSnooze();
    } catch (e) {
      $('snooze-status').textContent = failureOf(e, 'unsnoozing');
    }
  };

  return {
    loadCommandSources,
    openOnDaemonUrl,
  };
  });
})();
