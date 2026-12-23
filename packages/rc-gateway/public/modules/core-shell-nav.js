/* Window bus, panels, find-in-chat, H1 menu, dir picker, and session verbs. */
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

  register('core-shell-nav', function (ctx) {
  const {
    $,
    MAX_RECENT,
    PANE_QUERY,
    UI_PREFIX,
    WORKSPACES_KEY,
    appendCapped,
    archivePastConversation,
    canUseDaemonStorageCleanup,
    clean,
    clearPendingAttachmentsForSession,
    clearTranscript,
    clearWarmSessions,
    closeRowMenu,
    configPanelOn,
    convoTitle,
    describeFailure,
    detachWebTerminal,
    endedOnPurpose,
    evictWarmSession,
    exportConversation,
    exportSessionBundle,
    failureOf,
    fmtK,
    folderMenuShown,
    folderRows,
    ghcListClosed,
    githubOn,
    h1Text,
    healthDotState,
    hostTabsOn,
    listFolders,
    liveTickWanted,
    loadDaemonStorage,
    loadGitPanel,
    loadPrsPanel,
    loadScheduledTasks,
    loadUsageDashboard,
    loadWorkspaceConfigApprovals,
    loadWorkspaceManagement,
    logLines,
    manifestDaemons,
    mergeFolderRows,
    moreFacts,
    openArtSheet,
    openConfigPanel,
    openConversationById,
    openSettingsPermsPanel,
    openWebTerminalPanel,
    persistWatch,
    prTriageOn,
    rcCall,
    rcDetail,
    readGitHubAccounts,
    readHostActions,
    readHostTabs,
    refreshArchivedConversations,
    refreshArchivedCount,
    refreshCatalog,
    refreshPastConversations,
    renameFromList,
    renderAgentSheetSoon,
    renderClosedTabs,
    renderFooter,
    renderGitHub,
    renderGitPanel,
    renderIdleGhost,
    renderList,
    renderLiveStrip,
    renderModelPickerRows,
    renderPrsPanel,
    renderScheduledPanel,
    renderUsagePanel,
    resumeConversation,
    runLlamaSwapRefresh,
    scheduledTasksOn,
    scrollTranscript,
    sessionTranscriptCompactOn,
    setFolderMenuOpen,
    setListFolder,
    setSheetOpen,
    setStatus,
    settingsPanelOn,
    shownFolder,
    startLiveTick,
    startWatch,
    stopExtensionOpPoll,
    stopGitHubFlow,
    stopListRosterTick,
    stopLiveTick,
    strOr,
    syncArtifactsControl,
    syncBundleExportControls,
    syncDaemonStorageCard,
    syncGitWorkspaceOptions,
    threadsFollow,
    token,
    transcriptModel,
    uiRead,
    uiWrite,
    usageDashboardOn,
    webTerminalOn,
    withCatalog,
    workspaceGitOn,
    wsConfigApprovalsHeldCount,
    wsLastData,
  } = ctx;


  // #77. Is some other window on this origin already on this same conversation
  // right now? Storage cannot answer that, and the question matters because
  // the shared record is read in two situations that look identical to the
  // page: a tab rebuilt after the browser dropped its sessionStorage, which
  // wants the adopt, and a second window opened beside a live one, which does
  // not. A live sibling is not identical and it is directly observable, so ask
  // it. This does not gate the adopt. The page cannot know which of the two
  // situations the user meant, and a wrong guess that withheld the restore
  // would strand the window on the unwatched page, whose only route onto a
  // conversation is the List screen (#185). So the restore always
  // runs at full speed and the answer only decides whether the window says
  // out loud that it joined another window's conversation.
  const WINDOW_BUS = 'qwen-rc:window-bus';
  const ASK_WAIT_MS = 250;
  const busListeners = [];
  let windowBus = null;

  function ensureWindowBus() {
    if (windowBus || typeof BroadcastChannel !== 'function') return;
    try {
      windowBus = new BroadcastChannel(WINDOW_BUS);
    } catch {
      return;
    }
    windowBus.onmessage = (e) => {
      const d = e && e.data;
      if (!d) return;
      // The answer side is live for the whole life of a window that holds a
      // conversation, independent of whoever is asking. A window with no
      // conversation stays quiet, so an idle second tab never makes a fresh
      // window think it joined something.
      if (d.kind === 'who-is-watching' && ctx.watchedSessionId) {
        try {
          windowBus.postMessage({
            kind: 'watching',
            sessionId: ctx.watchedSessionId,
          });
        } catch {
          /* a bus that cannot answer is a bus that says nothing, which is
             the same as nobody answering: the note stays off */
        }
      }
      for (const fn of busListeners.slice()) fn(d);
    };
  }

  // Resolves with the session id a live sibling is on, or null when nobody
  // answered within the budget. Called only after a restore that came off the
  // shared record, so the wait is never on the path that puts the transcript
  // on screen.
  function askWhoIsWatching() {
    return new Promise((resolve) => {
      ensureWindowBus();
      if (!windowBus) {
        resolve(null);
        return;
      }
      let settled = false;
      const finish = (v) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const i = busListeners.indexOf(listen);
        if (i >= 0) busListeners.splice(i, 1);
        resolve(v);
      };
      const listen = (d) => {
        if (d.kind === 'watching' && d.sessionId) finish(String(d.sessionId));
      };
      const timer = setTimeout(() => finish(null), ASK_WAIT_MS);
      busListeners.push(listen);
      try {
        windowBus.postMessage({ kind: 'who-is-watching' });
      } catch {
        finish(null);
      }
    });
  }

  // #77. The one-tap way out of a conversation this window joined on its own.
  // It runs the shipped create path rather than a second one: the folder this
  // window joined is typed into the same input New conversation reads, so the
  // button cannot drift from it and cannot start a session in a folder the
  // page never resolved.
  let joinedNoteCwd = null;
  let joinedNoteTarget = null;
  let joinedNoteShown = false;
  function showJoinedNote(title, cwd, originWords) {
    if (joinedNoteShown) return;
    joinedNoteShown = true;
    joinedNoteCwd = strOr(cwd, '');
    joinedNoteTarget = null;
    const joinBtn = $('joined-note-join');
    if (joinBtn) joinBtn.hidden = true;
    const newBtn = $('joined-note-new');
    if (newBtn) newBtn.hidden = false;
    $('joined-note-text').textContent =
      'this window joined ' +
      (strOr(title, '') || 'the last conversation') +
      ' ' +
      (strOr(originWords, '') || 'from another window on this browser');
    $('joined-note').hidden = false;
  }
  function showLiveElsewhereNote(sessionId, cwd, source) {
    if (joinedNoteShown || !sessionId) return;
    joinedNoteShown = true;
    joinedNoteTarget = { sessionId: String(sessionId), cwd: strOr(cwd, '') };
    const joinBtn = $('joined-note-join');
    if (joinBtn) joinBtn.hidden = false;
    const newBtn = $('joined-note-new');
    if (newBtn) newBtn.hidden = true;
    $('joined-note-text').textContent =
      source === 'host_tab'
        ? 'another conversation is live in a terminal on the host'
        : 'another conversation is live on another device';
    $('joined-note').hidden = false;
  }
  function hideJoinedNote() {
    const box = $('joined-note');
    if (box) box.hidden = true;
    joinedNoteTarget = null;
    hideContinueNudge();
  }
  function showContinueNudge(reasonWords) {
    const rc = ctx.caps && ctx.caps.remoteControl;
    if (rc && rc.writeScope === false) return;
    const box = $('continue-nudge');
    const txt = $('continue-nudge-text');
    if (!box || !txt) return;
    txt.textContent = reasonWords;
    box.hidden = false;
  }
  function hideContinueNudge() {
    const box = $('continue-nudge');
    if (box) box.hidden = true;
  }
  $('continue-nudge-dismiss').onclick = () => hideContinueNudge();
  $('continue-nudge-btn').onclick = () => {
    if ($('prompt').value.trim()) {
      setStatus('the composer has a draft: clear it to continue');
      return;
    }
    if ($('send').disabled) {
      setStatus('a send is still in flight');
      return;
    }
    hideContinueNudge();
    $('prompt').value = 'continue';
    void $('send').onclick();
  };
  $('joined-note-join').onclick = () => {
    const target = joinedNoteTarget;
    hideJoinedNote();
    if (!target || !target.sessionId) return;
    if (target.cwd) {
      void resumeConversation(target.sessionId, target.cwd, null, {
        explicit: true,
      });
    } else {
      void openConversationById(target.sessionId);
    }
  };
  $('joined-note-new').onclick = () => {
    hideJoinedNote();
    $('new-session-cwd').value = joinedNoteCwd;
    $('new-session').click();
  };

  ensureWindowBus();

  // Auth gate (add-rc-viewer-ui-reorg task 1): #auth-gate (pairing only)
  // and #app-body (everything else) are mutually exclusive. Later tasks
  // (tabs, pinning, status dot) live entirely inside #app-body.
  function showApp() {
    $('auth-gate').hidden = true;
    $('app-body').hidden = false;
    // #175, #185: the list's New conversation (#193: the folder screen
    // behind it) is the way in when a first browse never succeeds, so
    // the list is drawn with the app rather than waiting on one. Both
    // callers reach here after an await, so the list's state further
    // down the script is already initialised.
    renderList();
    restorePanel(); // #187: the panel screen open before a reload
  }
  function showAuthGate() {
    if (ctx.healthPollId) {
      clearInterval(ctx.healthPollId);
      ctx.healthPollId = null;
    }
    if (typeof clearWarmSessions === 'function') clearWarmSessions();
    $('auth-gate').hidden = false;
    $('app-body').hidden = true;
  }

  // #187 (h1). The More screen and its panel screens. The four panes the
  // tab bar once switched between (add-rc-viewer-ui-reorg task 2) are gone
  // as panes: the chat is the screen, and every card Operations, Settings
  // and Diagnostics held is a section of one panel screen, which More
  // lists as a row in the drawing's four groups. The cards keep their ids,
  // so every handler that finds its element with `$` works whichever
  // screen is open, or none. The pins went with the tab bar (#184).
  const PANEL_KEYS = Array.from(
    document.querySelectorAll('#panel-body > .panel'),
    (p) => p.dataset.panel,
  );
  function paneLayout() {
    return PANE_QUERY.matches;
  }
  function moreRow(key) {
    return document.querySelector(
      '#more-screen .row[data-panel="' + key + '"]',
    );
  }

  // #184. The More screen, the ⋯ menu, the inspector sheet and the
  // conversation list are each one open-or-shut state. Opening one shuts
  // the others that would overlap it, and Escape shuts whichever is on
  // top and hands focus back to the control that opened it. A panel
  // screen is More's child, so it shuts with More.
  function setMoreOpen(open, quiet) {
    const scr = $('more-screen');
    if (!open) closePanel(false);
    if (scr.hidden === !open) return;
    scr.hidden = !open;
    $('h1-more').setAttribute('aria-expanded', String(open));
    if (!open) return;
    closeH1Menu(false);
    // #188: in the pane layout the list is beside More, not under it,
    // and the sheet is in the one pane More is about to take.
    if (paneLayout()) setSheetOpen(false);
    else setListOpen(false);
    renderMoreValues();
    void readHostActions(); // #192: the Host rows, read as More opens
    void readHostTabs(); // #256: the Closed tabs row's count, read as More opens
    void loadWorkspaceConfigApprovals(false); // #242: held workspace policy/routing badge
    $('more-github').hidden = !githubOn(); // #257: no row on an older gateway
    $('more-scheduled').hidden = !scheduledTasksOn(); // #320
    $('more-prs').hidden = !prTriageOn(); // #320
    $('more-config').hidden = !configPanelOn(); // #325
    $('more-git').hidden = !workspaceGitOn(); // #324
    $('more-usage').hidden = !usageDashboardOn(); // #329
    $('more-settings').hidden = !settingsPanelOn(); // #330
    $('more-terminal').hidden = !webTerminalOn(); // #330
    if (quiet) return;
    const first = scr.querySelector('.row');
    if (first) first.focus({ preventScroll: true });
  }
  $('h1-more').addEventListener('click', () =>
    setMoreOpen($('more-screen').hidden),
  );
  $('more-back').addEventListener('click', () => {
    setMoreOpen(false);
    $('h1-more').focus({ preventScroll: true });
  });

  // A row opens its panel screen over More, titled with the row's own
  // name, scrolled to the top, with focus on its way back.
  function openPanel(key) {
    const panel = $('panel-' + key);
    if (!panel || !PANEL_KEYS.includes(key)) return;
    setMoreOpen(true, true);
    for (const p of $('panel-body').children) p.hidden = p !== panel;
    const row = moreRow(key);
    $('panel-title').textContent = row
      ? row.querySelector('.lbl').textContent
      : '';
    $('panel-screen').hidden = false;
    $('panel-body').scrollTop = 0;
    ctx.openPanelKey = key;
    savePanel(key);
    onPanelOpen(key);
    $('panel-back').focus({ preventScroll: true });
  }
  function closePanel(refocus) {
    const scr = $('panel-screen');
    if (scr.hidden) return;
    scr.hidden = true;
    const key = ctx.openPanelKey;
    ctx.openPanelKey = null;
    savePanel(null);
    if (key === 'github') stopGitHubFlow(); // #257: the code leaves the page with the panel
    if (key === 'config') stopExtensionOpPoll(); // #325: stop polling when leaving config panel
    if (key === 'terminal') detachWebTerminal(); // #330: detach SSE on panel close (PTY stays alive)
    // What a panel loaded can change a row's value (the token count, the
    // bridges' names), so More is redrawn before it shows again.
    renderMoreValues();
    if (!refocus) return;
    const row = moreRow(key);
    // A row that went while its panel was open (the last closed tab was
    // reopened) is hidden and takes no focus: the Host group's heading
    // does, so focus stays on the More screen.
    if (row && row.getClientRects().length > 0) {
      row.focus({ preventScroll: true });
    } else if (row) {
      const head = $('more-g-host');
      head.tabIndex = -1;
      head.focus({ preventScroll: true });
    }
  }
  $('more-screen').addEventListener('click', (e) => {
    const row = e.target.closest('.row[data-panel]');
    if (row) openPanel(row.dataset.panel);
  });
  $('panel-back').addEventListener('click', () => closePanel(true));
  $('panel-screen').addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    closePanel(true);
  });
  // What a screen does as it opens. The Models card read llama-swap when
  // its <details> opened; the screen that holds it is what opens now.
  function onPanelOpen(key) {
    if (key !== 'github') stopGitHubFlow(); // #257
    if (key === 'github') {
      // A saved panel from a newer gateway, opened on an older one.
      if (!githubOn()) {
        closePanel(false);
        return;
      }
      renderGitHub();
      void readGitHubAccounts();
    }
    if (key === 'daemons') {
      void runLlamaSwapRefresh();
      void loadWorkspaceManagement();
    }
    if (key === 'install') renderInstall();
    if (key === 'files') {
      $('more-files-open').disabled = !ctx.watchedSessionId;
      $('more-artifacts-open').disabled = !ctx.watchedSessionId;
      syncArtifactsControl(); // #127: hidden on a gateway without the reads
    }
    if (key === 'share') {
      $('more-export').disabled = !ctx.watchedSessionId;
      $('more-export-bundle').disabled = !ctx.watchedSessionId;
      syncBundleExportControls();
    }
    if (key === 'sessions') {
      const isOwner =
        !(ctx.caps && ctx.caps.remoteControl && ctx.caps.remoteControl.ownerScope === false);
      $('session-import-btn').hidden = !isOwner;
    }
    if (key === 'closed-tabs') {
      renderClosedTabs();
      void readHostTabs();
    }
    if (key === 'trust') {
      void loadWorkspaceConfigApprovals(false);
    }
    if (key === 'diag') {
      syncDaemonStorageCard();
      if (canUseDaemonStorageCleanup()) void loadDaemonStorage();
    }
    if (key === 'scheduled') {
      if (!scheduledTasksOn()) {
        closePanel(false);
        return;
      }
      renderScheduledPanel();
      void loadScheduledTasks();
    }
    if (key === 'prs') {
      if (!prTriageOn()) {
        closePanel(false);
        return;
      }
      renderPrsPanel();
      void loadPrsPanel(false);
    }
    if (key !== 'config') stopExtensionOpPoll();
    if (key === 'config') {
      if (!configPanelOn()) {
        closePanel(false);
        return;
      }
      openConfigPanel();
    }
    if (key === 'git') {
      if (!workspaceGitOn()) {
        closePanel(false);
        return;
      }
      syncGitWorkspaceOptions();
      renderGitPanel();
      void loadGitPanel(false);
    }
    if (key === 'usage') {
      if (!usageDashboardOn()) {
        closePanel(false);
        return;
      }
      renderUsagePanel();
      void loadUsageDashboard(false);
    }
    if (key !== 'terminal') detachWebTerminal();
    if (key === 'settings') {
      if (!settingsPanelOn()) {
        closePanel(false);
        return;
      }
      openSettingsPermsPanel();
    }
    if (key === 'terminal') {
      if (!webTerminalOn()) {
        closePanel(false);
        return;
      }
      openWebTerminalPanel();
    }
  }

  // #138. Find in conversation. The model finds the rows (it holds all of
  // them; the view mounts a window of the list), the view paints them and
  // takes the reader to one, and this keeps the query, the hit list and the
  // place the reader was at when the search opened. A hit is a row, so
  // "n of N" counts rows, and the list is read again, debounced, whenever
  // the model changes, so it grows as a live turn adds rows.
  const findState = {
    open: false,
    query: '',
    hits: [],
    pos: -1,
    origin: null, // where the reader was when the search opened
    jumped: false, // a hit has been brought into view since
    moved: false, // the reader has scrolled since that
    timer: null,
    unsub: null,
  };
  const FIND_REFRESH_MS = 150;
  function findActiveItem() {
    const h = findState.hits[findState.pos];
    return h ? h.item : null;
  }
  function findPaint() {
    if (!ctx.transcriptView || typeof ctx.transcriptView.setFind !== 'function') return;
    const hits = findState.hits;
    ctx.transcriptView.setFind(
      findState.open && hits.length
        ? {
            query: findState.query,
            ids: hits.map((h) => h.id),
            active: findActiveItem(),
          }
        : null,
    );
  }
  function findRenderCount() {
    const n = findState.hits.length;
    const asked = findState.query.trim() !== '';
    const text = !asked
      ? ''
      : n
        ? Math.max(findState.pos, 0) + 1 + ' of ' + n
        : 'No match';
    const out = $('find-count');
    if (out.textContent !== text) out.textContent = text;
    $('find-prev').disabled = n === 0;
    $('find-next').disabled = n === 0;
  }
  // The hit to start from: the first at or after the row the reader was
  // on when the search opened, else the last (a reader at the end of the
  // conversation is shown the newest match).
  function findStartPos(hits) {
    if (!hits.length) return -1;
    const o = findState.origin;
    if (!o || o.end || !o.item) return hits.length - 1;
    const from = transcriptModel.items.indexOf(o.item);
    if (from < 0) return hits.length - 1;
    const at = hits.findIndex((h) => h.index >= from);
    return at < 0 ? hits.length - 1 : at;
  }
  function findReveal() {
    const item = findActiveItem();
    if (!item || !ctx.transcriptView || typeof ctx.transcriptView.revealItem !== 'function')
      return;
    findState.jumped = true;
    findState.moved = false;
    ctx.transcriptView.revealItem(item);
  }
  // Reads the hits again. `fresh` is a new query: start over from where
  // the reader was and bring the first hit into view. Otherwise (the list
  // changed under an open search) the hit being looked at stays the hit
  // being looked at, nothing scrolls, and only the count moves.
  function findRefresh(fresh) {
    if (findState.timer !== null) clearTimeout(findState.timer);
    findState.timer = null;
    if (!findState.open) return;
    const was = findActiveItem();
    const wasPos = findState.pos;
    findState.hits =
      typeof transcriptModel.search === 'function'
        ? transcriptModel.search(findState.query)
        : [];
    const hits = findState.hits;
    if (fresh) {
      findState.pos = findStartPos(hits);
    } else if (!hits.length) {
      findState.pos = -1;
    } else {
      const kept = was ? hits.findIndex((h) => h.item === was) : -1;
      findState.pos =
        kept >= 0 ? kept : Math.min(Math.max(wasPos, 0), hits.length - 1);
    }
    findRenderCount();
    findPaint();
    if (fresh) findReveal();
  }
  function findSoon() {
    if (findState.timer !== null) return;
    findState.timer = setTimeout(() => findRefresh(false), FIND_REFRESH_MS);
  }
  function findStep(delta) {
    const n = findState.hits.length;
    if (!n) return;
    findState.pos = (Math.max(findState.pos, 0) + delta + n) % n;
    findRenderCount();
    findPaint();
    findReveal();
  }
  function findOpen() {
    if (!ctx.watchedSessionId || $('app-body').hidden) return;
    if (!findState.open) {
      // Whatever else is over the chat gives way: the search is about the
      // chat, and the list pane at the laptop width is beside it already.
      setMoreOpen(false);
      setSheetOpen(false);
      closeH1Menu(false);
      if (!paneLayout()) setListOpen(false);
      findState.origin =
        ctx.transcriptView && typeof ctx.transcriptView.readerAnchor === 'function'
          ? ctx.transcriptView.readerAnchor()
          : null;
      findState.open = true;
      findState.jumped = false;
      findState.moved = false;
      $('find-bar').hidden = false;
      findState.unsub = transcriptModel.subscribe(() => findSoon());
    }
    const q = $('find-q');
    q.focus();
    q.select();
  }
  // Shuts the search and clears its marks. `restore` puts the reader back
  // where they were when it opened, unless they have scrolled since they
  // were last taken to a hit: then they are reading somewhere on purpose
  // and stay there. A conversation switch closes without restoring.
  function findClose(restore) {
    if (!findState.open) return;
    const o = findState.origin;
    const back = restore && findState.jumped && !findState.moved && o;
    findState.open = false;
    if (findState.timer !== null) clearTimeout(findState.timer);
    findState.timer = null;
    if (findState.unsub) findState.unsub();
    findState.unsub = null;
    findState.query = '';
    findState.hits = [];
    findState.pos = -1;
    findState.origin = null;
    const q = $('find-q');
    q.value = '';
    if (document.activeElement === q) q.blur();
    $('find-bar').hidden = true;
    findRenderCount();
    if (ctx.transcriptView && typeof ctx.transcriptView.setFind === 'function')
      ctx.transcriptView.setFind(null);
    if (back && ctx.transcriptView) {
      if (o.end) ctx.transcriptView.scrollToEnd();
      else if (o.item && typeof ctx.transcriptView.restorePlace === 'function')
        ctx.transcriptView.restorePlace(o.item, o.top);
    }
  }
  $('more-find').addEventListener('click', () => findOpen());
  $('find-q').addEventListener('input', () => {
    findState.query = $('find-q').value;
    findRefresh(true);
  });
  $('find-q').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing) return;
    e.preventDefault();
    findStep(e.shiftKey ? -1 : 1);
  });
  $('find-next').addEventListener('click', () => findStep(1));
  $('find-prev').addEventListener('click', () => findStep(-1));
  $('find-close').addEventListener('click', () => findClose(true));
  // The reader moving the transcript themselves: wheel, a finger drag, a
  // key that scrolls it, or a press on its own scrollbar.
  for (const type of ['wheel', 'touchmove', 'keydown']) {
    $('transcript').addEventListener(
      type,
      () => {
        findState.moved = true;
      },
      { passive: true },
    );
  }
  $('transcript').addEventListener(
    'pointerdown',
    (e) => {
      if (e.target === $('transcript')) findState.moved = true;
    },
    { passive: true },
  );
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!findState.open || e.defaultPrevented) return;
      const at = e.target;
      // From the field or the bar, or with focus on nothing or in the
      // transcript. Not from a screen or dialog that has the key itself.
      if (
        at === document.body ||
        $('find-bar').contains(at) ||
        $('transcript-wrap').contains(at)
      ) {
        e.preventDefault();
        findClose(true);
      }
      return;
    }
    // Ctrl or Cmd F on the laptop layout, when the composer (or any other
    // field) is not the focus: the browser's own find only reaches the
    // rows that are mounted, so this one runs on the whole conversation.
    // In the composer the key is the browser's, as a text field expects.
    if (
      (e.metaKey || e.ctrlKey) &&
      !e.altKey &&
      !e.shiftKey &&
      (e.key === 'f' || e.key === 'F')
    ) {
      if (!paneLayout() || $('app-body').hidden || !ctx.watchedSessionId) return;
      if (document.querySelector('dialog[open]')) return;
      const at = document.activeElement;
      const typing =
        at &&
        at !== $('find-q') &&
        (at.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(at.tagName));
      if (typing) return;
      e.preventDefault();
      findOpen();
    }
  });

  // #182 kept the open pane across a reload; what comes back now is the
  // open panel screen, over More so its back button goes where it would
  // have. Same rule as the conversation pointer (#50): this window's own
  // record first, then the profile-wide one. The tab and pins records an
  // older page saved are dropped rather than read: a tab named a whole
  // pane, which no single screen is.
  const PANEL_NAME = 'panel';
  function savePanel(key) {
    try {
      if (key) {
        sessionStorage.setItem(UI_PREFIX + PANEL_NAME, JSON.stringify(key));
      } else sessionStorage.removeItem(UI_PREFIX + PANEL_NAME);
    } catch {
      /* per-window copy is best-effort */
    }
    uiWrite(PANEL_NAME, key || undefined);
  }
  function loadPanel() {
    const ok = (v) => PANEL_KEYS.includes(v);
    try {
      const own = sessionStorage.getItem(UI_PREFIX + PANEL_NAME);
      if (own !== null) {
        const v = JSON.parse(own);
        if (ok(v)) return v;
      }
    } catch {
      /* fall through to the shared record */
    }
    return uiRead(PANEL_NAME, ok);
  }
  uiWrite('pins', undefined);
  uiWrite('tab', undefined);
  try {
    sessionStorage.removeItem(UI_PREFIX + 'tab');
  } catch {
    /* nothing to drop */
  }
  // Called by showApp, after the auth check: a row's value reads state
  // further down this script, which is only initialised by then.
  let panelRestored = false;
  function restorePanel() {
    if (panelRestored) return;
    panelRestored = true;
    const key = loadPanel();
    if (key) openPanel(key);
  }
  function renderMoreValues() {
    const v = {};
    if (ctx.storedFiles.length) v.files = String(ctx.storedFiles.length);
    // #190: both from what the page holds, as every value here is: the
    // turns on screen (counted the way the rewind picker counts them) and
    // the messages queued here for after this turn.
    if (ctx.watchedSessionId) {
      const turns = transcriptModel.userTurns().length;
      if (turns) v.rewind = turns + (turns === 1 ? ' turn' : ' turns');
      if (ctx.outbox.length) v.queue = ctx.outbox.length + ' queued';
    }
    $('more-find').disabled = !ctx.watchedSessionId; // #138
    const used = sessionUsageParts();
    if (used) v.usage = used.tokens + (used.cost ? ' \u00b7 ' + used.cost : '');
    if (ctx.permRules) {
      let n = 0;
      for (const sc of ['user', 'workspace']) {
        const rules = (ctx.permRules[sc] && ctx.permRules[sc].rules) || {};
        for (const rt of ['allow', 'ask', 'deny']) {
          if (Array.isArray(rules[rt])) n += rules[rt].length;
        }
      }
      v.perms = String(n);
    }
    const mcp = wsLastData.mcp;
    if (mcp && Array.isArray(mcp.servers)) {
      v.mcp = mcp.servers.filter((s) => s && !s.disabled).length + ' on';
    }
    const trust = wsLastData.trust;
    const heldCfgCount = wsConfigApprovalsHeldCount();
    if (heldCfgCount > 0) {
      const heldWord = heldCfgCount + ' held';
      v.trust =
        trust && trust.effective && trust.effective.state
          ? String(trust.effective.state) + ' \u00b7 ' + heldWord
          : heldWord;
    } else if (trust && trust.effective && trust.effective.state) {
      v.trust = String(trust.effective.state);
    }
    const daemons = manifestDaemons();
    if (daemons.length) {
      const now = Date.now();
      const up = daemons.filter((d) => healthDotState(d, now) === 'green');
      v.daemons = up.length + ' of ' + daemons.length;
    }
    if (hostTabsOn() && ctx.hostTabs.closed.length) {
      v['closed-tabs'] = String(ctx.hostTabs.closed.length); // #256
    }
    if (githubOn() && ctx.githubState.accounts && ctx.githubState.accounts.length) {
      v.github = String(ctx.githubState.accounts.length); // #257
    }
    if (moreFacts.sessions !== null) v.sessions = String(moreFacts.sessions);
    if (moreFacts.bridges !== null) {
      v.bridges = moreFacts.bridges.length
        ? moreFacts.bridges.join(', ')
        : 'none';
    }
    v.diag = ctx.gatewayOk ? 'ok' : 'unreachable';
    const ns = $('notif-state').textContent || '';
    if (ns === 'enabled') v.notify = 'on';
    else if (ns.startsWith('disabled')) v.notify = 'off';
    else if (ns.startsWith('push unsupported')) v.notify = 'unsupported';
    v.dictation =
      ($('dictate-lang').value || 'auto') +
      ', auto-send ' +
      ($('dictate-autosend').checked ? 'on' : 'off');
    if (ctx.stampZone) v.zone = ctx.stampZone;
    if (moreFacts.tokens !== null) v.devices = String(moreFacts.tokens);
    if (appStandalone()) v.install = 'installed';
    for (const row of document.querySelectorAll(
      '#more-screen .row[data-panel]',
    )) {
      const val = row.querySelector('.val');
      const text = v[row.dataset.panel] || '';
      if (val.textContent !== text) val.textContent = text;
      if (row.dataset.panel === 'trust') {
        val.style.color = heldCfgCount > 0 ? '#d29922' : '';
      }
    }
    // The group heads say where Workspace and Host point, as drawn.
    const ws = ctx.wsTargetCwd || (ctx.caps && ctx.caps.workspaceCwd) || '';
    $('more-ws').textContent = ws
      ? ' \u00b7 ' + shortFolder(ws)
      : '';
    const host = listHostLabel();
    $('more-host').textContent = host ? ' \u00b7 ' + host : '';
  }
  let sessionUsageTicked = false; // a tick landed while the read was out
  const USAGE_SINCE = '1970-01-01T00:00:00Z';
  function usageCount(v) {
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
  }
  async function loadSessionUsage(id) {
    const gen = ++ctx.sessionUsageGen;
    sessionUsageTicked = false;
    // A re-watch of the same conversation keeps its figure until the read
    // lands; another conversation's is gone at once.
    if (ctx.sessionUsage && ctx.sessionUsage.id !== id) ctx.sessionUsage = null;
    if (!id || !token()) return;
    let body = null;
    try {
      const q = new URLSearchParams({
        group_by: 'session',
        session: id,
        since: USAGE_SINCE,
      });
      const res = await fetch('/rc/usage?' + q, {
        headers: { Authorization: 'Bearer ' + token() },
      });
      if (gen !== ctx.sessionUsageGen || ctx.watchedSessionId !== id) return;
      if (!res.ok) {
        ctx.sessionUsage = null;
        return renderSessionUsage();
      }
      body = await res.json();
    } catch {
      return;
    }
    if (gen !== ctx.sessionUsageGen || ctx.watchedSessionId !== id) return;
    // A ticked figure that landed while this read was out is newer.
    if (sessionUsageTicked) return;
    const rows = body && Array.isArray(body.rows) ? body.rows : [];
    const row = rows.find((r) => r && r.key === id);
    ctx.sessionUsage = {
      id,
      tokens: row ? (row.tokensIn || 0) + (row.tokensOut || 0) : 0,
      cents: row && typeof row.costCents === 'number' ? row.costCents : 0,
      events: row ? usageCount(row.events) : 0,
      unpriced: row ? usageCount(row.unpricedEvents) : 0,
    };
    renderSessionUsage();
  }
  function noteUsageTick(t) {
    if (!t || typeof t !== 'object' || t.sessionId !== ctx.watchedSessionId) {
      return;
    }
    sessionUsageTicked = true;
    ctx.sessionUsage = {
      id: t.sessionId,
      tokens: (t.tokensInTotal || 0) + (t.tokensOutTotal || 0),
      cents: (t.costMicrocentsSesTotal || 0) / 1000000,
      events: usageCount(t.eventsTotal),
      unpriced: usageCount(t.unpricedEventsTotal),
    };
    renderSessionUsage();
  }
  function renderSessionUsage() {
    if (ctx.ctxInfo) renderFooter();
    if (!$('more-screen').hidden) renderMoreValues();
  }
  // { tokens: '12.3k tokens', cost: '$0.42' | '$0.42+' | 'no price' | '' },
  // or null while there is nothing to say.
  function sessionUsageParts() {
    const u = ctx.sessionUsage;
    if (!u || u.id !== ctx.watchedSessionId || !(u.tokens > 0)) return null;
    const counted = u.events !== null && u.unpriced !== null;
    let cost = '';
    if (counted && u.events > 0 && u.unpriced >= u.events) {
      cost = 'no price';
    } else if (u.cents > 0 || (counted && u.events > 0)) {
      cost =
        (u.cents > 0 && u.cents < 1
          ? '<$0.01'
          : '$' + (u.cents / 100).toFixed(2)) +
        (counted && u.unpriced > 0 ? '+' : '');
    }
    return { tokens: fmtK(u.tokens) + ' tokens', cost };
  }

  // #187. Install as app. The manifest asks for display: standalone, and
  // that is what the page reports once it runs from the home screen; iOS
  // Safari says so on navigator.standalone rather than the media query.
  let installPrompt = null;
  function appStandalone() {
    try {
      if (window.matchMedia('(display-mode: standalone)').matches) {
        return true;
      }
    } catch {
      /* no media queries: read the iOS flag alone */
    }
    return navigator.standalone === true;
  }
  function renderInstall() {
    const on = appStandalone();
    $('install-state').textContent = on
      ? 'Installed: this page is running as an app from the home screen.'
      : 'Not installed: this page is open in the browser.';
    $('install-how').hidden = on;
    $('install-app').hidden = on || !installPrompt;
  }
  // The event is kept and not cancelled, so the browser's own offer (the
  // install bar Android Chrome shows) still appears; the button is a
  // second way to the same prompt for a reader who passed that by.
  window.addEventListener('beforeinstallprompt', (e) => {
    installPrompt = e;
    renderInstall();
  });
  window.addEventListener('appinstalled', () => {
    installPrompt = null;
    renderInstall();
  });
  $('install-app').addEventListener('click', async () => {
    const p = installPrompt;
    if (!p) return;
    // A prompt event answers once, whatever the reader picks.
    installPrompt = null;
    try {
      await p.prompt();
    } catch {
      /* the browser declined to show it; the steps above still work */
    }
    renderInstall();
  });

  // Files and artifacts: the conversation's own lists are the composer's,
  // behind its +, so these shut More and open them where they live.
  function openComposerList(toggleId, boxId) {
    setMoreOpen(false);
    setToolsOpen(true);
    if ($(boxId).hidden) void $(toggleId).onclick();
  }
  $('more-files-open').addEventListener('click', () =>
    openComposerList('stored-toggle', 'stored'),
  );
  // #127: artifacts are a sheet now, not a box behind the +.
  $('more-artifacts-open').addEventListener('click', () => {
    setMoreOpen(false);
    openArtSheet();
  });
  $('more-export').addEventListener('click', () => void exportConversation());
  $('more-export-bundle').addEventListener(
    'click',
    () => void exportSessionBundle(),
  );

  // "?" help buttons. #187 retired the panels' ones for a sentence at the
  // top of each panel screen; the two left are in the heads of the List
  // screen's folder and archived screens, where each toggles its own
  // hidden paragraph. Delegated on document, keyed on aria-controls.
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('.help-btn');
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    const panel = $(btn.getAttribute('aria-controls'));
    panel.hidden = !panel.hidden;
    btn.setAttribute('aria-expanded', String(!panel.hidden));
  });

  // Stamp timezone (Settings > UI preferences). Issue #80: a viewer session
  // is often read somewhere other than the machine it watches, so the zone
  // its times print in is the reader's to choose. It is saved on the gateway
  // keyed to THIS paired token rather than in this tab. It was written under
  // a rule that kept UI state out of localStorage, which #182 has since
  // lifted for the page's view state (UI_PREFIX); the zone stays on the
  // gateway because a token is what a device already is to the gateway,
  // which is how push quiet hours are keyed too.
  const stampZoneSelect = $('stamp-zone');
  function applyStampZone() {
    if (ctx.transcriptView && ctx.stampZone) ctx.transcriptView.setStampZone(ctx.stampZone);
    if (
      typeof ctx.agentSheet !== 'undefined' &&
      ctx.agentSheet.open &&
      typeof renderAgentSheetSoon === 'function'
    ) {
      renderAgentSheetSoon();
    }
  }
  function stampZoneOption(zone) {
    const opt = document.createElement('option');
    opt.value = zone;
    opt.textContent = zone;
    return opt;
  }
  function fillStampZones() {
    if (stampZoneSelect.options.length) return;
    // Two names first, because the browser's own data omits both and they
    // are the two a reader is most likely to want: 'UTC' (measured absent
    // from all 418 entries, though the gateway accepts it, and log times are
    // what a stamp gets compared against) and this device's zone, so the
    // common case is at the top instead of buried in the list. Then the
    // engine's full enumeration; an engine without supportedValuesOf simply
    // gets these two, and ensureStampZoneOption still makes a saved zone
    // selectable.
    const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
    ensureStampZoneOption('UTC');
    ensureStampZoneOption(local);
    if (typeof Intl.supportedValuesOf === 'function') {
      for (const zone of Intl.supportedValuesOf('timeZone'))
        ensureStampZoneOption(zone);
    }
  }
  // A select that cannot display its own value reads as a broken control, so
  // the effective zone is always an option even when the browser's list is
  // empty or does not name it.
  function ensureStampZoneOption(zone) {
    if (!zone) return;
    for (const opt of stampZoneSelect.options) if (opt.value === zone) return;
    stampZoneSelect.appendChild(stampZoneOption(zone));
  }
  async function loadStampZone() {
    try {
      const res = await fetch('/rc/ui-prefs', {
        headers: { Authorization: 'Bearer ' + token() },
      });
      if (!res.ok) return; // the view keeps its own default zone
      const prefs = await res.json();
      // #255: read first, so a gateway with no zone still says it.
      const hide =
        typeof prefs.hideThreads === 'boolean' ? prefs.hideThreads : null;
      if (hide !== ctx.uiHideThreads) {
        ctx.uiHideThreads = hide;
        threadsFollow();
      }
      if (typeof prefs.stampZone !== 'string' || !prefs.stampZone) return;
      fillStampZones();
      ensureStampZoneOption(prefs.stampZone);
      stampZoneSelect.value = prefs.stampZone;
      ctx.stampZone = prefs.stampZone;
      applyStampZone();
    } catch {
      // A failed read costs the saved zone only; times still render.
    }
  }
  // Saving is optimistic in the wrong direction on purpose: the control
  // reverts to what the gateway actually holds rather than showing a zone
  // that was never saved, because a picker that lies about a save is worse
  // than one that refuses.
  stampZoneSelect.onchange = async () => {
    const next = stampZoneSelect.value;
    // #211: the refusal's status, code and message, or the network error,
    // rather than "could not save" alone.
    const did = 'saving the stamp timezone ' + next;
    try {
      const res = await fetch('/rc/ui-prefs', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + token(),
        },
        body: JSON.stringify({ stampZone: next }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        stampZoneSelect.value = ctx.stampZone || '';
        setStatus(describeFailure(res, body, did));
        return;
      }
      ctx.stampZone = next;
      applyStampZone();
    } catch (e) {
      stampZoneSelect.value = ctx.stampZone || '';
      setStatus(describeFailure(null, null, { did, err: e }));
    }
  };

  // ---- #184 (h1): the bar, the ⋯ menu, the tools, the list ----------------

  // The field grows with what is in it, one line at a time, to 132px,
  // then scrolls. Run on every write the page makes (saveDraft is called
  // after each) as well as on typing, since a programmatic write fires no
  // input event.
  function autoGrowPrompt() {
    const ta = $('prompt');
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, 130) + 'px';
  }
  window.addEventListener('resize', autoGrowPrompt);

  // The bar's title: the conversation on screen as the list names it,
  // which follows a rename, else the title it was opened with, else its id.
  function renderBarTitle() {
    const id = ctx.watchedSessionId;
    let title = 'No conversation';
    let cwd = '';
    if (id) {
      const row = ctx.pastConvos.find((s) => s && s.sessionId === id);
      if (row && row.cwd && !ctx.watchedSessionCwd) {
        ctx.watchedSessionCwd = row.cwd;
        persistWatch();
      }
      title = row
        ? convoTitle(row)
        : ctx.watchedSessionTitle || 'session ' + String(id).slice(0, 8);
      cwd = (row && row.cwd) || ctx.watchedSessionCwd || '';
    }
    h1Text($('h1-title-text'), title);
    // #216: the folder this conversation is in, said without a tap. With
    // several tabs open in different folders the title alone cannot tell
    // them apart, and the list that does name it is behind this button.
    const folder = $('h1-folder');
    folder.hidden = !cwd;
    h1Text(folder, cwd ? isolatedFolder(cwd) : '');
  }

  // What #status, the verb result and the export note say surfaces over
  // the foot of the transcript for a few seconds after it changes. The
  // routine words of a connection that is working (connecting, streaming,
  // sending, a send that went) are still written, because the status line
  // and the raw log read them, but they do not pop: said on every turn
  // they would cover the newest row every turn.
  const TOAST_MS = 5000;
  const QUIET_STATUS = /^(connecting…|streaming|sending…|sent: .*)$/;
  (function initToasts() {
    const timers = new Map();
    for (const el of $('h1-toasts').children) {
      const show = () => {
        const text = (el.textContent || '').trim();
        clearTimeout(timers.get(el));
        if (!text || QUIET_STATUS.test(text)) {
          el.classList.remove('fresh');
          return;
        }
        el.classList.add('fresh');
        timers.set(
          el,
          setTimeout(() => el.classList.remove('fresh'), TOAST_MS),
        );
      };
      new MutationObserver(show).observe(el, {
        childList: true,
        characterData: true,
        subtree: true,
      });
      el.addEventListener('click', () => el.classList.remove('fresh'));
    }
  })();

  // The ⋯ menu. Opened with what can act on the conversation on screen:
  // Rename and End session only while the daemon has it open (the row
  // menu's rule, from the folder's live-state), Archive only for one with
  // a transcript to file, the recap and the side question only where the
  // daemon offers them (their own gates keep `hidden`; .h1-off is this
  // menu's own "not now").
  let h1MenuOpen = false;
  function onScreenRow() {
    const id = ctx.watchedSessionId;
    return id ? ctx.pastConvos.find((s) => s && s.sessionId === id) || null : null;
  }
  function h1MenuItems() {
    return Array.from(
      $('h1-menu').querySelectorAll('[role="menuitem"]'),
    ).filter((b) => !b.hidden && !b.classList.contains('h1-off'));
  }
  function openH1Menu() {
    const id = ctx.watchedSessionId;
    const row = onScreenRow();
    const open =
      !!id &&
      (!row ||
        !!row.live ||
        ctx.watchStreamAlive ||
        row.engine === 'antigravity');
    const off = (el, yes) => el.classList.toggle('h1-off', !!yes);
    off($('h1-menu-recap'), !id || $('recap-toggle').hidden);
    off($('btw-toggle'), !id);
    off($('h1-menu-rename'), !open);
    off($('h1-menu-turns'), !id);
    off($('rewind-chat'), !id);
    off($('footer-export'), !id);
    off(
      $('h1-menu-compact-transcript'),
      !id || !sessionTranscriptCompactOn(),
    );
    off($('h1-menu-archive'), !row || !!row.liveOnly);
    off($('end-session'), !open);
    const items = h1MenuItems();
    if (items.length === 0) {
      setStatus('open a conversation first');
      return;
    }
    // #188: in the pane layout the panes are beside the menu, not under
    // it, so they stay as they are.
    if (!paneLayout()) {
      setMoreOpen(false);
      setListOpen(false);
    }
    $('h1-menu').hidden = false;
    h1MenuOpen = true;
    $('h1-actions').setAttribute('aria-expanded', 'true');
    items[0].focus({ preventScroll: true });
  }
  function closeH1Menu(refocus) {
    if (!h1MenuOpen) return;
    h1MenuOpen = false;
    $('h1-menu').hidden = true;
    $('h1-actions').setAttribute('aria-expanded', 'false');
    if (refocus) $('h1-actions').focus({ preventScroll: true });
  }
  $('h1-actions').addEventListener('click', () => {
    if (h1MenuOpen) closeH1Menu(true);
    else openH1Menu();
  });
  // An item does its own job (its handler is the one it always had), and
  // the menu shuts behind it. The handover's two presses are not here:
  // it lives in the sheet, where a second press needs no reopening.
  $('h1-menu').addEventListener('click', (e) => {
    if (e.target.closest('[role="menuitem"]')) closeH1Menu(false);
  });
  // The menu-button keys, as a list row's menu has them: arrows move
  // and wrap, Home and End jump, Escape and Tab shut it onto ⋯.
  $('h1-menu').addEventListener('keydown', (e) => {
    const items = h1MenuItems();
    const i = items.indexOf(document.activeElement);
    let next = -1;
    if (e.key === 'ArrowDown') next = (i + 1) % items.length;
    else if (e.key === 'ArrowUp') next = (i - 1 + items.length) % items.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = items.length - 1;
    else if (e.key === 'Escape' || e.key === 'Tab') {
      e.preventDefault();
      e.stopPropagation();
      closeH1Menu(true);
      return;
    }
    if (next < 0) return;
    e.preventDefault();
    items[next].focus({ preventScroll: true });
  });
  document.addEventListener(
    'pointerdown',
    (e) => {
      if (!h1MenuOpen) return;
      if ($('h1-menu').contains(e.target) || $('h1-actions').contains(e.target))
        return;
      closeH1Menu(false);
    },
    true,
  );
  $('h1-menu-recap').addEventListener('click', () => {
    if ($('recap').hidden) void $('recap-toggle').onclick();
  });
  $('h1-menu-rename').addEventListener('click', () => {
    const row = onScreenRow();
    void renameFromList(
      row || {
        sessionId: ctx.watchedSessionId,
        title: ctx.watchedSessionTitle || '',
      },
    );
  });
  $('h1-menu-turns').addEventListener('click', () => {
    openPanel('rewind');
    $('turns-id').value = '';
    void $('turns-load').onclick();
    const sec = $('session-turns');
    if (sec && typeof sec.scrollIntoView === 'function') {
      sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  });
  $('h1-menu-archive').addEventListener('click', () => {
    if (ctx.watchedSessionId) {
      // #193: in the folder its row was read from, which need not be the
      // current one; else the folder it was opened in.
      const row = onScreenRow();
      void archivePastConversation(
        ctx.watchedSessionId,
        (row && row.cwd) || ctx.watchedSessionCwd || ctx.pastConvosCwd,
      );
    }
  });
  $('footer-export').addEventListener('click', () => void exportConversation());

  // The composer's tools, opened by its +.
  function setToolsOpen(open) {
    $('h1-tools').hidden = !open;
    $('h1-plus').setAttribute('aria-expanded', String(open));
  }
  $('h1-plus').addEventListener('click', () =>
    setToolsOpen($('h1-tools').hidden),
  );

  // ---- #185 (h1): the List screen and the two screens it opens ---------
  // The title opens the list at every width (the rail it replaces was a
  // column above 860px and #184's interim screen under it). Back, Escape,
  // a row and a new conversation return to the chat. Opening it shuts
  // what would sit over it, and reads the folder's archived count, the one
  // thing on it the 30 s poll does not carry. Shutting it shuts the
  // folder and archived screens over it too, since they are its children.
  function listOpen() {
    return !$('list-screen').hidden;
  }
  // #188. On screen, which in the pane layout it always is: the list
  // there is a pane the title does not open, so its hidden mark says
  // nothing about whether a reader can see it.
  function listShown() {
    return listOpen() || paneLayout();
  }
  function setListOpen(open) {
    const scr = $('list-screen');
    if (!open) {
      setDirPickerOpen(false);
      ghcListClosed(); // #257: the clone screen over the folder screen
      setArchivedOpen(false);
      closeRowMenu(false);
      setFolderMenuOpen(false);
    }
    if (scr.hidden === !open) return;
    scr.hidden = !open;
    if (!paneLayout()) {
      $('h1-title').setAttribute('aria-expanded', String(open));
    }
    if (!open && !listShown()) {
      stopListRosterTick();
      if (!liveTickWanted()) stopLiveTick(); // #255: off screen
    }
    if (!open) return;
    closeH1Menu(false);
    setMoreOpen(false);
    // A filter kept from before (#182) is shown with the field it is in,
    // or it would hide rows for a reason the reader cannot see.
    if ($('past-filter').value) showListSearch(true);
    renderList();
    void refreshArchivedCount(true);
    void refreshCatalog(true); // #132
    void readHostTabs(); // #212: the rows' tab badges, read as it opens
    // #190: read now rather than on the 30 s tick, so a conversation
    // opened in another folder since shows its live dot as the list opens.
    if (ctx.curDirPath) void refreshPastConversations(ctx.curDirPath);
    $('list-back').focus({ preventScroll: true });
    startLiveTick(); // #255: the dots, read every second while it is up
  }
  function closeListToChat() {
    setListOpen(false);
    $('h1-title').focus({ preventScroll: true });
  }
  // #188: in the pane layout the list is already beside the chat, so the
  // title takes the reader to its search instead of opening a screen.
  $('h1-title').addEventListener('click', () => {
    if (paneLayout()) setListSearch(true);
    else setListOpen(true);
  });
  // #190. In the pane layout the list is a standing pane, not a dialog,
  // and the title focuses its search rather than opening it, so neither
  // says otherwise to a screen reader there.
  function syncListRoles() {
    const pane = paneLayout();
    const title = $('h1-title');
    const scr = $('list-screen');
    if (pane) {
      title.removeAttribute('aria-haspopup');
      title.removeAttribute('aria-expanded');
      title.setAttribute('aria-controls', 'past-filter');
      title.setAttribute('aria-label', 'Search conversations');
      scr.setAttribute('role', 'region');
    } else {
      title.setAttribute('aria-haspopup', 'dialog');
      title.setAttribute('aria-expanded', String(!scr.hidden));
      title.setAttribute('aria-controls', 'list-screen');
      title.removeAttribute('aria-label');
      scr.setAttribute('role', 'dialog');
    }
  }
  syncListRoles();
  PANE_QUERY.addEventListener('change', syncListRoles);
  $('list-back').addEventListener('click', closeListToChat);
  $('list-screen').addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (ctx.rowMenuFor) return; // the row menu shuts first, on its own key
    if (folderMenuShown()) return; // so does the folder filter (#193)
    e.preventDefault();
    // In the search field Escape puts the search away first.
    if (e.target === $('past-filter')) return setListSearch(false);
    closeListToChat();
  });
  $('more-screen').addEventListener('keydown', (e) => {
    // #177. The rows are buttons, so Enter and Space already open a
    // panel; the arrows, Home and End move between them, the way the
    // ⋯ menu's items do, instead of leaving a keyboard to Tab through
    // twenty rows.
    const arrows = ['ArrowDown', 'ArrowUp', 'Home', 'End'];
    if (arrows.includes(e.key) && e.target.matches('.row')) {
      const rows = Array.from($('more-screen').querySelectorAll('.row')).filter(
        (r) => !r.disabled && r.getClientRects().length > 0,
      );
      const at = rows.indexOf(e.target);
      if (at < 0) return;
      const to =
        e.key === 'Home'
          ? 0
          : e.key === 'End'
            ? rows.length - 1
            : Math.max(0, Math.min(rows.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1)));
      e.preventDefault();
      rows[to].focus();
      return;
    }
    if (e.key !== 'Escape') return;
    e.preventDefault();
    setMoreOpen(false);
    $('h1-more').focus({ preventScroll: true });
  });

  // The search button reveals the field (#past-filter) and puts the reader
  // in it. Putting it away, by the button again or Escape in the field,
  // also clears it: a filter left on behind a hidden field hides rows for
  // a reason the reader can no longer see.
  function showListSearch(open) {
    $('list-find').hidden = !open;
    $('list-search').setAttribute('aria-expanded', String(open));
  }
  function setListSearch(open) {
    const box = $('past-filter');
    showListSearch(open);
    if (open) {
      box.focus({ preventScroll: true });
      box.select();
      return;
    }
    if (box.value) {
      box.value = '';
      box.dispatchEvent(new Event('input'));
    }
    $('list-search').focus({ preventScroll: true });
  }
  $('list-search').addEventListener('click', () =>
    setListSearch($('list-find').hidden),
  );
  // ⌘K / Ctrl-K (the keydown is with the search panel's code below): the
  // List screen with its search field focused, from anywhere on the page.
  function openListSearch() {
    if (h1MenuOpen) closeH1Menu(false);
    if (!paneLayout()) setListOpen(true); // #188: the pane is up already
    setListSearch(true);
  }

  // The folder line names the folder the rows are from and the host the
  // page is served by. The page knows no host name but the one it was
  // loaded from, so a DNS name reads by its first label (lovelace for
  // lovelace.tail1234.ts.net) and an address is kept whole. A home
  // directory reads as ~, as drawn; the full path is the line's title.
  function listHostLabel() {
    // #190: the gateway names its host when the token may know it.
    const named =
      ctx.caps && ctx.caps.remoteControl && typeof ctx.caps.remoteControl.hostName === 'string'
        ? ctx.caps.remoteControl.hostName
        : '';
    if (named) return named.split('.')[0];
    const h = String(location.hostname || '');
    if (!h || h.includes(':') || /^[0-9.]+$/.test(h)) return h;
    return h.split('.')[0];
  }
  // A home directory reads as ~, as drawn; callers keep the full path
  // for the title. #193: one rule for the folder line, each row's folder
  // and the folder screen, so a folder reads the same wherever it is.
  function shortFolder(cwd) {
    // #190: the host's own $HOME when the gateway says it, so a folder
    // under another user's home, or a home outside /home, reads as it is.
    const home =
      ctx.caps && ctx.caps.remoteControl && typeof ctx.caps.remoteControl.homeDir === 'string'
        ? ctx.caps.remoteControl.homeDir.replace(/\/+$/, '')
        : '';
    if (home) {
      return cwd === home || cwd.startsWith(home + '/')
        ? '~' + cwd.slice(home.length)
        : cwd;
    }
    return cwd.replace(/^\/(home|Users)\/[^/]+(?=\/|$)/, '~');
  }
  // U+2066..U+2069 isolate the path as a left-to-right run inside the
  // right-to-left box the start-side ellipsis needs (the CSS above).
  function isolatedFolder(cwd) {
    return '\u2066' + shortFolder(cwd) + '\u2069';
  }
  // #193: the folder line names the list's filter, All folders or the
  // one folder picked, and is the way to change it.
  function renderListHead() {
    const one = shownFolder();
    const host = listHostLabel();
    const none = listFolders().length === 0;
    const cwdBox = $('list-cwd');
    cwdBox.textContent = one
      ? isolatedFolder(one)
      : none
        ? 'no folder yet'
        : 'All folders';
    cwdBox.classList.toggle('all', !one);
    // #190: the host is said once, here, for every row under it (the rows
    // all come from this gateway's host).
    $('list-host').textContent = host && !none ? 'on ' + host : '';
    $('list-folder').title = one || (none ? '' : 'All folders');
    $('list-folder').setAttribute(
      'aria-label',
      (one
        ? 'Showing folder ' + one + (host ? ' on ' + host : '')
        : none
          ? 'No folder yet'
          : 'Showing all folders' + (host ? ' on ' + host : '')) + '. Change',
    );
  }

  // #175, #185. The one way to open or shut the folder screen, which
  // New conversation opens over the list (#193; it was `change`).
  // Opening puts focus on its way back, so a keyboard reader lands in
  // what they opened; shutting it from inside hands focus back to New
  // conversation.
  // #190: browsing here moves the list's current folder (renderDirList),
  // and a folder that is not recent then fell out of All folders. The
  // screen remembers where the list was and goes back there as it shuts,
  // unless a conversation started (the folder it started in is recent).
  let dirPickerFrom = null;
  function setDirPickerOpen(open, refocus) {
    const picker = $('dir-picker');
    if (picker.hidden === !open) return;
    picker.hidden = !open;
    $('list-new').setAttribute('aria-expanded', String(open));
    if (open) {
      dirPickerFrom = ctx.curDirPath;
      setFolderMenuOpen(false);
      $('dir-back').focus({ preventScroll: true });
      return;
    }
    const from = dirPickerFrom;
    dirPickerFrom = null;
    if (from && ctx.curDirPath !== from) void browseTo(from, true);
    if (refocus && listShown()) $('list-new').focus({ preventScroll: true });
  }
  $('list-folder').addEventListener('click', () =>
    setFolderMenuOpen(!folderMenuShown(), true),
  );
  $('dir-back').addEventListener('click', () => setDirPickerOpen(false, true));
  $('dir-picker').addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    setDirPickerOpen(false, true);
  });

  // The archived screen, which Archived (n) opens over the list. It lists
  // when it opens, since it is only read when someone is putting
  // something back.
  function setArchivedOpen(open, refocus) {
    const scr = $('archived-view');
    if (scr.hidden === !open) return;
    scr.hidden = !open;
    $('list-archived-open').setAttribute('aria-expanded', String(open));
    if (open) {
      $('archived-back').focus({ preventScroll: true });
      void refreshArchivedConversations();
      return;
    }
    if (refocus && listShown()) {
      $('list-archived-open').focus({ preventScroll: true });
    }
  }
  $('list-archived-open').addEventListener('click', () => setArchivedOpen(true));
  $('archived-back').addEventListener('click', () => setArchivedOpen(false, true));
  $('archived-view').addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    setArchivedOpen(false, true);
  });
  // #188: a window widened into the pane layout puts the list on screen,
  // and a list on screen shows its folder's archived count, as one the
  // title opened does.
  PANE_QUERY.addEventListener('change', () => {
    if (paneLayout()) void refreshArchivedCount();
  });

  // #193. New conversation chooses the folder first: it opens the folder
  // screen and sends nothing, so no conversation starts in a folder the
  // reader did not pick. The create is Start here on a recent folder or
  // the typed path, or New conversation in this folder, all through
  // startConversationIn and its one POST /session. The list shuts when
  // the new conversation is watched (startWatch), and the folder screen
  // stays up over a refusal so its toast can say why.
  $('list-new').addEventListener('click', () => setDirPickerOpen(true));

  function loadRecentWorkspaces() {
    try {
      const raw = localStorage.getItem(WORKSPACES_KEY);
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr)
        ? arr.filter((p) => typeof p === 'string' && p)
        : [];
    } catch {
      return [];
    }
  }

  // #193: a row per recent folder, the folder (a tap browses into it, as
  // it always did) and Start here, which starts the new conversation
  // there. createElement + textContent only: a path is host data.
  function renderRecentWorkspaces() {
    const box = $('dir-recent');
    if (!box) return;
    box.textContent = '';
    const list = loadRecentWorkspaces();
    if (list.length === 0) {
      const none = document.createElement('div');
      none.textContent = '(no recent folders yet)';
      box.appendChild(none);
      return;
    }
    for (const path of list) {
      const row = document.createElement('div');
      row.className = 'rrow';
      row.dataset.folder = path;
      const go = document.createElement('button');
      go.type = 'button';
      go.className = 'go';
      go.title = path;
      go.setAttribute('aria-label', 'Go into ' + path);
      const name = document.createElement('span');
      name.className = 'cwd';
      name.textContent = isolatedFolder(path);
      go.appendChild(name);
      go.onclick = () => browseTo(path);
      const start = document.createElement('button');
      start.type = 'button';
      start.className = 'start';
      start.textContent = 'Start here';
      start.setAttribute('aria-label', 'Start here, in ' + path);
      start.onclick = () => void startConversationIn(path);
      row.append(go, start);
      box.appendChild(row);
    }
  }

  // Strip a single trailing slash so '/foo/bar' and '/foo/bar/' dedup as
  // the same recent entry; root stays '/' (never stripped to '').
  function normalizeWorkspacePath(path) {
    if (path === '/') return path;
    return path.replace(/\/$/, '');
  }

  // Most-recent-first, deduped, capped at MAX_RECENT. Called on every
  // successful session creation (see the new-session handler below).
  function pushRecentWorkspace(path) {
    if (!path) return;
    path = normalizeWorkspacePath(path);
    const list = loadRecentWorkspaces().filter((p) => p !== path);
    list.unshift(path);
    try {
      localStorage.setItem(
        WORKSPACES_KEY,
        JSON.stringify(list.slice(0, MAX_RECENT)),
      );
    } catch {
      /* storage full/unavailable - best effort */
    }
    renderRecentWorkspaces();
  } // path currently rendered in the folder browser
  let curDirParent = null;

  function joinPath(base, name) {
    return base.replace(/\/+$/, '') + '/' + name;
  }

  // #182: the folder the panel (and so the rail) was on, so a reload opens
  // there instead of at the server's default.
  const FOLDER_NAME = 'folder';

  function renderDirList(body) {
    ctx.curDirPath = body.path;
    curDirParent = body.parent ?? null;
    if (typeof ctx.curDirPath === 'string' && ctx.curDirPath) {
      uiWrite(FOLDER_NAME, ctx.curDirPath);
    }
    $('dir-current').textContent = body.path;
    const list = $('dir-list');
    list.textContent = '';
    // #190: buttons, so Tab reaches them and Enter or Space goes in.
    if (curDirParent) {
      const up = document.createElement('button');
      up.type = 'button';
      up.className = 'token-row';
      up.textContent = '.. (' + curDirParent + ')';
      up.setAttribute('aria-label', 'Up to ' + curDirParent);
      up.onclick = () => browseTo(curDirParent);
      list.appendChild(up);
    }
    const entries = Array.isArray(body.entries) ? body.entries : [];
    for (const entry of entries) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'token-row';
      row.textContent = entry.name + '/';
      const childPath = joinPath(body.path, entry.name);
      row.setAttribute('aria-label', 'Go into ' + childPath);
      row.onclick = () => browseTo(childPath);
      list.appendChild(row);
    }
    if (entries.length === 0) {
      const none = document.createElement('div');
      none.textContent = '(no subfolders)';
      list.appendChild(none);
    }
    // #190: one Tab stop for the whole list, however many folders it
    // holds (a home folder can hold hundreds); the arrows, Home and End
    // move between rows, as they do between More's rows.
    list.querySelectorAll('button.token-row').forEach((b, i) => {
      b.tabIndex = i === 0 ? 0 : -1;
    });
    // Landing on a new path is "a workspace is selected" - refresh the
    // past-conversations list for it (the browse-time trigger: default
    // open, subfolder tap, ".." , and a typed path routed through
    // browseTo below all flow through here. issue #35 added the
    // lifecycle + interval refreshes alongside).
    void refreshPastConversations(ctx.curDirPath);
  }

  $('dir-list').addEventListener('keydown', (e) => {
    const keys = ['ArrowDown', 'ArrowUp', 'Home', 'End'];
    if (!keys.includes(e.key) || !e.target.matches('button.token-row')) {
      return;
    }
    const rows = Array.from($('dir-list').querySelectorAll('button.token-row'));
    const at = rows.indexOf(e.target);
    const next =
      e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? rows.length - 1
          : Math.max(0, Math.min(rows.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1)));
    e.preventDefault();
    rows.forEach((b, i) => {
      b.tabIndex = i === next ? 0 : -1;
    });
    rows[next].focus();
  });

  // GET /rc/fs?path=<abs> (path omitted → server default, $HOME). Renders
  // `parent` as the ".." target and `entries` as tappable subfolder rows.
  // On error (403/404/etc), setStatus and DO NOT navigate - curDirPath
  // stays put so "Use this folder" still targets the last good listing.
  // #182: resolves whether it landed, and `quiet` keeps a failure off the
  // status line, for the boot's attempt at the saved folder, which falls
  // back to the default on its own and has nothing to report.
  async function browseTo(path, quiet) {
    if (!token()) {
      if (!quiet) setStatus('pair first');
      return false;
    }
    try {
      const qs = path ? '?path=' + encodeURIComponent(path) : '';
      const res = await fetch('/rc/fs' + qs, {
        headers: { Authorization: 'Bearer ' + token() },
      });
      if (!res.ok) {
        const b = await res.json().catch(() => null);
        if (!quiet) {
          setStatus(describeFailure(res, b, 'listing the folder'));
        }
        return false;
      }
      renderDirList(await res.json());
      return true;
    } catch (e) {
      if (!quiet) {
        setStatus(
          describeFailure(null, null, { did: 'listing the folder', err: e }),
        );
      }
      return false;
    }
  }

  // #182: the boot's browse. The saved folder when it still lists (it can
  // have been deleted, or be outside what this gateway serves), else the
  // server's default, which is what every load did before.
  async function browseToSavedFolder() {
    const saved = uiRead(FOLDER_NAME, (v) => typeof v === 'string' && !!v);
    if (saved && (await browseTo(saved, true))) return;
    await browseTo();
  }

  // Common tail for all three pickers (browse / type / recent): drop the
  // chosen path into the existing free-text field and drive the existing
  // New-conversation button, so there is exactly one POST /session path.
  // #193: the button is disabled while its create is in flight, which
  // stops a second tap on it but not a call to its handler, and Start
  // here and the folder's create call the handler. So a second tap on
  // any of them before the first answer sends nothing, rather than a
  // second conversation.
  function startConversationIn(path) {
    if ($('new-session').disabled) return;
    $('new-session-cwd').value = path;
    return $('new-session').onclick();
  }

  $('dir-use').onclick = () => {
    if (!ctx.curDirPath) return setStatus('browse a folder first');
    startConversationIn(ctx.curDirPath);
  };

  $('dir-open-list').onclick = () => {
    if (!ctx.curDirPath) return setStatus('browse a folder first');
    pushRecentWorkspace(ctx.curDirPath);
    dirPickerFrom = null;
    setListFolder(ctx.curDirPath);
    setDirPickerOpen(false, false);
    void refreshPastConversations(ctx.curDirPath);
    if (listShown()) $('list-folder').focus({ preventScroll: true });
  };

  // Typing an absolute path and leaving the field (blur, or Enter - both
  // fire `change`) counts as choosing a workspace the same way browsing
  // does: route it through browseTo so curDirPath updates and the
  // past-conversations refresh (renderDirList, above) fires from that one
  // call site. A programmatic `.value =` ("Use this folder") does NOT
  // fire `change`, so this only reacts to real typing.
  $('new-session-cwd').addEventListener('input', () => {
    $('new-session-note').hidden = true; // #257: a new path, a new answer
  });
  $('new-session-cwd').onchange = () => {
    const p = $('new-session-cwd').value.trim();
    if (p) void browseTo(p);
  };

  // Raw-JSON toggle: swap between the readable transcript and the raw frame
  // dump (kept for debugging). Transcript is the default view.
  $('raw-toggle').onchange = () => {
    const raw = $('raw-toggle').checked;
    $('log').style.display = raw ? '' : 'none';
    $('transcript').style.display = raw ? 'none' : '';
    if (raw) {
      // Hidden-time frames live only in logLines; rebuild the view.
      const el = $('log');
      el.replaceChildren(
        ...logLines.map((l) => document.createTextNode(l)),
      );
      el.scrollTop = el.scrollHeight;
    } else {
      // Items kept arriving while the transcript was hidden: if it was
      // following the end, follow it to the new end.
      scrollTranscript();
    }
  };

  // Owner event stream (cycle 54): fetch-based SSE consumer of GET
  // /rc/events (cycle 49). EventSource can't set Authorization, so this
  // mirrors the `watch` handler's reader loop. Self-contained: touches no
  // other handler. The server frames are `data: {type:'audit',record}`,
  // an `event: resync` + `data:{dropped}` backpressure marker, and `:`
  // comment heartbeats (`: ok` / `: ping`) which carry no data line.
  let eventsController = null;
  const eventLog = (m) => {
    const el = $('events');
    if (el.firstChild && el.firstChild.nodeValue === '(not connected)')
      el.textContent = '';
    appendCapped(el, m + '\n');
  };
  $('stop-events').onclick = () => {
    if (eventsController) eventsController.abort();
  };
  $('watch-events').onclick = async () => {
    if (!token()) return setStatus('pair first');
    eventsController = new AbortController();
    $('watch-events').disabled = true;
    $('stop-events').disabled = false;
    $('events').textContent = '';
    eventLog('connecting…');
    try {
      const res = await fetch('/rc/events', {
        headers: { Authorization: 'Bearer ' + token() },
        signal: eventsController.signal,
      });
      if (!res.ok) {
        // 503 = the owner-stream cap (too_many_streams); the caller IS
        // authorized, just rejected for capacity - don't blame the scope.
        eventLog(
          res.status === 503
            ? 'too many active event streams - close one and retry'
            : 'not authorized (' + res.status + ') - needs an owner token',
        );
        return;
      }
      eventLog('streaming');
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const blocks = buf.split('\n\n');
        buf = blocks.pop() || '';
        for (const block of blocks) {
          const lines = block.split('\n');
          const isResync = lines.some((l) => l.startsWith('event: resync'));
          const dataLine = lines.find((l) => l.startsWith('data:'));
          if (!dataLine) continue; // `: ok` / `: ping` heartbeat comment
          let frame;
          try {
            frame = JSON.parse(dataLine.slice(5).trim());
          } catch {
            continue;
          }
          if (isResync) {
            eventLog(
              'resync: dropped ' +
                (frame.dropped ?? '?') +
                ' frame(s) - query /rc/audit for the gap',
            );
            continue;
          }
          // The owner bus is multiplexed. idle_suggestions frames render as
          // next-step chips for the session you're watching (fill-on-click,
          // never auto-send); everything else non-audit is ignored here.
          if (frame.type === 'idle_suggestions') {
            renderIdleGhost(frame);
            continue;
          }
          if (frame.type && frame.type !== 'audit') continue;
          const rec = frame.record || frame;
          // #212: a tab started or ended on the host; the badges follow.
          if (
            typeof rec.action === 'string' &&
            (rec.action.startsWith('host_tab_') ||
              rec.action === 'host_attached')
          ) {
            void readHostTabs();
          }
          const parts = [rec.ts, rec.action];
          if (rec.actorTokenId) parts.push('by=' + rec.actorTokenId);
          if (rec.target) parts.push('target=' + rec.target);
          if (rec.detail) parts.push(JSON.stringify(rec.detail));
          eventLog(parts.join('  '));
        }
      }
      eventLog('stream ended');
    } catch (e) {
      eventLog(
        eventsController.signal.aborted ? 'stopped' : failureOf(e, 'the event stream'),
      );
    } finally {
      $('watch-events').disabled = false;
      $('stop-events').disabled = true;
    }
  };

  // Audit-log history (cycle 55): GET /rc/audit?action&limit, newest-first.
  // Read-only OWNER query - the historical complement to the cycle-54 live
  // /rc/events stream (the deferred "replay path"). Self-contained: shares
  // only the read-only token()/$ helpers.
  $('audit-query').onclick = async () => {
    if (!token()) return setStatus('pair first');
    const params = new URLSearchParams();
    const action = $('audit-action').value;
    if (action) params.set('action', action);
    const limit = $('audit-limit').value;
    if (limit) params.set('limit', limit);
    const out = $('audit');
    out.textContent = 'querying…';
    try {
      const res = await fetch('/rc/audit?' + params.toString(), {
        headers: { Authorization: 'Bearer ' + token() },
      });
      if (!res.ok) {
        out.textContent =
          res.status === 401 || res.status === 403
            ? 'not authorized - needs an owner token'
            : describeFailure(res, await res.json().catch(() => null), 'the query');
        return;
      }
      const rows = await res.json();
      if (!Array.isArray(rows) || rows.length === 0) {
        out.textContent = '(no matching records)';
        return;
      }
      out.textContent = rows
        .map((rec) => {
          const parts = [rec.ts, rec.action];
          if (rec.actorTokenId) parts.push('by=' + rec.actorTokenId);
          if (rec.target) parts.push('target=' + rec.target);
          if (rec.detail) parts.push(JSON.stringify(rec.detail));
          return parts.join('  ');
        })
        .join('\n');
    } catch (e) {
      out.textContent = failureOf(e, 'the query');
    }
  };

  /** The session these verbs act on: explicit field, else the watched one. */
  function verbSessionId(inputId) {
    const typed = inputId ? ($(inputId).value || '').trim() : '';
    return typed || ctx.watchedSessionId || '';
  }

  /** Replace a container's children with plain-text rows (never innerHTML). */
  function renderRows(el, rows) {
    el.textContent = '';
    for (const row of rows) {
      const div = document.createElement('div');
      div.textContent = row;
      el.appendChild(div);
    }
  }

  $('cancel-turn').onclick = async () => {
    if (!token()) return setStatus('pair first');
    const out = $('session-verb-result');
    const id = ctx.watchedSessionId;
    if (!id) {
      out.textContent = 'no session';
      return;
    }
    out.textContent = 'cancelling…';
    const r = await rcCall(
      '/session/' + encodeURIComponent(id) + '/cancel',
      {
        method: 'POST',
        body: '{}',
      },
    );
    // Idempotent by design - a repeated cancel is not an error.
    out.textContent = r.ok ? 'turn cancelled' : 'cancel failed: ' + rcDetail(r);
  };

  // End a session on the host (POST /session/:id/end): the conversation on
  // screen from Operations > End session, or any live row from the list's
  // row menu (#294). `label` names it in the confirm (the row's title),
  // `say` prints the outcome where the act was asked for.
  async function endSession(id, label, say) {
    if (!token()) return setStatus('pair first');
    if (!id) {
      say('no session');
      return;
    }
    // The daemon tears the session down and nothing brings it back on its
    // own (#294); the transcript stays, and a tap resumes it.
    if (
      !window.confirm(
        'End ' +
          (label || 'session ' + id) +
          '? It stops running and stays in the list; tap it to resume it later.',
      )
    )
      return;
    say('ending…');
    const gen = ctx.switchGen;
    const wasWatched = id === ctx.watchedSessionId;
    // #294: before the call, because the daemon drops the session (and the
    // watch's next read 404s into the self-heal) before it returns.
    endedOnPurpose.add(id);
    const r = await rcCall('/session/' + encodeURIComponent(id) + '/end', {
      method: 'POST',
      body: '{}',
    });
    if (r.ok) {
      say('session ended');
      clearPendingAttachmentsForSession(id);
      evictWarmSession(id);
      // #294/#305: always strip the ended session from every folder's
      // live-state map immediately (both watched and unwatched) so both
      // #live-strip and #past-list drop its live dot right away.
      for (const got of folderRows.values()) {
        if (got && got.live && typeof got.live.delete === 'function') {
          got.live.delete(id);
          if (typeof ctx.liveSeqNext === 'number') {
            got.liveSeq = ++ctx.liveSeqNext;
          }
        }
      }
      const folders = listFolders();
      ctx.pastConvos = withCatalog(mergeFolderRows(folders), folders);
      if (wasWatched) {
        // The session is gone: drop the watch (and any self-heal retry
        // the stream-end may have scheduled) instead of re-attaching to
        // a corpse. #172: only while it is still the one watched; after
        // a switch this Unwatch would drop the conversation gone to.
        if (gen === ctx.switchGen) $('stop').onclick();
      } else {
        renderList();
        renderLiveStrip();
      }
    } else {
      endedOnPurpose.delete(id);
      say('end failed: ' + rcDetail(r));
    }
  }

  $('end-session').onclick = () => {
    const out = $('session-verb-result');
    return endSession(ctx.watchedSessionId, '', (t) => {
      out.textContent = t;
    });
  };

  // issue #48: the rewind control in the Chat tab, where the user
  // actually watches a session. The picker enumerates the user turns
  // in the transcript (the Nth `user` item of transcriptModel is user
  // turn N, 1-based, whether or not its row is mounted) and posts the
  // count of turns to KEEP - the gateway's turnResolver reads toTurn as
  // "keep the first N user turns", so "Turn K" posts K and "Start"
  // posts 0.
  const rewindPick = $('rewind-pick');
  const rewindTurnPick = $('rewind-turn-pick');
  const rewindPickResult = $('rewind-pick-result');

  // Model picker (issue #52): Cancel button, and a tap on the dialog's
  // own backdrop (the <dialog> element itself is the click target only
  // when the click lands outside its content box) both close without
  // choosing. Escape-to-close is native <dialog> behavior, free.
  $('model-picker-cancel').addEventListener('click', () =>
    $('model-picker-dialog').close(),
  );
  $('model-picker-dialog').addEventListener('click', (e) => {
    if (e.target === $('model-picker-dialog')) {
      $('model-picker-dialog').close();
    }
  });
  $('model-picker-filter').addEventListener('input', (e) =>
    renderModelPickerRows(e.target.value),
  );

  function rewindUserTurns() {
    return transcriptModel.userTurns();
  }

  $('rewind-chat').onclick = () => {
    const out = rewindPickResult;
    out.textContent = '';
    if (!token()) return setStatus('pair first');
    if (!ctx.watchedSessionId) {
      out.textContent = 'watch a session first';
      rewindPick.style.display = '';
      return;
    }
    const turns = rewindUserTurns();
    if (turns.length === 0) {
      out.textContent = 'no turns in the transcript yet';
      rewindPick.style.display = '';
      return;
    }
    rewindTurnPick.innerHTML = '';
    const start = document.createElement('option');
    start.value = '0';
    start.textContent = 'Start (discard every turn)';
    rewindTurnPick.appendChild(start);
    turns.forEach((item, i) => {
      const o = document.createElement('option');
      o.value = String(i + 1);
      const t = clean(item.text || '')
        .replace(/\s+/g, ' ')
        .trim();
      o.textContent =
        'Turn ' + (i + 1) + ': ' + (t.slice(0, 60) || '(no text)');
      rewindTurnPick.appendChild(o);
    });
    // Default to the newest turn: the least destructive choice (the
    // tip itself is a no-op - move up the list to discard turns).
    rewindTurnPick.value = String(turns.length);
    rewindPick.style.display = '';
  };

  $('rewind-pick-close').onclick = () => {
    rewindPick.style.display = 'none';
    rewindPickResult.textContent = '';
  };

  $('rewind-pick-btn').onclick = async () => {
    const out = rewindPickResult;
    if (!token()) return setStatus('pair first');
    const id = ctx.watchedSessionId;
    if (!id) {
      out.textContent = 'watch a session first';
      return;
    }
    const turns = rewindUserTurns();
    const keep = Number(rewindTurnPick.value);
    if (
      turns.length === 0 ||
      !Number.isInteger(keep) ||
      keep < 0 ||
      keep > turns.length
    ) {
      out.textContent = 'no turns in the transcript yet';
      return;
    }
    const what =
      keep === 0
        ? 'before any turn - every turn is discarded'
        : 'to after turn ' +
          keep +
          ' of ' +
          turns.length +
          ' - turns ' +
          (keep + 1) +
          ' to ' +
          turns.length +
          ' are discarded';
    if (!window.confirm('Rewind ' + id + ' ' + what + '?')) return;
    const btn = $('rewind-pick-btn');
    btn.disabled = true;
    out.textContent = 'rewinding…';
    // Pass the watched session's workspace so the gateway can locate the
    // transcript without scanning; it lives where the session ran, which
    // may differ from the daemon's boot workspace.
    const rwBody = { toTurn: keep };
    if (ctx.watchedSessionCwd) rwBody.cwd = ctx.watchedSessionCwd;
    const gen = ctx.switchGen;
    const r = await rcCall(
      '/session/' + encodeURIComponent(id) + '/rewind',
      {
        method: 'POST',
        body: JSON.stringify(rwBody),
      },
    );
    btn.disabled = false;
    // #172: the rewind happened to A either way. What a late answer must
    // not do is re-watch A over the conversation the reader went to.
    if (gen !== ctx.switchGen) return;
    if (!r.ok) {
      out.textContent = 'rewind failed: ' + rcDetail(r);
      return;
    }
    rewindPick.style.display = 'none';
    setStatus(
      'rewound to turn ' + r.body.toTurn + ' - re-syncing transcript',
    );
    // Re-sync: re-watch from event 0 so the transcript reflects the
    // truncation. #173: with no cursor startWatch sends no Last-Event-ID,
    // so the daemon replays nothing and the conversation came back empty
    // and marked streaming. Asking for the replay is what rebuilds it; the
    // rows are cleared here first because a cursor watch keeps what is on
    // screen, and the discarded turns must not stay under the replay.
    ctx.lastSeenEventId = null;
    clearTranscript(id);
    void startWatch(id, 0, ctx.watchedSessionTitle);
  };

  // #184: Rewind to here, under a turn's answer. The same picker and the
  // same Rewind press, with that turn already chosen, so the confirm and
  // the POST are the ones the picker always made.
  function rewindToTurn(keep) {
    $('rewind-chat').onclick();
    if (rewindPick.style.display === 'none') return;
    rewindTurnPick.value = String(keep);
    if (rewindTurnPick.value !== String(keep)) return;
    void $('rewind-pick-btn').onclick();
  }

  $('rewind-btn').onclick = async () => {
    if (!token()) return setStatus('pair first');
    const out = $('rewind-result');
    const id = verbSessionId('rewind-id');
    if (!id) {
      out.textContent = 'no session';
      return;
    }
    const raw = ($('rewind-turn').value || '').trim();
    if (raw === '' || !Number.isInteger(Number(raw)) || Number(raw) < 0) {
      out.textContent = 'enter a turn index (0 or greater)';
      return;
    }
    const turn = Number(raw);
    // Discards every turn after `turn`, and optionally the file edits too.
    if (
      !window.confirm(
        'Rewind ' +
          id +
          ' to turn ' +
          turn +
          ($('rewind-files').checked ? ' and restore files' : '') +
          '? Later turns are discarded.',
      )
    )
      return;
    out.textContent = 'rewinding…';
    const r = await rcCall(
      '/session/' + encodeURIComponent(id) + '/rewind',
      {
        method: 'POST',
        body: JSON.stringify({
          toTurn: turn,
          rewindFiles: $('rewind-files').checked,
        }),
      },
    );
    if (!r.ok) {
      out.textContent = 'rewind failed: ' + rcDetail(r);
      return;
    }
    renderRows(out, [
      'rewound to turn ' + r.body.toTurn,
      'truncated at event ' + r.body.truncatedEventId,
    ]);
  };

  $('reviews-list').onclick = async () => {
    if (!token()) return setStatus('pair first');
    const out = $('reviews-body');
    out.textContent = 'loading…';
    const status = $('reviews-status').value;
    const r = await rcCall(
      '/rc/reviews' +
        (status ? '?status=' + encodeURIComponent(status) : ''),
    );
    if (!r.ok) {
      out.textContent = 'list failed: ' + rcDetail(r);
      return;
    }
    const reviews = r.body.reviews || [];
    if (reviews.length === 0) {
      out.textContent = '(no reviews)';
      return;
    }
    out.textContent = '';
    for (const rev of reviews) {
      const row = document.createElement('div');
      const label = document.createElement('span');
      const findings = rev.summary && rev.summary.findingsCount;
      label.textContent =
        rev.status +
        '  ' +
        rev.reviewId +
        '  session ' +
        rev.sessionId +
        (findings === undefined || findings === null
          ? ''
          : '  ' + findings + ' findings') +
        '  ' +
        rev.triggeredAt;
      row.appendChild(label);
      if (rev.status === 'running') {
        const btn = document.createElement('button');
        btn.textContent = 'cancel';
        btn.style.marginLeft = '6px';
        btn.onclick = async () => {
          btn.disabled = true;
          const c = await rcCall(
            '/rc/reviews/' + encodeURIComponent(rev.reviewId) + '/cancel',
            { method: 'POST', body: '{}' },
          );
          label.textContent = c.ok
            ? 'cancelled  ' + rev.reviewId
            : label.textContent + '  [cancel failed: ' + rcDetail(c) + ']';
        };
        row.appendChild(btn);
      }
      out.appendChild(row);
    }
  };

  $('workflows-list').onclick = async () => {
    if (!token()) return setStatus('pair first');
    const out = $('workflows-body');
    out.textContent = 'loading…';
    const r = await rcCall('/rc/workflows');
    if (!r.ok) {
      out.textContent = 'list failed: ' + rcDetail(r);
      return;
    }
    const runs = r.body.workflows || [];
    if (runs.length === 0) {
      out.textContent = '(no runs)';
      return;
    }
    out.textContent = '';
    for (const run of runs) {
      const row = document.createElement('div');
      const label = document.createElement('span');
      label.textContent =
        run.status +
        '  ' +
        run.name +
        '  ' +
        run.runId +
        '  phase ' +
        run.phase +
        '  ' +
        run.agentCount +
        ' agents' +
        '  ' +
        run.tokensSpent +
        ' tok';
      row.appendChild(label);
      if (run.status === 'running') {
        const btn = document.createElement('button');
        btn.textContent = 'cancel';
        btn.style.marginLeft = '6px';
        btn.onclick = async () => {
          btn.disabled = true;
          const c = await rcCall(
            '/rc/workflows/' + encodeURIComponent(run.runId) + '/cancel',
            { method: 'POST', body: '{}' },
          );
          label.textContent = c.ok
            ? 'cancelling  ' + run.runId
            : label.textContent + '  [cancel failed: ' + rcDetail(c) + ']';
        };
        row.appendChild(btn);
      }
      out.appendChild(row);
    }
  };
  return {
    applyStampZone,
    askWhoIsWatching,
    autoGrowPrompt,
    browseTo,
    browseToSavedFolder,
    closeH1Menu,
    closeListToChat,
    closePanel,
    endSession,
    findClose,
    hideContinueNudge,
    hideJoinedNote,
    isolatedFolder,
    joinPath,
    listHostLabel,
    listShown,
    loadRecentWorkspaces,
    loadSessionUsage,
    loadStampZone,
    normalizeWorkspacePath,
    noteUsageTick,
    openListSearch,
    paneLayout,
    pushRecentWorkspace,
    renderBarTitle,
    renderListHead,
    renderMoreValues,
    renderRecentWorkspaces,
    renderRows,
    rewindToTurn,
    rewindUserTurns,
    sessionUsageParts,
    setArchivedOpen,
    setDirPickerOpen,
    setListOpen,
    setMoreOpen,
    shortFolder,
    showApp,
    showAuthGate,
    showContinueNudge,
    showJoinedNote,
    showListSearch,
    showLiveElsewhereNote,
    startConversationIn,
    verbSessionId,
  };
  });
})();
