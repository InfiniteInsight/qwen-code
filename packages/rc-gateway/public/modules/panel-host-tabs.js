/* Host actions (#192), host tabs (#212, #278), and closed tabs (#256). */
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

  register('host-tabs', function (ctx) {
  const {
    $,
    convoTitle,
    failureDetailLine,
    failureOf,
    h1Text,
    isolatedFolder,
    listShown,
    relativeTime,
    renderList,
    requestHostTerminal,
    setMoreOpen,
    setStatus,
    token,
  } = ctx;

  // #192. Host actions: programs on the gateway's host that the owner
  // listed in ~/.qwen/rc/host-actions.json, the Windows tray launcher
  // first among them. When the launcher is down, a conversation started
  // here never gets its terminal tab and nothing else on the page says
  // why, so each action is a row saying whether it is running, with a way
  // to start it: under Folder on host in the sheet, and under More > Host.
  //
  // The list is read as the sheet or More opens, never on a timer: every
  // read runs each action's status program on the host. A 404 (no file on
  // this gateway) or a 403 (a token that may not run them) draws nothing.
  const hostActs = {
    list: null, // [{ name, label, running }] from the last read, or null
    busy: new Set(), // names whose Start is in flight
    seq: 0, // a read that a later one overtook is dropped
    els: new Map(), // name -> its nodes in the sheet and in More
  };
  // One node for the life of the page: renderFooter rebuilds the sheet's
  // rows on every change, and re-appends this rather than redrawing it,
  // so a Start in flight keeps its "starting…" across those redraws.
  const hostActsSheet = document.createElement('div');
  hostActsSheet.id = 'h1-host-acts';
  hostActsSheet.hidden = true;
  hostActsSheet.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-host-act]');
    if (b) void startHostAction(b.dataset.hostAct);
  });
  async function readHostActions() {
    if (!token()) return;
    const seq = ++hostActs.seq;
    let res;
    try {
      res = await fetch('/rc/host/actions', {
        headers: { Authorization: 'Bearer ' + token() },
      });
    } catch {
      return; // a blip keeps what is drawn
    }
    if (seq !== hostActs.seq) return;
    if (res.status === 404 || res.status === 403 || res.status === 401) {
      hostActs.list = null;
      renderHostActions();
      return;
    }
    if (!res.ok) return;
    const body = await res.json().catch(() => null);
    if (seq !== hostActs.seq) return;
    if (!body || !Array.isArray(body.actions)) return;
    hostActs.list = body.actions.filter(
      (a) =>
        a &&
        typeof a.name === 'string' &&
        typeof a.label === 'string' &&
        typeof a.running === 'boolean',
    );
    // #198: a probe whose program could not be spawned carries
    // error: 'ENOENT: powershell.exe'; anything else is not trusted.
    for (const a of hostActs.list) {
      if (typeof a.error !== 'string') delete a.error;
    }
    renderHostActions();
  }
  // Start shows "starting…" for as long as the gateway takes (its start
  // program, then a probe), takes the answer's state at once, then reads
  // the list again. A refusal, or a start that left the program down, is
  // said in a toast with the code the gateway gave.
  async function startHostAction(name) {
    const a = (hostActs.list || []).find((x) => x.name === name);
    if (!a || a.running || hostActs.busy.has(name)) return;
    hostActs.busy.add(name);
    renderHostActions();
    let failed = '';
    try {
      const res = await fetch(
        '/rc/host/actions/' + encodeURIComponent(name) + '/start',
        {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + token() },
        },
      );
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        failed =
          body && typeof body.code === 'string'
            ? body.code
            : 'http ' + res.status;
        if (
          body &&
          body.code === 'spawn_failed' &&
          typeof body.error === 'string'
        ) {
          // #198: the command could not be spawned; the message names
          // the errno and the program, which is what the reader can act on.
          failed = body.error;
        }
        if (body && typeof body.exitCode === 'number') {
          failed += ' (exit ' + body.exitCode + ')';
        }
      } else if (body && typeof body.running === 'boolean') {
        a.running = body.running;
        if (!a.running) failed = 'still not running';
      }
    } catch {
      failed = 'gateway unreachable';
    }
    hostActs.busy.delete(name);
    renderHostActions();
    if (failed) setStatus(a.label + ' did not start: ' + failed);
    await readHostActions();
  }
  function hostActNodes(name) {
    const sheet = document.createElement('div');
    sheet.className = 'sh-row';
    const lbl = document.createElement('span');
    lbl.className = 'sh-lbl';
    const go = document.createElement('span');
    go.className = 'ha-go';
    const state = document.createElement('span');
    state.className = 'ha-state';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.hostAct = name;
    go.append(state, btn);
    sheet.append(lbl, go);
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'row';
    more.dataset.hostAct = name;
    const mLbl = document.createElement('span');
    mLbl.className = 'lbl';
    const mVal = document.createElement('span');
    mVal.className = 'val';
    const spacer = document.createElement('span');
    spacer.className = 'chev';
    spacer.setAttribute('aria-hidden', 'true');
    more.append(mLbl, mVal, spacer);
    more.addEventListener('click', () => void startHostAction(name));
    return { sheet, lbl, state, btn, more, mLbl, mVal };
  }
  function renderHostActions() {
    const list = hostActs.list || [];
    const hostGroup = $('more-g-host').parentElement;
    const seen = new Set();
    for (const a of list) {
      seen.add(a.name);
      let el = hostActs.els.get(a.name);
      if (!el) {
        el = hostActNodes(a.name);
        hostActs.els.set(a.name, el);
        hostActsSheet.append(el.sheet);
        // #256: before the Closed tabs row, which stays last in the group.
        hostGroup.insertBefore(el.more, $('more-closed-tabs'));
      }
      const busy = hostActs.busy.has(a.name);
      const state = a.running
        ? 'running'
        : a.error
          ? 'probe failed: ' + a.error
          : 'not running';
      h1Text(el.lbl, a.label);
      h1Text(el.state, state);
      el.state.dataset.running = String(a.running);
      el.state.dataset.failed = String(!a.running && !!a.error);
      el.btn.hidden = a.running;
      el.btn.disabled = busy;
      h1Text(el.btn, busy ? 'starting…' : 'Start');
      el.btn.setAttribute('aria-label', 'Start ' + a.label);
      h1Text(el.mLbl, a.label);
      h1Text(el.mVal, busy ? 'starting…' : state);
      // Not running, the row is the Start; running or starting, it is a
      // statement, and says so rather than looking pressable to no end.
      const can = !a.running && !busy;
      el.more.setAttribute('aria-disabled', String(!can));
      el.more.setAttribute(
        'aria-label',
        a.label + ', ' + (busy ? 'starting' : state) + (can ? ', start it' : ''),
      );
    }
    for (const [name, el] of hostActs.els) {
      if (seen.has(name)) continue;
      el.sheet.remove();
      el.more.remove();
      hostActs.els.delete(name);
    }
    hostActsSheet.hidden = list.length === 0;
  }

  // #212. The host's tabs (GET /rc/host/tabs). A conversation whose
  // terminal tab on the host ended without /quit (crashed) or vanished
  // without a word (lost) gets a badge on its row in the list, and the
  // status sheet a line with Reopen, Dismiss and Remove. Owner and write
  // tokens only, on a gateway that reports `hostTabs`: a reader and an
  // older gateway never read the route and see nothing. Read as the list
  // and the sheet open, every 30 s while the page is visible, and when the
  // owner event stream carries a tab's start or end.
  const hostTabs = {
    bySession: new Map(), // sessionId -> the crashed or lost record shown
    liveSessions: new Set(), // #278: sessionIds with a live WSL tab
    loaded: false,
    openBusy: new Set(), // sessionIds whose Open tab is in flight
    closed: [], // #256: each conversation's newest closed or quit record, newest first
    launcher: null, // { state, seenMsAgo } from the last read
    autoReopen: false,
    seq: 0, // a read that a later one overtook is dropped
    busy: new Map(), // tabId -> 'reopen' | 'dismiss' | 'remove'
    sig: '', // what the list's badges were drawn from
    pollId: null,
  };
  const HOST_TAB_POLL_MS = 30000;
  function hostTabsOn() {
    const rc = ctx.caps && ctx.caps.remoteControl;
    return !!(rc && rc.hostTabs === true && rc.writeScope === true);
  }
  // The record a badge and the sheet line are drawn from, or null.
  function hostTabFor(sessionId) {
    return (sessionId && hostTabs.bySession.get(sessionId)) || null;
  }
  function hostTabBadgeText(t) {
    return t.state === 'ghost' ? 'tab lost' : 'tab crashed';
  }
  function hostTabSig() {
    return JSON.stringify(
      [...hostTabs.bySession.values()].map((t) => [
        t.sessionId,
        t.tabId,
        t.state,
      ]),
    );
  }
  async function readHostTabs() {
    if (!token() || !hostTabsOn()) {
      hostTabs.loaded = false;
      hostTabs.liveSessions = new Set();
      if (hostTabs.bySession.size) {
        hostTabs.bySession = new Map();
        renderHostTabs();
      } else {
        renderHostTabLine();
      }
      if (hostTabs.closed.length) hostTabs.closed = [];
      renderClosedTabs();
      return;
    }
    const seq = ++hostTabs.seq;
    let res;
    try {
      res = await fetch('/rc/host/tabs', {
        headers: { Authorization: 'Bearer ' + token() },
      });
    } catch {
      return; // a blip keeps what is drawn
    }
    if (seq !== hostTabs.seq) return;
    if (res.status === 404 || res.status === 403 || res.status === 401) {
      hostTabs.loaded = false;
      hostTabs.bySession = new Map();
      hostTabs.liveSessions = new Set();
      hostTabs.closed = [];
      renderHostTabs();
      renderClosedTabs();
      return;
    }
    if (!res.ok) return;
    const body = await res.json().catch(() => null);
    if (seq !== hostTabs.seq) return;
    if (!body || !Array.isArray(body.tabs)) return;
    const by = new Map();
    const liveSet = new Set();
    for (const t of body.tabs) {
      if (!t || typeof t.tabId !== 'string') continue;
      if (typeof t.sessionId !== 'string') continue;
      if (t.state === 'live') {
        liveSet.add(t.sessionId);
        continue;
      }
      // Live, quit, closed and replaced draw no badge on the list (closed
      // and quit ones are listed by closedTabsOf below); a dismissed
      // record keeps its place on the host and loses its badge here.
      if (t.state !== 'crashed' && t.state !== 'ghost') continue;
      if (t.dismissed === true) continue;
      const prev = by.get(t.sessionId);
      if (!prev || (t.startedAt || 0) > (prev.startedAt || 0)) {
        by.set(t.sessionId, t);
      }
    }
    hostTabs.loaded = true;
    hostTabs.bySession = by;
    hostTabs.liveSessions = liveSet;
    hostTabs.closed = closedTabsOf(body.tabs, body.now);
    hostTabs.launcher =
      body.launcher && typeof body.launcher.state === 'string'
        ? body.launcher
        : null;
    hostTabs.autoReopen = body.autoReopen === true;
    renderHostTabs();
    renderClosedTabs();
  }
  function startHostTabsPoll() {
    if (!hostTabsOn()) return;
    void readHostTabs();
    if (hostTabs.pollId) return;
    hostTabs.pollId = setInterval(() => {
      if (!document.hidden) void readHostTabs();
    }, HOST_TAB_POLL_MS);
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && hostTabs.pollId) void readHostTabs();
  });
  // Redraw what shows a tab: the list's rows only when a badge changed
  // (the list has its own redraws), and the sheet's line always.
  function renderHostTabs() {
    const sig = hostTabSig();
    if (sig !== hostTabs.sig) {
      hostTabs.sig = sig;
      if (listShown()) renderList();
    }
    renderHostTabLine();
  }

  // The sheet's line: one node for the life of the page, re-appended by
  // renderFooter like the host actions, so a verb in flight keeps its
  // words across the sheet's redraws.
  const hostTabSheet = document.createElement('div');
  hostTabSheet.id = 'h1-host-tab';
  hostTabSheet.className = 'sh-col';
  hostTabSheet.hidden = true;
  {
    const head = document.createElement('div');
    head.className = 'sh-row';
    const lbl = document.createElement('span');
    lbl.className = 'sh-lbl';
    lbl.textContent = 'Host tab';
    const state = document.createElement('span');
    state.id = 'host-tab-state';
    head.append(lbl, state);
    const note = document.createElement('div');
    note.id = 'host-tab-note';
    const acts = document.createElement('div');
    acts.className = 'ht-acts';
    for (const [id, text] of [
      ['host-tab-reopen', 'Reopen'],
      ['host-tab-dismiss', 'Dismiss'],
      ['host-tab-remove', 'Remove'],
    ]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.id = id;
      b.textContent = text;
      acts.append(b);
    }
    hostTabSheet.append(head, note, acts);
  }
  // What happened to the tab, in words, with the exit code when there is
  // one: the wrapper's code classes (hostTabs.ts on the gateway).
  function hostTabStateWords(t) {
    if (t.state === 'ghost') return 'lost: no process on the host shows it';
    const code = Number.isInteger(t.exitCode) ? t.exitCode : null;
    if (code === null) return 'crashed: its process went without a word';
    const why =
      t.reason === 'killed'
        ? 'ended by SIGTERM'
        : t.reason === 'interrupted'
          ? 'stopped with Ctrl-C while re-attaching'
          : t.reason === 'daemon_gone'
            ? 'ended when its daemon went'
            : 'crashed';
    return why + ' (exit ' + code + ')';
  }
  function hostTabWhen(ms) {
    return Number.isFinite(ms) ? relativeTime(new Date(ms).toISOString()) : '';
  }
  function launcherWords(state, seenMsAgo) {
    const ago = Math.round((seenMsAgo || 0) / 1000);
    if (state === 'stale') {
      return 'the launcher stopped checking in ' + ago + ' s ago';
    }
    if (state === 'never') return 'no launcher has ever checked in here';
    return 'the launcher cannot be read';
  }
  // #278. Open a WSL tab from the status sheet (or More > This
  // conversation) when the watched conversation is open in the Web UI with
  // a daemon, is not running in WSL, and has no crashed/lost tab line.
  const openHostTabSheet = document.createElement('div');
  openHostTabSheet.id = 'h1-open-host-tab';
  openHostTabSheet.className = 'sh-row';
  openHostTabSheet.hidden = true;
  {
    const lbl = document.createElement('span');
    lbl.className = 'sh-ht-lbl';
    lbl.textContent = 'WSL tab';
    const go = document.createElement('span');
    go.className = 'ha-go';
    const st = document.createElement('span');
    st.id = 'open-host-tab-state';
    st.className = 'ha-state';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'open-host-tab-btn';
    btn.textContent = 'Open tab';
    btn.addEventListener('click', () => {
      if (ctx.watchedSessionId) void openHostTabForSession(ctx.watchedSessionId);
    });
    go.append(st, btn);
    openHostTabSheet.append(lbl, go);
  }
  async function openHostTabForSession(sessionId) {
    if (!sessionId || hostTabs.openBusy.has(sessionId)) return;
    hostTabs.openBusy.add(sessionId);
    renderHostTabLine();
    try {
      await requestHostTerminal(sessionId);
    } finally {
      hostTabs.openBusy.delete(sessionId);
      renderHostTabLine();
      await readHostTabs();
    }
  }
  {
    const moreOpenBtn = $('more-open-host-tab');
    if (moreOpenBtn) {
      moreOpenBtn.addEventListener('click', () => {
        if (!ctx.watchedSessionId) return;
        setMoreOpen(false);
        void openHostTabForSession(ctx.watchedSessionId);
      });
    }
  }
  function renderOpenHostTabControls() {
    const can = hostTabsOn() && !!ctx.watchedSessionId;
    const crashed = can ? hostTabFor(ctx.watchedSessionId) : null;
    const live = can && hostTabs.liveSessions.has(ctx.watchedSessionId);
    const busy = can && hostTabs.openBusy.has(ctx.watchedSessionId);
    const moreRow = $('more-open-host-tab');
    const moreVal = $('more-open-host-tab-val');
    if (moreRow) {
      moreRow.hidden = !can || live;
      moreRow.disabled = busy;
      if (moreVal) {
        h1Text(moreVal, busy ? 'opening…' : 'not open on host');
      }
    }
    // In the status sheet, #h1-host-tab already renders Reopen when the
    // tab crashed or was lost; #h1-open-host-tab covers conversations that
    // have no crashed/lost record and are not running in WSL (or shows
    // "open on the host" when live).
    if (!can || !hostTabs.loaded || crashed) {
      openHostTabSheet.hidden = true;
      return;
    }
    openHostTabSheet.hidden = false;
    const st = openHostTabSheet.querySelector('#open-host-tab-state');
    const btn = openHostTabSheet.querySelector('#open-host-tab-btn');
    h1Text(st, live ? 'open on the host' : 'not running');
    btn.hidden = live;
    btn.disabled = busy;
    h1Text(btn, busy ? 'opening…' : 'Open tab');
  }
  function renderHostTabLine() {
    renderOpenHostTabControls();
    const t = hostTabsOn() ? hostTabFor(ctx.watchedSessionId) : null;
    hostTabSheet.hidden = !t;
    if (!t) return;
    hostTabSheet.dataset.state = t.state;
    // When it ended, or, for a tab that went without a word, when the
    // gateway first found it gone.
    const ended = t.endedAt != null;
    const when = hostTabWhen(ended ? t.endedAt : t.lostAt);
    h1Text(
      hostTabSheet.querySelector('#host-tab-state'),
      hostTabStateWords(t) +
        (when ? (ended ? ', ' : ', noticed ') + when : ''),
    );
    const notes = [];
    if (t.autoReopenedAt != null) notes.push('reopened automatically once');
    else if (t.reopenedAt != null) {
      notes.push('reopen asked ' + hostTabWhen(t.reopenedAt));
    }
    const l = hostTabs.launcher;
    if (l && l.state !== 'live') {
      notes.push(launcherWords(l.state, l.seenMsAgo) + ', so Reopen cannot open a tab now');
    }
    const note = hostTabSheet.querySelector('#host-tab-note');
    h1Text(note, notes.join('; '));
    note.hidden = notes.length === 0;
    const busy = hostTabs.busy.get(t.tabId) || '';
    const btn = (id) => hostTabSheet.querySelector('#' + id);
    h1Text(btn('host-tab-reopen'), busy === 'reopen' ? 'reopening…' : 'Reopen');
    h1Text(btn('host-tab-dismiss'), busy === 'dismiss' ? 'dismissing…' : 'Dismiss');
    h1Text(btn('host-tab-remove'), busy === 'remove' ? 'removing…' : 'Remove');
    for (const id of ['host-tab-reopen', 'host-tab-dismiss', 'host-tab-remove']) {
      btn(id).disabled = !!busy;
    }
  }
  // What a reopen answered, in words, on the status line: the sheet's
  // Reopen and the Closed tabs panel's both say it this way. True when
  // the gateway queued the tab (202).
  function reportHostTabReopen(res, body, did) {
    if (res.status === 202) {
      const live = body && body.launcherState === 'live';
      setStatus(
        live
          ? 'tab reopening on the host…'
          : 'tab queued on the host; ' +
              launcherWords(body && body.launcherState, body && body.launcherSeenMsAgo),
      );
      return true;
    }
    if (res.status === 200 && body && body.alreadyMirrored) {
      setStatus('already open on the host');
    } else if (body && body.code === 'launcher_unavailable') {
      setStatus(
        'no tab reopened: ' +
          launcherWords(body.launcherState, body.launcherSeenMsAgo),
      );
    } else {
      setStatus(did + ' failed: ' + failureDetailLine(res, body));
    }
    return false;
  }
  async function hostTabVerb(verb) {
    const t = hostTabFor(ctx.watchedSessionId);
    if (!t || hostTabs.busy.has(t.tabId)) return;
    if (
      verb === 'remove' &&
      !window.confirm(
        'Remove the record of this crashed tab? The conversation stays; ' +
          'only the note that its tab on the host ended goes.',
      )
    ) {
      return;
    }
    hostTabs.busy.set(t.tabId, verb);
    renderHostTabLine();
    const path =
      '/rc/host/tabs/' +
      encodeURIComponent(t.tabId) +
      (verb === 'remove' ? '' : '/' + verb);
    let res = null;
    let body = null;
    let threw = null;
    try {
      res = await fetch(path, {
        method: verb === 'remove' ? 'DELETE' : 'POST',
        headers: { Authorization: 'Bearer ' + token() },
      });
      body = await res.json().catch(() => null);
    } catch (e) {
      threw = e;
    }
    hostTabs.busy.delete(t.tabId);
    const did = verb === 'reopen' ? 'reopen of the host tab' : verb + ' of the host tab';
    if (threw) {
      renderHostTabLine();
      setStatus(failureOf(threw, did));
      return;
    }
    if (verb === 'reopen') {
      reportHostTabReopen(res, body, did);
    } else if (res.ok) {
      // Gone from here at once; the next read agrees.
      hostTabs.bySession.delete(t.sessionId);
    } else {
      setStatus(did + ' failed: ' + failureDetailLine(res, body));
    }
    renderHostTabs();
    await readHostTabs();
  }
  hostTabSheet.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b || b.disabled) return;
    if (b.id === 'host-tab-reopen') void hostTabVerb('reopen');
    else if (b.id === 'host-tab-dismiss') void hostTabVerb('dismiss');
    else if (b.id === 'host-tab-remove') void hostTabVerb('remove');
  });

  // #256. Closed tabs: the host tabs the owner closed (the window went) or
  // ended with /quit, in the last 7 days (the gateway keeps no older),
  // listed in More > Host with a Reopen each. One entry per conversation:
  // its newest record, and only when that one is closed or quit, so a
  // conversation that has a newer tab, crashed or live, is not listed.
  // A record a reopen was asked for in the last 10 minutes that no new tab
  // has answered yet is held back, so an entry does not come back while its
  // tab is opening. The mechanism is the record's own reopenedAt (newer
  // than its end) and the newest-record rule above: a tab that attaches
  // starts a newer record, which then is the one listed or not. The
  // minutes are counted on the gateway's clock (`now` in the list answer),
  // the one that wrote reopenedAt; an older gateway sends none and the
  // phone's clock stands in.
  const CLOSED_TAB_PENDING_MS = 10 * 60 * 1000;
  function closedTabsOf(tabs, gatewayNow) {
    const newest = new Map();
    for (const t of tabs) {
      if (!t || typeof t.tabId !== 'string') continue;
      if (typeof t.sessionId !== 'string') continue;
      const prev = newest.get(t.sessionId);
      if (!prev || (t.startedAt || 0) >= (prev.startedAt || 0)) {
        newest.set(t.sessionId, t);
      }
    }
    const now = Number.isFinite(gatewayNow) ? gatewayNow : Date.now();
    return [...newest.values()]
      .filter((t) => {
        if (t.state !== 'closed' && t.state !== 'quit') return false;
        if (t.dismissed === true) return false;
        return !(
          Number.isFinite(t.reopenedAt) &&
          t.reopenedAt >= (t.endedAt || 0) &&
          now - t.reopenedAt < CLOSED_TAB_PENDING_MS
        );
      })
      .sort(
        (a, b) =>
          (b.endedAt || b.startedAt || 0) - (a.endedAt || a.startedAt || 0),
      );
  }
  let closedTabsSig = '';
  function renderClosedTabs() {
    const list = hostTabsOn() ? hostTabs.closed : [];
    const row = $('more-closed-tabs');
    row.hidden = list.length === 0;
    const val = row.querySelector('.val');
    const count = list.length ? String(list.length) : '';
    if (val.textContent !== count) val.textContent = count;
    const box = $('closed-tabs-list');
    const note = $('closed-tabs-note');
    const l = hostTabs.launcher;
    const noteText =
      l && l.state !== 'live'
        ? launcherWords(l.state, l.seenMsAgo) + ', so Reopen cannot open a tab now'
        : '';
    h1Text(note, noteText);
    note.hidden = noteText === '';
    $('closed-tabs-empty').hidden = list.length > 0;
    const rows = list.map((t) => {
      const known = ctx.pastConvos.find((c) => c && c.sessionId === t.sessionId);
      const when = hostTabWhen(t.endedAt);
      return {
        tabId: t.tabId,
        sessionId: t.sessionId,
        title: known ? convoTitle(known) : String(t.sessionId).slice(0, 8),
        folder: isolatedFolder(t.cwd || ''),
        how:
          (t.state === 'quit' ? 'quit with /quit' : 'window closed') +
          (when ? ', ' + when : ''),
        busy: hostTabs.busy.get(t.tabId) === 'reopen',
      };
    });
    const sig = JSON.stringify(rows);
    if (sig === closedTabsSig) return;
    closedTabsSig = sig;
    box.textContent = '';
    for (const r of rows) {
      const el = document.createElement('div');
      el.className = 'ct-entry';
      el.dataset.tab = r.tabId;
      el.dataset.session = r.sessionId;
      const text = document.createElement('div');
      text.className = 'ct-text';
      for (const [cls, v] of [
        ['ct-title', r.title],
        ['ct-folder', r.folder],
        ['ct-how', r.how],
      ]) {
        const d = document.createElement('span');
        d.className = cls;
        d.textContent = v;
        text.append(d);
      }
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = r.busy ? 'reopening…' : 'Reopen';
      b.disabled = r.busy;
      b.setAttribute(
        'aria-label',
        (r.busy ? 'Reopening ' : 'Reopen ') + r.title,
      );
      el.append(text, b);
      box.append(el);
    }
  }
  async function reopenClosedTab(tabId) {
    const t = hostTabs.closed.find((x) => x.tabId === tabId);
    if (!t || hostTabs.busy.has(tabId)) return;
    hostTabs.busy.set(tabId, 'reopen');
    renderClosedTabs();
    let res = null;
    let body = null;
    let threw = null;
    try {
      res = await fetch(
        '/rc/host/tabs/' + encodeURIComponent(tabId) + '/reopen',
        { method: 'POST', headers: { Authorization: 'Bearer ' + token() } },
      );
      body = await res.json().catch(() => null);
    } catch (e) {
      threw = e;
    }
    hostTabs.busy.delete(tabId);
    const did = 'reopen of the host tab';
    if (threw) {
      renderClosedTabs();
      setStatus(failureOf(threw, did));
      return;
    }
    // Queued: gone from here at once; the next read agrees.
    if (reportHostTabReopen(res, body, did)) {
      hostTabs.closed = hostTabs.closed.filter((x) => x.tabId !== tabId);
    }
    renderClosedTabs();
    await readHostTabs();
  }
  $('closed-tabs-list').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    const entry = b && b.closest('.ct-entry');
    if (!entry || b.disabled) return;
    void reopenClosedTab(entry.dataset.tab);
  });

  return {
    hostTabBadgeText,
    hostTabFor,
    hostTabStateWords,
    hostTabsOn,
    openHostTabForSession,
    readHostActions,
    readHostTabs,
    renderClosedTabs,
    renderHostTabLine,
    startHostTabsPoll,
    hostActsSheet,
    hostTabSheet,
    hostTabs,
    openHostTabSheet,
  };
  });
})();
