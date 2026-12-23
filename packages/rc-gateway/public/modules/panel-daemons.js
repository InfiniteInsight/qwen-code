/* Multi-daemon registry, health polling, aggregated sessions, GPU, and Llama-Swap management. */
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

  register('daemons', function (ctx) {
  const {
    $,
    describeFailure,
    failureDetailLine,
    failureOf,
    loadWorkspaceList,
    noteConversationSwitch,
    openConversationById,
    openOnDaemonUrl,
    panelAuthHeaders,
    peerErrorLabel,
    token,
  } = ctx;

  // ===================================================================
  // Multi-daemon registry UI (add-multi-workspace-client tasks 4.1-4.8).
  // The manifest (clients.toml) comes from GET /ui/clients-manifest.json
  // (OWNER) and is cached in localStorage under CLIENTS_KEY (spec 4.1).
  // A non-owner token gets 403 → the section stays hidden (no switcher).
  // Cross-origin fan-out (health / sessions / search) presents THIS
  // page's bearer token to every daemon; a foreign daemon that does not
  // know it answers 401 → the row says RE-PAIR REQUIRED and points at
  // that daemon's /ui/ (spec 4.6 state mapping). textContent-only.
  // ===================================================================
  const CLIENTS_KEY = 'qwen-rc:clients';
  // Spec 4.2 + "Health poll interval clamp": 30 s default cadence,
  // operator-configurable via localStorage, clamped to a 10 s minimum.
  const POLL_KEY = 'qwen-rc:health-poll-ms';
  const healthPollMs = () => {
    const v = Number(localStorage.getItem(POLL_KEY));
    return Number.isFinite(v) && v > 0 ? Math.max(10000, v) : 30000;
  };
  // Spec 4.2 state machine needs the LAST SUCCESSFUL 200 per daemon, not
  // just the latest poll outcome - persist it so a reload renders the
  // right dot immediately (green ≤30 s, yellow 30 s-5 min, red >5 min).
  const HEALTH_KEY = 'qwen-rc:health';
  let healthLastSuccess = {}; // { daemonUrl: epochMs }
  try {
    const raw = localStorage.getItem(HEALTH_KEY);
    const obj = raw ? JSON.parse(raw) : {};
    if (obj && typeof obj === 'object') healthLastSuccess = obj;
  } catch {
    healthLastSuccess = {};
  }
  const saveHealthLastSuccess = () => {
    try {
      localStorage.setItem(HEALTH_KEY, JSON.stringify(healthLastSuccess));
    } catch {
      /* private mode - dots degrade to latest-poll-only */
    }
  };
  // Latest poll outcome per daemon: { kind, status? }.
  const daemonHealth = new Map();
  let daemonHealthTimer = null;

  function manifestDaemons() {
    try {
      const raw = localStorage.getItem(CLIENTS_KEY);
      if (!raw) return [];
      const obj = JSON.parse(raw);
      const list = Array.isArray(obj.daemons) ? obj.daemons : [];
      const clean = list.filter(
        (d) => d && typeof d.name === 'string' && typeof d.url === 'string',
      );
      // "No explicit default → first entry is the default" (spec 4.1) -
      // the endpoint does NOT synthesize `default`, the client does.
      if (clean.length > 0 && !clean.some((d) => d.default)) {
        clean[0] = { ...clean[0], default: true };
      }
      return clean;
    } catch {
      return [];
    }
  }

  // Spec 4.2 dot state machine. Green: 200 within the last 30 s. Yellow:
  // last successful 200 is 30 s-5 min old, OR latest poll was a 5xx. Red:
  // latest poll was 401/403/network failure, OR no success in >5 min.
  // `unknown` (grey) only before the very first poll has any data.
  function healthDotState(d, now) {
    const last = healthLastSuccess[d.url];
    const age = last === undefined ? Infinity : now - last;
    if (age > 5 * 60 * 1000) return 'red'; // no success in over 5 min
    const latest = daemonHealth.get(d.url);
    if (latest && latest.kind !== 'ok') {
      if (latest.kind === 'http5xx') {
        return age <= 30 * 1000 ? 'green' : 'yellow';
      }
      // 401 / 403 / network failure / timeout
      return 'red';
    }
    if (latest === undefined && last === undefined) return 'unknown';
    return age <= 30 * 1000 ? 'green' : 'yellow';
  }
  const relTime = (ms) => {
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return s + 's ago';
    const m = Math.round(s / 60);
    if (m < 60) return m + 'm ago';
    const h = Math.round(m / 60);
    if (h < 48) return h + 'h ago';
    return Math.round(h / 24) + 'd ago';
  };
  function renderDaemonRows() {
    const rows = $('daemons-rows');
    rows.textContent = '';
    const now = Date.now();
    for (const d of manifestDaemons()) {
      const row = document.createElement('div');
      row.style.cssText =
        'padding:4px 0;cursor:pointer;border-bottom:1px solid #26292e';
      const st = healthDotState(d, now);
      const latest = daemonHealth.get(d.url);
      const last = healthLastSuccess[d.url];
      const detail =
        st +
        (latest && latest.status ? ' - HTTP ' + latest.status : '') +
        (last !== undefined
          ? ' - last success ' + relTime(now - last)
          : '');
      const dot = document.createElement('span');
      dot.style.cssText =
        'display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px';
      dot.style.background =
        st === 'green'
          ? 'var(--g1-dot-idle)'
          : st === 'yellow'
            ? 'var(--g1-dot-wait)'
            : st === 'unknown'
              ? 'var(--g1-dot-dim)'
              : 'var(--g1-dot-off)';
      dot.title = 'health: ' + detail;
      row.appendChild(dot);
      const label = document.createElement('span');
      label.textContent =
        d.name + (d.default ? ' (default)' : '') + ' - ' + d.url;
      row.appendChild(label);
      if (new URL(d.url).origin === location.origin) {
        const cur = document.createElement('span');
        cur.textContent = '  ← current';
        cur.style.color = '#888';
        row.appendChild(cur);
      }
      row.onclick = () => {
        if (new URL(d.url).origin === location.origin) return;
        if (!confirm('Switch to daemon "' + d.name + '" at ' + d.url + '?'))
          return;
        localStorage.setItem('qwen-rc:active-daemon', d.url);
        location.assign(d.url.replace(/\/+$/, '') + '/ui/');
      };
      rows.appendChild(row);
    }
  }

  async function checkDaemonHealth(d) {
    // Spec 4.2: /rc/health is public. Classify the outcome - the dot
    // state machine (healthDotState) combines it with the last-success
    // timestamp to derive green/yellow/red.
    try {
      const res = await fetch(d.url.replace(/\/+$/, '') + '/rc/health', {
        signal: AbortSignal.timeout(10000),
      });
      if (res.ok) return { kind: 'ok' };
      if (res.status >= 500) return { kind: 'http5xx', status: res.status };
      return { kind: 'http' + res.status, status: res.status };
    } catch (e) {
      return {
        kind: e && e.name === 'TimeoutError' ? 'timeout' : 'network',
      };
    }
  }

  async function pollDaemonHealths() {
    if (document.hidden) return; // spec 4.2: pause while the tab is hidden
    const daemons = manifestDaemons();
    if (daemons.length === 0) return;
    await Promise.all(
      daemons.map(async (d) => {
        const r = await checkDaemonHealth(d);
        daemonHealth.set(d.url, r);
        if (r.kind === 'ok') healthLastSuccess[d.url] = Date.now();
      }),
    );
    saveHealthLastSuccess();
    renderDaemonRows();
  }


  async function loadDaemonManifest() {
    if (!token()) return;
    try {
      const res = await fetch('/ui/clients-manifest.json', {
        headers: { Authorization: 'Bearer ' + token() },
      });
      if (!res.ok) return; // 403 non-owner / 404 → no switcher (spec 4.1)
      const body = await res.json();
      const daemons = Array.isArray(body.daemons) ? body.daemons : [];
      if (daemons.length === 0) return;
      localStorage.setItem(
        CLIENTS_KEY,
        JSON.stringify({ daemons, updatedAt: Date.now() }),
      );
      $('daemons-empty').hidden = true;
      $('daemons-body').hidden = false;
      $('search-all-daemons').disabled = false;
      await pollDaemonHealths();
      if (!daemonHealthTimer) {
        daemonHealthTimer = setInterval(pollDaemonHealths, healthPollMs());
      }
    } catch {
      /* manifest fetch is best-effort - the page works without it */
    }
  }

  // Spec 4.5/4.6: aggregated sessions - parallel fan-out of
  // GET /rc/sessions to every configured daemon. Failures MUST NOT block
  // the view: each failing daemon contributes exactly one status row per
  // the spec 4.6 state mapping, and successful daemons feed one unified
  // list (daemon-name pills, sorted by updatedAt desc across daemons).
  // Clicking a session navigates to that daemon's /ui/session/<sid>
  // (spec 4.5). textContent-only.
  const AGG_TIMEOUT_KEY = 'qwen-rc:aggregate-fetch-timeout-ms';
  const STALE_KEY = 'qwen-rc:stale-last-seen-sec';
  const LAST_SEEN_KEY = 'qwen-rc:last-seen';
  // Spec "Configuration: aggregateFetchTimeoutMs": default 5000, values
  // below 1000 clamped to 1000.
  const aggTimeoutMs = () => {
    const v = Number(localStorage.getItem(AGG_TIMEOUT_KEY));
    return Number.isFinite(v) && v > 0 ? Math.max(1000, v) : 5000;
  };
  // Spec "Configuration: staleLastSeenSec": default 86400 (24 h), values
  // below 1 clamped to 1.
  const staleLastSeenSec = () => {
    const v = Number(localStorage.getItem(STALE_KEY));
    return Number.isFinite(v) && v > 0 ? Math.max(1, v) : 86400;
  };
  // Last successful contact per daemon (epoch ms), persisted so
  // "last seen <relative>" survives reloads.
  try {
    const raw = localStorage.getItem(LAST_SEEN_KEY);
    const obj = raw ? JSON.parse(raw) : {};
    if (obj && typeof obj === 'object') ctx.lastSeen = obj;
  } catch {
    ctx.lastSeen = {};
  }
  const saveLastSeen = () => {
    try {
      localStorage.setItem(LAST_SEEN_KEY, JSON.stringify(ctx.lastSeen));
    } catch {
      /* private mode - last-seen degrades to this page session */
    }
  };

  const daemonPill = (name) => {
    const pill = document.createElement('span');
    pill.className = 'daemon-pill';
    pill.textContent = name;
    return pill;
  };

  async function fetchDaemonSessions(d) {
    // One fetch per daemon, no auto-retry (spec 4.6: once a 401 is
    // received the row goes RE-PAIR REQUIRED and stays there).
    try {
      const res = await fetch(d.url.replace(/\/+$/, '') + '/rc/sessions', {
        headers: { Authorization: 'Bearer ' + token() },
        signal: AbortSignal.timeout(aggTimeoutMs()),
      });
      if (res.ok) {
        ctx.lastSeen[d.url] = Date.now();
        saveLastSeen();
        const body = await res.json();
        return {
          ok: true,
          sessions: Array.isArray(body.sessions) ? body.sessions : [],
        };
      }
      return {
        ok: false,
        status: res.status,
        detail: failureDetailLine(res, await res.json().catch(() => null)),
      };
    } catch (e) {
      // Browsers surface BOTH a refused CORS preflight and a dead
      // network as TypeError('Failed to fetch') - they are
      // indistinguishable, so the status row covers both readings.
      return {
        ok: false,
        kind: e && e.name === 'TimeoutError' ? 'timeout' : 'network',
        error: peerErrorLabel(e),
      };
    }
  }

  async function fetchDaemonGpu(d) {
    try {
      const base = d.url.replace(/\/+$/, '');
      const isSelf =
        base === location.origin ||
        base === location.origin.replace(/\/+$/, '');
      const url = isSelf ? '/rc/gpu' : base + '/rc/gpu';
      const res = await fetch(url, {
        headers: { Authorization: 'Bearer ' + token() },
        signal: AbortSignal.timeout(10000),
      });
      if (res.ok) return { ok: true, data: await res.json() };
      return {
        ok: false,
        status: res.status,
        detail: failureDetailLine(res, await res.json().catch(() => null)),
      };
    } catch (e) {
      return {
        ok: false,
        kind: e && e.name === 'TimeoutError' ? 'timeout' : 'network',
        error: peerErrorLabel(e),
      };
    }
  }

  function daemonStatusRow(d, out, detail, actionUrl) {
    const row = document.createElement('div');
    row.className = 'daemon-status-row';
    row.appendChild(daemonPill(d.name));
    const txt = document.createElement('span');
    txt.textContent = ' ' + detail;
    row.appendChild(txt);
    if (actionUrl) {
      const a = document.createElement('a');
      a.href = actionUrl;
      a.textContent = ' (open ' + d.name + "'s UI to re-pair)";
      row.appendChild(a);
    }
    out.appendChild(row);
  }

  async function runAggregatedSessions() {
    const out = $('daemons-sessions');
    out.hidden = false;
    out.textContent = 'fetching…';
    const daemons = manifestDaemons();
    if (daemons.length === 0) {
      out.textContent = '(no daemons registered)';
      return;
    }
    const results = await Promise.all(daemons.map(fetchDaemonSessions));
    out.textContent = '';
    const now = Date.now();
    const staleMs = staleLastSeenSec() * 1000;
    const unified = [];
    results.forEach((r, i) => {
      const d = daemons[i];
      const base = d.url.replace(/\/+$/, '');
      const ls = ctx.lastSeen[d.url];
      // Spec 4.6: last successful contact older than staleLastSeenSec →
      // OFFLINE since <time>, REGARDLESS of this fetch's outcome.
      if (ls !== undefined && now - ls > staleMs) {
        daemonStatusRow(
          d,
          out,
          'OFFLINE since ' + new Date(ls).toLocaleString(),
        );
        return;
      }
      if (r.ok) {
        for (const s of r.sessions) unified.push({ d, base, s });
        return;
      }
      if (r.status === 401) {
        // Spec 4.6: RE-PAIR REQUIRED with an action link to the
        // re-pair flow (the pairing code is minted on THAT daemon's
        // host, so the link opens its /ui/).
        daemonStatusRow(d, out, 'RE-PAIR REQUIRED', base + '/ui/');
      } else if (r.status !== undefined && r.status >= 500) {
        daemonStatusRow(
          d,
          out,
          'ERROR - daemon returned ' + (r.detail || r.status),
        );
      } else if (r.status === 403) {
        daemonStatusRow(
          d,
          out,
          'ERROR - daemon returned 403 (token lacks owner scope)',
        );
      } else if (r.kind === 'timeout' || r.kind === 'network') {
        const seen = ls !== undefined ? relTime(now - ls) : 'never';
        daemonStatusRow(
          d,
          out,
          'UNREACHABLE - ' +
            (r.error ? r.error + ' reaching ' + d.url + ' · ' : '') +
            'last seen ' +
            seen +
            ' · if this daemon is up: origin not admitted on ' +
            d.name +
            ' - owner action required: qwen-rc cors add ' +
            location.origin,
        );
      } else {
        daemonStatusRow(
          d,
          out,
          'ERROR - daemon returned ' + (r.detail || r.status),
        );
      }
    });
    // Unified list, sorted by updatedAt desc ACROSS daemons (spec 4.5).
    unified.sort((a, b) =>
      String(b.s.updatedAt || '').localeCompare(
        String(a.s.updatedAt || ''),
      ),
    );
    for (const u of unified) {
      const row = document.createElement('div');
      row.className = 'agg-session-row';
      row.appendChild(daemonPill(u.d.name));
      const open = document.createElement('span');
      open.className = 'open';
      open.textContent =
        String(u.s.sessionId) +
        (u.s.title ? ' - ' + u.s.title : '') +
        '  (' +
        String(u.s.updatedAt || '')
          .slice(0, 16)
          .replace('T', ' ') +
        ')';
      // Spec 4.5: clicking a session navigates to that daemon. #173: to its
      // /ui/?session= deep link (the gateway serves no /ui/session/<sid>,
      // so the old target was a 404), and in place for this gateway's own
      // rows, which need no reload.
      open.onclick = () => {
        if (new URL(u.base).origin === location.origin) {
          noteConversationSwitch();
          void openConversationById(String(u.s.sessionId));
          return;
        }
        location.assign(openOnDaemonUrl(u.base, u.s.sessionId));
      };
      row.appendChild(open);
      out.appendChild(row);
    }
    if (unified.length === 0) {
      const none = document.createElement('div');
      none.textContent = '(no sessions)';
      out.appendChild(none);
    }
    $('daemons-updated').textContent =
      'updated ' + new Date().toLocaleTimeString();
  }
  $('daemons-refresh-sessions').onclick = () =>
    void runAggregatedSessions();

  function renderDaemonGpuRows(d, gpuData, container) {
    // Daemon header pill
    const header = document.createElement('div');
    header.appendChild(daemonPill(d.name));

    if (!gpuData.available) {
      const txt = document.createElement('span');
      txt.textContent = ' no GPUs';
      txt.style.color = '#888';
      header.appendChild(txt);
      container.appendChild(header);
      return;
    }

    if (gpuData.gpus.length === 0) {
      const txt = document.createElement('span');
      txt.textContent = ' no GPUs detected';
      txt.style.color = '#888';
      header.appendChild(txt);
      container.appendChild(header);
      return;
    }

    container.appendChild(header);

    for (const gpu of gpuData.gpus) {
      const row = document.createElement('div');
      row.className = 'gpu-row';

      // Memory bar
      const pct =
        gpu.memoryTotalMiB > 0
          ? Math.round((gpu.memoryUsedMiB / gpu.memoryTotalMiB) * 100)
          : 0;
      const bar = document.createElement('span');
      bar.className = 'gpu-bar';
      const fill = document.createElement('span');
      fill.className =
        'gpu-bar-fill' + (pct > 90 ? ' crit' : pct > 70 ? ' warn' : '');
      fill.style.width = pct + '%';
      bar.appendChild(fill);

      // Text summary
      const used = (gpu.memoryUsedMiB / 1024).toFixed(1);
      const total = (gpu.memoryTotalMiB / 1024).toFixed(1);
      const txt = document.createElement('span');
      txt.textContent =
        ' GPU ' +
        gpu.index +
        ': ' +
        gpu.name +
        ' - ' +
        used +
        '/' +
        total +
        ' GB (' +
        pct +
        '%) · ' +
        gpu.temperatureC +
        '°C';

      row.appendChild(bar);
      row.appendChild(txt);
      container.appendChild(row);

      // Process list
      for (const proc of gpu.processes) {
        const procRow = document.createElement('div');
        procRow.className = 'gpu-proc';
        const label = proc.workspace ? proc.workspace : proc.name;
        procRow.textContent =
          'PID ' +
          proc.pid +
          ' · ' +
          (proc.gpuMemoryMiB / 1024).toFixed(1) +
          ' GB · ' +
          label;
        container.appendChild(procRow);
      }
    }
  }

  async function runGpuRefresh() {
    const out = $('daemons-gpus');
    out.hidden = false;
    out.textContent = 'fetching…';
    const daemons = manifestDaemons();
    if (daemons.length === 0) {
      out.textContent = '(no daemons registered)';
      return;
    }
    const results = await Promise.all(daemons.map(fetchDaemonGpu));
    out.textContent = '';
    results.forEach((r, i) => {
      const d = daemons[i];
      if (r.ok) {
        renderDaemonGpuRows(d, r.data, out);
      } else if (r.status === 401) {
        daemonStatusRow(
          d,
          out,
          'RE-PAIR REQUIRED',
          d.url.replace(/\/+$/, '') + '/ui/',
        );
      } else if (r.status === 403) {
        daemonStatusRow(
          d,
          out,
          'ERROR - daemon returned 403 (token lacks owner scope)',
        );
      } else if (r.kind === 'timeout' || r.kind === 'network') {
        const ls = ctx.lastSeen[d.url];
        const seen = ls !== undefined ? relTime(Date.now() - ls) : 'never';
        daemonStatusRow(
          d,
          out,
          'UNREACHABLE - ' +
            (r.error ? r.error + ' reaching ' + d.url + ' · ' : '') +
            'last seen ' +
            seen +
            ' · if this daemon is up: origin not admitted on ' +
            d.name +
            ' - owner action required: qwen-rc cors add ' +
            location.origin,
        );
      } else {
        daemonStatusRow(
          d,
          out,
          'ERROR - ' + (r.detail || r.status || r.kind),
        );
      }
    });
  }

  $('daemons-refresh-gpus').onclick = () => void runGpuRefresh();

  async function runLlamaSwapRefresh() {
    const empty = $('llama-swap-empty');
    const rows = $('llama-swap-rows');
    rows.innerHTML = '';
    empty.textContent = '(checking…)';
    empty.style.display = '';
    try {
      const res = await fetch('/rc/llama-swap', {
        headers: { Authorization: 'Bearer ' + token() },
      });
      if (res.status === 404) {
        empty.textContent = 'not configured - gateway has no --llama-swap-url';
        return;
      }
      if (!res.ok) {
        empty.textContent = describeFailure(res, await res.json().catch(() => null), 'reading the model server status');
        return;
      }
      const data = await res.json();
      if (!data.available) {
        empty.textContent = 'llama-swap stopped or unreachable';
        return;
      }
      if (!data.models || data.models.length === 0) {
        empty.textContent = 'no models configured in llama-swap';
        return;
      }
      empty.style.display = 'none';
      for (const m of data.models) {
        const row = document.createElement('div');
        const badge = m.loaded ? '🟢 loaded' : '⚪ unloaded';
        row.textContent =
          m.id + (m.aliases && m.aliases.length ? ' (' + m.aliases.join(', ') + ')' : '') + ' - ' + badge;
        rows.appendChild(row);
      }
    } catch (err) {
      empty.style.display = '';
      empty.textContent = 'failed to reach gateway: ' + err.message;
    }
  }
  // #187: and as the Daemons and workspaces screen opens (onPanelOpen),
  // the way it once ran as the card's <details> opened.
  $('llama-swap-refresh').onclick = () => void runLlamaSwapRefresh();

  // ===================================================================
  // Registered workspaces management (#333, OWNER-gated).
  // ===================================================================
  const wsManageState = {
    loading: false,
    busy: false,
    workspaces: [],
    order: [],
    suggestions: [],
    renamingCwd: null,
    confirmRemoveCwd: null,
    forceRemoveCwd: null,
    forceRemoveReason: '',
    note: '',
    suggestTimer: null,
    suggestSeq: 0,
  };

  function workspaceManagementOn() {
    const rc = ctx.caps && ctx.caps.remoteControl;
    return !!(rc && rc.workspaceManagement === true && rc.ownerScope === true);
  }

  function setWsManageNote(text) {
    wsManageState.note = text || '';
    const el = $('ws-manage-note');
    if (!el) return;
    el.textContent = wsManageState.note;
    el.hidden = !wsManageState.note;
  }

  function formatBusyActivity(activity) {
    if (!activity || typeof activity !== 'object') return '';
    const parts = [];
    if (activity.sessions > 0) parts.push(activity.sessions + ' active session(s)');
    if (activity.activePrompts > 0)
      parts.push(activity.activePrompts + ' active prompt(s)');
    if (activity.pendingSessionStarts > 0)
      parts.push(activity.pendingSessionStarts + ' pending start(s)');
    if (activity.acpConnections > 0)
      parts.push(activity.acpConnections + ' ACP connection(s)');
    if (activity.memoryTasks > 0)
      parts.push(activity.memoryTasks + ' memory task(s)');
    if (activity.channelWorkers > 0)
      parts.push(activity.channelWorkers + ' channel worker(s)');
    if (activity.voiceSessions > 0)
      parts.push(activity.voiceSessions + ' voice session(s)');
    return parts.join(', ');
  }

  function renderWsSuggestions() {
    const box = $('ws-manage-suggestions');
    if (!box) return;
    box.textContent = '';
    const items = wsManageState.suggestions;
    box.hidden = !Array.isArray(items) || items.length === 0;
    if (box.hidden) return;
    for (const item of items.slice(0, 12)) {
      if (!item || typeof item.path !== 'string') continue;
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'ws-suggest-chip';
      chip.textContent = item.name || item.path;
      chip.title = item.path;
      chip.addEventListener('click', () => {
        const input = $('ws-manage-cwd');
        if (input) {
          input.value = item.path + '/';
          input.focus();
          scheduleWsSuggestions(input.value);
        }
      });
      box.appendChild(chip);
    }
  }

  function scheduleWsSuggestions(prefix) {
    if (wsManageState.suggestTimer) {
      clearTimeout(wsManageState.suggestTimer);
      wsManageState.suggestTimer = null;
    }
    const val = typeof prefix === 'string' ? prefix.trim() : '';
    if (!val || !token() || !workspaceManagementOn()) {
      wsManageState.suggestions = [];
      renderWsSuggestions();
      return;
    }
    wsManageState.suggestTimer = setTimeout(() => {
      void fetchWsSuggestions(val);
    }, 180);
  }

  async function fetchWsSuggestions(prefix) {
    const seq = ++wsManageState.suggestSeq;
    try {
      const res = await fetch(
        '/rc/workspaces/suggestions?prefix=' + encodeURIComponent(prefix),
        { headers: panelAuthHeaders(false) },
      );
      const body = await res.json().catch(() => null);
      if (seq !== wsManageState.suggestSeq) return;
      if (res.ok && body && Array.isArray(body.suggestions)) {
        wsManageState.suggestions = body.suggestions;
      } else {
        wsManageState.suggestions = [];
      }
      renderWsSuggestions();
    } catch {
      if (seq !== wsManageState.suggestSeq) return;
      wsManageState.suggestions = [];
      renderWsSuggestions();
    }
  }

  function orderedWorkspacesList() {
    const raw = Array.isArray(wsManageState.workspaces)
      ? wsManageState.workspaces.slice()
      : [];
    const order = Array.isArray(wsManageState.order) ? wsManageState.order : [];
    if (order.length === 0) return raw;
    const rank = new Map();
    order.forEach((cwd, idx) => rank.set(cwd, idx));
    raw.sort((a, b) => {
      const ra = rank.has(a.cwd) ? rank.get(a.cwd) : Number.MAX_SAFE_INTEGER;
      const rb = rank.has(b.cwd) ? rank.get(b.cwd) : Number.MAX_SAFE_INTEGER;
      if (ra !== rb) return ra - rb;
      return String(a.cwd || '').localeCompare(String(b.cwd || ''));
    });
    return raw;
  }

  function renderWorkspaceManagement() {
    const sec = $('ws-manage');
    if (!sec) return;
    const enabled = workspaceManagementOn();
    sec.hidden = !enabled;
    if (!enabled) return;

    const addBtn = $('ws-manage-add-btn');
    const scratchBtn = $('ws-manage-scratch-btn');
    if (addBtn) addBtn.disabled = wsManageState.busy;
    if (scratchBtn) scratchBtn.disabled = wsManageState.busy;

    renderWsSuggestions();

    const list = $('ws-manage-list');
    const empty = $('ws-manage-empty');
    if (!list || !empty) return;
    list.textContent = '';

    const items = orderedWorkspacesList();
    empty.hidden = items.length > 0;
    if (items.length === 0) return;

    for (const ws of items) {
      if (!ws || typeof ws.cwd !== 'string') continue;
      const row = document.createElement('div');
      row.className = 'ws-manage-row';

      const info = document.createElement('div');
      info.className = 'ws-manage-info';

      const titleLine = document.createElement('div');
      titleLine.className = 'ws-manage-title';
      const titleStrong = document.createElement('strong');
      titleStrong.textContent =
        ws.displayName || ws.cwd.split('/').filter(Boolean).pop() || ws.cwd;
      titleLine.appendChild(titleStrong);

      if (ws.primary) {
        const b = document.createElement('span');
        b.className = 'git-badge ok';
        b.textContent = 'primary';
        titleLine.appendChild(b);
      }
      if (ws.kind === 'scratch') {
        const b = document.createElement('span');
        b.className = 'git-badge warn';
        b.textContent = 'scratch';
        titleLine.appendChild(b);
      }
      if (ws.trusted === true) {
        const b = document.createElement('span');
        b.className = 'git-badge ok';
        b.textContent = 'trusted';
        titleLine.appendChild(b);
      } else if (ws.trusted === false) {
        const b = document.createElement('span');
        b.className = 'git-badge warn';
        b.textContent = 'untrusted';
        titleLine.appendChild(b);
      }
      info.appendChild(titleLine);

      const pathLine = document.createElement('div');
      pathLine.className = 'ws-manage-path';
      pathLine.textContent = ws.cwd;
      info.appendChild(pathLine);
      row.appendChild(info);

      if (wsManageState.renamingCwd === ws.cwd) {
        const form = document.createElement('form');
        form.className = 'ws-manage-inline-form';
        const input = document.createElement('input');
        input.type = 'text';
        input.maxLength = 200;
        input.value = ws.displayName || '';
        input.placeholder = 'Display name (blank to clear)';
        const saveBtn = document.createElement('button');
        saveBtn.type = 'submit';
        saveBtn.textContent = 'Save';
        saveBtn.disabled = wsManageState.busy;
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.textContent = 'Cancel';
        cancelBtn.addEventListener('click', () => {
          wsManageState.renamingCwd = null;
          renderWorkspaceManagement();
        });
        form.addEventListener('submit', (e) => {
          e.preventDefault();
          const nextName = input.value.trim();
          void runUpdateWorkspaceMeta(ws.cwd, nextName || null);
        });
        form.appendChild(input);
        form.appendChild(saveBtn);
        form.appendChild(cancelBtn);
        row.appendChild(form);
      } else {
        const actions = document.createElement('div');
        actions.className = 'ws-manage-actions';

        const renameBtn = document.createElement('button');
        renameBtn.type = 'button';
        renameBtn.textContent = 'Rename';
        renameBtn.disabled = wsManageState.busy;
        renameBtn.addEventListener('click', () => {
          wsManageState.renamingCwd = ws.cwd;
          wsManageState.confirmRemoveCwd = null;
          wsManageState.forceRemoveCwd = null;
          renderWorkspaceManagement();
        });
        actions.appendChild(renameBtn);

        if (!ws.primary && ws.removable !== false) {
          if (wsManageState.forceRemoveCwd === ws.cwd) {
            const busyWarn = document.createElement('div');
            busyWarn.className = 'ws-manage-busy-note';
            busyWarn.textContent =
              wsManageState.forceRemoveReason ||
              'Workspace is currently busy. Force remove will interrupt active work.';
            row.appendChild(busyWarn);

            const forceBtn = document.createElement('button');
            forceBtn.type = 'button';
            forceBtn.textContent = 'Force remove';
            forceBtn.disabled = wsManageState.busy;
            forceBtn.addEventListener('click', () => {
              void runRemoveWorkspace(ws.cwd, true);
            });
            const cancelBtn = document.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.textContent = 'Cancel';
            cancelBtn.addEventListener('click', () => {
              wsManageState.forceRemoveCwd = null;
              wsManageState.forceRemoveReason = '';
              renderWorkspaceManagement();
            });
            actions.appendChild(forceBtn);
            actions.appendChild(cancelBtn);
          } else if (wsManageState.confirmRemoveCwd === ws.cwd) {
            const confirmBtn = document.createElement('button');
            confirmBtn.type = 'button';
            confirmBtn.textContent = 'Confirm remove';
            confirmBtn.disabled = wsManageState.busy;
            confirmBtn.addEventListener('click', () => {
              void runRemoveWorkspace(ws.cwd, false);
            });
            const cancelBtn = document.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.textContent = 'Cancel';
            cancelBtn.addEventListener('click', () => {
              wsManageState.confirmRemoveCwd = null;
              renderWorkspaceManagement();
            });
            actions.appendChild(confirmBtn);
            actions.appendChild(cancelBtn);
          } else {
            const removeBtn = document.createElement('button');
            removeBtn.type = 'button';
            removeBtn.textContent = 'Remove';
            removeBtn.disabled = wsManageState.busy;
            removeBtn.addEventListener('click', () => {
              wsManageState.confirmRemoveCwd = ws.cwd;
              wsManageState.forceRemoveCwd = null;
              wsManageState.renamingCwd = null;
              renderWorkspaceManagement();
            });
            actions.appendChild(removeBtn);
          }
        }
        row.appendChild(actions);
      }

      list.appendChild(row);
    }
  }

  async function refreshWorkspaceTargetSelectors() {
    if (typeof loadWorkspaceList === 'function') {
      await loadWorkspaceList();
    }
  }

  async function loadWorkspaceManagement() {
    renderWorkspaceManagement();
    if (!token() || !workspaceManagementOn()) return;
    wsManageState.loading = true;
    try {
      const [capsRes, orderRes] = await Promise.all([
        fetch('/rc/capabilities', { headers: panelAuthHeaders(false) }),
        fetch('/rc/workspaces/order', { headers: panelAuthHeaders(false) }),
      ]);
      const capsBody = await capsRes.json().catch(() => null);
      const orderBody = await orderRes.json().catch(() => null);
      if (capsRes.ok && capsBody && capsBody.remoteControl) {
        ctx.caps = Object.assign({}, ctx.caps || {}, capsBody);
        const daemonWs =
          capsBody.remoteControl.daemon &&
          Array.isArray(capsBody.remoteControl.daemon.workspaces)
            ? capsBody.remoteControl.daemon.workspaces
            : [];
        wsManageState.workspaces = daemonWs;
      }
      if (orderRes.ok && orderBody && Array.isArray(orderBody.cwds)) {
        wsManageState.order = orderBody.cwds;
      }
      renderWorkspaceManagement();
    } catch (e) {
      setWsManageNote(failureOf(e, 'loading registered workspaces'));
    } finally {
      wsManageState.loading = false;
    }
  }

  async function runAddWorkspace(payload, successLabel) {
    if (!token() || wsManageState.busy) return;
    wsManageState.busy = true;
    setWsManageNote('');
    renderWorkspaceManagement();
    try {
      const res = await fetch('/rc/workspaces', {
        method: 'POST',
        headers: panelAuthHeaders(true),
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setWsManageNote(describeFailure(res, body, 'adding workspace'));
      } else {
        if ($('ws-manage-cwd')) $('ws-manage-cwd').value = '';
        if ($('ws-manage-display-name')) $('ws-manage-display-name').value = '';
        wsManageState.suggestions = [];
        setWsManageNote(
          successLabel + (body && body.cwd ? ': ' + body.cwd : '.'),
        );
        await loadWorkspaceManagement();
        await refreshWorkspaceTargetSelectors();
      }
    } catch (e) {
      setWsManageNote(failureOf(e, 'adding workspace'));
    } finally {
      wsManageState.busy = false;
      renderWorkspaceManagement();
    }
  }

  async function runUpdateWorkspaceMeta(workspaceCwd, displayName) {
    if (!token() || wsManageState.busy) return;
    wsManageState.busy = true;
    setWsManageNote('');
    renderWorkspaceManagement();
    try {
      const res = await fetch('/rc/workspaces/meta', {
        method: 'PATCH',
        headers: panelAuthHeaders(true),
        body: JSON.stringify({
          workspace: workspaceCwd,
          displayName: displayName,
        }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setWsManageNote(describeFailure(res, body, 'renaming workspace'));
      } else {
        wsManageState.renamingCwd = null;
        setWsManageNote('Workspace updated.');
        await loadWorkspaceManagement();
        await refreshWorkspaceTargetSelectors();
      }
    } catch (e) {
      setWsManageNote(failureOf(e, 'renaming workspace'));
    } finally {
      wsManageState.busy = false;
      renderWorkspaceManagement();
    }
  }

  async function runRemoveWorkspace(workspaceCwd, force) {
    if (!token() || wsManageState.busy) return;
    wsManageState.busy = true;
    setWsManageNote('');
    renderWorkspaceManagement();
    try {
      const res = await fetch('/rc/workspaces', {
        method: 'DELETE',
        headers: panelAuthHeaders(true),
        body: JSON.stringify({
          workspace: workspaceCwd,
          ...(force ? { force: true } : {}),
        }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        if (res.status === 409 && body && body.code === 'workspace_busy' && !force) {
          const detail = formatBusyActivity(body.activity);
          wsManageState.confirmRemoveCwd = null;
          wsManageState.forceRemoveCwd = workspaceCwd;
          wsManageState.forceRemoveReason =
            'Workspace is busy' +
            (detail ? ' (' + detail + ')' : '') +
            '. Use Force remove to proceed anyway.';
          setWsManageNote(wsManageState.forceRemoveReason);
        } else {
          wsManageState.confirmRemoveCwd = null;
          wsManageState.forceRemoveCwd = null;
          wsManageState.forceRemoveReason = '';
          setWsManageNote(describeFailure(res, body, 'removing workspace'));
        }
      } else {
        wsManageState.confirmRemoveCwd = null;
        wsManageState.forceRemoveCwd = null;
        wsManageState.forceRemoveReason = '';
        setWsManageNote('Workspace removed: ' + workspaceCwd);
        await loadWorkspaceManagement();
        await refreshWorkspaceTargetSelectors();
      }
    } catch (e) {
      setWsManageNote(failureOf(e, 'removing workspace'));
    } finally {
      wsManageState.busy = false;
      renderWorkspaceManagement();
    }
  }

  const wsCwdInput = $('ws-manage-cwd');
  if (wsCwdInput) {
    wsCwdInput.addEventListener('input', () => {
      scheduleWsSuggestions(wsCwdInput.value);
    });
  }
  const wsAddForm = $('ws-manage-add-form');
  if (wsAddForm) {
    wsAddForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const cwd = $('ws-manage-cwd').value.trim();
      if (!cwd) return;
      const displayName = $('ws-manage-display-name')
        ? $('ws-manage-display-name').value.trim()
        : '';
      const persist = $('ws-manage-persist')
        ? $('ws-manage-persist').checked
        : false;
      const payload = { cwd: cwd, persist: persist };
      if (displayName) payload.displayName = displayName;
      void runAddWorkspace(payload, 'Workspace added');
    });
  }
  const wsScratchBtn = $('ws-manage-scratch-btn');
  if (wsScratchBtn) {
    wsScratchBtn.addEventListener('click', () => {
      void runAddWorkspace({ kind: 'scratch' }, 'Scratch workspace created');
    });
  }

  // loadDaemonManifest() and the watched-session auto-restore (below)
  // both used to run unconditionally here at script-load. They now run
  // from authGate()'s success branch (see the token() helper, above)
  // instead - self-guarding on token() *presence* isn't enough, since a
  // stale/invalid stored token would still fire these eagerly before the
  // auth gate has validated it. See restoreWatchedSession(), used there.

  return {
    aggTimeoutMs,
    daemonPill,
    healthDotState,
    loadDaemonManifest,
    loadWorkspaceManagement,
    manifestDaemons,
    pollDaemonHealths,
    relTime,
    renderWorkspaceManagement,
    runLlamaSwapRefresh,
    workspaceManagementOn,
    wsManageState,
  };
  });
})();
