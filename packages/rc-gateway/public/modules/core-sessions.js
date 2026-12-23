/* Live strip, session list, menus, archived list, session catalog, live dots, and polls. */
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

  register('core-sessions', function (ctx) {
  const {
    $,
    GROUP_SWATCHES,
    LIVE_STRIP_ORDER_CAP,
    LIVE_STRIP_ORDER_KEY,
    MAX_RECENT,
    PANE_QUERY,
    WORKSPACES_KEY,
    agentsChipText,
    agentsOn,
    agentsPausedChipText,
    agentsPausedCount,
    agentsRunningCount,
    catalogState,
    clearPendingAttachmentsForSession,
    closeListToChat,
    daemonSessionDead,
    describeFailure,
    endSession,
    failureOf,
    folderRows,
    ghcPendingCovers,
    ghcReset,
    ghcResume,
    ghcSavePending,
    ghcShowAsk,
    ghcText,
    hostTabBadgeText,
    hostTabFor,
    hostTabStateWords,
    hostTabsOn,
    isNativeShell,
    isPlainObject,
    isolatedFolder,
    listShown,
    liveStripOrder,
    loadRecentWorkspaces,
    networkFailureLine,
    normalizeWorkspacePath,
    noteConversationSwitch,
    openHostTabForSession,
    parkCurrentSession,
    prewarmLiveStripSessions,
    purgeRemovedSessionFromClientState,
    pushRecentWorkspace,
    rcCall,
    rcDetail,
    renameSession,
    renderBarTitle,
    renderGlobalSubagentsChrome,
    renderListHead,
    renderRecentWorkspaces,
    renderStatusLine,
    renderWsTargetSelector,
    rosterCounts,
    sessionErrors,
    setDirPickerOpen,
    setListOpen,
    setStatus,
    setStatusDot,
    shortFolder,
    showListSearch,
    startWatch,
    strOr,
    switchToConversation,
    token,
    uiRead,
    uiWrite,
    warmSessions,
  } = ctx;
 // cwd -> { raw, live, truncated }
  // The current folder and MAX_RECENT recent ones: at most six reads.
  const LIST_FOLDERS_MAX = MAX_RECENT + 1;
  const LIST_ENGINE_NAME = 'list-engine';
  const NEW_ENGINE_NAME = 'new-session-engine';
  const KNOWN_ENGINES = new Set(['qwen', 'antigravity']);
  let listEngineFilter =
    uiRead(
      LIST_ENGINE_NAME,
      (v) => v === 'all' || KNOWN_ENGINES.has(v),
    ) || 'all';
  let newSessionEngine =
    uiRead(NEW_ENGINE_NAME, (v) => KNOWN_ENGINES.has(v)) || 'qwen';
  function rowEngineOf(s) {
    return s && KNOWN_ENGINES.has(s.engine) ? s.engine : 'qwen';
  }
  function syncEngineChips() {
    const bar = $('list-engines');
    if (bar) {
      for (const b of bar.querySelectorAll('.eng-chip')) {
        b.setAttribute(
          'aria-pressed',
          String(b.dataset.engine === listEngineFilter),
        );
      }
    }
    const pick = $('new-session-engines');
    if (pick) {
      for (const b of pick.querySelectorAll('.eng-pick')) {
        b.setAttribute(
          'aria-pressed',
          String(b.dataset.engine === newSessionEngine),
        );
      }
    }
  }
  function setListEngineFilter(next) {
    const val = KNOWN_ENGINES.has(next) ? next : 'all';
    if (val === listEngineFilter) return;
    listEngineFilter = val;
    uiWrite(LIST_ENGINE_NAME, val === 'all' ? undefined : val);
    if (KNOWN_ENGINES.has(val)) {
      setNewSessionEngine(val);
    }
    pastPage = 1;
    $('list-body').scrollTop = 0;
    syncEngineChips();
    renderList();
    syncFolderMenuCounts();
  }
  function setNewSessionEngine(next) {
    const val = KNOWN_ENGINES.has(next) ? next : 'qwen';
    newSessionEngine = val;
    uiWrite(NEW_ENGINE_NAME, val === 'qwen' ? undefined : val);
    syncEngineChips();
  }
  if ($('list-engines')) {
    $('list-engines').addEventListener('click', (e) => {
      const btn = e.target.closest('button.eng-chip');
      if (btn && btn.dataset.engine) {
        setListEngineFilter(btn.dataset.engine);
      }
    });
  }
  if ($('new-session-engines')) {
    $('new-session-engines').addEventListener('click', (e) => {
      const btn = e.target.closest('button.eng-pick');
      if (btn && btn.dataset.engine) {
        setNewSessionEngine(btn.dataset.engine);
      }
    });
  }
  syncEngineChips();
  function listFoldersFrom(current) {
    const out = [];
    for (const p of [current].concat(loadRecentWorkspaces())) {
      if (typeof p === 'string' && p && !out.includes(p)) out.push(p);
    }
    return out.slice(0, LIST_FOLDERS_MAX);
  }
  function listFolders() {
    const base = listFoldersFrom(ctx.pastConvosCwd);
    for (const [, got] of folderRows) {
      if (!got || !Array.isArray(got.raw)) continue;
      for (const s of got.raw) {
        if (
          s &&
          typeof s.cwd === 'string' &&
          s.cwd &&
          !base.includes(s.cwd)
        ) {
          base.push(s.cwd);
        }
      }
    }
    return base;
  }
  // The folder filter: null for All folders, else the one folder shown.
  // Kept across a reload (#182) like the folder and the search.
  const LIST_FOLDER_NAME = 'list-folder';
  let listFolder =
    uiRead(LIST_FOLDER_NAME, (v) => typeof v === 'string' && !!v) || null;
  // The filter in force: a folder no longer in the set reads as All
  // folders rather than as an empty list nobody can explain.
  function shownFolder() {
    return listFolder && listFolders().includes(listFolder) ? listFolder : null;
  }
  // The folders the list shows under the filter, which Archived (n)
  // counts across.
  function viewFolders() {
    const one = shownFolder();
    return one ? [one] : listFolders();
  }
  // #255. A thread is a conversation another one started with
  // create_sub_session: its row names the parent (`spawnedBy`), or, when it
  // has no transcript yet, its live-state entry does. A fork is not one,
  // a fork of a thread included: a fork made before the fork route
  // dropped the copied parent_session carries the thread's marks too.
  function isThread(s) {
    if (!s || s.parentSessionId) return false; // a fork (R6)
    return (
      !!s.spawnedBy ||
      !!(s.liveState && (s.liveState.parentSessionId || s.liveState.spawnedBy))
    );
  }
  // Hidden by the switch: never the conversation on screen, whatever it is.
  function threadHidden(s) {
    return (
      ctx.uiHideThreads === true &&
      !!s &&
      isThread(s) &&
      s.sessionId !== ctx.watchedSessionId
    );
  }
  // The rows the list and the menu's counts speak of: what is not hidden.
  function convosShown() {
    const base =
      ctx.uiHideThreads === true
        ? ctx.pastConvos.filter((s) => !threadHidden(s))
        : ctx.pastConvos;
    if (listEngineFilter === 'all') return base;
    return base.filter((s) => rowEngineOf(s) === listEngineFilter);
  }
  // How many rows the switch hides in the folder filter's view.
  function threadsInView() {
    const one = shownFolder();
    return ctx.pastConvos.filter(
      (s) => threadHidden(s) && (!one || s.cwd === one),
    ).length;
  }
  // The switch changed, or the gateway's answer for it arrived: redraw
  // from what is already read.
  function threadsFollow() {
    pastPage = 1;
    renderList();
    syncFolderMenuCounts();
  }

  // "just now" / "N min ago" / "N h ago" / "N d ago". A skewed clock or a
  // future timestamp must never print a negative count - clamp the raw
  // diff at 0 so it reads "just now" instead of "-3 min ago". An
  // unparseable updatedAt renders as ''.
  function relativeTime(iso) {
    const t = Date.parse(iso);
    if (Number.isNaN(t)) return '';
    const diffSec = Math.max(0, Math.floor((Date.now() - t) / 1000));
    if (diffSec < 60) return 'just now';
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return diffMin + ' min ago';
    const diffH = Math.floor(diffMin / 60);
    if (diffH < 24) return diffH + ' h ago';
    const diffD = Math.floor(diffH / 24);
    return diffD + ' d ago';
  }

  // createElement + textContent only - a session title is user/model data
  // (never innerHTML), same discipline as renderPermissionCard/subRow.
  // issue #36: the list is bounded. The #past-list box itself is a
  // fixed-height scroll region (HTML), and when the fetched list exceeds
  // one page it is paginated CLIENT-side (the server already caps the
  // scan at 500 files and reports `truncated`, surfaced as a note).
  // Page state resets when the browsed workspace changes, and is
  // preserved across re-fetches of the same workspace (the #35 tick) so
  // a background refresh never yanks the user back to page 1.
  const PAST_PAGE_SIZE = 25;
  let pastPage = 1; // 1-based
  let pastFilter = ''; // issue #44: trimmed, lowercased filter text
  // #193: `truncated` is per folder now, kept with its rows (folderRows).

  // #185 (h1). The List screen's rows are the folder's conversations from
  // the last poll (pastConvos), through the #44 filter and the #36 pager.
  // They were drawn twice before, as the rail (the whole set, its own
  // filter) and as the panel's past list (filtered and paged); the rail
  // is retired, so there is one list with one filter, the field the search
  // button reveals. The skeleton is static markup and only the rows are
  // redrawn, because they are redrawn on every poll tick and a field
  // rebuilt under the caret loses what was being typed.
  // #182: the filter is kept with the folder it was typed in, because it
  // is per-folder (renderPastConversations restores it on a folder change)
  // and a filter carried into another folder would hide rows for a reason
  // the reader can no longer see. The storage name is the rail's, so a
  // filter saved before this screen is read back into it. #193: the
  // folder is the folder filter's, '' for All folders, so the search is
  // kept with the view it was typed in and comes back with that view.
  // createElement + textContent only, never innerHTML: titles are model data.
  const LIST_FILTER_NAME = 'rail-filter';
  function savedListFilter(cwd) {
    const saved = uiRead(
      LIST_FILTER_NAME,
      (v) =>
        isPlainObject(v) &&
        typeof v.cwd === 'string' &&
        typeof v.text === 'string',
    );
    return saved && saved.cwd === cwd ? saved.text : '';
  }
  function listViewKey() {
    return shownFolder() || '';
  }
  // Puts back the search kept for the view on screen, and shows the
  // field when it has text, or it would hide rows for a reason the
  // reader cannot see.
  function restoreListSearch() {
    const kept = savedListFilter(listViewKey());
    $('past-filter').value = kept;
    pastFilter = kept.trim().toLowerCase();
    if (kept) showListSearch(true);
  }
  // #180. The row-actions menu, built on first use (rowMenu below), and
  // the row it is open for. Declared with the list's other state, ahead
  // of every function that reads it.
  let rowMenuEl = null; // { anchor, sessionId } while open
  // #193. The folder filter's menu, built on first use (folderMenu below).
  let folderMenuEl = null;
  // The view's archived conversations, counted for Archived (n), and the
  // folders that count was read for (#193: every folder in the view).
  let archivedCount = null;
  let archivedCountKey = null;

  function convoTitle(s) {
    return (
      strOr(s.title, '') || 'session ' + String(s.sessionId).slice(0, 8)
    );
  }

  const ROW_MORE_SVG =
    '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>';
  const LIVE_STRIP_COLLAPSED_KEY = 'liveStripCollapsed';
  function persistLiveStripOrder() {
    uiWrite(
      LIVE_STRIP_ORDER_KEY,
      liveStripOrder.length > 0
        ? liveStripOrder.slice(0, LIVE_STRIP_ORDER_CAP)
        : undefined,
    );
  } // live sessionIds already queued for background warm streaming
  let liveStripSig = '';
  let liveStripLastWatched = null;
  let liveStripSkipScrollOnce = false;
  let liveStripCollapsed =
    uiRead(LIVE_STRIP_COLLAPSED_KEY, (v) => typeof v === 'boolean') === true;

  function markSessionError(sid, reason, isDaemonDead) {
    if (!sid) return;
    sessionErrors.set(sid, strOr(reason, 'error'));
    if (isDaemonDead) daemonSessionDead.add(sid);
    if (sid === ctx.watchedSessionId) renderStatusLine();
    if (typeof paintRowMarks === 'function') paintRowMarks();
    renderLiveStrip();
  }

  function clearSessionError(sid) {
    if (!sid) return;
    const hadErr = sessionErrors.delete(sid);
    const hadDead = daemonSessionDead.delete(sid);
    if (hadErr || hadDead) {
      if (sid === ctx.watchedSessionId) renderStatusLine();
      if (typeof paintRowMarks === 'function') paintRowMarks();
      renderLiveStrip();
    }
  }

  const STRIP_CHEVRON_UP_SVG =
    '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 10l4-4 4 4"/></svg>';
  const STRIP_CHEVRON_DOWN_SVG =
    '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>';
  const STRIP_EDIT_SVG =
    '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11.5 2.5a1.4 1.4 0 0 1 2 2L5.5 12.5 2.5 13.5l1-3z"/></svg>';
  const STRIP_CLOSE_SVG =
    '<svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>';

  function setLiveStripCollapsed(next) {
    liveStripCollapsed = !!next;
    uiWrite(LIVE_STRIP_COLLAPSED_KEY, liveStripCollapsed ? true : undefined);
    liveStripSig = '';
    renderLiveStrip();
  }

  function isSessionLiveInList(sid) {
    if (!sid) return false;
    const row = ctx.pastConvos.find((c) => c && c.sessionId === sid);
    if (row && row.live) return true;
    if (typeof folderRows === 'object' && folderRows) {
      for (const got of folderRows.values()) {
        if (got && got.live && got.live.has && got.live.has(sid)) return true;
      }
    }
    return false;
  }

  function liveRowMeta(sid) {
    const row = ctx.pastConvos.find((c) => c && c.sessionId === sid);
    if (row) return row;
    if (typeof folderRows === 'object' && folderRows) {
      for (const [cwd, got] of folderRows.entries()) {
        if (got && got.live && got.live.has && got.live.has(sid)) {
          const l = got.live.get(sid);
          return { ...l, sessionId: sid, cwd: (l && l.cwd) || cwd, live: true };
        }
      }
    }
    return null;
  }

  const STRIP_STATE_RANK = {
    off: 5,
    wait: 4,
    paused: 4,
    run: 3,
    bg: 2,
    idle: 1,
    warm: 0,
  };
  const STRIP_STATE_WORDS = {
    off: 'gateway unreachable',
    wait: 'waiting on you',
    paused: 'paused',
    run: 'working',
    bg: 'background work',
    idle: 'open',
    warm: 'recent',
  };

  function dropSessionErrorQuiet(sid) {
    if (!sid) return;
    sessionErrors.delete(sid);
    daemonSessionDead.delete(sid);
  }

  function rowStripDotState(s) {
    if (!s || !s.live) {
      return s && s.sessionId && sessionErrors.has(s.sessionId) ? 'off' : 'warm';
    }
    if (s.sessionId && daemonSessionDead.has(s.sessionId)) {
      dropSessionErrorQuiet(s.sessionId);
    }
    if (s.liveState && typeof liveDotState === 'function') {
      const lsState = liveDotState(s.liveState);
      if (lsState === 'wait' || lsState === 'run' || lsState === 'bg') {
        dropSessionErrorQuiet(s.sessionId);
        return lsState;
      }
      return s.sessionId && sessionErrors.has(s.sessionId) ? 'off' : lsState;
    }
    if (s.hasPendingPermission === true || s.isWaitingForPermission === true) {
      dropSessionErrorQuiet(s.sessionId);
      return 'wait';
    }
    if (s.activity === 'running' || s.hasActivePrompt === true) {
      dropSessionErrorQuiet(s.sessionId);
      return 'run';
    }
    return s.sessionId && sessionErrors.has(s.sessionId) ? 'off' : 'idle';
  }

  if ($('live-strip-chip')) {
    $('live-strip-chip').addEventListener('click', () => setLiveStripCollapsed(false));
  }

  function collectStripEntries() {
    const isSubagentRow = (row) => {
      if (!row) return false;
      if (typeof isThread === 'function') return isThread(row);
      if (row.parentSessionId) return false; // a fork (R6)
      return Boolean(
        row.spawnedBy ||
          (row.liveState &&
            (row.liveState.parentSessionId || row.liveState.spawnedBy)),
      );
    };
    const isLiveOnlySubagent = (sid) => {
      if (typeof liveRowMeta !== 'function') return false;
      const m = liveRowMeta(sid);
      if (!m) return false;
      return Boolean(
        m.spawnedBy ||
          m.parentSessionId ||
          (m.liveState &&
            (m.liveState.parentSessionId || m.liveState.spawnedBy)),
      );
    };
    const map = new Map();
    const put = (sid, title, cwd, state, authoritative) => {
      if (!sid) return;
      const prev = map.get(sid);
      if (prev) {
        if (authoritative ? title : !prev.title && title) prev.title = title;
        if (authoritative ? cwd : !prev.cwd && cwd) prev.cwd = cwd;
        if (authoritative) {
          prev.state = state;
        } else if ((STRIP_STATE_RANK[state] || 0) > (STRIP_STATE_RANK[prev.state] || 0)) {
          prev.state = state;
        }
        return;
      }
      map.set(sid, { sessionId: sid, title: title || '', cwd: cwd || '', state });
    };
    for (const s of ctx.pastConvos) {
      if (!s || !s.live || s.parentSessionId || isSubagentRow(s)) continue;
      const slot = warmSessions.get(s.sessionId);
      // Reconcile stuck warm-slot flags when a fresh liveState snapshot
      // disagrees. The poll is the daemon's own state, so it clears a
      // stuck turnOpen, pending permission, or background-task flag even
      // when the slot has a parked bgStream whose frame went missing.
      if (slot && s.liveState) {
        if (
          s.liveState.hasActivePrompt === false &&
          (s.liveState.activeWorkState !== 'active' ||
            s.liveState.hasRunningBackgroundTasks === true)
        ) {
          slot.turnOpen = false;
          slot.daemonTurnActive = false;
        }
        if (
          s.liveState.isWaitingForPermission === false &&
          s.liveState.isWaitingForUserQuestion === false
        ) {
          slot.hasPendingPermission = false;
        }
        if (typeof s.liveState.hasRunningBackgroundTasks === 'boolean') {
          slot.bgHasBgTasks = s.liveState.hasRunningBackgroundTasks;
        } else if (s.liveState.activeWorkState === 'idle') {
          slot.bgHasBgTasks = false;
        }
        if (
          typeof s.liveState.displayName === 'string' &&
          s.liveState.displayName.trim()
        ) {
          slot.title = s.liveState.displayName.trim();
        }
      }
      put(s.sessionId, strOr(s.title, ''), rowFolder(s), rowStripDotState(s), false);
    }
    warmSessions.forEach((slot, sid) => {
      if (sid === ctx.watchedSessionId) return;
      const curRow = ctx.pastConvos.find((c) => c && c.sessionId === sid);
      if (
        curRow
          ? curRow.parentSessionId || isSubagentRow(curRow)
          : isLiveOnlySubagent(sid)
      ) {
        return;
      }
      // Only live/open sessions belong in #live-strip so its membership
      // matches the Conversations dropdown's live dots 1-to-1; cold warm
      // transcripts remain cached in warmSessions for instant switching.
      const isLiveNow = Boolean(
        (curRow && curRow.live) || isSessionLiveInList(sid),
      );
      if (!isLiveNow) return;
      const ls = curRow && curRow.live ? curRow.liveState : null;
      const isWaiting =
        slot.hasPendingPermission ||
        (ls && (ls.isWaitingForPermission === true || ls.isWaitingForUserQuestion === true));
      const isWorking =
        slot.turnOpen ||
        slot.daemonTurnActive ||
        (ls &&
          (ls.hasActivePrompt === true ||
            (ls.activeWorkState === 'active' &&
              ls.hasRunningBackgroundTasks !== true)));
      const isBg =
        slot.bgHasBgTasks || (ls && ls.hasRunningBackgroundTasks === true);
      if (isWaiting || isWorking || isBg || daemonSessionDead.has(sid)) {
        dropSessionErrorQuiet(sid);
      }
      const st = isWaiting
        ? 'wait'
        : isWorking
          ? 'run'
          : isBg
            ? 'bg'
            : sessionErrors.has(sid)
              ? 'off'
              : 'idle';
      // A connected warm slot's real-time SSE state is authoritative over a
      // potentially 30s-stale pastConvos poll, so turn_complete flips blue -> green immediately.
      put(sid, slot.title, slot.cwd, st, !!slot.everConnected);
    });
    if (ctx.watchedSessionId) {
      const curRow = ctx.pastConvos.find((c) => c && c.sessionId === ctx.watchedSessionId);
      const watchedIsSubagent = curRow
        ? isSubagentRow(curRow)
        : isLiveOnlySubagent(ctx.watchedSessionId);
      if (!watchedIsSubagent) {
        const barState = $('h1-status') && $('h1-status').dataset.state;
        // The 1 s live-state poll is the daemon's own in-memory truth and
        // is as fresh as the SSE frames, so when it speaks for this
        // session it decides the activity state. Keeping barState even
        // when the poll said otherwise froze the chip on 'run' after a
        // turn_complete frame went missing, and on 'idle' after a
        // prompt_start frame went missing.
        const pollState =
          curRow && curRow.live && curRow.liveState
            ? liveDotState(curRow.liveState)
            : null;
        let curState = 'warm';
        if (barState === 'paused') {
          curState = 'paused'; // only the agent sheet knows this one
        } else if (
          pollState === 'wait' ||
          pollState === 'run' ||
          pollState === 'bg'
        ) {
          dropSessionErrorQuiet(ctx.watchedSessionId);
          curState = pollState;
        } else if (sessionErrors.has(ctx.watchedSessionId)) {
          curState = 'off';
        } else if (barState === 'off') {
          curState = 'off';
        } else if (pollState === 'idle') {
          curState = 'idle';
        } else if (
          barState === 'wait' ||
          barState === 'run' ||
          barState === 'bg'
        ) {
          dropSessionErrorQuiet(ctx.watchedSessionId);
          curState = barState;
        } else if (ctx.turnOpen || ctx.daemonTurnActive) {
          curState = 'run';
        } else if (barState === 'idle' || ctx.watchStreamAlive) {
          curState = 'idle';
        }
        const curTitle = ctx.watchedSessionTitle || (curRow && strOr(curRow.title, '')) || '';
        const curCwd = ctx.watchedSessionCwd || (curRow && strOr(curRow.cwd, '')) || '';
        put(ctx.watchedSessionId, curTitle, curCwd, curState, true);
      }
    }
    // #309: keep existing slot positions in liveStripOrder across transient
    // poll/folder absences so chips never jump to the end; membership is
    // determined by `map` below. Only prune inactive entries past the cap.
    let orderChanged = false;
    map.forEach((_, sid) => {
      if (!liveStripOrder.includes(sid)) {
        liveStripOrder.push(sid);
        orderChanged = true;
      }
    });
    const orderCap =
      typeof LIVE_STRIP_ORDER_CAP === 'number' ? LIVE_STRIP_ORDER_CAP : 120;
    if (liveStripOrder.length > orderCap) {
      for (
        let i = 0;
        i < liveStripOrder.length && liveStripOrder.length > orderCap;
      ) {
        if (!map.has(liveStripOrder[i])) {
          liveStripOrder.splice(i, 1);
          orderChanged = true;
        } else {
          i++;
        }
      }
    }
    if (orderChanged && typeof persistLiveStripOrder === 'function') {
      persistLiveStripOrder();
    }
    return liveStripOrder.map((sid) => map.get(sid)).filter(Boolean);
  }

  function renderLiveStrip() {
    prewarmLiveStripSessions();
    const box = $('live-strip');
    const chip = $('live-strip-chip');
    const chipText = $('live-strip-chip-text');
    if (!box) return;
    const entries = collectStripEntries();
    if (entries.length < 2) {
      if (typeof closeStripMenu === 'function') closeStripMenu(false);
      if (!box.hidden) box.hidden = true;
      if (chip && !chip.hidden) chip.hidden = true;
      liveStripSig = '';
      if (typeof liveTickWanted === 'function' && !liveTickWanted()) {
        stopLiveTick();
      }
      return;
    }
    const sig = JSON.stringify([
      liveStripCollapsed,
      entries.map((e) => [
        e.sessionId,
        e.title,
        e.state,
        e.sessionId === ctx.watchedSessionId,
      ]),
    ]);
    const collapsed = liveStripCollapsed || ctx.liveStripSheetPause;
    if (sig === liveStripSig && box.hidden === collapsed) return;
    liveStripSig = sig;

    if (collapsed) {
      if (typeof closeStripMenu === 'function') closeStripMenu(false);
      box.hidden = true;
      box.textContent = '';
      if (chip && chipText) {
        const hasErr = entries.some((e) => e.state === 'off');
        const hasWait = entries.some((e) => e.state === 'wait' || e.state === 'paused');
        const runningCount = entries.filter((e) => e.state === 'run').length;
        const bgCount = entries.filter((e) => e.state === 'bg').length;
        const hasIdle = entries.some((e) => e.state === 'idle');
        const aggState = hasErr
          ? 'off'
          : hasWait
            ? 'wait'
            : runningCount > 0
              ? 'run'
              : bgCount > 0
                ? 'bg'
                : hasIdle
                  ? 'idle'
                  : 'warm';
        chip.dataset.state = aggState;
        let summary = entries.length + ' chats';
        if (hasErr) summary += ' · issue';
        else if (hasWait) summary += ' · waiting';
        else if (runningCount > 0) summary += ' · ' + runningCount + ' working';
        else if (bgCount > 0) summary += ' · background';
        chipText.textContent = summary + ' ▾';
        chip.hidden = false;
      }
      if (typeof startLiveTick === 'function') startLiveTick();
      return;
    }

    if (chip && !chip.hidden) chip.hidden = true;
    const prevPills = box.querySelector('.live-strip-pills');
    const prevScrollLeft = prevPills ? prevPills.scrollLeft : 0;
    const watchedChanged = liveStripLastWatched !== ctx.watchedSessionId;
    liveStripLastWatched = ctx.watchedSessionId;

    box.hidden = false;
    box.classList.remove('is-collapsed');
    box.textContent = '';

    const collapseBtn = document.createElement('button');
    collapseBtn.type = 'button';
    collapseBtn.className = 'live-strip-toggle';
    collapseBtn.setAttribute('aria-expanded', 'true');
    collapseBtn.setAttribute('aria-label', 'Collapse active conversations');
    collapseBtn.title = 'Collapse conversation bar';
    collapseBtn.innerHTML = STRIP_CHEVRON_UP_SVG;
    collapseBtn.addEventListener('click', () => setLiveStripCollapsed(true));
    box.appendChild(collapseBtn);

    const pills = document.createElement('div');
    pills.className = 'live-strip-pills';
    let activeNode = null;
    for (const e of entries) {
      const isCurrent = e.sessionId === ctx.watchedSessionId;
      const grp = document.createElement('div');
      grp.className = isCurrent
        ? 'live-pill-group is-current'
        : 'live-pill-group';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'live-pill in-group';
      btn.dataset.session = e.sessionId;
      if (isCurrent) btn.setAttribute('aria-current', 'true');
      const dot = document.createElement('span');
      dot.className = 'lp-dot';
      dot.dataset.state = e.state;
      dot.title = STRIP_STATE_WORDS[e.state] || '';
      dot.setAttribute('aria-hidden', 'true');
      const label = e.title || 'session ' + String(e.sessionId).slice(0, 8);
      const ttl = document.createElement('span');
      ttl.className = 'lp-title';
      ttl.textContent = label;
      const stateWord = STRIP_STATE_WORDS[e.state];
      btn.title =
        label +
        (stateWord ? ' - ' + stateWord : '') +
        (e.cwd ? ' (' + e.cwd + ')' : '');
      btn.append(dot, ttl);
      btn.addEventListener('click', () => {
        closeStripMenu(false);
        // #309: keep the strip scrolled right where the user tapped
        // instead of jumping horizontally when the active chip changes.
        liveStripSkipScrollOnce = true;
        switchToConversation(e.sessionId, e.cwd, e.title, {
          hostTerminal: true,
          live: e.state !== 'warm',
        });
      });
      btn.addEventListener('contextmenu', (ev) => {
        ev.preventDefault();
        openStripMenu(btn, {
          sessionId: e.sessionId,
          title: e.title,
          label,
          cwd: e.cwd,
        });
      });
      grp.appendChild(btn);
      if (isCurrent) {
        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'live-pill-edit';
        editBtn.setAttribute('aria-label', 'Rename conversation');
        editBtn.title = 'Rename conversation';
        editBtn.innerHTML = STRIP_EDIT_SVG;
        editBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          closeStripMenu(false);
          openRenameDialog({
            sessionId: e.sessionId,
            title: e.title,
            cwd: e.cwd,
          });
        });
        grp.appendChild(editBtn);
        activeNode = grp;
      }
      const endBtn = document.createElement('button');
      endBtn.type = 'button';
      endBtn.className = 'live-pill-end';
      endBtn.setAttribute('aria-label', 'End ' + label);
      endBtn.title = 'End session';
      endBtn.innerHTML = STRIP_CLOSE_SVG;
      endBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        closeStripMenu(false);
        void endSession(e.sessionId, '"' + label + '"', setStatus);
      });
      grp.appendChild(endBtn);
      pills.appendChild(grp);
    }
    box.appendChild(pills);
    if (prevScrollLeft > 0) pills.scrollLeft = prevScrollLeft;
    const skipScroll = liveStripSkipScrollOnce;
    if (watchedChanged) liveStripSkipScrollOnce = false;
    if (
      watchedChanged &&
      !skipScroll &&
      activeNode &&
      typeof activeNode.scrollIntoView === 'function'
    ) {
      const pr = pills.getBoundingClientRect();
      const ar = activeNode.getBoundingClientRect();
      if (pr.width > 0 && (ar.left < pr.left || ar.right > pr.right)) {
        activeNode.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    }
    if (typeof startLiveTick === 'function') startLiveTick();
  }

  // Context menu (right-click / long-press) for #live-strip chips: Rename
  // and End session, styled and keyboard-navigated like #list-menu.
  let stripMenuEl = null;
  let stripMenuFor = null;
  function stripMenu() {
    if (stripMenuEl) return stripMenuEl;
    stripMenuEl = document.createElement('div');
    stripMenuEl.id = 'strip-menu';
    stripMenuEl.setAttribute('role', 'menu');
    stripMenuEl.hidden = true;
    stripMenuEl.addEventListener('keydown', (e) =>
      menuKeys(e, stripMenuEl, () => closeStripMenu(true)),
    );
    $('app-body').appendChild(stripMenuEl);
    return stripMenuEl;
  }
  function closeStripMenu(refocus) {
    if (!stripMenuFor) return;
    const anchor = stripMenuFor.anchor;
    stripMenuFor = null;
    if (stripMenuEl) stripMenuEl.hidden = true;
    if (refocus && anchor && anchor.isConnected) {
      anchor.focus({ preventScroll: true });
    }
  }
  function openStripMenu(anchor, entry) {
    if (stripMenuFor && stripMenuFor.sessionId === entry.sessionId) {
      closeStripMenu(true);
      return;
    }
    closeStripMenu(false);
    const menu = stripMenu();
    menu.textContent = '';
    menu.setAttribute('aria-label', 'Actions for ' + entry.label);
    const items = [
      [
        'Rename',
        false,
        () =>
          openRenameDialog({
            sessionId: entry.sessionId,
            title: entry.title,
            cwd: entry.cwd,
          }),
      ],
      [
        'End session',
        true,
        () =>
          endSession(
            entry.sessionId,
            '"' + entry.label + '"',
            setStatus,
          ),
      ],
    ];
    for (const [text, danger, act] of items) {
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('role', 'menuitem');
      b.tabIndex = -1;
      b.textContent = text;
      if (danger) b.className = 'danger';
      b.onclick = () => {
        closeStripMenu(true);
        void act();
      };
      menu.appendChild(b);
    }
    stripMenuFor = { anchor, sessionId: entry.sessionId };
    menu.hidden = false;
    const r = anchor.getBoundingClientRect();
    const w = menu.offsetWidth;
    const h = menu.offsetHeight;
    const left = Math.min(Math.max(8, r.left), window.innerWidth - 8 - w);
    let top = r.bottom + 4;
    if (top + h > window.innerHeight - 4) top = Math.max(4, r.top - 4 - h);
    menu.style.left = Math.round(left) + 'px';
    menu.style.top = Math.round(top) + 'px';
    const first = menu.querySelector('[role="menuitem"]');
    if (first) first.focus({ preventScroll: true });
  }
  document.addEventListener('pointerdown', (e) => {
    if (!stripMenuFor || !stripMenuEl || stripMenuEl.hidden) return;
    if (stripMenuEl.contains(e.target) || stripMenuFor.anchor.contains(e.target)) {
      return;
    }
    closeStripMenu(false);
  });
  window.addEventListener('resize', () => closeStripMenu(false));

  // A row is a switch: the list goes, and with it anything ⌘K opened it
  // over (opening the list shut More and its panel screen), and the
  // conversation switches instantly when warm or already live on the daemon.
  function pickConversation(s) {
    if (!s) {
      closeListToChat();
      return;
    }
    switchToConversation(s.sessionId, rowFolder(s), strOr(s.title, ''), {
      hostTerminal: true,
      live: !!s.live,
    });
  }
  function rowFolder(s) {
    return typeof s.cwd === 'string' && s.cwd ? s.cwd : ctx.pastConvosCwd;
  }

  // Draws the folder line, the rows, the pager and the bar's title from
  // the state the poll and the filter left. Run on every poll, every
  // filter keystroke, and whenever the conversation on screen changes
  // (showSessionTitle), so the blue rule follows it.
  function renderList() {
    renderLiveStrip();
    if (typeof renderGlobalSubagentsChrome === 'function') {
      renderGlobalSubagentsChrome();
    }
    // #132: what the catalog's foot looks like as drawn. Only once the
    // gateway has answered, so nothing here runs before it is declared.
    if (sessionCatalogOn()) catalogFootDrawn = catalogFootSig();
    renderListHead();
    renderBarTitle(); // #184: a rename or a new list can change the title
    const box = $('past-list');
    const pager = $('past-pager');
    const body = $('list-body');
    const scroll = body.scrollTop; // kept across same-page re-renders
    box.textContent = '';
    pager.textContent = '';
    const none = (text) => {
      const d = document.createElement('div');
      d.className = 'none';
      d.textContent = text;
      box.appendChild(d);
    };
    // #193: the folder filter first, then the search over what it left.
    // #255: then the subagent threads, before the search and the paging.
    const one = shownFolder();
    const unhidden = convosShown();
    const inView = one ? unhidden.filter((s) => s && s.cwd === one) : unhidden;
    if (inView.length === 0) {
      closeRowMenu(false);
      none(
        threadsInView() > 0
          ? 'Only subagent threads here, and they are hidden.'
          : one
            ? 'No conversations in this folder yet.'
            : listFolders().length
              ? 'No conversations in these folders yet.'
              : 'No folder yet. Use New conversation to pick one.',
      );
      renderCatalogNotices(box); // #132
      renderLoadMore(pager, true);
      return;
    }
    // issue #44: filter the already-fetched set client-side, matching
    // the displayed title (title text, or the session-id fallback the
    // rows show) case-insensitively. The truncated note below still
    // describes the fetched set, which the filter does not change.
    // #190: and the preview, the line under the title, which is what a
    // reader often remembers a conversation by.
    const shown = pastFilter
      ? inView.filter(
          (s) =>
            s &&
            (
              convoTitle(s) +
              '\n' +
              strOr(s.preview, '')
            )
              .toLowerCase()
              .includes(pastFilter),
        )
      : inView;
    if (pastFilter && shown.length === 0) {
      closeRowMenu(false);
      none('No conversations match "' + $('past-filter').value + '".');
      renderLoadMore(pager, true); // #132: older ones may match
      return;
    }
    const pageCount = Math.ceil(shown.length / PAST_PAGE_SIZE);
    if (pastPage > pageCount) pastPage = pageCount; // list shrank
    if (pastPage < 1) pastPage = 1;
    const start = (pastPage - 1) * PAST_PAGE_SIZE;
    for (const s of shown.slice(start, start + PAST_PAGE_SIZE)) {
      if (!s || !s.sessionId) continue;
      const title = convoTitle(s);
      const here = s.sessionId === ctx.watchedSessionId;
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 's';
      // Names which conversation a row is, the way the dropdown's
      // option.value once did.
      row.dataset.session = String(s.sessionId);
      const head = document.createElement('span');
      head.className = 't';
      const tt = document.createElement('span');
      tt.className = 'tt';
      tt.textContent = title;
      head.appendChild(tt);
      const rowEng = rowEngineOf(s);
      if (rowEng === 'antigravity') {
        const eng = document.createElement('span');
        eng.className = 'engbadge';
        eng.dataset.engine = rowEng;
        eng.textContent = 'Antigravity';
        eng.title = 'Antigravity conversation';
        head.appendChild(eng);
      }
      // issue #89: open on the daemon right now, from its own snapshot
      // rather than the transcript, so it says something the disk scan
      // cannot. A dot as drawn, named for a screen reader. #255: coloured
      // and named for what the conversation is doing (liveDot).
      if (s.live) head.appendChild(liveDot(s));
      paintAgentChip(head, s); // #255: after the dot, before the tab badge
      // #212: its terminal tab on the host crashed or was lost. Words,
      // not a colour alone, and part of the row's name for a screen
      // reader; the sheet's Host tab line has the verbs.
      const tab = hostTabsOn() ? hostTabFor(s.sessionId) : null;
      if (tab) {
        const badge = document.createElement('span');
        badge.className = 'tabbadge';
        badge.dataset.state = tab.state;
        badge.textContent = hostTabBadgeText(tab);
        badge.title = hostTabStateWords(tab);
        head.appendChild(badge);
      }
      row.appendChild(head);
      // #193: which folder it is in, the second line, in the folder
      // line's own words, since the rows come from more than one.
      if (typeof s.cwd === 'string' && s.cwd) {
        const dir = document.createElement('span');
        dir.className = 'dir';
        dir.title = s.cwd;
        const path = document.createElement('span');
        path.className = 'cwd';
        path.textContent = isolatedFolder(s.cwd);
        dir.appendChild(path);
        // #132: its group, from the session catalog, when it has one.
        const grp = rowGroupChip(s);
        if (grp) dir.appendChild(grp);
        row.appendChild(dir);
      }
      // when · preview. A live-only row has neither, having no
      // transcript yet, and says so rather than drawing a separator with
      // nothing either side of it.
      const parts = [relativeTime(s.updatedAt), strOr(s.preview, '')].filter(
        (x) => !!x,
      );
      const subText = parts.length
        ? parts.join(' · ')
        : s.liveOnly
          ? 'open, nothing saved yet'
          : '';
      if (subText) {
        const sub = document.createElement('span');
        sub.className = 'sub';
        sub.textContent = subText;
        row.appendChild(sub);
      }
      // Marked, not offered: the row for the conversation on screen is
      // where you are, and tapping it is the way back to it.
      if (here) row.setAttribute('aria-current', 'true');
      row.onclick = () => {
        if (s.sessionId === ctx.watchedSessionId) return closeListToChat();
        pickConversation(s);
      };
      // #180. The row's actions, beside it rather than in it (a button
      // cannot hold another button). Named for the conversation, because
      // a list of identical "more" buttons tells a screen reader nothing
      // about which row each one acts on.
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'more';
      more.innerHTML = ROW_MORE_SVG;
      more.title = 'Actions for ' + title;
      more.setAttribute('aria-label', 'Actions for ' + title);
      more.setAttribute('aria-haspopup', 'menu');
      more.setAttribute('aria-expanded', 'false');
      more.setAttribute('aria-controls', 'list-menu');
      more.onclick = () => toggleRowMenu(more, s);
      const wrap = document.createElement('div');
      wrap.className = here ? 'srow on' : 'srow';
      wrap.dataset.session = String(s.sessionId);
      wrap.append(row, more);
      box.appendChild(wrap);
    }
    renderCatalogNotices(box); // #132
    // #193: per folder, since each folder's read is capped on its own.
    const cut = viewFolders().filter(
      (f) => folderRows.has(f) && folderRows.get(f).truncated,
    );
    if (cut.length) {
      const note = document.createElement('div');
      note.className = 'note';
      note.textContent =
        'Showing the ' +
        inView.length +
        ' most recent; ' +
        (viewFolders().length === 1
          ? 'the folder holds more.'
          : cut.map(shortFolder).join(', ') +
            (cut.length === 1 ? ' holds more.' : ' hold more.'));
      box.appendChild(note);
    }
    if (pageCount > 1) {
      const turn = (by) => {
        pastPage += by;
        renderList();
        body.scrollTop = 0; // a page change shows the top of the new page
      };
      const prevBtn = document.createElement('button');
      prevBtn.type = 'button';
      prevBtn.textContent = '‹ prev';
      prevBtn.disabled = pastPage === 1;
      prevBtn.onclick = () => turn(-1);
      const nextBtn = document.createElement('button');
      nextBtn.type = 'button';
      nextBtn.textContent = 'next ›';
      nextBtn.disabled = pastPage === pageCount;
      nextBtn.onclick = () => turn(1);
      const pageLabel = document.createElement('span');
      pageLabel.textContent = 'page ' + pastPage + ' of ' + pageCount;
      pager.append(prevBtn, pageLabel, nextBtn);
    }
    renderLoadMore(pager, pastPage >= pageCount); // #132
    body.scrollTop = scroll;
    // The 30 s poll rebuilds these rows. A menu open on one of them stays
    // open on its replacement rather than closing under the reader's
    // finger, and closes only if the conversation it was for is gone.
    if (ctx.rowMenuFor) {
      const again = Array.from(box.querySelectorAll('.srow')).find(
        (w) => w.dataset.session === ctx.rowMenuFor.sessionId,
      );
      if (again) {
        ctx.rowMenuFor.anchor = again.querySelector('.more');
        ctx.rowMenuFor.anchor.setAttribute('aria-expanded', 'true');
        placeRowMenu();
      } else {
        closeRowMenu(false);
      }
    }
  }

  // Archived (n). Read when the list opens and when its folders change
  // under it, not on the poll: it changes only when something is archived
  // or restored, and both of those re-read it. #193: across the folders
  // the list shows, the same set (and the same filter) as its rows, one
  // read per folder in parallel.
  function archivedKey() {
    return viewFolders().join('\n');
  }
  function renderArchivedCount() {
    const known =
      archivedCount !== null && archivedCountKey === archivedKey();
    $('list-archived-open').textContent = known
      ? 'Archived (' + archivedCount + ')'
      : 'Archived';
  }
  // Each folder's filed rows, each carrying its folder, newest first;
  // null when any folder could not be read, since a count that left one
  // out would be a wrong number rather than an unknown one.
  async function readArchived(folders) {
    const reads = await Promise.all(
      folders.map((cwd) =>
        rcCall(
          '/rc/sessions?cwd=' +
            encodeURIComponent(cwd) +
            '&archiveState=archived',
        ),
      ),
    );
    const rows = [];
    const failed = [];
    reads.forEach((r, i) => {
      if (!r.ok || !r.body || !Array.isArray(r.body.sessions)) {
        failed.push(r.code);
        return;
      }
      for (const s of r.body.sessions) {
        if (s && s.sessionId) rows.push({ ...s, cwd: folders[i] });
      }
    });
    return { rows: newestFirst(rows), failed };
  }
  let archivedReading = null; // the key a count read is in flight for
  // #190: when the count was last read. Opening the list re-reads it only
  // once it is older than this; an archive or a restore here, and a
  // change of folders, still read it at once.
  const ARCHIVED_FRESH_MS = 30000;
  let archivedReadAt = 0;
  async function refreshArchivedCount(onOpen) {
    const key = archivedKey();
    if (
      onOpen &&
      archivedCountKey === key &&
      archivedCount !== null &&
      Date.now() - archivedReadAt < ARCHIVED_FRESH_MS
    ) {
      renderArchivedCount();
      return;
    }
    const folders = viewFolders();
    if (folders.length === 0 || !token()) {
      archivedCount = null;
      archivedCountKey = null;
      renderArchivedCount();
      return;
    }
    archivedReading = key;
    const got = await readArchived(folders);
    if (archivedReading === key) archivedReading = null;
    if (key !== archivedKey()) return; // the list moved on to other folders
    archivedCountKey = key;
    archivedCount = got.failed.length ? null : got.rows.length;
    archivedReadAt = Date.now();
    renderArchivedCount();
  }
  // Re-read when the folders the count is for have changed since it was
  // read (a browse, a recent folder added, the filter), unless that read
  // is already on its way: a list redrawn on every poll tick must not
  // send one per tick.
  function archivedCountFollows() {
    const key = archivedKey();
    if (archivedCountKey === key || archivedReading === key) return;
    if (listShown()) void refreshArchivedCount();
    else renderArchivedCount();
  }

  // #180. A row's menu: Archive and Delete on a row with a transcript,
  // Rename on a row the daemon has open, and End session on any row the
  // daemon's live-state says is running (#294; it was the conversation on
  // screen only). Every item calls the handler that already does that
  // job, so the list adds no fetch of its own: archivePastConversation and
  // deletePastConversation (which also stop the watch when the removed one
  // is on screen and refresh the list), renameSession (Operations > Rename
  // session), and endSession with its own confirm.
  function rowMenu() {
    if (rowMenuEl) return rowMenuEl;
    rowMenuEl = document.createElement('div');
    rowMenuEl.id = 'list-menu';
    rowMenuEl.setAttribute('role', 'menu');
    rowMenuEl.hidden = true;
    rowMenuEl.addEventListener('keydown', onRowMenuKey);
    // Inside the app rather than on body, so the app's [hidden] before
    // pairing hides it too and its controls take the app's control rules.
    $('app-body').appendChild(rowMenuEl);
    return rowMenuEl;
  }

  function toggleRowMenu(anchor, s) {
    if (ctx.rowMenuFor && ctx.rowMenuFor.sessionId === s.sessionId) {
      closeRowMenu(true);
      return;
    }
    closeRowMenu(false);
    const title = convoTitle(s);
    const items = [];
    // The rename route reaches only a conversation the daemon has open: a
    // transcript it is not running answers that there is nothing to rename
    // (see Operations > Rename session's help). So Rename is offered where
    // the daemon's live-state says the conversation is open, and a past
    // row shows no item that could only fail.
    const isExternalEngine = s.engine === 'antigravity';
    if (s.live || isExternalEngine) {
      items.push(['Rename', false, () => renameFromList(s)]);
    }
    if (
      (s.live || isExternalEngine) &&
      hostTabsOn() &&
      !ctx.hostTabs.liveSessions.has(s.sessionId)
    ) {
      items.push([
        'Open in WSL tab',
        false,
        () => openHostTabForSession(s.sessionId),
      ]);
    }
    // A live-only row has no transcript to file away or remove, which is
    // why the past rows never offered it either (issue #111).
    // #193: in the folder the row was read from.
    if (!s.liveOnly) {
      items.push(
        ['Archive', false, () => archivePastConversation(s.sessionId, rowFolder(s))],
        ['Delete', true, () => deletePastConversation(s.sessionId, title, rowFolder(s))],
      );
    }
    // Ending is offered where it means something: while the daemon's
    // live-state says the conversation is running, on screen or not
    // (#294). endSession asks its own confirm, naming the row.
    if (s.live) {
      items.push([
        'End session',
        true,
        () => endSession(s.sessionId, '"' + title + '"', setStatus),
      ]);
    }
    if (items.length === 0) return;
    const menu = rowMenu();
    menu.textContent = '';
    menu.setAttribute('aria-label', 'Actions for ' + title);
    for (const [label, danger, act] of items) {
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('role', 'menuitem');
      b.tabIndex = -1;
      b.textContent = label;
      if (danger) b.className = 'danger';
      b.onclick = () => {
        closeRowMenu(true);
        void act();
      };
      menu.appendChild(b);
    }
    ctx.rowMenuFor = { anchor: anchor, sessionId: s.sessionId };
    anchor.setAttribute('aria-expanded', 'true');
    menu.hidden = false;
    placeRowMenu();
    menu.querySelector('[role="menuitem"]').focus({ preventScroll: true });
  }

  function closeRowMenu(refocus) {
    if (!ctx.rowMenuFor) return;
    const anchor = ctx.rowMenuFor.anchor;
    ctx.rowMenuFor = null;
    rowMenuEl.hidden = true;
    anchor.setAttribute('aria-expanded', 'false');
    if (refocus && anchor.isConnected) anchor.focus({ preventScroll: true });
  }

  // As drawn: hanging from the lower part of its row, 8px in from the
  // screen's right edge, and kept on screen, flipped above the row when
  // the space under it (the thumb zone, near the end of the list) is too
  // short for it.
  function placeRowMenu() {
    if (!ctx.rowMenuFor) return;
    const r = ctx.rowMenuFor.anchor.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return closeRowMenu(false);
    const m = rowMenuEl;
    const w = m.offsetWidth;
    const h = m.offsetHeight;
    const left = Math.min(Math.max(8, r.right - 8 - w), window.innerWidth - 8 - w);
    let top = r.bottom - 12;
    if (top + h > window.innerHeight - 4) top = Math.max(4, r.top + 12 - h);
    m.style.left = Math.round(left) + 'px';
    m.style.top = Math.round(top) + 'px';
  }

  // The menu-button keys: arrows move and wrap, Home and End jump, Escape
  // shuts it back onto the button. Tab shuts it onto the button too rather
  // than out of a menu that has just been hidden, which would drop focus
  // on the page body.
  // #193: the folder menu takes the same keys, so this is written once
  // for any menu and the function that shuts it back onto its button.
  function menuKeys(e, menu, shut) {
    const items = Array.from(
      menu.querySelectorAll(
        '[role="menuitem"],[role="menuitemradio"],[role="menuitemcheckbox"]',
      ),
    );
    const i = items.indexOf(document.activeElement);
    let next = -1;
    if (e.key === 'ArrowDown') next = (i + 1) % items.length;
    else if (e.key === 'ArrowUp') next = (i - 1 + items.length) % items.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = items.length - 1;
    else if (e.key === 'Escape' || e.key === 'Tab') {
      e.preventDefault();
      e.stopPropagation();
      shut();
      return;
    }
    if (next < 0) return;
    e.preventDefault();
    items[next].focus({ preventScroll: true });
  }
  function onRowMenuKey(e) {
    menuKeys(e, rowMenuEl, () => closeRowMenu(true));
  }

  // #193. The folder filter, opened from the folder line: All folders,
  // then every folder the list spans (the current one and the recent
  // ones, a recent folder with no conversations included, so a folder
  // just started in can be picked before it holds any), each with how
  // many conversations it holds, the one shown ticked. Picking one
  // redraws from what is already read; nothing is fetched for it.
  function folderMenuShown() {
    return !!folderMenuEl && !folderMenuEl.hidden;
  }
  function folderMenu() {
    if (folderMenuEl) return folderMenuEl;
    folderMenuEl = document.createElement('div');
    folderMenuEl.id = 'list-folders';
    folderMenuEl.setAttribute('role', 'menu');
    folderMenuEl.setAttribute('aria-label', 'Show conversations from');
    folderMenuEl.hidden = true;
    folderMenuEl.addEventListener('keydown', (e) =>
      menuKeys(e, folderMenuEl, () => setFolderMenuOpen(false, true)),
    );
    // In the app, as the row menu is, for the same reasons.
    $('app-body').appendChild(folderMenuEl);
    return folderMenuEl;
  }
  function setFolderMenuOpen(open, refocus) {
    const door = $('list-folder');
    if (!open) {
      if (!folderMenuShown()) return;
      folderMenuEl.hidden = true;
      door.setAttribute('aria-expanded', 'false');
      if (refocus && door.isConnected) door.focus({ preventScroll: true });
      return;
    }
    closeRowMenu(false);
    const menu = folderMenu();
    menu.textContent = '';
    const one = shownFolder();
    const count = (cwd) =>
      convosShown().filter((s) => s && (cwd === '' || s.cwd === cwd)).length; // #255
    const items = [['', 'All folders']].concat(
      listFolders().map((cwd) => [cwd, isolatedFolder(cwd)]),
    );
    for (const [cwd, label] of items) {
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('role', 'menuitemradio');
      b.setAttribute('aria-checked', String((one || '') === cwd));
      b.tabIndex = -1;
      b.dataset.folder = cwd;
      if (cwd) b.title = cwd;
      const ck = document.createElement('span');
      ck.className = 'ck';
      ck.setAttribute('aria-hidden', 'true');
      ck.textContent = '✓';
      const lbl = document.createElement('span');
      lbl.className = cwd ? 'lbl path' : 'lbl';
      lbl.textContent = label;
      const n = document.createElement('span');
      n.className = 'n';
      const held = count(cwd);
      n.textContent = String(held);
      b.setAttribute(
        'aria-label',
        (cwd ? shortFolder(cwd) : 'All folders') +
          ', ' +
          held +
          (held === 1 ? ' conversation' : ' conversations'),
      );
      b.append(ck, lbl, n);
      b.onclick = () => {
        setFolderMenuOpen(false, true);
        setListFolder(cwd || null);
      };
      menu.appendChild(b);
    }
    const browse = document.createElement('button');
    browse.type = 'button';
    browse.setAttribute('role', 'menuitem');
    browse.tabIndex = -1;
    browse.id = 'list-folders-browse';
    browse.textContent = 'Browse folders…';
    browse.onclick = () => {
      setFolderMenuOpen(false, false);
      setDirPickerOpen(true);
    };
    menu.appendChild(browse);
    if (ctx.uiHideThreads !== null) menu.appendChild(hideThreadsItem()); // #255
    menu.hidden = false;
    door.setAttribute('aria-expanded', 'true');
    placeFolderMenu();
    (menu.querySelector('[aria-checked="true"]') || menu.firstChild).focus({
      preventScroll: true,
    });
  }
  // #190. A poll that lands while the menu is open moves its counts in
  // place, keeping the items and the focus where they are.
  function syncFolderMenuCounts() {
    if (!folderMenuShown()) return;
    syncHideThreadsItem(); // #255
    for (const b of folderMenuEl.querySelectorAll('[role="menuitemradio"]')) {
      const cwd = b.dataset.folder || '';
      const held = convosShown().filter(
        (s) => s && (cwd === '' || s.cwd === cwd),
      ).length;
      const n = b.querySelector('.n');
      if (n && n.textContent !== String(held)) n.textContent = String(held);
      b.setAttribute(
        'aria-label',
        (cwd ? shortFolder(cwd) : 'All folders') +
          ', ' +
          held +
          (held === 1 ? ' conversation' : ' conversations'),
      );
    }
  }
  // #255. The switch under the folders: "Hide subagent threads", ticked by
  // default, with how many rows it hides in the folder filter's view. It
  // is drawn only for a gateway whose ui-prefs carry the choice
  // (uiHideThreads is null otherwise).
  function hideThreadsItem() {
    const b = document.createElement('button');
    b.type = 'button';
    b.id = 'list-hide-threads';
    b.setAttribute('role', 'menuitemcheckbox');
    b.tabIndex = -1;
    const ck = document.createElement('span');
    ck.className = 'ck';
    ck.setAttribute('aria-hidden', 'true');
    ck.textContent = '✓';
    const lbl = document.createElement('span');
    lbl.className = 'lbl';
    lbl.textContent = 'Hide subagent threads';
    const n = document.createElement('span');
    n.className = 'n';
    b.append(ck, lbl, n);
    b.onclick = () => void setHideThreads(ctx.uiHideThreads !== true);
    paintHideThreadsItem(b);
    return b;
  }
  function paintHideThreadsItem(b) {
    const on = ctx.uiHideThreads === true;
    b.setAttribute('aria-checked', String(on));
    const held = on ? threadsInView() : 0;
    const n = b.querySelector('.n');
    const text = held > 0 ? held + ' hidden' : '';
    if (n.textContent !== text) n.textContent = text;
  }
  function syncHideThreadsItem() {
    const b = folderMenuEl && folderMenuEl.querySelector('#list-hide-threads');
    if (b) paintHideThreadsItem(b);
  }
  // Ticks at once and puts it back when the gateway refuses, saying why.
  async function setHideThreads(next) {
    const was = ctx.uiHideThreads;
    ctx.uiHideThreads = next;
    threadsFollow();
    const did = 'saving the hide subagent threads setting';
    const undo = () => {
      if (ctx.uiHideThreads !== next) return; // a later choice stands
      ctx.uiHideThreads = was;
      threadsFollow();
    };
    try {
      const res = await fetch('/rc/ui-prefs', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + token(),
        },
        body: JSON.stringify({ hideThreads: next }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        undo();
        setStatus(describeFailure(res, body, did));
      }
    } catch (e) {
      undo();
      setStatus(describeFailure(null, null, { did, err: e }));
    }
  }
  // Hung under the folder line and as wide as it less 8px a side, which
  // in the pane layout is the pane's width, so it never spills over the
  // chat beside it.
  function placeFolderMenu() {
    if (!folderMenuShown()) return;
    const r = $('list-folder').getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return setFolderMenuOpen(false);
    folderMenuEl.style.left = Math.round(r.left + 8) + 'px';
    folderMenuEl.style.top = Math.round(r.bottom + 4) + 'px';
    folderMenuEl.style.width = Math.round(r.width - 16) + 'px';
  }
  function setListFolder(cwd) {
    const next = typeof cwd === 'string' && cwd ? cwd : null;
    if (next === listFolder) return;
    listFolder = next;
    uiWrite(LIST_FOLDER_NAME, next || undefined);
    pastPage = 1;
    $('list-body').scrollTop = 0;
    restoreListSearch();
    renderList();
    archivedCountFollows();
  }

  // A press anywhere else shuts it, the way a native menu does. The
  // button is left to its own handler, which toggles. #193: the folder
  // menu the same way.
  document.addEventListener(
    'pointerdown',
    (e) => {
      if (
        folderMenuShown() &&
        !folderMenuEl.contains(e.target) &&
        !$('list-folder').contains(e.target)
      ) {
        setFolderMenuOpen(false);
      }
      if (!ctx.rowMenuFor) return;
      if (rowMenuEl.contains(e.target) || ctx.rowMenuFor.anchor.contains(e.target)) return;
      closeRowMenu(false);
    },
    true,
  );
  window.addEventListener('resize', placeRowMenu);
  window.addEventListener('resize', placeFolderMenu);
  // The rows scroll under an open menu, so it follows its row.
  $('list-body').addEventListener('scroll', placeRowMenu);
  function openRenameDialog(s) {
    if (!token()) return setStatus('pair first');
    if (!s || !s.sessionId) return setStatus('open a conversation first');
    const dlg = $('rename-dialog');
    const inp = $('rename-dialog-input');
    const note = $('rename-dialog-note');
    const saveBtn = $('rename-dialog-save');
    if (!dlg || !inp) return;
    const curTitle = strOr(s.title, '');
    ctx.renameDialogSubject = {
      sessionId: s.sessionId,
      title: curTitle,
      cwd: strOr(s.cwd, '') || (s.sessionId === ctx.watchedSessionId ? ctx.watchedSessionCwd || '' : ''),
    };
    $('rename-dialog-heading').textContent =
      'Rename "' + convoTitle(s) + '"';
    inp.value = curTitle;
    note.textContent = '';
    note.hidden = true;
    saveBtn.disabled = false;
    if (!dlg.open) dlg.showModal();
    requestAnimationFrame(() => {
      inp.focus();
      inp.select();
    });
  }
  if ($('rename-dialog')) {
    $('rename-dialog-cancel').addEventListener('click', () => {
      ctx.renameDialogSubject = null;
      $('rename-dialog').close();
    });
    $('rename-dialog').addEventListener('click', (e) => {
      if (e.target === $('rename-dialog')) {
        ctx.renameDialogSubject = null;
        $('rename-dialog').close();
      }
    });
    $('rename-dialog-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const subj = ctx.renameDialogSubject;
      if (!subj) {
        $('rename-dialog').close();
        return;
      }
      const next = ($('rename-dialog-input').value || '').trim();
      const note = $('rename-dialog-note');
      if (!next) {
        note.textContent = 'Enter a conversation name.';
        note.hidden = false;
        return;
      }
      if (next === subj.title) {
        ctx.renameDialogSubject = null;
        $('rename-dialog').close();
        return;
      }
      const saveBtn = $('rename-dialog-save');
      saveBtn.disabled = true;
      note.hidden = true;
      setStatus('renaming…');
      const verdict = await renameSession(subj.sessionId, next, subj.cwd);
      saveBtn.disabled = false;
      if (verdict.startsWith('title set:')) {
        setStatus(verdict);
        ctx.renameDialogSubject = null;
        $('rename-dialog').close();
        void refreshPastConversations(ctx.curDirPath);
      } else {
        note.textContent = verdict;
        note.hidden = false;
        setStatus(verdict);
      }
    });
  }

  async function renameFromList(s) {
    if (!token()) return setStatus('pair first');
    if (isNativeShell()) {
      openRenameDialog(s);
      return;
    }
    const now = strOr(s.title, '');
    const next = window.prompt('Rename "' + convoTitle(s) + '" to:', now);
    if (next === null) return;
    const title = next.trim();
    if (title === '' || title === now) return;
    setStatus('renaming…');
    setStatus(await renameSession(s.sessionId, title, rowFolder(s)));
    void refreshPastConversations(ctx.curDirPath);
  }

  // #193. `sessions` are the current folder's rows, `cwd` that folder.
  // They are kept with every other folder's last read (folderRows) and
  // the list is drawn from all of them merged, so a caller handing in
  // one folder's rows still gets exactly those when no recent folder
  // holds any.
  // #255: `sessions` are the listing as read and `live` the live-state map
  // read beside it (absent: none), kept apart in folderRows, with the
  // number `liveSeq` of the read that brought it.
  function renderPastConversations(sessions, cwd, truncated, live, liveSeq) {
    if (typeof cwd === 'string' && cwd) {
      folderRows.set(cwd, {
        raw: Array.isArray(sessions) ? sessions : [],
        live: live || null,
        liveSeq: liveSeq || 0,
        truncated: Boolean(truncated),
      });
    }
    if (cwd !== ctx.pastConvosCwd) {
      pastPage = 1; // workspace switch → page 1
      ctx.pastConvosCwd = cwd;
      // issue #44: the filter is per-workspace view state. #182: so the
      // folder being opened gets back the filter last typed in it, if any.
      // #193: per view, which a new current folder leaves as it was
      // unless it took the filter's folder out of the set.
      restoreListSearch();
      $('list-body').scrollTop = 0;
    }
    ctx.pastConvosCwd = cwd;
    const folders = listFolders();
    for (const f of Array.from(folderRows.keys())) {
      if (!folders.includes(f)) folderRows.delete(f);
    }
    // A filter whose folder has left the set (it dropped off the recent
    // list, or was the current folder and the browser moved on) goes
    // back to All folders for good rather than coming back unasked. Only
    // once a current folder is known: before the first browse lands the
    // set is the recent folders alone and says nothing about the filter.
    if (listFolder && ctx.pastConvosCwd !== null && !folders.includes(listFolder)) {
      listFolder = null;
      uiWrite(LIST_FOLDER_NAME, undefined);
      restoreListSearch();
    }
    ctx.pastConvos = withCatalog(mergeFolderRows(folders), folders); // #132
    // #119: fed from this same poll rather than its own, so the list
    // cannot drift from what the folder holds.
    renderList();
    syncFolderMenuCounts(); // #190
    // Archived (n) belongs to the folders: read again for these if the
    // list is up to show it, else marked unknown until it opens.
    archivedCountFollows();
    catalogFollows(); // #132
  }

  // #193: every folder's rows as one list, each row carrying the folder
  // it was read from (the resume, archive and delete go there), a
  // conversation listed by two folders shown once, under the first.
  function mergeFolderRows(folders) {
    // Combine every folder's live-state map up front so a session listed
    // first in curDirPath's `includeAntigravity=all` raw scan still keeps
    // its live status even when its live-state entry came from another
    // folder (or from curDirPath's own `includeAntigravity=all` live-state).
    // When the same session appears in multiple folders' maps (e.g.
    // Antigravity multi-workspace URIs + curDirPath's includeAll), pick
    // the highest `liveSeq` so a slower folder never overwrites fresher state.
    const allLive = new Map();
    const allLiveSeq = new Map();
    for (const cwd of folders) {
      const got = folderRows.get(cwd);
      if (!got || !got.live) continue;
      const seq = typeof got.liveSeq === 'number' ? got.liveSeq : 0;
      for (const [id, st] of got.live) {
        if (!allLive.has(id) || seq > (allLiveSeq.get(id) ?? -1)) {
          allLive.set(id, st);
          allLiveSeq.set(id, seq);
        }
      }
    }
    const seen = new Set();
    const out = [];
    for (const cwd of folders) {
      const got = folderRows.get(cwd);
      if (!got) continue;
      for (const s of mergeLiveSessions(got.raw, got.live, allLive)) {
        if (!s || !s.sessionId || seen.has(s.sessionId)) continue;
        seen.add(s.sessionId);
        const rowCwd =
          typeof s.cwd === 'string' && s.cwd ? s.cwd : cwd;
        out.push({ ...s, cwd: rowCwd });
      }
    }
    return newestFirst(out);
  }
  // Newest first by updatedAt across folders. A live-only row, or one
  // with no time to read, goes first, the place mergeLiveSessions gives
  // it inside one folder (its comment says why). The sort is stable, so
  // one folder's rows keep the order the route sent them in.
  function newestFirst(rows) {
    const when = (s) => {
      if (s.liveOnly) return Infinity;
      const t = Date.parse(s.updatedAt);
      return Number.isNaN(t) ? Infinity : t;
    };
    return rows.sort((a, b) => {
      const wa = when(a);
      const wb = when(b);
      return wa === wb ? 0 : wb > wa ? 1 : -1;
    });
  }

  // #132. The session catalog (POST /rc/sessions/catalog), read beside
  // the per-folder /rc/sessions reads rather than instead of them. Those
  // stay the list's rows: they carry the preview line and every row a
  // folder holds (up to its cap), which is what the search runs over, and
  // they are all an older gateway has. The catalog adds what they cannot
  // say: each row's group (the daemon's organization store), a folder the
  // daemon refused to list, and Load more, which pages one merged order
  // across every folder and places what it finds by time. It is read
  // when the list opens and when its folders change, not on the 30 s
  // poll, as Archived (n) is: groups change only when someone files a
  // conversation. Only when the gateway says the route exists
  // (`sessionCatalog`), so a new page on an old gateway lists as before.
  let catalogPageSize = 100; // a `let` so a scenario can make pages small
  const CATALOG_FRESH_MS = 30000;
  // Load more reads on until it finds a row the list does not hold yet,
  // up to this many pages a press, since the first pages of the merged
  // order are mostly the rows /rc/sessions already drew.
  const CATALOG_MORE_PAGES = 5;
  function sessionCatalogOn() {
    return !!(
      ctx.caps &&
      ctx.caps.remoteControl &&
      ctx.caps.remoteControl.sessionCatalog === true
    );
  }
  function catalogKey() {
    return listFolders().join('\n');
  }
  function catalogFresh(key) {
    catalogState.key = key;
    catalogState.readAt = 0;
    catalogState.deeper = false;
    catalogState.cursor = null;
    catalogState.rows.clear();
    catalogState.groups.clear();
    catalogState.errors.clear();
  }
  // One page into the state: rows by id (a later read of a row wins),
  // groups by id, and each folder's error as of the page that named it.
  function takeCatalogPage(body) {
    for (const s of body.sessions) {
      if (s && typeof s.sessionId === 'string') catalogState.rows.set(s.sessionId, s);
    }
    const groups = body.groups && Array.isArray(body.groups.groups) ? body.groups.groups : [];
    for (const g of groups) {
      if (g && typeof g.id === 'string') catalogState.groups.set(g.id, g);
    }
    for (const w of Array.isArray(body.workspaces) ? body.workspaces : []) {
      if (!w || typeof w.workspace !== 'string') continue;
      if (w.error && typeof w.error === 'object') catalogState.errors.set(w.workspace, w.error);
      else catalogState.errors.delete(w.workspace);
    }
  }
  function catalogFollows() {
    const key = catalogKey();
    if (catalogState.key === key || catalogState.reading === key) return;
    if (listShown()) void refreshCatalog(false);
  }
  // The first page for the list's folders. On open it is read again only
  // once older than CATALOG_FRESH_MS. A failed read changes nothing: the
  // list is drawn from /rc/sessions either way.
  async function refreshCatalog(onOpen) {
    if (!token() || !sessionCatalogOn()) return;
    const folders = listFolders();
    if (folders.length === 0) return;
    const key = folders.join('\n');
    if (catalogState.reading === key) return;
    if (
      onOpen &&
      catalogState.key === key &&
      Date.now() - catalogState.readAt < CATALOG_FRESH_MS
    ) {
      return;
    }
    catalogState.reading = key;
    const r = await rcCall('/rc/sessions/catalog', {
      method: 'POST',
      body: JSON.stringify({
        workspaces: folders,
        options: { view: 'organized', size: catalogPageSize },
        includeGroups: true,
      }),
    });
    if (catalogState.reading === key) catalogState.reading = null;
    if (catalogKey() !== key) return; // the folders moved on meanwhile
    if (!r.ok || !r.body || !Array.isArray(r.body.sessions)) return;
    if (catalogState.key !== key) catalogFresh(key);
    takeCatalogPage(r.body);
    catalogState.readAt = Date.now();
    // A first page read again after Load more keeps the deeper cursor,
    // so the next press goes on from where the last one stopped.
    if (!catalogState.deeper) {
      catalogState.cursor = typeof r.body.nextCursor === 'string' ? r.body.nextCursor : null;
    }
    redrawWithCatalog();
  }
  // Redrawn only when the catalog changed something drawn: the rows are
  // rebuilt on a redraw, so a read that found nothing new would otherwise
  // take keyboard focus off the row the reader is on.
  function catalogRowsSig(rows) {
    return rows
      .map((s) => (s ? s.sessionId + ':' + (s.groupId || '') + ':' + (s.groupColor || '') : ''))
      .join('|');
  }
  function catalogFootSig() {
    return (
      [...catalogState.errors].map(([f, e]) => f + '=' + strOr(e.message, '')).join('|') +
      '#' +
      (catalogState.cursor ? 'more' : '') +
      (catalogState.loading ? 'loading' : '')
    );
  }
  let catalogFootDrawn = ''; // set by renderList
  function redrawWithCatalog() {
    const folders = listFolders();
    const next = withCatalog(mergeFolderRows(folders), folders);
    if (
      catalogRowsSig(next) === catalogRowsSig(ctx.pastConvos) &&
      catalogFootSig() === catalogFootDrawn
    ) {
      return;
    }
    ctx.pastConvos = next;
    renderList();
    syncFolderMenuCounts();
  }
  // Whether a catalog row the folder's own read did not list may be
  // drawn. A complete /rc/sessions read lists every transcript in its
  // folder, so a row missing from it is gone (archived or deleted since
  // the catalog was read) or has no transcript yet (the live-state read
  // draws those): drawing it would bring back a row the reader just
  // removed. Only past the end of a capped read, or for a folder whose
  // read is missing, does the catalog know rows the list does not.
  function catalogMayAdd(c) {
    const got = folderRows.get(c.workspace);
    if (!got) return true;
    if (!got.truncated) return false;
    const t = Date.parse(c.updatedAt);
    if (Number.isNaN(t)) return false;
    let oldest = Infinity;
    for (const s of got.raw) {
      if (!s || s.liveOnly) continue;
      const u = Date.parse(s.updatedAt);
      if (!Number.isNaN(u) && u < oldest) oldest = u;
    }
    return t < oldest;
  }
  // The list's rows with the catalog's marks on them, and the catalog's
  // rows past the end of a capped folder read (Load more's), by time.
  function withCatalog(rows, folders) {
    if (!sessionCatalogOn()) return rows;
    if (catalogState.key !== folders.join('\n') || catalogState.rows.size === 0) {
      return rows;
    }
    const have = new Set();
    const out = rows.map((s) => {
      if (!s || !s.sessionId) return s;
      have.add(s.sessionId);
      const c = catalogState.rows.get(s.sessionId);
      return c ? { ...s, ...catalogMarks(c) } : s;
    });
    let added = false;
    for (const [id, c] of catalogState.rows) {
      if (have.has(id) || !folders.includes(c.workspace)) continue;
      if (!catalogMayAdd(c)) continue;
      out.push(catalogListRow(c));
      added = true;
    }
    return added ? newestFirst(out) : out;
  }
  function catalogMarks(c) {
    const m = {};
    if (typeof c.groupId === 'string' && c.groupId) m.groupId = c.groupId;
    if (typeof c.color === 'string' && c.color) m.groupColor = c.color;
    return m;
  }
  // A catalog row in the list's own words. The daemon's `displayName` is
  // the title only when `titleSource` says one was set; otherwise it is
  // the first prompt, which is the preview line.
  function catalogListRow(c) {
    const titled = c.titleSource === 'manual' || c.titleSource === 'auto';
    const name = strOr(c.displayName, '');
    const preview = strOr(c.preview, '') || (titled ? '' : name);
    return {
      sessionId: c.sessionId,
      ...(titled && name ? { title: name } : {}),
      ...(typeof c.updatedAt === 'string' ? { updatedAt: c.updatedAt } : {}),
      ...(preview ? { preview } : {}),
      cwd: c.workspace,
      ...catalogMarks(c),
      ...catalogSpawnedBy(c), // #255
    };
  }
  // #255. The conversation that started this one with create_sub_session:
  // a disk row names it `spawnedBy`; a daemon row's `parentSessionId` is
  // the same thing (the daemon's summary has no fork notion).
  function catalogSpawnedBy(c) {
    const by =
      typeof c.spawnedBy === 'string' && c.spawnedBy
        ? c.spawnedBy
        : c.source === 'daemon' &&
            typeof c.parentSessionId === 'string' &&
            c.parentSessionId
          ? c.parentSessionId
          : '';
    return by ? { spawnedBy: by } : {};
  }
  function groupSwatch(color) {
    if (typeof color !== 'string') return null;
    if (GROUP_SWATCHES[color]) return GROUP_SWATCHES[color];
    return /^#[0-9a-fA-F]{6}$/.test(color) ? color : null;
  }
  // A colour tag wins over a named group, as the daemon buckets them.
  function rowGroupChip(s) {
    let name = '';
    let swatch = null;
    let id = '';
    if (s.groupColor && groupSwatch(s.groupColor)) {
      swatch = groupSwatch(s.groupColor);
      id = 'color:' + s.groupColor;
    } else if (s.groupId && catalogState.groups.has(s.groupId)) {
      const g = catalogState.groups.get(s.groupId);
      name = strOr(g.name, '');
      swatch = groupSwatch(g.color);
      id = g.id;
    } else {
      return null;
    }
    const chip = document.createElement('span');
    chip.className = 'grp';
    chip.dataset.group = id;
    const dot = document.createElement('span');
    dot.className = 'gd';
    dot.setAttribute('aria-hidden', 'true');
    if (swatch) dot.style.background = swatch;
    chip.appendChild(dot);
    if (name) {
      const t = document.createElement('span');
      t.className = 'gn';
      t.textContent = name;
      chip.appendChild(t);
      chip.title = 'group ' + name;
    } else {
      chip.setAttribute('role', 'img');
      chip.setAttribute('aria-label', s.groupColor + ' tag');
      chip.title = s.groupColor + ' tag';
    }
    return chip;
  }
  // A folder the catalog could not read, said in the list it belongs to
  // rather than dropped: its /rc/sessions rows still show, and this says
  // why its groups and older rows do not.
  function renderCatalogNotices(box) {
    if (!sessionCatalogOn() || catalogState.key !== catalogKey()) return;
    for (const f of viewFolders()) {
      const e = catalogState.errors.get(f);
      if (!e) continue;
      const d = document.createElement('div');
      d.className = 'note cat-err';
      d.dataset.workspace = f;
      d.setAttribute('role', 'status');
      d.textContent =
        shortFolder(f) +
        ': ' +
        strOr(e.message, strOr(e.code, 'could not be read')) +
        ' Its groups and older conversations are not shown.';
      box.appendChild(d);
    }
  }
  // On the last page of the list, while the catalog has more.
  function renderLoadMore(pager, lastPage) {
    if (!lastPage || !sessionCatalogOn()) return;
    if (catalogState.key !== catalogKey() || !catalogState.cursor) return;
    const b = document.createElement('button');
    b.type = 'button';
    b.id = 'past-more';
    b.textContent = catalogState.loading ? 'Loading…' : 'Load more';
    b.disabled = catalogState.loading;
    b.onclick = () => void loadMoreConversations();
    pager.appendChild(b);
  }
  async function loadMoreConversations() {
    const key = catalogState.key;
    let cursor = catalogState.cursor;
    if (!cursor || catalogState.loading) return;
    catalogState.loading = true;
    renderList();
    const before = new Set(ctx.pastConvos.map((s) => s && s.sessionId));
    const gained = new Set();
    let failed = null;
    try {
      for (let i = 0; i < CATALOG_MORE_PAGES && cursor && gained.size === 0; i++) {
        const r = await rcCall('/rc/sessions/catalog', {
          method: 'POST',
          body: JSON.stringify({ cursor: cursor, includeGroups: true }),
        });
        if (catalogState.key !== key) return; // the folders moved on
        if (!r.ok || !r.body || !Array.isArray(r.body.sessions)) {
          failed = r.code;
          break;
        }
        takeCatalogPage(r.body);
        // Counted as drawn, not as read: a page of rows the list
        // already holds only adds their groups.
        const folders = listFolders();
        for (const s of withCatalog(mergeFolderRows(folders), folders)) {
          if (s && !before.has(s.sessionId)) gained.add(s.sessionId);
        }
        cursor = typeof r.body.nextCursor === 'string' ? r.body.nextCursor : null;
        catalogState.cursor = cursor;
        catalogState.deeper = true;
      }
    } finally {
      catalogState.loading = false;
    }
    redrawWithCatalog();
    setStatus(
      failed
        ? 'could not load more conversations: ' + failed
        : gained.size
          ? 'loaded ' + gained.size + ' more conversation' + (gained.size === 1 ? '' : 's')
          : cursor
            ? 'nothing new yet; Load more reads further back'
            : 'no older conversations',
    );
  }

  // #173: files the folder of the conversation on screen with the recent
  // ones, and reads the list again when that adds a folder to it.
  function noteWatchedFolder(cwd) {
    const folder = normalizeWorkspacePath(cwd);
    if (!folder) return;
    if (listFolders().includes(folder)) return;
    // Added at the foot, not pushed to the front: opening a conversation
    // is not choosing a folder to start in, so it must not reorder the
    // folders the reader chose. When the set is full the last one makes
    // room.
    const list = loadRecentWorkspaces();
    if (list.includes(folder)) return;
    list.splice(Math.min(list.length, MAX_RECENT - 1), MAX_RECENT, folder);
    try {
      localStorage.setItem(WORKSPACES_KEY, JSON.stringify(list.slice(0, MAX_RECENT)));
    } catch {
      /* storage full/unavailable: best effort */
    }
    renderRecentWorkspaces();
    if (ctx.curDirPath) void refreshPastConversations(ctx.curDirPath);
  }

  // GET /rc/sessions?cwd=<cwd> (Bearer/OWNER). Renders only if `cwd` is
  // STILL the folder browser's current path by the time the response
  // lands - guards a slow response from an earlier browse arriving AFTER
  // a newer one (fetch for A in flight, browse to B completes first, A's
  // response must not clobber B's list).
  // #89: the rail's list is a scan of the on-disk chats dir, so a
  // conversation that has not written a transcript yet has no row for a
  // marker to land on, and the newest conversation, the one just started
  // on the other device, is precisely the one that cannot be found. The
  // daemon's live-state snapshot is the only source that knows such a
  // session exists, so the rail reads it beside the list.
  //
  // Returns null when the daemon said nothing usable. That is NOT the same
  // as an empty snapshot: the route can be unsupported on an older build,
  // refused by the per-workspace trust check, or met by a daemon that is
  // restarting, and none of those is a statement about any conversation.
  // A caller must therefore render the list exactly as it would without
  // this feature, rather than letting an unreadable snapshot read as
  // "nothing here is open".
  //
  // #190: `spawn` false reads with spawn=0, which answers only from a
  // daemon the gateway already runs for that folder and otherwise says
  // nothing is open there, so asking it about a folder costs no daemon.
  async function readLiveStates(cwd, spawn, includeAllAntigravity) {
    liveReadsInFlight.set(cwd, (liveReadsInFlight.get(cwd) || 0) + 1);
    try {
      const res = await fetch(
        '/rc/sessions/live-state?workspace=' +
          encodeURIComponent(cwd) +
          (spawn ? '' : '&spawn=0') +
          (includeAllAntigravity ? '&includeAntigravity=all' : ''),
        { headers: { Authorization: 'Bearer ' + token() } },
      );
      if (!res.ok) {
        const failBody = await res.json().catch(() => null);
        if (liveStateRefuses(res.status, failBody)) liveStateRefused.add(cwd); // R8
        return null;
      }
      if (!ctx.gatewayOk) setStatusDot(true);
      const j = await res.json();
      if (!j || !Array.isArray(j.sessions)) return null;
      const m = new Map();
      for (const s of j.sessions) {
        if (s && typeof s.sessionId === 'string') m.set(s.sessionId, s);
      }
      return m;
    } catch {
      return null;
    } finally {
      const left = (liveReadsInFlight.get(cwd) || 1) - 1;
      if (left > 0) liveReadsInFlight.set(cwd, left);
      else liveReadsInFlight.delete(cwd);
    }
  }
  // #255: each folder's live-state reads not answered yet, the 30 s
  // refresh's and the 1 s tick's alike. The tick skips a folder that has
  // one out, so a slow daemon never gathers a read a second.
  const liveReadsInFlight = new Map();
  // #255 R8: the folders whose last live-state read was refused in a way
  // asking again will not change (liveStateRefuses). The 1 s tick skips
  // them until the next 30 s read, which asks again and keeps or clears
  // the mark by its own answer.
  const liveStateRefused = new Set();
  // A refusal: the token may not read it (403), the daemon has no
  // live-state route (a 502 live_state_unsupported), or the gateway has
  // no pool to read without spawning (live_state_unpooled). Any other
  // failure (a slow or failing daemon) is asked again on the next tick.
  function liveStateRefuses(status, body) {
    const code = body && typeof body.code === 'string' ? body.code : '';
    return (
      status === 403 ||
      (status === 502 && code === 'live_state_unsupported') ||
      code === 'live_state_unpooled'
    );
  }

  // Merged before the filter and the pager, so a conversation that exists
  // only in memory is searchable and paginable like any other row. Live-
  // only rows go first: they have no transcript mtime to sort by, and
  // `updatedAt` is documented as recency for ordering only and is absent
  // before a prompt first reaches running, so there is no honest position
  // for them inside the dated list. They are also, by nature, the
  // conversations someone is in right now, which is where the top of a
  // recency list already puts the newest work.
  function mergeLiveSessions(sessions, live, allLive) {
    const list = Array.isArray(sessions) ? sessions : [];
    const lookup = allLive && allLive.size > 0 ? allLive : live;
    if (!lookup && !live) return list;
    const seen = new Set();
    const marked = list.map((s) => {
      if (s && lookup && lookup.has(s.sessionId)) {
        seen.add(s.sessionId);
        const st = lookup.get(s.sessionId);
        const liveTitle =
          st && typeof st.displayName === 'string' && st.displayName.trim()
            ? st.displayName.trim()
            : '';
        // #255: and the snapshot entry itself, which the dot is read from.
        // #307: prefer the daemon's live displayName over a possibly stale
        // on-disk title from /rc/sessions (Qwen persists custom_title async).
        return {
          ...s,
          ...(liveTitle ? { title: liveTitle } : {}),
          live: true,
          liveState: st,
        };
      }
      return s;
    });
    const only = [];
    if (live) {
      for (const [id, st] of live) {
        if (seen.has(id)) continue;
        only.push({
          sessionId: id,
          live: true,
          liveOnly: true,
          ...(typeof st.cwd === 'string' && st.cwd ? { cwd: st.cwd } : {}),
          ...(typeof st.displayName === 'string' && st.displayName
            ? { title: st.displayName }
            : {}),
          ...(typeof st.engine === 'string' && st.engine
            ? { engine: st.engine }
            : {}),
          updatedAt:
            typeof st.updatedAt === 'string' ? st.updatedAt : undefined,
          liveState: st, // #255
        });
      }
    }
    return only.concat(marked);
  }

  // #190: whether the gateway honours spawn=0. This page is served from
  // disk, so it can be newer than the gateway process answering it, and
  // an older route ignores the switch and starts a daemon per folder
  // asked about. Without the word, other folders go unread, as before.
  function liveStateNoSpawn() {
    return !!(
      ctx.caps &&
      ctx.caps.remoteControl &&
      ctx.caps.remoteControl.liveStateNoSpawn === true
    );
  }

  // #255. What a live row's dot says, from its live-state entry
  // (s.liveState), highest first: waiting on the reader (a permission or
  // a question), working (a turn open), background work (no turn open,
  // something still running), else open. The status line's own states
  // and colours (#h1-status), so the list and the open conversation
  // agree, with words as the dot's name and title, never colour alone.
  const LIVE_DOT_WORDS = {
    wait: 'waiting on you',
    paused: 'paused',
    run: 'working',
    bg: 'background work',
    idle: 'open',
  };
  function liveDotState(st) {
    if (!st) return 'idle';
    if (st.isWaitingForPermission === true) return 'wait';
    if (st.isWaitingForUserQuestion === true) return 'wait';
    if (st.hasActivePrompt === true) return 'run';
    // activeWorkState counts holds too (background tasks, child holds,
    // notifications), not only an open turn, so it must not outrank the
    // dedicated background flag: a session whose only work is background
    // tasks reads purple, not blue.
    if (st.hasRunningBackgroundTasks === true) return 'bg';
    if (st.activeWorkState === 'active') return 'run';
    return 'idle';
  }
  function paintLiveDot(dot, s) {
    const sid = s && s.sessionId ? s.sessionId : null;
    const pollState =
      s && s.liveState ? liveDotState(s.liveState) : null;
    let state = pollState || 'idle';
    if (sid && sid === ctx.watchedSessionId) {
      const barState = $('h1-status') && $('h1-status').dataset.state;
      if (barState === 'paused') {
        state = 'paused';
      } else if (
        pollState === 'wait' ||
        pollState === 'run' ||
        pollState === 'bg'
      ) {
        dropSessionErrorQuiet(sid);
        state = pollState;
      } else if (sessionErrors.has(sid) || barState === 'off') {
        state = 'off';
      } else if (pollState === 'idle') {
        state = 'idle';
      } else if (
        barState === 'wait' ||
        barState === 'run' ||
        barState === 'bg'
      ) {
        dropSessionErrorQuiet(sid);
        state = barState;
      } else if (ctx.turnOpen || ctx.daemonTurnActive) {
        state = 'run';
      } else {
        state = 'idle';
      }
    } else {
      const slot =
        sid && typeof warmSessions === 'object' && warmSessions
          ? warmSessions.get(sid)
          : null;
      if (slot && s && s.liveState) {
        if (
          s.liveState.hasActivePrompt === false &&
          (s.liveState.activeWorkState !== 'active' ||
            s.liveState.hasRunningBackgroundTasks === true)
        ) {
          slot.turnOpen = false;
          slot.daemonTurnActive = false;
        }
        if (
          s.liveState.isWaitingForPermission === false &&
          s.liveState.isWaitingForUserQuestion === false
        ) {
          slot.hasPendingPermission = false;
        }
        if (typeof s.liveState.hasRunningBackgroundTasks === 'boolean') {
          slot.bgHasBgTasks = s.liveState.hasRunningBackgroundTasks;
        } else if (s.liveState.activeWorkState === 'idle') {
          slot.bgHasBgTasks = false;
        }
        if (
          typeof s.liveState.displayName === 'string' &&
          s.liveState.displayName.trim()
        ) {
          slot.title = s.liveState.displayName.trim();
        }
      }
      if (slot && slot.everConnected) {
        const ls = s && s.liveState ? s.liveState : null;
        const isWaiting =
          slot.hasPendingPermission ||
          (ls &&
            (ls.isWaitingForPermission === true ||
              ls.isWaitingForUserQuestion === true));
        const isWorking =
          slot.turnOpen ||
          slot.daemonTurnActive ||
          (ls &&
            (ls.hasActivePrompt === true ||
              (ls.activeWorkState === 'active' &&
                ls.hasRunningBackgroundTasks !== true)));
        const isBg =
          slot.bgHasBgTasks ||
          (ls && ls.hasRunningBackgroundTasks === true);
        if (
          isWaiting ||
          isWorking ||
          isBg ||
          (sid && daemonSessionDead.has(sid))
        ) {
          dropSessionErrorQuiet(sid);
        }
        state = isWaiting
          ? 'wait'
          : isWorking
            ? 'run'
            : isBg
              ? 'bg'
              : sid && sessionErrors.has(sid)
                ? 'off'
                : 'idle';
      } else {
        const lsState = pollState || 'idle';
        if (
          sid &&
          (lsState === 'wait' ||
            lsState === 'run' ||
            lsState === 'bg' ||
            daemonSessionDead.has(sid))
        ) {
          dropSessionErrorQuiet(sid);
        }
        state =
          sid && lsState === 'idle' && sessionErrors.has(sid)
            ? 'off'
            : lsState;
      }
    }
    if (dot.dataset.state === state) return;
    dot.dataset.state = state;
    const label = state === 'off' ? 'error' : LIVE_DOT_WORDS[state] || 'open';
    dot.setAttribute('aria-label', label);
    dot.title = label;
  }
  function liveDot(s) {
    const dot = document.createElement('span');
    dot.className = 'dot';
    dot.setAttribute('role', 'img');
    paintLiveDot(dot, s);
    return dot;
  }
  // Brings the marks on the rows drawn to what pastConvos says now, row
  // by row (data-session), without rebuilding one: the reader's place,
  // focus and an open row menu stay as they are. A row that has gained
  // or lost its live dot gets it or loses it here too.
  function paintRowMarks() {
    const by = new Map();
    for (const s of ctx.pastConvos) {
      if (s && s.sessionId) by.set(String(s.sessionId), s);
    }
    for (const row of $('past-list').querySelectorAll('.s[data-session]')) {
      const s = by.get(row.dataset.session);
      const head = row.querySelector('.t');
      if (!s || !head) continue;
      const dot = head.querySelector('.dot');
      if (s.live && dot) paintLiveDot(dot, s);
      else if (s.live) head.querySelector('.tt').after(liveDot(s));
      else if (dot) dot.remove();
      paintAgentChip(head, s);
    }
  }
  // #255. The "N agents" chip after the dot: the subagents the roster
  // says are running plus the working threads of this conversation
  // (rowAgentCount). Painted on the node it is on, so the same call
  // serves a row being built and a row being kept.
  function paintAgentChip(head, s) {
    const n = rowAgentCount(s);
    const paused =
      n <= 0 &&
      agentsOn() &&
      s &&
      s.sessionId === ctx.watchedSessionId &&
      typeof agentsPausedCount === 'function'
        ? agentsPausedCount()
        : 0;
    let chip = head.querySelector('.agchip');
    if (n <= 0 && paused <= 0) {
      if (chip) chip.remove();
      return;
    }
    if (!chip) {
      chip = document.createElement('span');
      chip.className = 'agchip';
    }
    if (n > 0) delete chip.dataset.state;
    else chip.dataset.state = 'paused';
    const anchor = head.querySelector('.dot') || head.querySelector('.tt');
    if (chip.previousElementSibling !== anchor) anchor.after(chip);
    const text = n > 0 ? agentsChipText(n) : agentsPausedChipText(paused);
    if (chip.textContent !== text) chip.textContent = text;
    const title =
      n > 0
        ? rowAgentWords(s)
        : paused === 1
          ? '1 paused subagent'
          : paused + ' paused subagents';
    if (chip.title !== title) chip.title = title;
  }
  // The threads of `s` that are working now: rows anywhere in the list
  // whose live-state names `s` as their parent and whose dot is not idle.
  // R7: a live row whose live-state names no parent (an older daemon) is
  // one by its transcript's spawnedBy. R6: a fork is never one.
  function rowThreadCount(s) {
    let n = 0;
    for (const x of ctx.pastConvos) {
      const st = x && x.liveState;
      if (!st || x.parentSessionId) continue;
      if ((st.parentSessionId || x.spawnedBy) !== s.sessionId) continue;
      if (liveDotState(st) !== 'idle') n += 1;
    }
    return n;
  }
  // The subagents running in `s`: the open conversation's own roster
  // when it is the one watched, else the last roster read for the row
  // (rosterCounts), which only a working row has and only while it works.
  function rowRosterCount(s) {
    if (!agentsOn()) return 0;
    if (s.sessionId === ctx.watchedSessionId) return agentsRunningCount();
    if (liveDotState(s.liveState) === 'idle') return 0;
    return rosterCounts.get(String(s.sessionId)) || 0;
  }
  function rowAgentCount(s) {
    return rowRosterCount(s) + rowThreadCount(s);
  }
  function rowAgentWords(s) {
    const subs = rowRosterCount(s);
    const threads = rowThreadCount(s);
    const out = [];
    if (subs > 0) out.push(subs + (subs === 1 ? ' subagent' : ' subagents'));
    if (threads > 0) out.push(threads + (threads === 1 ? ' thread' : ' threads'));
    return out.join(', ');
  }

  // One folder's rows, or null when its listing could not be read, with
  // the daemon's live snapshot read beside it (#89). The current folder
  // reads it the way it always has, through the daemon pool, which starts
  // a daemon for a folder that has none (the folder being worked in will
  // want one). #190: every other folder reads it with spawn=0, which
  // answers from a daemon already running and starts none, so a row in
  // another folder gets its live dot, Rename and End session while it is
  // open without the list starting (and keeping from idling out) a daemon
  // per recent folder. The listing itself is a disk scan.
  // #211: why the last read of a folder failed, by folder, so the status
  // line can say it instead of "could not read".
  const folderReadFailures = new Map();
  async function readFolderRows(cwd, spawn) {
    const did = 'reading the conversations in ' + cwd;
    liveStateRefused.delete(cwd); // #255 R8: asked again here
    try {
      // One tick, both reads. The snapshot rides this poll rather than
      // keeping a timer of its own, so the list and its markers cannot
      // drift apart by a poll interval, and the rail gains a request
      // rather than a second cadence. #255: the dots now also have a 1 s
      // read of their own (startLiveTick), of the snapshot alone; this
      // one still brings a snapshot with every listing, so a new row
      // arrives with its dot.
      const liveSeq = ++ctx.liveSeqNext; // #255: as it is sent
      const [res, states] = await Promise.all([
        fetch(
          '/rc/sessions?cwd=' +
            encodeURIComponent(cwd) +
            (spawn ? '&includeAntigravity=all' : ''),
          {
            headers: { Authorization: 'Bearer ' + token() },
          },
        ),
        spawn || liveStateNoSpawn() ? readLiveStates(cwd, spawn, spawn) : null,
      ]);
      if (!res.ok) {
        const failBody = await res.json().catch(() => null);
        folderReadFailures.set(cwd, describeFailure(res, failBody, did));
        return null;
      }
      if (!ctx.gatewayOk) setStatusDot(true);
      const body = await res.json();
      folderReadFailures.delete(cwd);
      // issue #36: pass the server's `truncated` flag through so the
      // 500-file cap is visible in the list.
      // #255: the listing and the live map kept apart (folderRows), merged
      // when drawn.
      return {
        raw: Array.isArray(body.sessions) ? body.sessions : [],
        live: states,
        liveSeq,
        truncated: Boolean(body.truncated),
      };
    } catch (e) {
      folderReadFailures.set(cwd, failureOf(e, did));
      return null;
    }
  }

  // #193: `cwd` is the current folder; the refresh reads it and every
  // recent folder (listFoldersFrom: at most six, in parallel) and draws
  // the merge. The current folder unreadable is drawn empty, as it always
  // was; another folder unreadable keeps its last read, so a blip on one
  // folder does not blank its rows until the next tick.
  // #173: the folder whose last read failed, so the failure is said once.
  let folderReadFailedFor = null;
  async function refreshPastConversations(cwd) {
    if (!token()) {
      renderPastConversations([], cwd);
      return;
    }
    const folders = listFoldersFrom(cwd);
    const reads = await Promise.all(
      folders.map((f) => readFolderRows(f, f === cwd)),
    );
    if (cwd !== ctx.curDirPath) return; // superseded by a newer browse
    let mine = null;
    folders.forEach((f, i) => {
      const got = reads[i] && newerLive(f, reads[i]); // #255
      if (f === cwd) mine = got;
      else if (got) folderRows.set(f, got);
    });
    // #173: a failed read of the current folder is not an empty folder.
    // The last read of it stays on screen, and the failure is said once
    // (not on every 30 s tick it goes on failing).
    if (!mine) {
      const last = folderRows.get(cwd);
      if (folderReadFailedFor !== cwd) {
        folderReadFailedFor = cwd;
        setStatus(
          (folderReadFailures.get(cwd) ||
            'reading the conversations in ' + cwd + ' failed') +
            (last ? '; showing the last list' : ''),
        );
      }
      renderPastConversations(
        last ? last.raw : [],
        cwd,
        last ? last.truncated : false,
        last ? last.live : null,
        last ? last.liveSeq : 0,
      );
      return;
    }
    folderReadFailedFor = null;
    renderPastConversations(
      mine.raw,
      cwd,
      mine.truncated,
      mine.live,
      mine.liveSeq,
    );
  }
  // #255: a folder's rows read again keep the live map asked for last:
  // theirs, or one a tick sent after them brought in while they were
  // still out (the batch waits for its slowest read).
  function newerLive(cwd, read) {
    const held = folderRows.get(cwd);
    if (!held || (held.liveSeq || 0) <= read.liveSeq) return read;
    return { ...read, live: held.live, liveSeq: held.liveSeq };
  }

  // issue #35: folder browsing is no longer the ONLY refresh trigger. A
  // live session's transcript is created lazily (first record write) and
  // its mtime/title keep moving - all AFTER the last browse. A slow
  // re-fetch covers new sessions, in-place mtime/title updates, and the
  // relative "N min ago" labels. /rc/sessions is a bounded local scan
  // (500-file cap), so the tick is cheap. Pauses while the tab is
  // backgrounded, like startHealthPoll.
  let pastConvosPollId = null;
  function startPastConvosPoll() {
    if (pastConvosPollId) return;
    pastConvosPollId = setInterval(() => {
      if (document.hidden || !ctx.curDirPath) return;
      void refreshPastConversations(ctx.curDirPath);
    }, 30000);
  }

  // #255. The dots' own read, every second while the list is on screen
  // and the page is visible: each folder in the view, its live-state
  // alone, never its listing. Every read is spawn=0, the current
  // folder's too, so the tick never starts a daemon and never keeps one
  // from idling out; and only on a gateway that says it honours spawn=0
  // (liveStateNoSpawn), since an older one would start a daemon per
  // folder asked about. A folder with a live-state read still out is
  // skipped, so a slow daemon never gathers reads. A read that fails
  // keeps the folder's last live map and says nothing: the 30 s read
  // reports a folder it cannot read. A folder that refused (R8:
  // liveStateRefused) is not asked again until the next 30 s read. The
  // rows are rebuilt only when the set of live conversations changed;
  // otherwise only their marks are painted (paintRowMarks).
  const LIVE_TICK_MS = 1000;
  let liveTickId = null;
  function liveStripVisible() {
    const box = $('live-strip');
    const chip = $('live-strip-chip');
    return Boolean((box && !box.hidden) || (chip && !chip.hidden));
  }
  function liveTickWanted() {
    return (
      !document.hidden &&
      (listShown() || liveStripVisible()) &&
      liveStateNoSpawn() &&
      !!token()
    );
  }
  function startLiveTick() {
    if (!liveTickWanted()) return;
    if (liveTickId === null) {
      liveTickId = setInterval(liveTick, LIVE_TICK_MS);
    }
    if (listShown()) startListRosterTick();
    else stopListRosterTick();
  }
  function stopLiveTick() {
    if (liveTickId === null) return;
    clearInterval(liveTickId);
    liveTickId = null;
    stopListRosterTick();
  }
  function liveTick() {
    if (!liveTickWanted()) {
      stopLiveTick();
      return;
    }
    // When the live strip is visible, poll every folder we already track
    // (not only a single filtered folder in viewFolders()) so chips for
    // other folders keep fresh status dots too.
    const foldersToPoll = liveStripVisible() ? listFolders() : viewFolders();
    for (const cwd of foldersToPoll) {
      // A folder whose listing was never read has no rows to mark.
      if (!folderRows.has(cwd) || liveReadsInFlight.has(cwd)) continue;
      if (liveStateRefused.has(cwd)) continue; // #255 R8: until the 30 s read
      const seq = ++ctx.liveSeqNext;
      void readLiveStates(cwd, false, cwd === ctx.curDirPath).then((live) =>
        liveTickLanded(cwd, seq, live),
      );
    }
  }
  function liveSessionIds() {
    return ctx.pastConvos
      .filter((s) => s && s.live)
      .map((s) => String(s.sessionId) + '\t' + strOr(s.title, ''))
      .sort()
      .join('\n');
  }
  function liveTickLanded(cwd, seq, live) {
    // Failed: the last live map stays. A map asked for after this one
    // (a 30 s read sent later) already landed: that one stays.
    const got = folderRows.get(cwd);
    if (!live || !got || seq <= (got.liveSeq || 0)) return;
    got.live = live;
    got.liveSeq = seq;
    const was = liveSessionIds();
    const folders = listFolders();
    ctx.pastConvos = withCatalog(mergeFolderRows(folders), folders);
    if (liveSessionIds() === was) {
      paintRowMarks();
      renderLiveStrip();
      if (typeof renderGlobalSubagentsChrome === 'function') {
        renderGlobalSubagentsChrome();
      }
      listRosterTick(true); // a row that began to work is read now
      return;
    }
    renderList();
    syncFolderMenuCounts();
    if (typeof renderGlobalSubagentsChrome === 'function') {
      renderGlobalSubagentsChrome();
    }
    listRosterTick(true);
  }
  // #255. The roster behind each working row's "N agents" chip. Read
  // every AGENTS_POLL_MS for the rows on the page drawn that are
  // waiting, working or on background work (an idle row is never read),
  // the open conversation excepted (it has its roster already), at most
  // ROSTER_READS_MAX at once; the rest wait for a free read, so a long
  // list is read through rather than its first rows again. It starts and
  // stops with the live tick: the list off screen or the page hidden,
  // no roster reads. A row not read yet since the timer started is read
  // as soon as a tick sees it work (listRosterTick(true)). A read that fails
  // leaves the row without a roster count, so it draws no chip for it,
  // and says nothing: the dot is the live-state's, not the roster's.
  const ROSTER_READS_MAX = 4; // sessionId -> running subagents
  let listRosterTimerId = null;
  let listRosterGen = 0; // a read from before a stop lands nowhere
  let listRosterQueue = [];
  const listRosterReading = new Set();
  const listRosterAsked = new Set(); // read since the timer started
  function startListRosterTick() {
    if (listRosterTimerId !== null) return;
    listRosterTimerId = setInterval(() => listRosterTick(false), ctx.AGENTS_POLL_MS);
    listRosterTick(false);
  }
  function stopListRosterTick() {
    if (listRosterTimerId === null) return;
    clearInterval(listRosterTimerId);
    listRosterTimerId = null;
    listRosterGen += 1;
    listRosterQueue = [];
    listRosterReading.clear();
    listRosterAsked.clear();
    rosterCounts.clear();
  }
  function listRosterRowsWanted(onlyNew) {
    const by = new Map();
    for (const s of ctx.pastConvos) {
      if (s && s.sessionId) by.set(String(s.sessionId), s);
    }
    const out = [];
    for (const row of $('past-list').querySelectorAll('.s[data-session]')) {
      const id = row.dataset.session;
      const s = by.get(id);
      if (!s || !s.live || id === ctx.watchedSessionId) continue;
      if (liveDotState(s.liveState) === 'idle') continue;
      if (onlyNew && listRosterAsked.has(id)) continue;
      if (!listRosterReading.has(id)) out.push(id);
    }
    return out;
  }
  function listRosterTick(onlyNew) {
    if (listRosterTimerId === null || !agentsOn() || !token()) return;
    const ids = listRosterRowsWanted(onlyNew);
    if (!onlyNew) {
      // A whole tick: a row no longer working drops its count.
      const keep = new Set(listRosterRowsWanted(false).concat([...listRosterReading]));
      for (const id of [...rosterCounts.keys()]) {
        if (!keep.has(id)) rosterCounts.delete(id);
      }
      listRosterQueue = ids;
    } else {
      for (const id of ids) if (!listRosterQueue.includes(id)) listRosterQueue.push(id);
    }
    listRosterPump();
  }
  function listRosterPump() {
    while (listRosterReading.size < ROSTER_READS_MAX && listRosterQueue.length) {
      const id = listRosterQueue.shift();
      if (listRosterReading.has(id)) continue;
      void listRosterRead(id);
    }
  }
  async function listRosterRead(id) {
    const gen = listRosterGen;
    listRosterReading.add(id);
    listRosterAsked.add(id);
    const r = await rcCall('/session/' + encodeURIComponent(id) + '/agents');
    if (gen !== listRosterGen) return; // stopped meanwhile
    listRosterReading.delete(id);
    if (r.ok) {
      const tasks = r.body && Array.isArray(r.body.tasks) ? r.body.tasks : [];
      rosterCounts.set(
        id,
        tasks.filter(
          (t) => t && t.kind === 'agent' && t.status === 'running',
        ).length,
      );
    } else {
      rosterCounts.delete(id);
    }
    paintRowMarks();
    listRosterPump();
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopLiveTick();
    else startLiveTick();
  });
  PANE_QUERY.addEventListener('change', () => {
    if (liveTickWanted()) startLiveTick();
    else stopLiveTick();
  });

  async function deletePastConversation(sessionId, title, cwd) {
    if (!token()) return setStatus('pair first');
    if (
      !window.confirm(
        'Delete "' + title + '"? Its transcript is removed for good.',
      )
    )
      return;
    setStatus('deleting...');
    const req = { sessionIds: [sessionId], confirm: true };
    if (cwd) req.cwd = cwd;
    const r = await rcCall('/rc/sessions/delete', {
      method: 'POST',
      body: JSON.stringify(req),
    });
    if (!r.ok) return setStatus('delete failed: ' + rcDetail(r));
    const gone = (r.body && r.body.removed) || [];
    if (!gone.includes(sessionId)) return setStatus('not deleted');
    clearPendingAttachmentsForSession(sessionId);
    purgeRemovedSessionFromClientState(sessionId);
    if (sessionId === ctx.watchedSessionId) $('stop').onclick();
    else {
      renderList();
      renderLiveStrip();
    }
    setStatus('deleted');
    // #193: the list is every folder's, so the refresh is the list's
    // (the current folder's, which reads the others with it) rather than
    // the row's folder's, which renders nothing when it is not current.
    void refreshPastConversations(ctx.curDirPath);
  }

  // The filed-away half of the same data, kept off the main screen: an
  // archived conversation cannot be opened (the daemon answers a read with
  // SessionArchivedError), so it is not something to reach for while
  // working, only to reach for when putting something back. #193: each
  // row carries the folder it was read from, which Restore names.
  let archivedConvos = [];
  let archivedFolders = [];

  // issue #111: the at-rest actions the rail can press. Archive is the
  // reversible one, so unlike delete it sends no `confirm` and asks no
  // question -- a dialog on a reversible act trains the operator to tap
  // through it, which is the opposite of what delete's dialog is for.
  async function archivePastConversation(sessionId, cwd) {
    if (!token()) return setStatus('pair first');
    setStatus('archiving...');
    const req = { sessionIds: [sessionId] };
    if (cwd) req.cwd = cwd;
    const r = await rcCall('/rc/sessions/archive', {
      method: 'POST',
      body: JSON.stringify(req),
    });
    if (!r.ok) {
      // The daemon refuses exactly one subject here: a conversation a Live
      // call is holding. Naming it beats a bare status number, because the
      // fix is a specific act (end the call) rather than a retry.
      if (r.code === 'live_session_active')
        return setStatus('a live call holds this conversation - end it first');
      return setStatus('archive failed: ' + rcDetail(r));
    }
    const done = (r.body && r.body.archived) || [];
    const already = (r.body && r.body.alreadyArchived) || [];
    if (!done.includes(sessionId))
      return setStatus(already.includes(sessionId) ? 'already archived' : 'not archived');
    clearPendingAttachmentsForSession(sessionId);
    purgeRemovedSessionFromClientState(sessionId);
    // The transcript has moved out of the dir the watch re-attaches from, so
    // a watch left up here could never be restored. Tear it down the way
    // delete does rather than leave one that only looks alive.
    if (sessionId === ctx.watchedSessionId) $('stop').onclick();
    else {
      renderList();
      renderLiveStrip();
    }
    setStatus('archived');
    void refreshPastConversations(ctx.curDirPath); // #193: the list's, as delete
    // #185: Archived (n) counts it, and the archived screen, if it is up,
    // lists it.
    if (!$('archived-view').hidden) void refreshArchivedConversations();
    else void refreshArchivedCount();
  }

  async function restoreArchivedConversation(sessionId, cwd) {
    if (!token()) return setStatus('pair first');
    setStatus('restoring...');
    const req = { sessionIds: [sessionId] };
    if (cwd) req.cwd = cwd;
    const r = await rcCall('/rc/sessions/unarchive', {
      method: 'POST',
      body: JSON.stringify(req),
    });
    if (!r.ok) return setStatus('restore failed: ' + rcDetail(r));
    const done = (r.body && r.body.unarchived) || [];
    const already = (r.body && r.body.alreadyActive) || [];
    if (!done.includes(sessionId))
      return setStatus(already.includes(sessionId) ? 'already active' : 'not restored');
    setStatus('restored');
    void refreshArchivedConversations();
    void refreshPastConversations(ctx.curDirPath); // #193: the list's, as delete
  }


  // #185: the folders the list shows, which are the folders Archived (n)
  // was pressed under. #193: every folder in the view, merged as the
  // list's rows are, newest first.
  async function refreshArchivedConversations() {
    if (!token()) return setStatus('pair first');
    const folders = viewFolders();
    if (folders.length === 0) return setStatus('pick a folder first');
    const key = archivedKey();
    const got = await readArchived(folders);
    archivedFolders = folders;
    if (got.failed.length === folders.length) {
      archivedConvos = [];
      renderArchivedConversations();
      $('archived-list').textContent = '(could not read: ' + got.failed[0] + ')';
      return;
    }
    archivedConvos = got.rows;
    if (key === archivedKey()) {
      archivedCountKey = key;
      archivedCount = got.failed.length ? null : archivedConvos.length;
      renderArchivedCount();
    }
    renderArchivedConversations(got.failed.length);
  }

  // createElement + textContent only, never innerHTML: titles are model
  // data. A row carries no click handler on purpose -- the list's rows open
  // a conversation and these cannot, so a row that looked pressable would
  // promise a read the daemon refuses. #185: drawn as the list's rows are,
  // the title over when it was filed, with Restore beside it. #193: and
  // the folder it is in between them, as on the list.
  function renderArchivedConversations(unread) {
    const box = $('archived-list');
    const note = $('archived-note');
    box.textContent = '';
    note.textContent =
      (archivedFolders.length === 1
        ? 'in ' + archivedFolders[0]
        : archivedFolders.length
          ? 'in ' + archivedFolders.length + ' folders'
          : '') +
      (unread ? '; ' + unread + ' could not be read' : '');
    if (archivedConvos.length === 0) {
      box.textContent = '(no archived conversations)';
      return;
    }
    for (const s of archivedConvos) {
      const row = document.createElement('div');
      row.className = 'arow';
      row.dataset.session = String(s.sessionId);
      const text = document.createElement('span');
      text.className = 't';
      const tt = document.createElement('span');
      tt.className = 'tt';
      tt.textContent = convoTitle(s);
      text.appendChild(tt);
      const dir = document.createElement('span');
      dir.className = 'dir';
      dir.title = s.cwd;
      dir.textContent = isolatedFolder(s.cwd);
      text.appendChild(dir);
      const when = relativeTime(s.updatedAt);
      if (when) {
        const sub = document.createElement('span');
        sub.className = 'sub';
        sub.textContent = when;
        text.appendChild(sub);
      }
      row.appendChild(text);
      const back = document.createElement('button');
      back.type = 'button';
      back.textContent = 'Restore';
      back.setAttribute('aria-label', 'Restore ' + convoTitle(s));
      back.onclick = () =>
        void restoreArchivedConversation(s.sessionId, s.cwd);
      row.appendChild(back);
      box.appendChild(row);
    }
  }

  // issue #44: filter on input; applying a filter resets the pager to
  // page 1 (page size unchanged), clearing it restores the full list.
  // #182: what was typed is kept with the folder it was typed in. #193:
  // with the folder filter's view, '' for All folders (listViewKey).
  $('past-filter').oninput = (e) => {
    const text = e.target.value;
    pastFilter = text.trim().toLowerCase();
    pastPage = 1;
    uiWrite(
      LIST_FILTER_NAME,
      text.trim() ? { cwd: listViewKey(), text: text } : undefined,
    );
    $('list-body').scrollTop = 0;
    renderList();
  };

  // renderRecentWorkspaces() + browseTo() (open the browser at the server
  // default $HOME) used to run unconditionally here at script-load. They
  // now run from authGate()'s success branch (see the token() helper,
  // above) so they never fire against a stale/invalid stored token
  // before the auth gate has validated it. doPair() (above) still calls
  // both directly on a fresh pair.

  // issue #49: ask the gateway to open a terminal on its own host mirroring one
  // conversation. Best-effort by design: a host with no launcher app running
  // (or a gateway that cannot service it) just leaves the conversation
  // browser-only, so a failure is a status note and never blocks the chat.
  async function requestHostTerminal(id) {
    try {
      const res = await fetch('/rc/terminals', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + token(),
        },
        body: JSON.stringify({ sessionId: id }),
      });
      if (res.status === 200) {
        // #194: a terminal is already attached to this conversation on the
        // host, so the gateway queued nothing. An old gateway never answers
        // 200 here (it queues every time), so this branch is new-gateway only.
        const j = await res.json().catch(() => ({}));
        if (j && j.alreadyMirrored) {
          setStatus('already open on the host');
          return;
        }
      }
      if (res.status === 202) {
        // 202 means the request was written down, which is not the same
        // claim as "a terminal is opening". The gateway now reports whether
        // its launcher has been heard from, so the note can match what is
        // actually likely rather than always promising a window. An older
        // gateway that reports nothing lands in the last branch and says so
        // instead of guessing well.
        const j = await res.json().catch(() => ({}));
        const ago = Math.round((j.launcherSeenMsAgo ?? 0) / 1000);
        if (j.launcherState === 'live') {
          setStatus('terminal opening on the host…');
        } else if (j.launcherState === 'stale') {
          setStatus(
            'terminal queued on the host, but its launcher stopped checking in ' +
              ago +
              ' s ago, so no window will open until it runs again',
          );
        } else if (j.launcherState === 'never') {
          setStatus(
            'terminal queued on the host, but no launcher has ever checked in here, so no window will open',
          );
        } else {
          setStatus(
            'terminal queued on the host; cannot tell whether a launcher is running',
          );
        }
        return;
      }
      // Every other outcome is named. #49 asked for best-effort, and it
      // stays best-effort in the sense that matters: a host with no
      // launcher must never block a chat. It was never meant to mean
      // silent. Only 202 produced a note before this, so a 409/501/404 or a
      // dead network left no trace and the reader could not tell "no
      // launcher is running" from "nothing was ever asked for".
      const why =
        res.status === 501
          ? 'this gateway cannot open host terminals'
          : res.status === 409
            ? 'no credentials for this session on the host'
            : res.status === 404
              ? 'the host does not know this session'
              : res.status === 400
                ? 'the host rejected the terminal request'
                : 'the host refused the terminal request (' +
                  res.status +
                  ')';
      setStatus('no terminal on the host: ' + why);
    } catch (e) {
      // Still cannot interrupt a working conversation, but it is said: this
      // is the gateway being unreachable, not the feature declining.
      setStatus(
        'no terminal on the host: the gateway did not answer, ' +
          networkFailureLine(e),
      );
    }
  }

  // Create (or attach to) a daemon session, then hand off to Watch so the
  // composer opens on it immediately. `cwd` empty → the daemon's bound
  // workspace. Needs a write/owner token.
  $('new-session').onclick = async () => {
    if (!token()) return setStatus('pair first');
    // #257: a folder that is, or is inside, a clone not yet asked about
    // goes to that clone's question instead of starting.
    if (ghcPendingCovers($('new-session-cwd').value.trim())) return;
    // #172: a switch asked for, as a resume is, so a row tapped while the
    // create is in flight wins over the create's late answer.
    noteConversationSwitch();
    const gen = ctx.switchGen;
    $('new-session').disabled = true;
    setStatus('creating session…');
    try {
      const res = await fetch('/session', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + token(),
        },
        body: JSON.stringify({
          cwd: $('new-session-cwd').value.trim(),
          // 'thread' = a genuinely NEW independent session each click, so
          // the button matches its label. ('single' would coalesce onto
          // the workspace's existing session and replay old history.)
          scope: 'thread',
          ...(newSessionEngine !== 'qwen'
            ? { engine: newSessionEngine }
            : {}),
        }),
      });
      if (res.status === 200) {
        const j = await res.json();
        // Record the RESOLVED workspace (not the raw typed/blank input) so
        // "daemon default" runs still land a real absolute path in Recent.
        // #172: recorded even when the reader has moved on, because the
        // conversation was made regardless and the push is what puts its
        // folder on the list, where they can still find it.
        if (j.workspaceCwd) {
          // #193: read before the push, which can move the folder shown
          // off the recent list.
          const was = shownFolder();
          const made = normalizeWorkspacePath(j.workspaceCwd);
          pushRecentWorkspace(j.workspaceCwd);
          // The push puts the folder in the set the list spans, so All
          // folders already shows the new conversation and is left as it
          // is. A list filtered to one other folder would hide it, so the
          // filter moves to the folder it was started in. The folder
          // browser is left where it was: moving it would drop the folder
          // it was on from the list whenever that folder is not a recent
          // one.
          if (gen === ctx.switchGen && was && was !== made) setListFolder(made);
        }
        // rc-workspace-scoping (#28): offer the freshly resolved
        // workspace in the target selector (the pool may now hold it).
        if (j.workspaceCwd && !ctx.wsKnownWorkspaces.includes(j.workspaceCwd)) {
          ctx.wsKnownWorkspaces.push(j.workspaceCwd);
          renderWsTargetSelector();
        }
        // #172: the rest moves the page, which is the reader's to move.
        if (gen !== ctx.switchGen) return;
        setStatus(
          'created ' +
            j.sessionId.slice(0, 8) +
            '… in ' +
            (j.workspaceCwd || 'daemon workspace'),
        );
        parkCurrentSession(j.sessionId);
        // issue #39: remember the resolved workspace for the
        // state_resync_required self-heal (re-resume needs the cwd).
        ctx.watchedSessionCwd = j.workspaceCwd || null;
        // No freeform id field anymore: hand straight to the watch.
        ctx.lastSeenEventId = null;
        startWatch(j.sessionId); // connect the stream + open the composer
        // issue #49: mirror this conversation in a terminal on the host.
        void requestHostTerminal(j.sessionId);
      } else if (gen !== ctx.switchGen) {
        // #172: a refusal for a create the reader has moved on from.
      } else {
        const failBody = await res.json().catch(() => null);
        if (gen !== ctx.switchGen) return;
        if (
          res.status === 409 &&
          failBody &&
          failBody.code === 'clone_confirmation_required' &&
          typeof failBody.dest === 'string' &&
          failBody.dest
        ) {
          setStatus(ctx.GH_NOT_ASKED);
          if (!listShown()) setListOpen(true);
          ghcReset();
          $('gh-clone').hidden = false;
          ctx.ghc.resumeWhy = ctx.GH_NOT_ASKED;
          if (
            failBody.state === 'running' &&
            typeof failBody.jobId === 'string'
          ) {
            const p = {
              jobId: failBody.jobId,
              repo: ghcText(failBody.repo),
              dest: failBody.dest,
              account: '',
            };
            ghcSavePending(p);
            ghcResume(p);
          } else {
            ghcShowAsk(failBody);
          }
          return;
        }
        const base = describeFailure(res, failBody, 'creating the conversation');
        setStatus(
          res.status === 401 || res.status === 403
            ? 'not authorized, this needs a write or owner token: ' + base
            : base,
        );
      }
    } catch (e) {
      if (gen === ctx.switchGen) {
        setStatus(
          describeFailure(null, null, {
            did: 'creating the conversation',
            err: e,
          }),
        );
      }
    } finally {
      $('new-session').disabled = false;
    }
  };
  return {
    archivePastConversation,
    clearSessionError,
    closeRowMenu,
    convoTitle,
    folderMenuShown,
    groupSwatch,
    isSessionLiveInList,
    isThread,
    listFolders,
    liveRowMeta,
    liveTickWanted,
    markSessionError,
    mergeFolderRows,
    noteWatchedFolder,
    paintRowMarks,
    persistLiveStripOrder,
    redrawWithCatalog,
    refreshArchivedConversations,
    refreshArchivedCount,
    refreshCatalog,
    refreshPastConversations,
    relativeTime,
    renameFromList,
    renderList,
    renderLiveStrip,
    requestHostTerminal,
    rowFolder,
    sessionCatalogOn,
    setFolderMenuOpen,
    setListFolder,
    shownFolder,
    startLiveTick,
    startPastConvosPoll,
    stopListRosterTick,
    stopLiveTick,
    threadsFollow,
    withCatalog,
  };
  });
})();
