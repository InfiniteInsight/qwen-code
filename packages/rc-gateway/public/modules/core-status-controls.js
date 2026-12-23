/* Status footer, TPS, roster, model picker, workspace files/thumbs, context, export, and daemon restart. */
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

  register('core-status-controls', function (ctx) {
  const {
    $,
    WORKSPACE_THUMB_MIMES,
    addSystem,
    agentViews,
    agentsOn,
    agentsOnStatus,
    agentsPausedCount,
    agentsRunningCount,
    agentsSchedule,
    armWtReset,
    artFileName,
    artOpenRefusal,
    artifactsCanOpen,
    canCompactContext,
    clean,
    clearSessionError,
    closeH1Menu,
    closePanel,
    compactContextState,
    copyText,
    daemonHasFeature,
    daemonSessionDead,
    describeFailure,
    failureDetailLine,
    fmtK,
    formatBytes,
    handOverCheckout,
    noteWatchedFolder,
    orgCwd,
    paintRowMarks,
    paneLayout,
    persistWatch,
    pinnedCard,
    rcCall,
    rcDetail,
    readHostActions,
    readHostTabs,
    renderHostTabLine,
    renderLiveStrip,
    renderRunsBody,
    renderStored,
    resolveWatchedSessionCwd,
    resumeConversation,
    runLiveContextCompact,
    sessionAsstFiles,
    sessionErrors,
    sessionUsageParts,
    setMoreOpen,
    setStatus,
    setWsTarget,
    strOr,
    syncPromptPlaceholder,
    token,
    tpsState,
    transcriptModel,
    uiRead,
    uiSessionRead,
    uiSessionWrite,
    uiWrite,
    wsFilesErrorText,
    wsTargetQuery,
    wsmGate,
    wsmReloadText,
  } = ctx;

  // ---- Session status footer (model · tokens · mode · cwd) --------------
  // Model / approval mode / cwd come from GET /session/:id/context; the
  // context FILL comes from GET /session/:id/context-usage, which is a
  // different route reporting a different fact (that one is configured
  // state, this one is how full the live window is). Per-turn in/out
  // counts still come from the stream (agent_message_chunk frames carry
  // _meta.usage) and are the fallback when the usage read has no window
  // for the model, which is the case for an env-configured model with no
  // declared size: the daemon answers those with a zero window rather than
  // an error. The model name updates on `model_switched` too.
  // #182: the last approval mode set from this page and confirmed by the
  // daemon, per conversation, and the drawer's persist box (see renderFooter).
  const MODE_NAME = 'approval-mode';
  const MODE_PERSIST_NAME = 'approval-persist';
  const EFFORT_NAME = 'reasoning-effort';
  const EFFORT_PERSIST_NAME = 'reasoning-effort-persist';
  function resetTps(clearLast) {
    tpsState.stepStartAt = Date.now();
    tpsState.burstStartAt = 0;
    tpsState.burstLastAt = 0;
    tpsState.burstFirstChars = 0;
    tpsState.burstChars = 0;
    tpsState.afterTool = false;
    if (clearLast) tpsState.lastRate = 0;
    if (tpsState.rafTimer) {
      clearTimeout(tpsState.rafTimer);
      tpsState.rafTimer = null;
    }
  }
  function formatTps(rate) {
    if (!Number.isFinite(rate) || rate <= 0) return '';
    const rounded =
      rate >= 10 ? String(Math.round(rate)) : rate.toFixed(1);
    return rounded + ' tok/s';
  }
  function computeLiveTps() {
    if (tpsState.burstStartAt > 0) {
      const spanMs = Math.max(
        0,
        tpsState.burstLastAt - tpsState.burstStartAt,
      );
      const postFirstChars = Math.max(
        0,
        tpsState.burstChars - tpsState.burstFirstChars,
      );
      if (spanMs >= 120 && postFirstChars > 0) {
        const rate = postFirstChars / 4 / (spanMs / 1000);
        tpsState.lastRate = rate;
        return rate;
      }
      if (tpsState.lastRate > 0) {
        return tpsState.lastRate;
      }
      const baseAt = tpsState.stepStartAt || tpsState.burstStartAt;
      const stepSec = Math.max(
        1,
        (Math.max(tpsState.burstLastAt, Date.now()) - baseAt) / 1000,
      );
      const estTokens = Math.max(1, Math.round(tpsState.burstChars / 4));
      const rate = estTokens / stepSec;
      tpsState.lastRate = rate;
      return rate;
    }
    return tpsState.lastRate;
  }
  function finishTpsBurst() {
    if (tpsState.burstStartAt > 0) {
      computeLiveTps();
      tpsState.burstStartAt = 0;
      tpsState.burstLastAt = 0;
      tpsState.burstFirstChars = 0;
      tpsState.burstChars = 0;
    }
  }
  function tpsText() {
    return formatTps(computeLiveTps());
  }
  function scheduleTpsRender() {
    if (tpsState.rafTimer) return;
    tpsState.rafTimer = setTimeout(() => {
      tpsState.rafTimer = null;
      h1Text($('footer-tps'), tpsText());
    }, 120);
  }
  function noteTpsChunk(text, sentAt) {
    if (ctx.insideReplay || typeof text !== 'string' || !text) return;
    const now = Date.now();
    // Ignore stale ring-buffer replay frames (>15s old) arriving on an
    // unanchored cursor-0 stream attach so historical text never spikes tok/s.
    if (typeof sentAt === 'number' && sentAt > 0 && now - sentAt > 15000) {
      return;
    }
    const stamp = typeof sentAt === 'number' && sentAt > 0 ? sentAt : now;
    if (!tpsState.burstStartAt || tpsState.afterTool) {
      tpsState.burstStartAt = stamp;
      tpsState.burstLastAt = stamp;
      tpsState.burstFirstChars = text.length;
      tpsState.burstChars = text.length;
      tpsState.afterTool = false;
    } else {
      tpsState.burstLastAt =
        stamp >= tpsState.burstLastAt
          ? stamp
          : Math.max(tpsState.burstLastAt, now);
      tpsState.burstChars += text.length;
    }
    scheduleTpsRender();
  }
  function noteTpsToolBoundary() {
    if (ctx.insideReplay) return;
    if (tpsState.burstStartAt > 0) {
      finishTpsBurst();
    }
    tpsState.afterTool = true;
    tpsState.stepStartAt = Date.now();
  }
  // #131. The daemon's record of the turn now running or queued, for the
  // sheet's "This turn" row: { sid, state, promptText, base, readAt } where
  // `base` is how old the turn was (ms) when it was read, taken against the
  // GATEWAY's clock (its Date header) so a phone clock that disagrees with
  // the host's does not show a negative or hour-long turn. null when the
  // daemon reports none, the gateway predates the route, or the sheet is
  // shut.
  let turnLive = null;
  let turnPollTimer = null;
  const TURN_POLL_MS = 4000;

  // The fill as the status line and the sheet both print it: the daemon's
  // usage read when there is one, else the stream's last in/out counts.
  function fillText() {
    if (ctx.ctxUsage) {
      // The daemon's own marker for "I estimated this, no provider count",
      // shown rather than dropped: a fill is a much stronger claim when it
      // is measured than when it is counted locally.
      return (
        (ctx.ctxUsage.estimated ? '~' : '') +
        fmtK(ctx.ctxUsage.total) +
        '/' +
        fmtK(ctx.ctxUsage.window)
      );
    }
    if (ctx.liveIn > 0 || ctx.liveOut > 0) {
      return fmtK(ctx.liveIn) + ' in / ' + fmtK(ctx.liveOut) + ' out';
    }
    return '';
  }

  // #177. The sheet's Context row says what the numbers are: tokens, and
  // how many of the window. The status line keeps the short n/n form
  // (fillText) for its 390px width.
  function fillWords() {
    if (ctx.ctxUsage) {
      return (
        (ctx.ctxUsage.estimated ? '~' : '') +
        fmtK(ctx.ctxUsage.total) +
        ' of ' +
        fmtK(ctx.ctxUsage.window) +
        ' tokens'
      );
    }
    if (ctx.liveIn > 0 || ctx.liveOut > 0) {
      return fmtK(ctx.liveIn) + ' tokens in, ' + fmtK(ctx.liveOut) + ' out';
    }
    return '';
  }

  // Host actions, host tabs, and closed tabs live in /ui/modules/panel-host-tabs.js.
  // GitHub accounts and clone flow (#257) live in /ui/modules/panel-github.js.
  // #184. The inspector sheet's rows, in #session-footer, the drawer
  // band's old box: the model (a button opening the picker when there is
  // more than one), the approval mode as a segmented control, the context
  // fill with its bar, the folder, and the keep-this-mode box. The mode
  // buttons drive the same select and the same changeApprovalMode the
  // drawer's select did; the select stays in the box, unshown, as that
  // handler's input. Export moved to the ⋯ menu.
  let footerModeCache = null; // { sig, col, keep }, see renderFooter
  let footerEffortCache = null; // { sig, col, keep }, see renderFooter
  function renderFooter() {
    const f = $('session-footer');
    renderStatusLine();
    if (typeof renderSessionMeta === 'function') renderSessionMeta();
    if (!ctx.ctxInfo) {
      f.style.display = 'none';
      f.innerHTML = '';
      $('h1-sheet-empty').hidden = !!(
        typeof currentWatchedSessionId === 'function' &&
        currentWatchedSessionId()
      );
      return;
    }
    $('h1-sheet-empty').hidden = true;
    const hasModes =
      Array.isArray(ctx.ctxInfo.availableModes) &&
      ctx.ctxInfo.availableModes.length > 1;
    const hasModels =
      Array.isArray(ctx.ctxInfo.availableModels) &&
      ctx.ctxInfo.availableModels.length > 1;
    const hasEfforts =
      Array.isArray(ctx.ctxInfo.availableEfforts) &&
      ctx.ctxInfo.availableEfforts.length > 1;
    // #173: what had focus in the sheet, to give it back if the redraw
    // keeps that very node.
    const hadFocus = f.contains(document.activeElement)
      ? document.activeElement
      : null;
    f.innerHTML = '';
    if (!hasModes) footerModeCache = null;
    if (!hasEfforts) footerEffortCache = null;
    let keep = null; // the keep-this-mode box, drawn after the folder
    let keepEffort = null; // the keep-this-effort box, drawn after the folder
    const row = (label, ...kids) => {
      const r = document.createElement('div');
      r.className = 'sh-row';
      const l = document.createElement('span');
      l.className = 'sh-lbl';
      l.textContent = label;
      r.append(l, ...kids);
      return r;
    };
    // The model name is a button (opens the picker dialog) only when
    // there's more than one model to switch to -- same guard the mode
    // control below uses for its buttons vs. plain text.
    // #190: the status line's words for a model the daemon has not named.
    const modelText = ctx.ctxInfo.modelName || 'no model';
    let model;
    if (hasModels) {
      model = document.createElement('button');
      model.type = 'button';
      model.id = 'footer-model-name';
      model.title = 'Tap to switch model';
      model.textContent = modelText + ' ▾';
      model.addEventListener('click', openModelPicker);
    } else {
      model = document.createElement('span');
      model.textContent = modelText;
    }
    if (!ctx.ctxInfo.modelName) model.classList.add('none');
    const ftps = document.createElement('span');
    ftps.id = 'footer-tps';
    ftps.textContent = tpsText();
    f.append(row('Model', model, ftps));
    if (hasModes) {
      // #182. The daemon's mode is what the control shows: it is the mode
      // the session is actually in, and the page never sends one on the
      // reader's behalf. What the page keeps is the last mode the reader
      // set here and the daemon confirmed. It fills the control only when
      // the daemon names no mode it also lists, and when the daemon reports
      // a different one, which is what a session resumed after a daemon
      // restart does, the note says what was set before so it is one tap
      // to put back.
      const known = (id) => ctx.ctxInfo.availableModes.find((m) => m.id === id);
      const chosen = uiSessionRead(
        MODE_NAME,
        ctx.watchedSessionId,
        (v) => typeof v === 'string' && !!known(v),
      );
      const shown = known(ctx.ctxInfo.currentModeId)
        ? ctx.ctxInfo.currentModeId
        : chosen;
      // #173: the mode buttons and the keep-this-mode box are built once
      // per state of the mode (the modes offered, the one shown, the note).
      // A usage frame redraws this sheet to move the fill, and replacing
      // the controls under a finger dropped the tap and the focus.
      const modeSig = JSON.stringify([
        ctx.ctxInfo.availableModes.map((m) => [m.id, m.name]),
        shown,
        chosen && known(ctx.ctxInfo.currentModeId) && chosen !== shown
          ? known(chosen).name
          : '',
        ctx.watchedSessionId,
      ]);
      if (footerModeCache && footerModeCache.sig === modeSig) {
        f.append(footerModeCache.col);
        keep = footerModeCache.keep;
      } else {
        const sel = document.createElement('select');
        sel.id = 'footer-mode';
        sel.hidden = true;
        sel.setAttribute('aria-hidden', 'true');
        sel.tabIndex = -1;
        const seg = document.createElement('div');
        seg.className = 'seg';
        seg.setAttribute('role', 'group');
        seg.setAttribute('aria-label', 'Approval mode');
        for (const m of ctx.ctxInfo.availableModes) {
          const o = document.createElement('option');
          o.value = m.id;
          o.textContent = m.name;
          if (m.id === shown) o.selected = true;
          sel.appendChild(o);
          const b = document.createElement('button');
          b.type = 'button';
          b.dataset.mode = m.id;
          b.textContent = m.name;
          b.setAttribute('aria-pressed', String(m.id === shown));
          b.addEventListener('click', () => {
            if (m.id === sel.value) return;
            sel.value = m.id;
            void changeApprovalMode(sel, cb);
          });
          seg.appendChild(b);
        }
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.id = 'footer-mode-persist';
        cb.title = 'persist this mode for future sessions in this workspace';
        // #182: the box is rebuilt with the sheet on every render, so its
        // state has to come from somewhere other than the old node.
        cb.checked = uiRead(MODE_PERSIST_NAME, (v) => v === true) === true;
        cb.addEventListener('change', () =>
          uiWrite(MODE_PERSIST_NAME, cb.checked ? true : undefined),
        );
        const note = document.createElement('span');
        note.id = 'footer-mode-note';
        if (chosen && known(ctx.ctxInfo.currentModeId) && chosen !== shown) {
          note.textContent = 'last set here: ' + known(chosen).name;
        }
        // Kept as the select's own change path too, so anything that sets
        // the select the old way still reaches the same handler.
        sel.addEventListener('change', () => changeApprovalMode(sel, cb));
        const col = document.createElement('div');
        col.className = 'sh-col';
        const l = document.createElement('span');
        l.className = 'sh-lbl';
        l.textContent = 'Mode';
        col.append(l, seg, note, sel);
        f.append(col);
        keep = document.createElement('label');
        keep.className = 'keep';
        keep.append(
          cb,
          document.createTextNode(' Keep this mode for new conversations here'),
        );
        footerModeCache = { sig: modeSig, col, keep };
      }
    } else if (ctx.ctxInfo.modeName) {
      // The mode name renders as text only when there is no control (a
      // single available mode).
      const t = document.createElement('span');
      t.textContent = ctx.ctxInfo.modeName;
      f.append(row('Mode', t));
    }
    if (hasEfforts) {
      const knownEffort = (id) =>
        ctx.ctxInfo.availableEfforts.find((m) => m.id === id);
      const chosenEffort = uiSessionRead(
        EFFORT_NAME,
        ctx.watchedSessionId,
        (v) => typeof v === 'string' && !!knownEffort(v),
      );
      const shownEffort = knownEffort(ctx.ctxInfo.currentEffort)
        ? ctx.ctxInfo.currentEffort
        : chosenEffort;
      const effortSig = JSON.stringify([
        ctx.ctxInfo.availableEfforts.map((m) => [m.id, m.name]),
        shownEffort,
        chosenEffort &&
        knownEffort(ctx.ctxInfo.currentEffort) &&
        chosenEffort !== shownEffort
          ? knownEffort(chosenEffort).name
          : '',
        ctx.watchedSessionId,
      ]);
      if (footerEffortCache && footerEffortCache.sig === effortSig) {
        f.append(footerEffortCache.col);
        keepEffort = footerEffortCache.keep;
      } else {
        const sel = document.createElement('select');
        sel.id = 'footer-effort';
        sel.hidden = true;
        sel.setAttribute('aria-hidden', 'true');
        sel.tabIndex = -1;
        const seg = document.createElement('div');
        seg.className = 'seg-effort';
        seg.setAttribute('role', 'group');
        seg.setAttribute('aria-label', 'Thinking effort');
        for (const m of ctx.ctxInfo.availableEfforts) {
          const o = document.createElement('option');
          o.value = m.id;
          o.textContent = m.name;
          if (m.id === shownEffort) o.selected = true;
          sel.appendChild(o);
          const b = document.createElement('button');
          b.type = 'button';
          b.dataset.effort = m.id;
          b.textContent = m.name;
          b.setAttribute('aria-pressed', String(m.id === shownEffort));
          b.addEventListener('click', () => {
            if (m.id === sel.value) return;
            sel.value = m.id;
            void changeReasoningEffort(sel, cb);
          });
          seg.appendChild(b);
        }
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.id = 'footer-effort-persist';
        cb.title =
          'persist this thinking effort for future sessions in this workspace';
        cb.checked =
          uiRead(EFFORT_PERSIST_NAME, (v) => v === true) === true;
        cb.addEventListener('change', () =>
          uiWrite(EFFORT_PERSIST_NAME, cb.checked ? true : undefined),
        );
        const note = document.createElement('span');
        note.id = 'footer-effort-note';
        if (
          chosenEffort &&
          knownEffort(ctx.ctxInfo.currentEffort) &&
          chosenEffort !== shownEffort
        ) {
          note.textContent =
            'last set here: ' + knownEffort(chosenEffort).name;
        }
        sel.addEventListener('change', () =>
          changeReasoningEffort(sel, cb),
        );
        const col = document.createElement('div');
        col.className = 'sh-col';
        const l = document.createElement('span');
        l.className = 'sh-ef-lbl';
        l.textContent = 'Thinking';
        col.append(l, seg, note, sel);
        f.append(col);
        keepEffort = document.createElement('label');
        keepEffort.className = 'keep';
        keepEffort.append(
          cb,
          document.createTextNode(
            ' Keep this thinking effort for new conversations here',
          ),
        );
        footerEffortCache = { sig: effortSig, col, keep: keepEffort };
      }
    } else if (ctx.ctxInfo.effortName) {
      const r = document.createElement('div');
      r.className = 'sh-row';
      const l = document.createElement('span');
      l.className = 'sh-ef-lbl';
      l.textContent = 'Thinking';
      const t = document.createElement('span');
      t.textContent = ctx.ctxInfo.effortName;
      r.append(l, t);
      f.append(r);
    }
    const fill = fillWords();
    // #190: what the conversation has spent beside its fill
    // (sessionUsageParts); with nothing recorded the line is the fill.
    const used = sessionUsageParts();
    const cost = used
      ? 'spent ' + used.tokens + (used.cost ? ', ' + used.cost : '')
      : '';
    const canCompact = canCompactContext();
    if (fill || cost || canCompact) {
      const col = document.createElement('div');
      col.className = 'sh-col';
      const r = row('Context');
      const wrap = document.createElement('div');
      wrap.className = 'ctx-head-wrap';
      const v = document.createElement('span');
      v.textContent = fill || (canCompact ? 'Live context' : '');
      if (cost) {
        const c = document.createElement('span');
        c.id = 'footer-cost';
        c.textContent = cost;
        c.title =
          'tokens and cost this conversation has used, from the ' +
          "gateway's usage store" +
          (used.cost === 'no price'
            ? '; the rate table has no price for its model'
            : used.cost.endsWith('+')
              ? '; some of it has no price in the rate table'
              : '');
        if (fill) v.append(' \u00b7 ');
        v.append(c);
      }
      wrap.append(v);
      if (canCompact) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.id = 'btn-compact-context';
        btn.className = 'compact-pill';
        btn.textContent = compactContextState.busy
          ? 'Compacting...'
          : 'Compact';
        btn.title = 'Run /compact to summarize live conversation context';
        btn.disabled = compactContextState.busy;
        btn.addEventListener('click', () => {
          void runLiveContextCompact();
        });
        wrap.append(btn);
      }
      r.append(wrap);
      col.append(r);
      if (ctx.ctxUsage && ctx.ctxUsage.window > 0) {
        const bar = document.createElement('div');
        bar.className = 'ctx-bar';
        const inner = document.createElement('div');
        const pct = Math.max(
          0,
          Math.min(100, (100 * ctx.ctxUsage.total) / ctx.ctxUsage.window),
        );
        inner.style.width = pct.toFixed(1) + '%';
        bar.appendChild(inner);
        col.append(bar);
      }
      if (
        compactContextState.note &&
        compactContextState.sessionId === ctx.watchedSessionId
      ) {
        const note = document.createElement('div');
        note.id = 'compact-context-note';
        note.className =
          'compact-note' + (compactContextState.isError ? ' err' : '');
        note.textContent = compactContextState.note;
        col.append(note);
      }
      f.append(col);
    }
    // #131: the daemon's record of the turn in flight, only while it is
    // live here and the daemon reports it running or queued.
    if (turnLive && turnLive.sid === ctx.watchedSessionId && turnRunning()) {
      const col = document.createElement('div');
      col.id = 'turn-row';
      col.className = 'sh-col';
      const v = document.createElement('span');
      const el = document.createElement('span');
      el.id = 'turn-elapsed';
      el.textContent = h1Clock(turnLiveSecs());
      const t0 = new Date(turnLive.readAt - turnLive.base);
      v.append(
        turnLive.state === 'queued' ? 'queued' : 'running',
        ' \u00b7 since ' +
          t0.toLocaleTimeString([], {
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
          }) +
          ' \u00b7 ',
        el,
      );
      col.append(row('This turn', v));
      if (turnLive.promptText) {
        const p = document.createElement('div');
        p.id = 'turn-prompt';
        p.textContent = turnLive.promptText;
        col.append(p);
      }
      f.append(col);
    }
    if (ctx.ctxInfo.cwd) {
      const c = document.createElement('span');
      c.className = 'cwd';
      c.textContent = ctx.ctxInfo.cwd;
      f.append(row('Folder on host', c));
    }
    // #192: the host actions under the folder, the same node each time.
    f.append(ctx.hostActsSheet);
    // #212: this conversation's crashed or lost tab on the host, if any.
    renderHostTabLine();
    f.append(ctx.hostTabSheet);
    f.append(ctx.openHostTabSheet);
    if (keep) f.append(keep);
    if (keepEffort) f.append(keepEffort);
    f.style.display = '';
    if (hadFocus && hadFocus.isConnected && document.activeElement !== hadFocus) {
      hadFocus.focus({ preventScroll: true });
    }
  }
  let runStartedAt = 0;
  let runClock = null;
  function turnRunning() {
    return !!ctx.watchedSessionId && (ctx.turnOpen || ctx.abandonPendingSend !== null);
  }
  let turnWasRunning = false;
  // #230. A run's transitions arrive on `task_changed`, so the roster is no
  // longer re-read to notice one. What that frame can do is move a row the
  // read already drew; what it cannot do is draw a row the read never
  // listed, because the wire carries no label, command, exit code or token
  // count. So the frames are held here and replayed over every read (a frame
  // that lands while a read is out must not be lost under its older answer),
  // and an id no read has ever listed buys exactly one re-read, asked once
  // per id so a burst of installs is one read rather than one each.
  const taskFrames = new Map(); // taskId -> { at, status, ms }
  const taskFrameAsked = new Set(); // ids whose row a frame already bought
  // Ids a frame named while a read was already out. The answer to that read
  // may predate them, so they are the only ones that can owe a second read:
  // an id learned and paid for long ago must not re-arm one on every read
  // that follows, which would be the poll back under another name.
  const rosterDebt = new Set();
  let rosterReadAt = 0; // this page's clock when these rows were read
  let rosterIssueAt = 0; // the stream closed: rows may have moved unseen
  // Statuses whose clock is still accruing. `paused` and `pausing` belong
  // here because the daemon grows runtimeMs for anything with no endTime
  // (acp-bridge/src/tasksSnapshot.ts:49), so a paused run keeps counting.
  const RUN_LIVE = ['running', 'paused', 'pausing'];
  function rosterRunning() {
    return ctx.roster.tasks.filter((t) => t.status === 'running');
  }
  function rosterLive() {
    return ctx.roster.tasks.filter((t) => RUN_LIVE.includes(t.status));
  }
  // How long a row has run, on this page's clock. The base is the daemon's
  // own subtraction, so no skew reaches it, and only a live row grows: with
  // the poll retired nothing else ever reports a bigger number. Same shape
  // as the agents sheet's running clock above (index.html:14554).
  function rosterElapsed(t) {
    const ms = t && typeof t.runtimeMs === 'number' ? t.runtimeMs : 0;
    if (!rosterReadAt || !t || !RUN_LIVE.includes(t.status)) return ms;
    return ms + Math.max(0, Date.now() - rosterReadAt);
  }
  // Whether the shared interval has any reason to exist. It fetches nothing
  // now, but a live row's seconds still need the beat, and a read still out
  // has no verdict yet: clearing the clock underneath its own request would
  // stop the beat for good if that fetch never answered.
  function rosterPollWanted() {
    return (
      !!ctx.roster.sessionId &&
      ctx.roster.listed &&
      (ctx.rosterReading || rosterLive().length > 0)
    );
  }
  // The newest verdict for one row, when a frame has one and it is newer than
  // the read that drew the row. Patching in place is what replaced the poll.
  function patchRosterRow(id) {
    const f = taskFrames.get(id);
    const row = ctx.roster.tasks.find((t) => t && t.id === id);
    if (!f || !row) return false;
    if (f.at < rosterIssueAt) return false; // the read was asked after the frame
    row.status = f.status;
    // Elapsed only grows, so the larger figure wins: a frame replayed over a
    // newer read must never rewind the seconds on screen.
    const held = typeof row.runtimeMs === 'number' ? row.runtimeMs : -1;
    if (f.ms !== null && f.ms >= held) row.runtimeMs = f.ms;
    return true;
  }
  function replayTaskFrames() {
    // A frame older than the request that just answered cannot be news: that
    // read was asked after it was sent, so its answer already carries it.
    for (const [id, f] of taskFrames) {
      if (f.at < rosterIssueAt) taskFrames.delete(id);
    }
    for (const id of taskFrames.keys()) {
      if (!patchRosterRow(id) && !taskFrameAsked.has(id)) {
        taskFrameAsked.add(id);
        rosterDebt.add(id);
      }
    }
  }
  function resetTaskFrames() {
    taskFrames.clear();
    taskFrameAsked.clear();
    rosterDebt.clear();
    ctx.rosterStale = false;
  }
  // A stream that closed while this session was watched is a hole in the
  // transitions: anything that moved in the gap sent its frame into nothing.
  // Marked rather than fetched, because the read belongs at the point the
  // frames are live again, not in the middle of the teardown that found it.
  // Only a roster that has been listed can be stale; a first attempt that
  // never answered is still waiting on its one cold-start read.
  function rosterGap() {
    if (ctx.roster.listed && ctx.roster.sessionId) ctx.rosterStale = true;
  }
  function rosterWord() {
    // The count, and the oldest run's label: that is the one the reader is
    // actually waiting on.
    const run = rosterRunning();
    const oldest = run.reduce((a, b) =>
      (a.startTime || 0) <= (b.startTime || 0) ? a : b,
    );
    const label = oldest.label || oldest.id || 'run';
    const secs = Math.round(rosterElapsed(oldest) / 1000);
    return run.length + ' background, ' + label + (secs > 0 ? ' ' + h1Clock(secs) : '');
  }
  function agentsBgWord() {
    const run =
      typeof agentViews === 'function'
        ? agentViews().filter((v) => v.running)
        : [];
    if (!run.length) return '';
    const oldest = run[0];
    const label = oldest.desc || oldest.name || 'agent';
    const secs = Math.floor(Math.max(0, oldest.ms) / 1000);
    return (
      run.length +
      ' background, ' +
      label +
      (secs > 0 ? ' ' + h1Clock(secs) : '')
    );
  }
  function agentsPausedWord() {
    const paused =
      typeof agentViews === 'function'
        ? agentViews().filter((v) => v.state === 'paused')
        : [];
    if (!paused.length) return '';
    const first = paused[0];
    const label = first.desc || first.name || 'agent';
    return (
      (paused.length === 1 ? '1 paused, ' : paused.length + ' paused, ') +
      label
    );
  }
  async function readRoster(id) {
    if (!id || !token()) return;
    ctx.rosterReading = true;
    rosterIssueAt = Date.now();
    const r = await rcCall('/session/' + encodeURIComponent(id) + '/tasks');
    ctx.rosterReading = false;
    if (ctx.roster.sessionId !== id) return; // a switch landed while it was out
    if (r.ok) {
      ctx.roster.failed = false;
      ctx.roster.why = '';
      ctx.roster.listed = true;
      ctx.roster.tasks = Array.isArray(r.body && r.body.tasks) ? r.body.tasks : [];
      rosterReadAt = Date.now();
      replayTaskFrames();
    } else {
      ctx.roster.failed = true;
      ctx.roster.why = rcDetail(r);
    }
    renderStatusLine();
    renderRunsBody();
    // Ids a frame named while this read was out may postdate its answer, so
    // they are owed one more read, and only if the answer still does not
    // carry them. Clearing the set first is what keeps a row the daemon is
    // never going to list from buying a read on every read after it.
    if (rosterDebt.size) {
      const missing = [...rosterDebt].some(
        (asked) => !ctx.roster.tasks.some((t) => t && t.id === asked),
      );
      rosterDebt.clear();
      if (missing) void readRoster(id);
    }
  }
  // #230. One run's transition as the daemon pushed it, in place of the
  // re-read. The wire carries taskId, kind, status and runtimeMs and nothing
  // else, so a frame can move a row the read drew but cannot draw one it
  // never listed: the label, command and exit code exist only in the read.
  function noteTaskChanged(d) {
    const f = d && typeof d === 'object' ? d : null;
    if (!f || typeof f.taskId !== 'string' || !f.taskId) return;
    if (typeof f.status !== 'string' || !f.status) return;
    if (!ctx.roster.sessionId || f.sessionId !== ctx.roster.sessionId) return;
    const ms =
      typeof f.runtimeMs === 'number' && Number.isFinite(f.runtimeMs)
        ? f.runtimeMs
        : null;
    if (
      typeof agentsOn === 'function' &&
      agentsOn() &&
      (!f.kind || f.kind === 'agent') &&
      typeof agentsSchedule === 'function'
    ) {
      agentsSchedule(150);
    }
    taskFrames.set(f.taskId, { at: Date.now(), status: f.status, ms });
    // Before the first read there is nothing to move, and the read already
    // in flight answers later than this frame, so it carries the newer word.
    if (!ctx.roster.listed) return;
    if (patchRosterRow(f.taskId)) {
      renderStatusLine();
      renderRunsBody();
      return;
    }
    if (taskFrameAsked.has(f.taskId)) return; // its one read is already spent
    taskFrameAsked.add(f.taskId);
    if (ctx.rosterReading) rosterDebt.add(f.taskId);
    else void readRoster(ctx.roster.sessionId);
  }
  // A row's seconds, on the clock that owns it. The watched session's rows
  // grow between verdicts; a one-off read of a typed id is a snapshot and
  // stays exactly what the daemon said.
  function rowElapsed(id, t) {
    if (id !== ctx.roster.sessionId) {
      return t && typeof t.runtimeMs === 'number' ? t.runtimeMs : 0;
    }
    return rosterElapsed(t);
  }
  function syncRosterForSession() {
    const sid = ctx.watchedSessionId || null;
    if (ctx.roster.sessionId === sid) return;
    ctx.roster = { sessionId: sid, tasks: [], listed: false, failed: false, why: '' };
    ctx.rosterReading = false;
    turnWasRunning = false;
    resetTaskFrames();
    ctx.runsSubject = sid;
    renderRunsBody();
    if (sid && token()) void readRoster(sid);
  }
  // Called from the status line, which redraws whenever a turn starts or
  // ends. A turn closing is the moment a background run can outlive it, so
  // that transition asks once; what it does not ask about arrives on
  // `task_changed`, which is why the tick below no longer reads at all.
  function rosterOnStatus(running) {
    syncRosterForSession();
    if (running === turnWasRunning) return;
    turnWasRunning = running;
    if (!running && ctx.roster.sessionId && token()) void readRoster(ctx.roster.sessionId);
  }
  // The beat drives clocks, not fetches. #230 retired the re-read: a run
  // installing or settling says so on the stream, so the only work left
  // here is to redraw the elapsed figures that grow between verdicts.
  function statusTick() {
    if (rosterLive().length) renderRunsBody();
    renderStatusLine();
  }
  function shortModel(name) {
    // A provider path or a route hash is the model's id, not its name; the
    // last segment is what a reader recognises on a 390px line.
    const n = String(name || '');
    const tail = n.split('/').pop();
    return tail || n;
  }
  function renderStatusLine() {
    const btn = $('h1-status');
    if (!btn) return;
    const running = turnRunning();
    if (running && !runStartedAt) runStartedAt = Date.now();
    if (!running) runStartedAt = 0;
    let state = 'idle';
    let word = 'idle';
    // #186: only a card still waiting counts; one folded to its
    // confirming line has been answered.
    const pin = pinnedCard();
    if (!ctx.gatewayOk) {
      state = 'off';
      word = 'gateway unreachable';
    } else if (!ctx.watchedSessionId) {
      state = 'none';
      word = 'no conversation';
    } else if (
      typeof daemonSessionDead === 'object' &&
      daemonSessionDead &&
      daemonSessionDead.has(ctx.watchedSessionId)
    ) {
      state = 'off';
      word =
        (typeof sessionErrors === 'object' &&
          sessionErrors &&
          sessionErrors.get(ctx.watchedSessionId)) ||
        'daemon issue';
    } else if (
      $('reconnect') &&
      $('reconnect').style.display !== 'none'
    ) {
      state = 'off';
      word = 'disconnected';
    } else if (pin) {
      state = 'wait';
      word = pin.kind === 'question' ? 'asking you' : 'waiting for you';
    } else if (running) {
      state = 'run';
      const secs = Math.floor((Date.now() - runStartedAt) / 1000);
      word = 'running ' + h1Clock(secs);
    } else if (rosterRunning().length > 0) {
      // #223. Below `run` on purpose: an open turn already holds the
      // reader, and its clock is the more urgent fact. The count stays
      // readable in the task list either way.
      state = 'bg';
      word = rosterWord();
    } else if (
      typeof agentsOn === 'function' &&
      agentsOn() &&
      typeof agentsRunningCount === 'function' &&
      agentsRunningCount() > 0
    ) {
      state = 'bg';
      word = agentsBgWord();
    } else if (
      typeof agentsOn === 'function' &&
      agentsOn() &&
      typeof agentsPausedCount === 'function' &&
      agentsPausedCount() > 0
    ) {
      state = 'paused';
      word = agentsPausedWord();
    }
    if (btn.dataset.state !== state) {
      btn.dataset.state = state;
      if (typeof paintRowMarks === 'function') paintRowMarks();
      if (typeof renderLiveStrip === 'function') renderLiveStrip();
    }
    h1Text($('h1-state'), word);
    // #190: a context with no model named prints `no model`, muted, so
    // the line still has a model field and it reads as an absence.
    const modelEl = $('h1-model');
    const modelShort = ctx.ctxInfo ? shortModel(ctx.ctxInfo.modelName) : '';
    h1Text(modelEl, ctx.ctxInfo ? modelShort || 'no model' : '');
    modelEl.classList.toggle('none', !!ctx.ctxInfo && !modelShort);
    h1Text($('footer-tps'), tpsText());
    h1Text($('h1-tokens'), fillText());
    h1Text($('h1-mode'), ctx.ctxInfo ? ctx.ctxInfo.modeName || '' : '');
    renderRunControls(running);
    agentsOnStatus(running); // #110: the chip, and a read as a turn starts or ends
    rosterOnStatus(running); // #222: the roster read as a turn starts or ends
    syncPromptPlaceholder();
    syncTurnPoll();
    h1Text($('turn-elapsed'), h1Clock(turnLiveSecs()));
    // One interval, not two. The roster needs the same one-second beat the
    // run clock already uses, but it needs it after the turn has closed,
    // which is the only case the clock on its own would never cover: a
    // background run is by definition work with no turn open. So the
    // clock's lifetime is widened to the roster rather than duplicated.
    const tickWanted =
      running ||
      rosterPollWanted() ||
      (typeof agentsOn === 'function' &&
        agentsOn() &&
        typeof agentsRunningCount === 'function' &&
        agentsRunningCount() > 0);
    if (tickWanted && !runClock) {
      runClock = setInterval(statusTick, 1000);
    } else if (!tickWanted && runClock) {
      clearInterval(runClock);
      runClock = null;
    }
  }
  function h1Text(el, text) {
    if (el && el.textContent !== text) el.textContent = text;
  }
  function h1Clock(secs) {
    return secs < 60
      ? secs + 's'
      : Math.floor(secs / 60) + 'm' + String(secs % 60).padStart(2, '0') + 's';
  }
  // #184. Stop takes Send's place while a turn runs, and Queue (#70) sits
  // beside it, since Send is held for the whole turn on purpose. A turn
  // started somewhere else (another window, the laptop) counts too: Send
  // would only be refused there, so the reader is offered the queue.
  function renderRunControls(running) {
    $('send').hidden = running;
    $('cancel-turn').hidden = !running;
    $('queue').hidden = !running;
  }
  // #186: the status line follows the cards through syncPinnedCards, which
  // every add, retire and drop calls, so it no longer watches #cards.

  // #184. The sheet opens in place under the status line and pushes the
  // transcript down rather than covering it. #188: in the pane layout it
  // is the right-hand pane instead, which More and a panel also open in,
  // so opening it shuts them.
  function setSheetOpen(open) {
    const sheet = $('h1-sheet');
    if (sheet.hidden === !open) return;
    sheet.hidden = !open;
    // On the phone layout the strip stacks above the sheet, so while the
    // sheet is open it steps aside to its chip instead of holding space
    // over the dropdown. The pane layout puts the sheet beside the strip,
    // where it cannot cover it, so there the strip stays as the user left
    // it.
    if (!paneLayout()) {
      ctx.liveStripSheetPause = open;
      renderLiveStrip();
    }
    $('h1-status').setAttribute('aria-expanded', String(open));
    syncTurnPoll(); // #131: starts with the sheet, stops when it shuts
    if (!open) return;
    closeH1Menu(false);
    if (paneLayout()) setMoreOpen(false);
    void readHostActions(); // #192: read as it opens, not on a timer
    void readHostTabs(); // #212: and the tab line with it
  }
  $('h1-status').addEventListener('click', () =>
    setSheetOpen($('h1-sheet').hidden),
  );
  function closeSheetToStatus() {
    setSheetOpen(false);
    $('h1-status').focus({ preventScroll: true });
  }
  $('h1-sheet-close').addEventListener('click', closeSheetToStatus);
  $('h1-sheet').addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    closeSheetToStatus();
  });
  // #188. In the pane layout the chat stays beside the pane, so focus can
  // be on what opened it rather than in it: the status line keeps focus
  // when it opens the sheet, and a pointer click can leave it on nothing.
  // Escape from there shuts the pane on top and hands focus back to its
  // opener, the way Escape inside it does. Keys the page has already
  // spent (a menu, a field, a dialog) are left alone, and so is focus in
  // the chat's own controls: Escape in the composer does not reach across
  // to a pane.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented || !paneLayout()) return;
    if ($('app-body').hidden || document.querySelector('dialog[open]')) return;
    const at = e.target;
    const opener =
      at === document.body ||
      at === document.documentElement ||
      at === $('h1-status') ||
      at === $('h1-more');
    if (!opener) return;
    if (!$('panel-screen').hidden) {
      e.preventDefault();
      closePanel(true);
    } else if (!$('more-screen').hidden) {
      e.preventDefault();
      setMoreOpen(false);
      $('h1-more').focus({ preventScroll: true });
    } else if (!$('h1-sheet').hidden) {
      e.preventDefault();
      closeSheetToStatus();
    }
  });

  // Model picker (footer model name, issue #52) + model health badges (#319):
  // tapping the name opens a <dialog> listing ctxInfo.availableModels,
  // current one marked. When owner/capable, best-effort fetches
  // GET /rc/daemon/model-health (and /rc/llama-swap residency) so rows show
  // compact health and residency pills without blocking dialog open.
  let modelHealthRoutes = [];
  let modelLlamaSwapModels = [];
  let modelPickerFetchGen = 0;

  function canReadDaemonModelHealth() {
    const rc = ctx.caps && ctx.caps.remoteControl;
    return !!(
      rc &&
      rc.daemonModelHealth === true &&
      rc.ownerScope === true
    );
  }

  function findModelHealthRoute(model, routes) {
    if (!model || !Array.isArray(routes) || routes.length === 0) return null;
    const modelId = typeof model.modelId === 'string' ? model.modelId : '';
    const authType = typeof model.authType === 'string' ? model.authType : '';
    const name = typeof model.name === 'string' ? model.name : '';
    if (modelId && authType) {
      const exactAuth = routes.find(
        (r) => r && r.modelId === modelId && r.authType === authType,
      );
      if (exactAuth) return exactAuth;
    }
    const byId = modelId
      ? routes.filter((r) => r && r.modelId === modelId)
      : [];
    if (byId.length > 0) {
      const preferred = byId.find((r) => r.status && r.status !== 'unknown');
      return preferred || byId[0];
    }
    if (name && name !== modelId) {
      const byName = routes.filter((r) => r && r.modelId === name);
      if (byName.length === 1) return byName[0];
    }
    return null;
  }

  function formatModelHealthBadge(route) {
    if (!route || typeof route !== 'object') return null;
    const status = typeof route.status === 'string' ? route.status : '';
    if (
      status !== 'healthy' &&
      status !== 'degraded' &&
      status !== 'unhealthy'
    ) {
      return null;
    }
    const parts = [status];
    const tps =
      typeof route.outputTokensPerSec === 'number' &&
      Number.isFinite(route.outputTokensPerSec) &&
      route.outputTokensPerSec > 0
        ? route.outputTokensPerSec
        : typeof route.generationTokensPerSec === 'number' &&
            Number.isFinite(route.generationTokensPerSec) &&
            route.generationTokensPerSec > 0
          ? route.generationTokensPerSec
          : null;
    if (tps !== null) {
      const formattedTps =
        tps >= 10 ? String(Math.round(tps)) : tps.toFixed(1);
      parts.push(formattedTps + ' tok/s');
    }
    const ttft =
      typeof route.ttftP50Ms === 'number' &&
      Number.isFinite(route.ttftP50Ms) &&
      route.ttftP50Ms > 0
        ? route.ttftP50Ms
        : null;
    if (ttft !== null) {
      const formattedTtft =
        ttft >= 1000
          ? (ttft / 1000).toFixed(1) + 's TTFT'
          : Math.round(ttft) + 'ms TTFT';
      parts.push(formattedTtft);
    }
    const detailParts = [];
    if (
      typeof route.errorRate === 'number' &&
      Number.isFinite(route.errorRate) &&
      route.errorRate > 0
    ) {
      const pct = Math.round(route.errorRate * 100);
      detailParts.push(pct + '% error rate');
    }
    if (typeof route.note === 'string' && route.note.trim()) {
      detailParts.push(route.note.trim());
    } else if (
      route.lastError &&
      typeof route.lastError === 'object' &&
      typeof route.lastError.message === 'string' &&
      route.lastError.message.trim()
    ) {
      detailParts.push(route.lastError.message.trim());
    } else if (
      route.lastError &&
      typeof route.lastError === 'object' &&
      typeof route.lastError.failureReason === 'string' &&
      route.lastError.failureReason.trim()
    ) {
      detailParts.push(route.lastError.failureReason.trim());
    }
    return {
      status,
      label: parts.join(' · '),
      detail: detailParts.join(' - '),
    };
  }

  function findLlamaSwapResidency(model, swapModels) {
    if (!model || !Array.isArray(swapModels) || swapModels.length === 0) {
      return null;
    }
    const modelId = typeof model.modelId === 'string' ? model.modelId : '';
    const name = typeof model.name === 'string' ? model.name : '';
    const match = swapModels.find((sm) => {
      if (!sm || typeof sm !== 'object') return false;
      if (sm.id === modelId || (name && sm.id === name)) return true;
      if (Array.isArray(sm.aliases)) {
        return (
          (modelId && sm.aliases.includes(modelId)) ||
          (name && sm.aliases.includes(name))
        );
      }
      return false;
    });
    return match ? { loaded: !!match.loaded } : null;
  }

  async function fetchModelPickerMetadata(gen) {
    if (!token()) return;
    const dlg = $('model-picker-dialog');
    const filterInput = $('model-picker-filter');
    const rc = ctx.caps && ctx.caps.remoteControl;
    const isOwner = !!(rc && rc.ownerScope === true);
    const rerenderIfOpen = () => {
      if (gen === modelPickerFetchGen && dlg && dlg.open) {
        renderModelPickerRows(filterInput ? filterInput.value : '');
      }
    };
    if (canReadDaemonModelHealth()) {
      fetch('/rc/daemon/model-health', {
        headers: { Authorization: 'Bearer ' + token() },
      })
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          if (data && Array.isArray(data.routes)) {
            modelHealthRoutes = data.routes;
            rerenderIfOpen();
          }
        })
        .catch(() => {});
    }
    if (isOwner) {
      fetch('/rc/llama-swap', {
        headers: { Authorization: 'Bearer ' + token() },
      })
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          if (data && data.available && Array.isArray(data.models)) {
            modelLlamaSwapModels = data.models;
            rerenderIfOpen();
          }
        })
        .catch(() => {});
    }
  }

  function openModelPicker() {
    if (!ctx.ctxInfo || !ctx.ctxInfo.availableModels || ctx.ctxInfo.availableModels.length === 0) {
      return;
    }
    const dlg = $('model-picker-dialog');
    const filterInput = $('model-picker-filter');
    filterInput.value = '';
    renderModelPickerRows('');
    dlg.showModal();
    filterInput.focus();
    modelPickerFetchGen += 1;
    void fetchModelPickerMetadata(modelPickerFetchGen);
  }

  // Renders #model-picker-rows filtered by a case-insensitive substring
  // match against each model's display name AND its raw modelId (so a
  // hashed `qwen-route:v1:<hash>` entry - unannotated, no friendly name -
  // is still findable by typing part of the hash). Empty query shows
  // everything; no matches shows a message instead of a blank list.
  function renderModelPickerRows(query) {
    const dlg = $('model-picker-dialog');
    const rows = $('model-picker-rows');
    rows.textContent = '';
    const needle = query.trim().toLowerCase();
    const matches = ctx.ctxInfo.availableModels.filter(
      (m) =>
        !needle ||
        m.name.toLowerCase().includes(needle) ||
        m.modelId.toLowerCase().includes(needle),
    );
    if (matches.length === 0) {
      const empty = document.createElement('div');
      empty.textContent = 'No models match.';
      empty.style.padding = '0.6rem 1rem';
      empty.style.color = '#888';
      rows.appendChild(empty);
      return;
    }
    for (const m of matches) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'mp-row';
      const current = m.modelId === ctx.ctxInfo.currentModelId;
      const main = document.createElement('div');
      main.className = 'mp-row-main';
      const nameSpan = document.createElement('span');
      nameSpan.className = 'mp-name';
      nameSpan.textContent = (current ? '✓ ' : '   ') + m.name;
      if (current) nameSpan.style.fontWeight = '600';
      main.appendChild(nameSpan);

      const residency = findLlamaSwapResidency(m, modelLlamaSwapModels);
      const healthRoute = findModelHealthRoute(m, modelHealthRoutes);
      const health = formatModelHealthBadge(healthRoute);
      if (residency || health) {
        const badges = document.createElement('span');
        badges.className = 'mp-badges';
        if (residency) {
          const rPill = document.createElement('span');
          rPill.className =
            'mp-pill ' +
            (residency.loaded
              ? 'mp-residency-loaded'
              : 'mp-residency-unloaded');
          const rDot = document.createElement('span');
          rDot.className = 'mp-dot';
          rPill.appendChild(rDot);
          const rTxt = document.createElement('span');
          rTxt.textContent = residency.loaded ? 'loaded' : 'unloaded';
          rPill.appendChild(rTxt);
          badges.appendChild(rPill);
        }
        if (health) {
          const hPill = document.createElement('span');
          hPill.className = 'mp-pill mp-health-' + health.status;
          if (health.detail) hPill.title = health.detail;
          const hDot = document.createElement('span');
          hDot.className = 'mp-dot';
          hPill.appendChild(hDot);
          const hTxt = document.createElement('span');
          hTxt.textContent = health.label;
          hPill.appendChild(hTxt);
          badges.appendChild(hPill);
        }
        main.appendChild(badges);
      }
      row.appendChild(main);

      if (
        health &&
        health.detail &&
        (health.status === 'degraded' || health.status === 'unhealthy')
      ) {
        const sub = document.createElement('div');
        sub.className = 'mp-subline';
        sub.textContent = health.detail;
        row.appendChild(sub);
      }

      row.addEventListener('click', () => {
        dlg.close();
        if (!current) void switchModel(m.modelId);
      });
      rows.appendChild(row);
    }
  }

  // Approval-mode switcher (task #27): POST /session/:id/approval-mode
  // with {mode, persist}. On 200 the response carries the effective mode
  // plus whether the plan document was dropped out-of-band; on 4xx the
  // select reverts to the previous mode and the daemon's error (owner
  // scope / trust gate) is surfaced in the footer note.
  async function changeApprovalMode(sel, persistCb) {
    const id = ctx.watchedSessionId;
    if (!id) return;
    // #172: the footer, the note and the plan row below are the
    // conversation on screen's; a late answer was writing A's mode there.
    const gen = ctx.switchGen;
    const mode = sel.value;
    const prev = ctx.ctxInfo ? ctx.ctxInfo.currentModeId : mode;
    const setNote = (msg) => {
      const n = $('footer-mode-note');
      if (n) n.textContent = msg;
    };
    setNote('');
    try {
      const res = await fetch(
        '/session/' + encodeURIComponent(id) + '/approval-mode',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + token(),
          },
          body: JSON.stringify({
            mode,
            persist: persistCb ? !!persistCb.checked : false,
          }),
        },
      );
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        if (gen !== ctx.switchGen) return;
        sel.value = prev;
        const detail =
          res.status === 401 || res.status === 403
            ? 'not authorized - needs an owner token'
            : (body.error || 'failed (' + res.status + ')') +
              (body.code ? ' (' + body.code + ')' : '');
        setNote(detail);
        setStatus(detail);
        return;
      }
      const out = await res.json().catch(() => ({}));
      // #182: kept only when the daemon names the mode it is now in, so
      // the page never remembers a mode it merely asked for. #172: kept
      // after a switch too, since it is filed under A's own id and is
      // still true of A.
      if (typeof out.mode === 'string' && out.mode) {
        uiSessionWrite(MODE_NAME, id, out.mode);
      }
      if (gen !== ctx.switchGen) return;
      if (ctx.ctxInfo) {
        ctx.ctxInfo.currentModeId = out.mode || mode;
        const m = (ctx.ctxInfo.availableModes || []).find(
          (x) => x.id === ctx.ctxInfo.currentModeId,
        );
        ctx.ctxInfo.modeName = m ? m.name : ctx.ctxInfo.currentModeId;
        renderFooter();
      }
      if (out.planExitedOutOfBand) {
        addSystem(
          'approval mode left plan - the plan document is no longer enforced',
        );
      }
      setNote(
        'mode: ' +
          (ctx.ctxInfo ? ctx.ctxInfo.modeName : mode) +
          (out.persisted ? ' (persisted)' : ''),
      );
    } catch (err) {
      if (gen !== ctx.switchGen) return;
      sel.value = prev;
      const detail = 'approval mode change failed: ' + err.message;
      setNote(detail);
      setStatus(detail);
    }
  }

  // Model picker (issue #52): POST /session/:id/model with {modelId}.
  // Mirrors changeApprovalMode's structure minus the select-revert (the
  // dialog is already closed by the time this runs, so there's nothing
  // to revert visually) - on 200 the footer and ctxInfo update in
  // place; on failure (or network error) the error is surfaced via the
  // shared status line.
  async function switchModel(modelId) {
    const id = ctx.watchedSessionId;
    if (!id) return;
    const gen = ctx.switchGen; // #172: as changeApprovalMode, above
    try {
      const res = await fetch('/session/' + encodeURIComponent(id) + '/model', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + token(),
        },
        body: JSON.stringify({ modelId }),
      });
      if (gen !== ctx.switchGen) return;
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        if (gen !== ctx.switchGen) return;
        const detail =
          res.status === 401 || res.status === 403
            ? 'not authorized - needs a write-scoped token'
            : (body.error || 'failed (' + res.status + ')') +
              (body.code ? ' (' + body.code + ')' : '');
        setStatus('model switch failed: ' + detail);
        return;
      }
      if (ctx.ctxInfo) {
        ctx.ctxInfo.currentModelId = modelId;
        const m = (ctx.ctxInfo.availableModels || []).find((x) => x.modelId === modelId);
        ctx.ctxInfo.modelName = m ? m.name : modelId;
        renderFooter();
      }
      void fetchContext(id);
    } catch (err) {
      if (gen !== ctx.switchGen) return;
      setStatus('model switch failed: ' + err.message);
    }
  }

  // #278. Reasoning-effort switcher: POST /session/:id/config-option with
  // { configId: 'reasoning_effort', value, persist }.
  async function changeReasoningEffort(sel, persistCb) {
    const id = ctx.watchedSessionId;
    if (!id) return;
    const gen = ctx.switchGen;
    const effort = sel.value;
    const prev = ctx.ctxInfo ? ctx.ctxInfo.currentEffort : effort;
    const setNote = (msg) => {
      const n = $('footer-effort-note');
      if (n) n.textContent = msg;
    };
    setNote('');
    try {
      const res = await fetch(
        '/session/' + encodeURIComponent(id) + '/config-option',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + token(),
          },
          body: JSON.stringify({
            configId: 'reasoning_effort',
            value: effort,
            persist: persistCb ? !!persistCb.checked : false,
          }),
        },
      );
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        if (gen !== ctx.switchGen) return;
        sel.value = prev;
        const detail =
          res.status === 401 || res.status === 403
            ? 'not authorized - needs an owner token to persist'
            : (body.error || 'failed (' + res.status + ')') +
              (body.code ? ' (' + body.code + ')' : '');
        setNote(detail);
        setStatus(detail);
        return;
      }
      const out = await res.json().catch(() => ({}));
      if (gen !== ctx.switchGen) return;
      if (ctx.ctxInfo) {
        if (Array.isArray(out.configOptions)) {
          applyConfigOptionsUpdate(out.configOptions);
        } else {
          ctx.ctxInfo.currentEffort = effort;
          const found = (ctx.ctxInfo.availableEfforts || []).find(
            (x) => x.id === effort,
          );
          ctx.ctxInfo.effortName = found ? found.name : effort;
        }
        uiSessionWrite(EFFORT_NAME, id, ctx.ctxInfo.currentEffort || effort);
        renderFooter();
      }
      setNote(
        'thinking: ' +
          (ctx.ctxInfo ? ctx.ctxInfo.effortName || effort : effort) +
          (out.persisted ? ' (persisted)' : ''),
      );
    } catch (err) {
      if (gen !== ctx.switchGen) return;
      sel.value = prev;
      const detail = 'thinking effort change failed: ' + err.message;
      setNote(detail);
      setStatus(detail);
    }
  }

  // Workspace target, permissions, trust, MCP, and tools live in /ui/modules/panel-permissions.js.
  // Workspace files, editor, memory editor, and folder ops live in /ui/modules/panel-workspace-files.js.
  // #282. Multi-window binary download helper backed by
  // GET /rc/workspace/file/bytes?path=<rel>&offset=<n>. Pages 256 KiB
  // windows up to 50 MiB so files larger than a single read window
  // (PDFs, images, archives, notebooks, Office docs, long markdown/code)
  // download whole rather than truncated at 256 KiB.
  const WORKSPACE_DL_WINDOW_BYTES = 256 * 1024;
  const WORKSPACE_DL_MAX_BYTES = 50 * 1024 * 1024;
  const WORKSPACE_THUMB_MAX_BYTES = 3 * 1024 * 1024;
  const WORKSPACE_THUMB_URL_CAP = 32;
  let workspaceDownloadUrl = null;
  const workspaceThumbUrls = new Map();
  function dropWorkspaceThumbs() {
    workspaceThumbUrls.forEach((p) => {
      void p.then((r) => {
        if (r && r.url) URL.revokeObjectURL(r.url);
      });
    });
    workspaceThumbUrls.clear();
  }
  function clearAssistantFiles() {
    const had = sessionAsstFiles.size > 0;
    sessionAsstFiles.clear();
    dropWorkspaceThumbs();
    if (had && typeof renderStored === 'function') renderStored();
  }
  function inferWorkspaceMime(relPath, explicitMime) {
    const cleanMime = strOr(explicitMime, '').split(';')[0].trim().toLowerCase();
    if (cleanMime) return cleanMime;
    const ext = strOr(relPath, '')
      .split('.')
      .pop()
      .toLowerCase();
    if (WORKSPACE_THUMB_MIMES[ext]) return WORKSPACE_THUMB_MIMES[ext];
    const map = {
      pdf: 'application/pdf',
      csv: 'text/csv',
      md: 'text/markdown',
      json: 'application/json',
      html: 'text/html',
      htm: 'text/html',
      txt: 'text/plain',
      ipynb: 'application/x-ipynb+json',
      zip: 'application/zip',
    };
    return map[ext] || '';
  }
  function safeDownloadLeaf(relPath, fallbackName) {
    const raw =
      strOr(fallbackName, '') ||
      strOr(relPath, '').replace(/\/+$/, '').split('/').pop() ||
      'file';
    const cleaned = raw
      .replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_')
      .replace(/^[.\s]+/, '')
      .slice(0, 120)
      .trim();
    return cleaned || 'file';
  }
  function currentWorkspaceRoot() {
    return (
      ctx.watchedSessionCwd ||
      (ctx.ctxInfo && ctx.ctxInfo.cwd) ||
      orgCwd() ||
      ''
    ).replace(/\/+$/, '');
  }
  function toWorkspaceRelPath(rawPath) {
    let p = strOr(rawPath, '').trim();
    if (!p || p.startsWith('#') || p.startsWith('?')) return '';
    if (/^file:\/\//i.test(p)) {
      try {
        const parsed = new URL(p);
        p = decodeURIComponent(parsed.pathname || '');
      } catch {
        return '';
      }
    } else if (/^[a-z][a-z0-9+.-]*:/i.test(p)) {
      return '';
    }
    p = p.split(/[?#]/)[0];
    const cwd = currentWorkspaceRoot();
    if (p.startsWith('/')) {
      if (cwd && p.startsWith(cwd + '/')) {
        p = p.slice(cwd.length + 1);
      } else {
        return '';
      }
    }
    p = p.replace(/^\.\/+/, '');
    if (
      !p ||
      p === '.' ||
      p.endsWith('/') ||
      p.startsWith('../') ||
      p.includes('/../') ||
      p === '..'
    ) {
      return '';
    }
    return p;
  }
  function resolveMarkdownWorkspaceFile(rawHref, fallbackLabel) {
    if (!daemonHasFeature('workspace_file_read')) return null;
    const raw = strOr(rawHref, '').trim();
    if (!raw) return null;
    const isExplicitLocal =
      /^file:\/\//i.test(raw) || raw.startsWith('/');
    if (!isExplicitLocal && !currentWorkspaceRoot()) return null;
    const rel = toWorkspaceRelPath(raw);
    if (!rel) return null;
    const leaf = rel.split('/').pop() || '';
    if (!isExplicitLocal && !/\.[a-z0-9]{1,10}$/i.test(leaf)) {
      return null;
    }
    const mime = inferWorkspaceMime(rel, '');
    return {
      key: 'ws:' + rel,
      name: safeDownloadLeaf(rel, strOr(fallbackLabel, '') ? leaf : ''),
      workspacePath: rel,
      mimeType: mime,
      kind: WORKSPACE_THUMB_MIMES[leaf.split('.').pop().toLowerCase()]
        ? 'image'
        : 'file',
    };
  }
  function toolResultTextSnippet(result) {
    if (typeof result === 'string') return result;
    if (!Array.isArray(result)) return '';
    const out = [];
    for (const c of result) {
      if (typeof c === 'string') out.push(c);
      else if (
        c &&
        c.type === 'content' &&
        c.content &&
        typeof c.content.text === 'string'
      ) {
        out.push(c.content.text);
      }
    }
    return out.join('\n');
  }
  function resolveToolFiles(item) {
    if (!item || item.kind !== 'tool') return [];
    const out = [];
    const seen = new Set();
    const addSpec = (spec) => {
      if (!spec || !spec.key || seen.has(spec.key)) return;
      seen.add(spec.key);
      out.push(spec);
    };
    if (Array.isArray(item.artifactFiles)) {
      for (const af of item.artifactFiles) {
        if (!af) continue;
        if (af.workspacePath && !daemonHasFeature('workspace_file_read')) {
          continue;
        }
        addSpec(af);
      }
    }
    const inp =
      item.input && typeof item.input === 'object' ? item.input : null;
    const label = strOr(item.label, '');
    const tname = strOr(item.toolName, '').toLowerCase();
    const resText = toolResultTextSnippet(item.result);
    const isDisplayImage =
      tname === 'display_image' ||
      /^(display_image|displayimage)\b/i.test(label);
    // display_image validates the PNG on disk before checking terminal
    // graphics support, so on a headless daemon it may report failed solely
    // because no terminal renderer is attached while the file is valid.
    const statusOk =
      item.status === 'completed' ||
      (isDisplayImage &&
        item.status === 'failed' &&
        /image was not displayed/i.test(resText));
    if (!statusOk || !daemonHasFeature('workspace_file_read')) {
      return out;
    }
    const isRecordArtifact =
      tname === 'record_artifact' ||
      /^(record_artifact|recordartifact|recording artifact)\b/i.test(label);
    const isImageGen =
      tname === 'image_gen' ||
      /^(image_gen|generateimage|generate an image)\b/i.test(label);
    const isPublishArtifact =
      tname === 'artifact' ||
      /^(artifact|publishartifact|publishing artifact from)\b/i.test(label);
    const isEditKind =
      item.toolKind === 'edit' ||
      tname === 'write_file' ||
      tname === 'edit' ||
      tname === 'notebook_edit' ||
      /^(write_file|writefile|edit|notebook_edit|notebookedit|create_file|save_file)\b/i.test(
        label,
      ) ||
      /\b(writing to|wrote|created|updated|edited)\b/i.test(label) ||
      !!(
        inp &&
        (typeof inp.content === 'string' ||
          typeof inp.new_string === 'string' ||
          typeof inp.newText === 'string' ||
          typeof inp.new_source === 'string')
      ) ||
      (Array.isArray(item.result) &&
        item.result.some(
          (c) => c && c.type === 'diff' && typeof c.path === 'string',
        ));
    if (
      !isRecordArtifact &&
      !isDisplayImage &&
      !isImageGen &&
      !isPublishArtifact &&
      !isEditKind
    ) {
      return out;
    }
    let candidate = '';
    if (inp) {
      candidate =
        strOr(inp.workspacePath, '') ||
        strOr(inp.file_path, '') ||
        strOr(inp.notebook_path, '') ||
        strOr(inp.path, '') ||
        strOr(inp.filePath, '') ||
        strOr(inp.target_file, '');
    }
    if (!candidate && Array.isArray(item.locations) && item.locations[0]) {
      candidate = strOr(item.locations[0].path, '');
    }
    if (!candidate && Array.isArray(item.result)) {
      const diff = item.result.find(
        (c) => c && c.type === 'diff' && typeof c.path === 'string',
      );
      if (diff) candidate = diff.path;
    }
    if (!candidate && isImageGen && resText) {
      const m = /saved to \*?\*?([^\s*]+)\*?\*?/i.exec(resText);
      if (m) candidate = m[1].replace(/\.$/, '');
    }
    const rel = toWorkspaceRelPath(candidate);
    if (rel) {
      const leaf = rel.split('/').pop() || rel;
      const givenTitle =
        isRecordArtifact && inp ? strOr(inp.title, '') : '';
      const mime = inferWorkspaceMime(
        rel,
        inp ? strOr(inp.mimeType, '') : '',
      );
      const size =
        inp && typeof inp.sizeBytes === 'number' && inp.sizeBytes >= 0
          ? inp.sizeBytes
          : 0;
      addSpec({
        key: 'ws:' + rel,
        name:
          givenTitle && /\.[a-z0-9]{1,10}$/i.test(givenTitle)
            ? givenTitle
            : leaf,
        workspacePath: rel,
        mimeType: mime,
        size: size,
        kind:
          (inp && strOr(inp.kind, '')) ||
          (WORKSPACE_THUMB_MIMES[leaf.split('.').pop().toLowerCase()]
            ? 'image'
            : 'file'),
      });
    }
    return pairHtmlSpecsInList(out);
  }
  function isHtmlArtifactSpec(spec) {
    if (!spec || typeof spec !== 'object') return false;
    return (
      spec.kind === 'html' ||
      spec.mimeType === 'text/html' ||
      !!spec.snapshotId ||
      /\.html?$/i.test(strOr(spec.workspacePath, '') || strOr(spec.name, ''))
    );
  }
  function htmlPairStem(spec) {
    if (!isHtmlArtifactSpec(spec)) return '';
    const raw =
      strOr(spec.workspacePath, '') || strOr(spec.name, '');
    const leaf = raw.replace(/\/+$/, '').split('/').pop() || raw;
    return leaf
      .replace(/\.html?$/i, '')
      .trim()
      .toLowerCase();
  }
  function mergePairedHtmlSpec(existing, incoming) {
    const snap = incoming.snapshotId ? incoming : existing;
    const file = incoming.workspacePath ? incoming : existing;
    return {
      ...existing,
      ...incoming,
      key: snap.snapshotId ? 'art:' + snap.snapshotId : incoming.key || existing.key,
      artifactId: snap.artifactId || incoming.artifactId || existing.artifactId || '',
      snapshotId: snap.snapshotId || '',
      workspacePath: file.workspacePath || '',
      name:
        strOr(snap.name, '') ||
        strOr(file.name, '') ||
        safeDownloadLeaf(file.workspacePath || 'preview.html'),
      mimeType: 'text/html',
      kind: 'html',
      size: snap.size || file.size || 0,
    };
  }
  function pairHtmlSpecsInList(list) {
    if (!Array.isArray(list) || list.length < 2) return list;
    const out = [];
    const byStem = new Map();
    for (const spec of list) {
      if (!spec) continue;
      const stem = htmlPairStem(spec);
      if (!stem) {
        out.push(spec);
        continue;
      }
      const prevIdx = byStem.get(stem);
      if (prevIdx !== undefined) {
        const prev = out[prevIdx];
        const prevIsSnap = !!prev.snapshotId;
        const curIsSnap = !!spec.snapshotId;
        if (prevIsSnap !== curIsSnap) {
          out[prevIdx] = mergePairedHtmlSpec(prev, spec);
          continue;
        }
      }
      byStem.set(stem, out.length);
      out.push(spec);
    }
    return out;
  }
  function pairHtmlArtifactInMap(spec, map, model) {
    if (!spec || !map) return spec;
    const stem = htmlPairStem(spec);
    if (!stem) return spec;
    const incomingIsSnap = !!spec.snapshotId;
    for (const [k, existing] of map.entries()) {
      if (!existing || k === spec.key) continue;
      if (htmlPairStem(existing) !== stem) continue;
      const existingIsSnap = !!existing.snapshotId;
      if (existingIsSnap === incomingIsSnap) continue;
      const merged = mergePairedHtmlSpec(existing, spec);
      if (k !== merged.key) {
        map.delete(k);
        if (model && typeof model.removeAssistantFile === 'function') {
          model.removeAssistantFile(k);
        }
      }
      if (spec.key !== merged.key && map.has(spec.key)) {
        map.delete(spec.key);
        if (model && typeof model.removeAssistantFile === 'function') {
          model.removeAssistantFile(spec.key);
        }
      }
      return merged;
    }
    return spec;
  }
  function resolveToolDownloadPath(item) {
    const files = resolveToolFiles(item);
    for (const f of files) {
      if (f && f.workspacePath) return f.workspacePath;
    }
    return '';
  }
  function loadWorkspaceThumb(relPath) {
    const cleanRel = toWorkspaceRelPath(relPath) || strOr(relPath, '').trim();
    if (!cleanRel || !ctx.watchedSessionId || !token()) {
      return Promise.resolve(null);
    }
    const ext = cleanRel.split('.').pop().toLowerCase();
    const mime = WORKSPACE_THUMB_MIMES[ext];
    if (!mime) return Promise.resolve(null);
    const cacheKey = ctx.watchedSessionId + '\n' + cleanRel;
    const cached = workspaceThumbUrls.get(cacheKey);
    if (cached) return cached;
    const sid = ctx.watchedSessionId;
    const pending = (async () => {
      const chunks = [];
      let offset = 0;
      let totalSize = 0;
      while (offset < WORKSPACE_THUMB_MAX_BYTES) {
        let res;
        try {
          res = await fetch(
            wsTargetQuery(
              '/rc/workspace/file/bytes?path=' +
                encodeURIComponent(cleanRel) +
                '&offset=' +
                offset +
                '&maxBytes=' +
                WORKSPACE_DL_WINDOW_BYTES,
            ),
            { headers: { Authorization: 'Bearer ' + token() } },
          );
        } catch {
          return null;
        }
        if (!res.ok || ctx.watchedSessionId !== sid) return null;
        const data = await res.json().catch(() => null);
        if (!data || ctx.watchedSessionId !== sid) return null;
        if (
          typeof data.sizeBytes === 'number' &&
          data.sizeBytes > WORKSPACE_THUMB_MAX_BYTES
        ) {
          return null;
        }
        const b64 =
          typeof data.contentBase64 === 'string' ? data.contentBase64 : '';
        const bin = b64 ? atob(b64) : '';
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        chunks.push(bytes);
        const returned =
          typeof data.returnedBytes === 'number'
            ? data.returnedBytes
            : bytes.length;
        if (typeof data.sizeBytes === 'number') totalSize = data.sizeBytes;
        offset += returned;
        if (
          !data.truncated ||
          returned <= 0 ||
          (totalSize > 0 && offset >= totalSize)
        ) {
          break;
        }
      }
      if (!chunks.length || ctx.watchedSessionId !== sid) return null;
      return {
        url: URL.createObjectURL(new Blob(chunks, { type: mime })),
        mime,
      };
    })();
    workspaceThumbUrls.set(cacheKey, pending);
    void pending.then((r) => {
      if (!r && workspaceThumbUrls.get(cacheKey) === pending) {
        workspaceThumbUrls.delete(cacheKey);
      }
    });
    while (workspaceThumbUrls.size > WORKSPACE_THUMB_URL_CAP) {
      const oldest = workspaceThumbUrls.keys().next().value;
      const gone = workspaceThumbUrls.get(oldest);
      workspaceThumbUrls.delete(oldest);
      if (gone) {
        void gone.then((r) => {
          if (r && r.url) URL.revokeObjectURL(r.url);
        });
      }
    }
    return pending;
  }
  function registerAssistantFile(spec, renderNow = true) {
    if (!spec || !spec.key) return false;
    const prev = sessionAsstFiles.get(spec.key);
    const merged = prev
      ? {
          ...prev,
          ...spec,
          size: spec.size || spec.sizeBytes || prev.size || 0,
          mimeType: spec.mimeType || prev.mimeType || '',
          artifactId: spec.artifactId || prev.artifactId || '',
          snapshotId: spec.snapshotId || prev.snapshotId || '',
        }
      : {
          ...spec,
          size: spec.size || spec.sizeBytes || 0,
        };
    const changed =
      !prev ||
      prev.name !== merged.name ||
      prev.size !== merged.size ||
      prev.mimeType !== merged.mimeType ||
      prev.artifactId !== merged.artifactId ||
      prev.workspacePath !== merged.workspacePath;
    sessionAsstFiles.set(spec.key, merged);
    if (changed && renderNow && typeof renderStored === 'function') {
      renderStored();
    }
    return changed;
  }
  function noteDiscoveredAssistantFiles(files) {
    if (!Array.isArray(files)) return;
    let any = false;
    for (const f of files) {
      if (registerAssistantFile(f, false)) any = true;
    }
    if (any && typeof renderStored === 'function') renderStored();
  }
  function noteAssistantFilesFromRow(item) {
    if (!item) return;
    let any = false;
    if (item.kind === 'tool') {
      for (const f of resolveToolFiles(item)) {
        if (registerAssistantFile(f, false)) any = true;
      }
    } else if (item.kind === 'file' && item.file) {
      if (registerAssistantFile(item.file, false)) any = true;
    } else if (item.kind === 'image' && item.data) {
      const ext = String(item.mime || 'image/png')
        .split('/')[1]
        .replace('jpeg', 'jpg');
      if (
        registerAssistantFile(
          {
            key: 'inline:' + item.id,
            name: 'assistant-image.' + (ext || 'png'),
            mimeType: item.mime || 'image/png',
            size: item.bytes || 0,
            kind: 'image',
            data: item.data,
          },
          false,
        )
      ) {
        any = true;
      }
    } else if (item.kind === 'asst' && Array.isArray(item.parts)) {
      item.parts.forEach((p, idx) => {
        if (!p) return;
        const rel = p.uri ? toWorkspaceRelPath(p.uri) : '';
        const key =
          (rel ? 'ws:' + rel : '') ||
          (p.attachmentId ? 'att:' + p.attachmentId : '') ||
          (p.uri ? 'uri:' + p.uri : '') ||
          'part:' + item.id + ':' + idx;
        if (
          registerAssistantFile(
            {
              key,
              name: p.name || (rel ? rel.split('/').pop() : 'file'),
              workspacePath: rel,
              uri: p.uri || '',
              attachmentId: p.attachmentId || '',
              mimeType: p.mimeType || inferWorkspaceMime(rel, ''),
              size: p.size || 0,
              kind: p.kind || 'file',
              data: p.data,
              textData: p.textData,
            },
            false,
          )
        ) {
          any = true;
        }
      });
    }
    if (any && typeof renderStored === 'function') renderStored();
  }
  function rebuildAssistantFilesFromTranscript() {
    sessionAsstFiles.clear();
    for (const item of transcriptModel.items) {
      noteAssistantFilesFromRow(item);
    }
    if (typeof renderStored === 'function') renderStored();
  }
  async function downloadWorkspaceFileBytes(relPath, fallbackName) {
    const cleanRel = toWorkspaceRelPath(relPath) || strOr(relPath, '').trim();
    if (!cleanRel) {
      return { ok: false, error: 'Missing workspace file path.' };
    }
    const name = safeDownloadLeaf(cleanRel, fallbackName);
    const q = typeof window.qwen === 'object' ? window.qwen : null;
    if (q && typeof q.downloadWorkspaceFile === 'function') {
      try {
        const ws =
          ctx.watchedSessionCwd ||
          (ctx.ctxInfo && ctx.ctxInfo.cwd) ||
          orgCwd() ||
          null;
        const r = await q.downloadWorkspaceFile({
          path: cleanRel,
          workspace: ws,
          filename: name,
        });
        if (r && r.ok) {
          return {
            ok: true,
            name: strOr(r.filename, name),
            sizeBytes: typeof r.sizeBytes === 'number' ? r.sizeBytes : 0,
            nativeSaved: true,
          };
        }
      } catch {
        // Fall back to standard browser fetch + Blob download below.
      }
    }
    const chunks = [];
    let offset = 0;
    let totalSize = 0;
    while (offset < WORKSPACE_DL_MAX_BYTES) {
      let res;
      try {
        res = await fetch(
          wsTargetQuery(
            '/rc/workspace/file/bytes?path=' +
              encodeURIComponent(cleanRel) +
              '&offset=' +
              offset +
              '&maxBytes=' +
              WORKSPACE_DL_WINDOW_BYTES,
          ),
          { headers: { Authorization: 'Bearer ' + token() } },
        );
      } catch (err) {
        return {
          ok: false,
          error: err && err.message ? err.message : String(err),
        };
      }
      if (!res.ok) {
        const e = await res.json().catch(() => ({}));
        return { ok: false, error: wsFilesErrorText(res.status, e) };
      }
      const data = await res.json().catch(() => ({}));
      const b64 =
        typeof data.contentBase64 === 'string' ? data.contentBase64 : '';
      const bin = b64 ? atob(b64) : '';
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      chunks.push(bytes);
      const returned =
        typeof data.returnedBytes === 'number'
          ? data.returnedBytes
          : bytes.length;
      if (typeof data.sizeBytes === 'number') totalSize = data.sizeBytes;
      offset += returned;
      if (!data.truncated || returned <= 0 || (totalSize > 0 && offset >= totalSize)) {
        break;
      }
    }
    if (workspaceDownloadUrl) URL.revokeObjectURL(workspaceDownloadUrl);
    workspaceDownloadUrl = URL.createObjectURL(
      new Blob(chunks, { type: 'application/octet-stream' }),
    );
    const link = document.createElement('a');
    link.href = workspaceDownloadUrl;
    link.download = name;
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    link.remove();
    return {
      ok: true,
      name,
      sizeBytes: totalSize || offset,
    };
  }
  function triggerByteStreamDownload(bytesOrChunks, fallbackName, explicitMime) {
    const name = safeDownloadLeaf('', fallbackName || 'file');
    const parts = Array.isArray(bytesOrChunks)
      ? bytesOrChunks
      : [bytesOrChunks];
    let total = 0;
    for (const p of parts) total += p.byteLength || p.length || 0;
    const q = typeof window.qwen === 'object' ? window.qwen : null;
    if (q && typeof q.saveBase64File === 'function' && total <= 25 * 1024 * 1024) {
      const merged = new Uint8Array(total);
      let off = 0;
      for (const p of parts) {
        const u8 = p instanceof Uint8Array ? p : new Uint8Array(p);
        merged.set(u8, off);
        off += u8.byteLength;
      }
      let bin = '';
      const step = 0x8000;
      for (let i = 0; i < merged.length; i += step) {
        bin += String.fromCharCode(...merged.subarray(i, i + step));
      }
      return q
        .saveBase64File({
          dataBase64: btoa(bin),
          filename: name,
          mimeType: strOr(explicitMime, 'application/octet-stream'),
        })
        .then(
          (r) => ({
            ok: true,
            name: (r && strOr(r.filename, '')) || name,
            sizeBytes: total,
            nativeSaved: true,
          }),
          () => ({ ok: false, error: 'Native save failed.' }),
        );
    }
    if (workspaceDownloadUrl) URL.revokeObjectURL(workspaceDownloadUrl);
    workspaceDownloadUrl = URL.createObjectURL(
      new Blob(parts, { type: 'application/octet-stream' }),
    );
    const link = document.createElement('a');
    link.href = workspaceDownloadUrl;
    link.download = name;
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    link.remove();
    return Promise.resolve({ ok: true, name, sizeBytes: total });
  }
  async function downloadAssistantSpecBytes(spec) {
    if (!spec) return { ok: false, error: 'Missing file metadata.' };
    if (spec.workspacePath) {
      return downloadWorkspaceFileBytes(spec.workspacePath, spec.name);
    }
    if (spec.snapshotId && ctx.watchedSessionId) {
      if (!artifactsCanOpen()) {
        return {
          ok: false,
          error: 'Opening a saved webpage needs a token that can write.',
        };
      }
      try {
        const res = await fetch(
          '/session/' +
            encodeURIComponent(ctx.watchedSessionId) +
            '/artifacts/' +
            encodeURIComponent(spec.snapshotId) +
            '/content',
          { headers: { Authorization: 'Bearer ' + token() } },
        );
        if (!res.ok) {
          const e = await res.json().catch(() => ({}));
          return { ok: false, error: artOpenRefusal(res.status, e) };
        }
        const buf = await res.arrayBuffer();
        const dispName = artFileName(
          { id: spec.snapshotId, title: spec.name },
          res.headers.get('Content-Disposition'),
        );
        return triggerByteStreamDownload(new Uint8Array(buf), dispName);
      } catch (err) {
        return {
          ok: false,
          error: err && err.message ? err.message : String(err),
        };
      }
    }
    if (spec.attachmentId && ctx.watchedSessionId) {
      try {
        const res = await fetch(
          '/session/' +
            encodeURIComponent(ctx.watchedSessionId) +
            '/attachments/' +
            encodeURIComponent(spec.attachmentId),
          { headers: { Authorization: 'Bearer ' + token() } },
        );
        const body = await res.json().catch(() => null);
        if (!res.ok || !body || typeof body.data !== 'string') {
          return {
            ok: false,
            error: describeFailure(res, body, 'downloading file'),
          };
        }
        const bytes = Uint8Array.from(atob(body.data), (c) =>
          c.charCodeAt(0),
        );
        return triggerByteStreamDownload(bytes, spec.name || spec.attachmentId);
      } catch (err) {
        return {
          ok: false,
          error: err && err.message ? err.message : String(err),
        };
      }
    }
    if (typeof spec.data === 'string' && spec.data) {
      try {
        const bytes = Uint8Array.from(atob(spec.data), (c) =>
          c.charCodeAt(0),
        );
        return triggerByteStreamDownload(bytes, spec.name || 'file');
      } catch {
        return { ok: false, error: 'File bytes could not be decoded.' };
      }
    }
    if (typeof spec.textData === 'string') {
      const enc = new TextEncoder().encode(spec.textData);
      return triggerByteStreamDownload(enc, spec.name || 'file.txt');
    }
    return { ok: false, error: 'File is not downloadable.' };
  }
  async function doDownloadAssistantFile(spec, item) {
    if (!spec) return;
    const stateKey = spec.key || spec.workspacePath || spec.name || 'file';
    if (item) {
      const cur = (item.fileDl && item.fileDl[stateKey]) || null;
      if (cur && cur.busy) return;
      if (!item.fileDl) item.fileDl = {};
      item.fileDl[stateKey] = { busy: true, note: '' };
      transcriptModel.touch(item);
    }
    const r = await downloadAssistantSpecBytes(spec);
    if (item) {
      if (!item.fileDl) item.fileDl = {};
      item.fileDl[stateKey] = {
        busy: false,
        note: r.ok
          ? 'Downloaded ' +
            r.name +
            (r.sizeBytes > 0 ? ' (' + formatBytes(r.sizeBytes) + ')' : '')
          : 'Download failed: ' + r.error,
      };
      transcriptModel.touch(item);
    }
  }
  async function doDownloadToolFile(item, relPath) {
    return doDownloadAssistantFile(
      {
        key: 'ws:' + relPath,
        name: safeDownloadLeaf(relPath),
        workspacePath: relPath,
      },
      item,
    );
  }

  // Sandboxed HTML artifact preview dialog (#321) lives in /ui/modules/html-preview.js.

  // A 422 binary_file is the daemon's cue that the path is not text, and
  // GET /rc/workspace/file/bytes is the answer. Offered as a download
  // rather than pasted into the page as base64.
  // (continued in /ui/modules/panel-workspace-files.js)
  // A usage-bearing frame (_meta.usage) updates the live token counts. The
  // footer only shows once we know a model, so an early usage frame is kept.
  function updateLiveTokens(usage, meta) {
    if (!usage) return;
    const i = usage.inputTokens;
    const o = usage.outputTokens;
    const th = usage.thoughtTokens;
    let changed = false;
    if (typeof i === 'number' && i >= 0 && i !== ctx.liveIn) {
      ctx.liveIn = i;
      changed = true;
    }
    if (typeof o === 'number' && o >= 0) {
      if (o !== ctx.liveOut) {
        ctx.liveOut = o;
        changed = true;
      }
      const serverDurationMs =
        meta && typeof meta.durationMs === 'number' && meta.durationMs > 0
          ? meta.durationMs
          : 0;
      if (!ctx.insideReplay && serverDurationMs > 0) {
        const roundTokens =
          o + (typeof th === 'number' && th > 0 ? th : 0);
        if (roundTokens > 0) {
          const streamSpanMs =
            tpsState.burstStartAt > 0
              ? Math.max(0, tpsState.burstLastAt - tpsState.burstStartAt)
              : 0;
          const charTokens = Math.round(tpsState.burstChars / 4);
          const useStreamSpan =
            streamSpanMs >= 250 &&
            charTokens > 0 &&
            roundTokens <= charTokens * 1.25 &&
            tpsState.burstChars > tpsState.burstFirstChars;
          if (useStreamSpan) {
            const postFirstFraction =
              (tpsState.burstChars - tpsState.burstFirstChars) /
              tpsState.burstChars;
            const postFirstTokens = Math.max(
              1,
              roundTokens * postFirstFraction,
            );
            tpsState.lastRate = postFirstTokens / (streamSpanMs / 1000);
          } else {
            tpsState.lastRate = roundTokens / (serverDurationMs / 1000);
          }
          tpsState.burstStartAt = 0;
          tpsState.burstLastAt = 0;
          tpsState.burstFirstChars = 0;
          tpsState.burstChars = 0;
          tpsState.stepStartAt = Date.now();
          scheduleTpsRender();
          changed = true;
        }
      }
    }
    if (changed && ctx.ctxInfo) renderFooter();
  }

  function parseReasoningOption(configOptions) {
    if (!Array.isArray(configOptions)) {
      return { currentEffort: '', effortName: '', availableEfforts: [] };
    }
    const opt = configOptions.find(
      (o) =>
        o &&
        typeof o === 'object' &&
        (o.id === 'reasoning_effort' || o.id === 'thought_level'),
    );
    if (!opt) {
      return { currentEffort: '', effortName: '', availableEfforts: [] };
    }
    const rawOpts = Array.isArray(opt.options) ? opt.options : [];
    const availableEfforts = rawOpts
      .flatMap((c) =>
        c && typeof c === 'object'
          ? 'value' in c
            ? [c]
            : Array.isArray(c.options)
              ? c.options
              : []
          : [],
      )
      .filter((c) => c && typeof c.value === 'string' && c.value)
      .map((c) => ({
        id: c.value,
        name: clean(c.name || c.value),
      }));
    const currentEffort =
      typeof opt.currentValue === 'string' ? opt.currentValue : '';
    const found = availableEfforts.find((x) => x.id === currentEffort);
    const effortName = found ? found.name : currentEffort;
    return {
      currentEffort,
      effortName: clean(effortName),
      availableEfforts,
    };
  }

  function applyConfigOptionsUpdate(configOptions) {
    if (!ctx.ctxInfo || !Array.isArray(configOptions)) return;
    const parsed = parseReasoningOption(configOptions);
    ctx.ctxInfo.currentEffort = parsed.currentEffort;
    ctx.ctxInfo.effortName = parsed.effortName;
    ctx.ctxInfo.availableEfforts = parsed.availableEfforts;
  }

  // Pull the current model name and approval mode out of the daemon's
  // context status, defensively (state.* is opaque across the boundary).
  // The real shape is `models.currentModelId` (a string) plus
  // `models.availableModels` (an array of `{modelId, name, description,
  // _meta}`, no per-item `isCurrent` flag). Setups with no model list
  // yet may leave the name unknown until a `model_switched` frame
  // arrives.
  function parseContext(rawCtx) {
    const cwd = (rawCtx && rawCtx.workspaceCwd) || '';
    const st = (rawCtx && rawCtx.state) || {};
    const models = st.models || {};
    const availableModels = (models.availableModels || [])
      .filter((m) => m && typeof m.modelId === 'string')
      .map((m) => ({
        modelId: m.modelId,
        name: clean(m.name || m.modelId),
        authType:
          typeof m.authType === 'string'
            ? m.authType
            : m._meta && typeof m._meta.authType === 'string'
              ? m._meta.authType
              : '',
      }));
    const currentModelId =
      typeof models.currentModelId === 'string' ? models.currentModelId : '';
    const current = availableModels.find((m) => m.modelId === currentModelId);
    // #190: empty when the daemon names no model. The places that print it
    // say `no model` themselves, muted, because the old parenthetical
    // (`model unknown until switched`) cut to `(model …` on a 390px status
    // line and read as a broken name rather than an absent one.
    const modelName = current ? current.name : currentModelId;
    const modes = st.modes || {};
    const found = (modes.availableModes || []).find(
      (x) => x && x.id === modes.currentModeId,
    );
    const modeName = found ? found.name : modes.currentModeId || '';
    const effort = parseReasoningOption(st.configOptions);
    return {
      modelName: clean(modelName),
      availableModels,
      currentModelId,
      modeName: clean(modeName),
      currentModeId:
        typeof modes.currentModeId === 'string' ? modes.currentModeId : '',
      availableModes: (modes.availableModes || [])
        .filter((m) => m && typeof m.id === 'string')
        .map((m) => ({ id: m.id, name: clean(m.name || m.id) })),
      currentEffort: effort.currentEffort,
      effortName: effort.effortName,
      availableEfforts: effort.availableEfforts,
      cwd: clean(cwd),
    };
  }

  async function fetchContext(id) {
    if (!id || !token()) return;
    // #172: A's model, modes and folder were landing in B's footer and
    // pickers, and its folder could retarget the workspace controls.
    const gen = ctx.switchGen;
    try {
      const res = await fetch(
        '/session/' + encodeURIComponent(id) + '/context',
        { headers: { Authorization: 'Bearer ' + token() } },
      );
      if (!res.ok) return; // footer stays hidden; not fatal to watching
      const body = await res.json();
      if (gen !== ctx.switchGen) return;
      ctx.ctxInfo = parseContext(body);
      renderFooter();
      // #173: the list spans the current folder and the recent ones, so
      // the folder of the conversation on screen has to be among them, or
      // a conversation opened by a deep link into a folder never listed
      // shows $HOME's rows and not its own.
      if (ctx.ctxInfo.cwd) {
        const unlockedCwd = id === ctx.watchedSessionId && !ctx.watchedSessionCwd;
        if (unlockedCwd) {
          ctx.watchedSessionCwd = ctx.ctxInfo.cwd;
          persistWatch();
        }
        noteWatchedFolder(ctx.ctxInfo.cwd);
        if (unlockedCwd) {
          rebuildAssistantFilesFromTranscript();
          for (const item of transcriptModel.items) {
            if (item.kind === 'tool' || item.kind === 'asst') {
              transcriptModel.touch(item);
            }
          }
        }
      }
      // rc-workspace-scoping (#28): watching a session in a non-default
      // workspace targets the workspace controls at it, but never over a
      // target the reader picked. #173: a target the page itself chose
      // for the last conversation is followed on, to this one's folder or
      // back to the boot workspace, instead of sticking to the first.
      if (
        (ctx.wsTargetCwd === null || ctx.wsTargetAuto) &&
        ctx.ctxInfo.cwd &&
        ctx.caps &&
        ctx.caps.workspaceCwd
      ) {
        setWsTarget(
          ctx.ctxInfo.cwd !== ctx.caps.workspaceCwd ? ctx.ctxInfo.cwd : null,
          true,
        );
      }
    } catch {
      /* transient; leave footer as-is */
    }
  }

  // Pull the live context FILL. Separate from fetchContext because it is a
  // separate daemon route reporting a separate fact, and because it has to
  // be re-read after each turn while the configured state does not.
  // A zero window is not a fill of 0%: an env-configured model with no
  // declared size answers with zeros, so that case leaves ctxUsage null
  // and the footer keeps showing the stream's in/out counts.
  async function fetchContextUsage(id) {
    if (!id || !token()) return;
    const gen = ctx.switchGen; // #172: A's fill must not stand in B's footer
    try {
      const res = await fetch(
        '/session/' + encodeURIComponent(id) + '/context-usage',
        { headers: { Authorization: 'Bearer ' + token() } },
      );
      if (!res.ok) return; // leave the last fill standing; not fatal
      const body = await res.json();
      if (gen !== ctx.switchGen) return;
      const u = (body && body.usage) || {};
      const total = typeof u.totalTokens === 'number' ? u.totalTokens : 0;
      const window =
        typeof u.contextWindowSize === 'number' ? u.contextWindowSize : 0;
      ctx.ctxUsage =
        window > 0
          ? { total, window, estimated: u.isEstimated === true }
          : null;
      if (ctx.ctxInfo) renderFooter();
    } catch {
      /* transient; leave the fill as-is */
    }
  }

  // #131. Read GET /session/:id/turns/current. Only a running or queued turn
  // is kept: an ended one is not "this turn", and `idle` says there is none.
  // A failed read leaves what is drawn, as the fill read does.
  const currentTurnOn = () =>
    !!(ctx.caps && ctx.caps.remoteControl && ctx.caps.remoteControl.currentTurn === true);
  async function readCurrentTurn() {
    const id = ctx.watchedSessionId;
    if (!id || !token() || !currentTurnOn()) return;
    const gen = ctx.switchGen;
    try {
      const res = await fetch(
        '/session/' + encodeURIComponent(id) + '/turns/current',
        { headers: { Authorization: 'Bearer ' + token() } },
      );
      if (!res.ok) return;
      const body = await res.json();
      if (gen !== ctx.switchGen || id !== ctx.watchedSessionId) return;
      const live =
        body && (body.state === 'running' || body.state === 'queued');
      const t0 = live
        ? typeof body.startedAt === 'number'
          ? body.startedAt
          : body.queuedAt
        : undefined;
      if (!live || typeof t0 !== 'number') {
        if (turnLive === null) return;
        turnLive = null;
      } else {
        const readAt = Date.now();
        const hdr = Date.parse(res.headers.get('Date') || '');
        const serverNow = Number.isNaN(hdr) ? readAt : hdr;
        turnLive = {
          sid: id,
          state: body.state,
          promptText:
            typeof body.promptText === 'string' ? body.promptText : '',
          base: Math.max(0, serverNow - t0),
          readAt,
        };
      }
      if (ctx.ctxInfo) renderFooter();
    } catch {
      /* transient; leave the row as-is */
    }
  }
  function turnLiveSecs() {
    return turnLive
      ? Math.floor((turnLive.base + (Date.now() - turnLive.readAt)) / 1000)
      : 0;
  }
  // The poll runs only while the sheet is open and a turn is live here: a
  // closed sheet or an idle conversation costs the daemon nothing.
  function syncTurnPoll() {
    const want =
      currentTurnOn() &&
      !$('h1-sheet').hidden &&
      turnRunning() &&
      !!token();
    if (want && !turnPollTimer) {
      turnPollTimer = setInterval(readCurrentTurn, TURN_POLL_MS);
      void readCurrentTurn();
    } else if (!want && turnPollTimer) {
      clearInterval(turnPollTimer);
      turnPollTimer = null;
    }
    if (!want && turnLive) {
      turnLive = null;
      if (ctx.ctxInfo) renderFooter();
    }
  }

  // Says why the export did not happen. The reason is the useful part:
  // "open it first" is something to act on, a bare "failed" is not.
  function setExportNote(text) {
    const n = $('footer-export-note');
    if (n) n.textContent = text ? ' ' + text : '';
  }

  // Downloads the watched conversation (issue #108). The gateway answers
  // with JSON rather than the file itself, because the token rides in an
  // Authorization header and no anchor can carry one, so the file is
  // rebuilt here from {content, mimeType, filename} and saved with a
  // programmatic click.
  async function exportConversation() {
    const id = ctx.watchedSessionId;
    if (!id || !token()) return;
    const btn = $('footer-export');
    if (btn) btn.disabled = true;
    setExportNote('');
    try {
      const res = await fetch(
        '/session/' + encodeURIComponent(id) + '/export?format=md',
        { headers: { Authorization: 'Bearer ' + token() } },
      );
      const body = await res.json().catch(() => null);
      if (!res.ok || !body) {
        setExportNote(
          body && body.code === 'session_not_loaded'
            ? 'open this conversation first'
            : 'failed (' + String((body && body.code) || res.status) + ')',
        );
        return;
      }
      const blob = new Blob([String(body.content)], {
        type: String(body.mimeType || 'text/markdown'),
      });
      const name = String(body.filename || 'conversation.md');
      // #184, Export or share. On a phone the share sheet is where a file
      // goes next (Notes, a chat, Files), so it is offered first where the
      // browser can hand it a file. A laptop browser can too, and there a
      // sheet in place of the download would be a surprise, so this asks
      // only on a touch screen. A dismissed sheet is the reader's answer
      // and saves nothing; a sheet that fails falls back to the download.
      if (
        window.matchMedia('(pointer: coarse)').matches &&
        typeof navigator.canShare === 'function' &&
        typeof File === 'function'
      ) {
        const file = new File([blob], name, { type: blob.type });
        if (navigator.canShare({ files: [file] })) {
          try {
            await navigator.share({ files: [file], title: name });
            return;
          } catch (e) {
            if (e && e.name === 'AbortError') return;
          }
        }
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      // Revoking on the same tick can cancel the save before the browser
      // has read the blob, so the URL outlives the click.
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    } catch {
      setExportNote('failed (network)');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  // #321/#334: resumable session ZIP bundle download (GET /session/:id/bundle).
  function canExportBundleFiles() {
    return (
      daemonHasFeature('workspace_session_bundle_export_files_v1') ||
      !!(
        ctx.caps &&
        ctx.caps.remoteControl &&
        ctx.caps.remoteControl.sessionBundleExportFiles === true
      )
    );
  }

  function syncBundleExportControls() {
    const cb = $('more-export-include-files');
    const note = $('more-export-files-note');
    if (!cb) return;
    const supported = canExportBundleFiles();
    if (!supported) {
      cb.checked = false;
      cb.disabled = true;
      if (note) {
        note.textContent =
          'Daemon does not support exporting session files (history-only export available).';
        note.hidden = false;
      }
    } else {
      cb.disabled = !ctx.watchedSessionId;
      if (note) {
        note.textContent = '';
        note.hidden = true;
      }
    }
  }

  async function exportSessionBundle() {
    const id = ctx.watchedSessionId;
    if (!id || !token()) return;
    const btn = $('more-export-bundle');
    const note = $('bundle-export-note');
    const cb = $('more-export-include-files');
    const includeFiles = !!(cb && cb.checked && !cb.disabled);
    if (btn) btn.disabled = true;
    if (note) {
      note.textContent = 'Exporting resumable bundle...';
      note.hidden = false;
    }
    try {
      const qs = includeFiles ? '?includeArtifacts=1' : '';
      const res = await fetch(
        '/session/' + encodeURIComponent(id) + '/bundle' + qs,
        { headers: { Authorization: 'Bearer ' + token() } },
      );
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        const reason =
          body && body.code === 'session_not_loaded'
            ? 'Open this conversation first.'
            : 'Export failed: ' +
              String((body && (body.error || body.code)) || res.status);
        if (note) {
          note.textContent = reason;
          note.hidden = false;
        }
        return;
      }
      const blob = await res.blob();
      const disp = res.headers.get('Content-Disposition') || '';
      const m = /filename="([^"]+)"/i.exec(disp);
      const filename = (m && m[1]) || id + '.zip';
      const artifactMode = res.headers.get('X-Bundle-Artifact-Mode');
      const includedRaw = res.headers.get('X-Bundle-Artifacts-Included');
      const totalRaw = res.headers.get('X-Bundle-Artifacts-Total');
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
      if (note) {
        let summaryText =
          'Downloaded ' + filename + ' (' + formatBytes(blob.size) + ').';
        if (artifactMode) {
          const counts =
            includedRaw != null && totalRaw != null
              ? ' (' + includedRaw + '/' + totalRaw + ' included)'
              : '';
          summaryText += ' Files: ' + artifactMode + counts + '.';
        }
        note.textContent = summaryText;
        note.hidden = false;
      }
    } catch (e) {
      if (note) {
        note.textContent =
          'Export failed: ' + (e && e.message ? e.message : 'network error');
        note.hidden = false;
      }
    } finally {
      if (btn) btn.disabled = !ctx.watchedSessionId;
      syncBundleExportControls();
    }
  }
  // ---- Conversation GUID copy & per-conversation daemon controls -------
  const DAEMON_RESTART_CLIENT_TIMEOUT_MS = 70000;
  let convGuidCopiedFor = null;
  let convGuidCopiedTimer = null;
  let daemonRestartArmed = null; // null | 'graceful' | 'force'
  let daemonCtrlBusy = null; // null | 'reload' | 'restart' | 'force' | 'retry-resume'
  let daemonBusyStartedAt = 0;
  let daemonRetryResumeFor = null;
  let daemonNoteText = '';
  let daemonNoteTone = ''; // '' | 'warn' | 'error'
  let daemonNoteFor = null;

  function formatDaemonRestartFailure(res, body) {
    const b = body && typeof body === 'object' ? body : null;
    if (b && b.code === 'workspace_pool_full') {
      const slots = Array.isArray(b.slots) ? b.slots : [];
      const cap = Number.isFinite(b.maxDaemons) ? b.maxDaemons : slots.length;
      if (slots.length > 0) {
        const names = slots.map((s) => {
          const raw =
            s && typeof s.workspaceCwd === 'string' ? s.workspaceCwd : '';
          const parts = raw.replace(/[\\/]+$/, '').split(/[\\/]/);
          const folder = parts[parts.length - 1] || raw || 'workspace';
          if (s.idle) return folder + ' (idle)';
          if (s.state === 'spawning') return folder + ' (starting)';
          const count = Number.isFinite(s.sessionCount) ? s.sessionCount : 0;
          return folder + ' (' + count + ')';
        });
        const next =
          typeof b.next === 'string' && b.next.trim()
            ? b.next.trim()
            : 'End or archive a conversation in one of those folders to free a slot, or raise QWEN_RC_MAX_DAEMONS.';
        return (
          'Pool full (' +
          slots.length +
          '/' +
          cap +
          ' slots: ' +
          names.join(', ') +
          '). ' +
          next
        );
      }
      if (typeof b.next === 'string' && b.next.trim()) {
        return (
          (typeof b.error === 'string' && b.error
            ? b.error
            : 'Workspace daemon pool is full') +
          '. ' +
          b.next.trim()
        );
      }
    }
    if (res && typeof failureDetailLine === 'function') {
      return 'Restart failed: ' + failureDetailLine(res, b);
    }
    return b && typeof b.error === 'string' && b.error
      ? b.error
      : 'Restart failed' + (res && res.status ? ' (' + res.status + ')' : '');
  }

  function formatDaemonRestartOutcome(body, force) {
    const b = body && typeof body === 'object' ? body : {};
    const restarted = b.restarted !== false;
    const recovered = b.recovered === true;
    const timedOut = b.timedOut === true;
    const total = Number.isFinite(b.sessionCount) ? b.sessionCount : 1;
    const resumedCount = Array.isArray(b.resumedSessionIds)
      ? b.resumedSessionIds.length
      : recovered
        ? 1
        : 0;
    const failedCount = Array.isArray(b.failedSessionIds)
      ? b.failedSessionIds.length
      : 0;
    const pendingCount = Array.isArray(b.pendingSessionIds)
      ? b.pendingSessionIds.length
      : 0;
    const siblingDetail =
      total > 1
        ? ' (' +
          resumedCount +
          '/' +
          total +
          ' workspace conversations resumed' +
          (pendingCount > 0 ? ', ' + pendingCount + ' still restoring' : '') +
          (failedCount > 0 ? ', ' + failedCount + ' failed' : '') +
          ')'
        : '';

    if (!restarted) {
      return {
        text: timedOut
          ? 'Restart timed out before the replacement daemon became ready. Tap Restart or Force restart to try again.'
          : 'Replacement daemon did not start. Tap Restart or Force restart to try again.',
        tone: 'error',
        retryResume: false,
      };
    }
    if (!recovered) {
      return {
        text:
          (timedOut
            ? 'Daemon restarted, but restoring this conversation exceeded the route deadline'
            : 'Daemon restarted, but this conversation could not be resumed automatically') +
          siblingDetail +
          '. Tap Retry resume to restore it.',
        tone: 'error',
        retryResume: true,
      };
    }
    return {
      text:
        (force ? 'Daemon force-restarted' : 'Daemon restarted') +
        ' \u00b7 conversation resumed' +
        siblingDetail +
        '.',
      tone: '',
      retryResume: false,
    };
  }

  function currentWatchedSessionId() {
    try {
      return ctx.watchedSessionId || null;
    } catch {
      return null;
    }
  }

  function canRestartSessionDaemon() {
    const rc = ctx.caps && ctx.caps.remoteControl;
    return !!(
      rc &&
      rc.sessionDaemonRestart === true &&
      rc.ownerScope === true
    );
  }

  function canReloadSessionDaemon() {
    return wsmGate('workspaceReload', 'workspace_reload');
  }

  function setDaemonNote(forSid, text, tone = '') {
    daemonNoteFor = forSid || null;
    daemonNoteText = text || '';
    daemonNoteTone = tone || '';
    renderSessionMeta();
  }

  function disarmDaemonRestart(clearNote = false) {
    const wasArmed = daemonRestartArmed !== null;
    daemonRestartArmed = null;
    if (clearNote || (wasArmed && daemonNoteTone === 'warn')) {
      daemonNoteText = '';
      daemonNoteTone = '';
      daemonNoteFor = null;
    }
    renderSessionMeta();
  }

  function syncSessionMetaForSession() {
    const sid = currentWatchedSessionId();
    if (convGuidCopiedFor && convGuidCopiedFor !== sid) {
      convGuidCopiedFor = null;
      if (convGuidCopiedTimer) {
        clearTimeout(convGuidCopiedTimer);
        convGuidCopiedTimer = null;
      }
    }
    disarmDaemonRestart(true);
  }

  function renderSessionMeta() {
    const box = $('h1-session-meta');
    if (!box) return;
    const sid = currentWatchedSessionId();
    const emptyEl = $('h1-sheet-empty');
    if (!sid) {
      box.hidden = true;
      if (emptyEl && !ctx.ctxInfo) emptyEl.hidden = false;
      return;
    }
    box.hidden = false;
    if (emptyEl) emptyEl.hidden = true;

    const guidEl = $('h1-conv-guid');
    if (guidEl) {
      h1Text(guidEl, sid);
      guidEl.title = sid;
    }
    const copyBtn = $('h1-conv-copy');
    if (copyBtn) {
      const copied = convGuidCopiedFor === sid;
      h1Text(copyBtn, copied ? 'Copied' : 'Copy');
      if (copied) copyBtn.dataset.copied = 'true';
      else delete copyBtn.dataset.copied;
    }

    const ctrl = $('h1-daemon-ctrl');
    if (!ctrl) return;
    const restartOk = canRestartSessionDaemon();
    const reloadOk = canReloadSessionDaemon();
    if (!restartOk && !reloadOk) {
      ctrl.hidden = true;
      if (daemonRestartArmed !== null) daemonRestartArmed = null;
      return;
    }
    if (!restartOk && daemonRestartArmed !== null) {
      daemonRestartArmed = null;
    }
    ctrl.hidden = false;

    const btnReload = $('h1-daemon-reload');
    const btnRestart = $('h1-daemon-restart');
    const btnForce = $('h1-daemon-force');
    const btnRetryResume = $('h1-daemon-retry-resume');
    const btnConfirm = $('h1-daemon-confirm');
    const btnCancel = $('h1-daemon-cancel');
    const noteEl = $('h1-daemon-note');

    const armed = daemonRestartArmed;
    const busy = daemonCtrlBusy;
    const elapsedSec =
      busy && daemonBusyStartedAt > 0
        ? Math.max(0, Math.floor((Date.now() - daemonBusyStartedAt) / 1000))
        : 0;
    const elapsedSuffix = busy && elapsedSec > 0 ? ' (' + elapsedSec + 's)' : '';

    if (armed && !busy) {
      btnReload.hidden = true;
      btnRestart.hidden = true;
      btnForce.hidden = true;
      if (btnRetryResume) btnRetryResume.hidden = true;
      btnConfirm.hidden = false;
      btnCancel.hidden = false;
      btnConfirm.disabled = false;
      btnCancel.disabled = false;
      btnConfirm.classList.toggle('sm-danger', armed === 'force');
      h1Text(
        btnConfirm,
        armed === 'force' ? 'Confirm force restart' : 'Confirm restart',
      );
    } else {
      btnConfirm.hidden = true;
      btnCancel.hidden = true;
      btnReload.hidden = !reloadOk;
      btnRestart.hidden = !restartOk;
      btnForce.hidden = !restartOk;
      if (btnRetryResume) {
        btnRetryResume.hidden =
          !restartOk ||
          (daemonRetryResumeFor !== sid && busy !== 'retry-resume');
        btnRetryResume.disabled = !!busy;
        h1Text(
          btnRetryResume,
          busy === 'retry-resume'
            ? 'Resuming\u2026' + elapsedSuffix
            : 'Retry resume',
        );
      }
      btnReload.disabled = !!busy;
      btnRestart.disabled = !!busy;
      btnForce.disabled = !!busy;
      h1Text(btnReload, busy === 'reload' ? 'Reloading\u2026' : 'Reload');
      h1Text(
        btnRestart,
        busy === 'restart'
          ? 'Restarting\u2026' + elapsedSuffix
          : 'Restart',
      );
      h1Text(
        btnForce,
        busy === 'force'
          ? 'Force-restarting\u2026' + elapsedSuffix
          : 'Force restart',
      );
    }

    if (noteEl) {
      const showNote = !!daemonNoteText && daemonNoteFor === sid;
      noteEl.hidden = !showNote;
      h1Text(noteEl, showNote ? daemonNoteText : '');
      if (showNote && daemonNoteTone) noteEl.dataset.tone = daemonNoteTone;
      else delete noteEl.dataset.tone;
    }
  }

  $('h1-conv-copy').addEventListener('click', async () => {
    const sid = currentWatchedSessionId();
    if (!sid) return;
    const ok = await copyText(sid);
    if (!ok) {
      setStatus('could not copy conversation id');
      return;
    }
    convGuidCopiedFor = sid;
    if (convGuidCopiedTimer) clearTimeout(convGuidCopiedTimer);
    renderSessionMeta();
    convGuidCopiedTimer = setTimeout(() => {
      if (convGuidCopiedFor === sid) convGuidCopiedFor = null;
      convGuidCopiedTimer = null;
      renderSessionMeta();
    }, 1800);
  });

  $('h1-daemon-reload').addEventListener('click', async () => {
    const sid = currentWatchedSessionId();
    if (!sid || daemonCtrlBusy) return;
    daemonCtrlBusy = 'reload';
    setDaemonNote(sid, 'Reloading workspace settings and tools\u2026');
    const cwd =
      (ctx.ctxInfo && ctx.ctxInfo.cwd) || resolveWatchedSessionCwd(sid) || '';
    try {
      const res = await fetch('/rc/workspace/reload', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + token(),
        },
        body: JSON.stringify(cwd ? { workspace: cwd } : {}),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setDaemonNote(sid, wsmReloadText(data));
        if (currentWatchedSessionId() === sid) void fetchContext(sid);
      } else {
        setDaemonNote(
          sid,
          'Not reloaded: ' + wsFilesErrorText(res.status, data),
          'error',
        );
      }
    } catch (err) {
      setDaemonNote(sid, 'Not reloaded: ' + err.message, 'error');
    } finally {
      daemonCtrlBusy = null;
      renderSessionMeta();
    }
  });

  $('h1-daemon-restart').addEventListener('click', () => {
    const sid = currentWatchedSessionId();
    if (!sid || daemonCtrlBusy) return;
    daemonRestartArmed = 'graceful';
    setDaemonNote(
      sid,
      "Stops this folder's daemon (interrupting any running turn) and resumes this conversation on a fresh process.",
      'warn',
    );
  });

  $('h1-daemon-force').addEventListener('click', () => {
    const sid = currentWatchedSessionId();
    if (!sid || daemonCtrlBusy) return;
    daemonRestartArmed = 'force';
    setDaemonNote(
      sid,
      "Immediately kills this folder's daemon process group (SIGKILL) and resumes this conversation on a fresh process.",
      'warn',
    );
  });

  $('h1-daemon-cancel').addEventListener('click', () => {
    disarmDaemonRestart(true);
  });

  $('h1-daemon-confirm').addEventListener('click', async () => {
    const sid = currentWatchedSessionId();
    const mode = daemonRestartArmed;
    if (!sid || !mode || daemonCtrlBusy) return;
    const force = mode === 'force';
    daemonRestartArmed = null;
    daemonRetryResumeFor = null;
    daemonCtrlBusy = force ? 'force' : 'restart';
    daemonBusyStartedAt = Date.now();
    const progressBase =
      (force ? 'Force-stopping daemon (SIGKILL)' : 'Stopping daemon') +
      ' and resuming conversation\u2026';
    setDaemonNote(sid, progressBase);
    const elapsedInterval = setInterval(() => {
      if (!daemonCtrlBusy) return;
      const sec = Math.max(
        1,
        Math.floor((Date.now() - daemonBusyStartedAt) / 1000),
      );
      setDaemonNote(sid, progressBase + ' (' + sec + 's)');
    }, 1000);
    const ac = new AbortController();
    const clientTimeout = setTimeout(
      () => ac.abort(),
      DAEMON_RESTART_CLIENT_TIMEOUT_MS,
    );
    const cwd =
      (ctx.ctxInfo && ctx.ctxInfo.cwd) || resolveWatchedSessionCwd(sid) || '';
    try {
      const res = await fetch(
        '/rc/sessions/' + encodeURIComponent(sid) + '/restart-daemon',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + token(),
          },
          body: JSON.stringify({
            force,
            ...(cwd ? { workspaceCwd: cwd } : {}),
          }),
          signal: ac.signal,
        },
      );
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setDaemonNote(sid, formatDaemonRestartFailure(res, body), 'error');
        return;
      }
      const outcome = formatDaemonRestartOutcome(body, force);
      if (outcome.retryResume) {
        daemonRetryResumeFor = sid;
      }
      setDaemonNote(sid, outcome.text, outcome.tone);
      if (outcome.retryResume || body.restarted === false) {
        return;
      }
      if (currentWatchedSessionId() === sid) {
        if (typeof clearSessionError === 'function') clearSessionError(sid);
        void fetchContext(sid);
        if (typeof readHostTabs === 'function') void readHostTabs();
        const recon = $('reconnect');
        if (recon && recon.style.display !== 'none') recon.click();
      }
    } catch (err) {
      const aborted = err && err.name === 'AbortError';
      setDaemonNote(
        sid,
        aborted
          ? 'Restart request timed out after ' +
              Math.round(DAEMON_RESTART_CLIENT_TIMEOUT_MS / 1000) +
              's. The gateway may still be restoring sessions; tap Retry resume or Restart.'
          : 'Restart failed: ' + err.message,
        'error',
      );
      if (aborted) daemonRetryResumeFor = sid;
    } finally {
      clearInterval(elapsedInterval);
      clearTimeout(clientTimeout);
      daemonCtrlBusy = null;
      daemonBusyStartedAt = 0;
      renderSessionMeta();
    }
  });

  $('h1-daemon-retry-resume').addEventListener('click', async () => {
    const sid = currentWatchedSessionId();
    if (!sid || daemonCtrlBusy) return;
    daemonCtrlBusy = 'retry-resume';
    daemonBusyStartedAt = Date.now();
    const progressBase = 'Resuming conversation on fresh daemon\u2026';
    setDaemonNote(sid, progressBase);
    const elapsedInterval = setInterval(() => {
      if (!daemonCtrlBusy) return;
      const sec = Math.max(
        1,
        Math.floor((Date.now() - daemonBusyStartedAt) / 1000),
      );
      setDaemonNote(sid, progressBase + ' (' + sec + 's)');
    }, 1000);
    const cwd =
      (ctx.ctxInfo && ctx.ctxInfo.cwd) || resolveWatchedSessionCwd(sid) || '';
    const title =
      (typeof ctx.watchedSessionTitle === 'string' && ctx.watchedSessionTitle) || '';
    try {
      const ok = await resumeConversation(sid, cwd, title, {
        explicit: true,
      });
      if (ok) {
        daemonRetryResumeFor = null;
        setDaemonNote(sid, 'Conversation resumed on fresh daemon.');
        if (currentWatchedSessionId() === sid) {
          if (typeof clearSessionError === 'function') clearSessionError(sid);
          void fetchContext(sid);
        }
      } else {
        setDaemonNote(
          sid,
          'Could not resume this conversation yet. Check status above or tap Retry resume again.',
          'error',
        );
      }
    } catch (err) {
      setDaemonNote(
        sid,
        'Retry resume failed: ' + err.message,
        'error',
      );
    } finally {
      clearInterval(elapsedInterval);
      daemonCtrlBusy = null;
      daemonBusyStartedAt = 0;
      renderSessionMeta();
    }
  });

  $('wt-reset').onclick = () => {
    if (ctx.wtResetArmed) void handOverCheckout();
    else armWtReset();
  };
  return {
    applyConfigOptionsUpdate,
    clearAssistantFiles,
    currentWorkspaceRoot,
    doDownloadAssistantFile,
    doDownloadToolFile,
    downloadAssistantSpecBytes,
    downloadWorkspaceFileBytes,
    exportConversation,
    exportSessionBundle,
    fetchContext,
    fetchContextUsage,
    finishTpsBurst,
    h1Clock,
    h1Text,
    inferWorkspaceMime,
    loadWorkspaceThumb,
    noteAssistantFilesFromRow,
    noteDiscoveredAssistantFiles,
    noteTaskChanged,
    noteTpsChunk,
    noteTpsToolBoundary,
    pairHtmlArtifactInMap,
    readRoster,
    rebuildAssistantFilesFromTranscript,
    registerAssistantFile,
    renderFooter,
    renderModelPickerRows,
    renderSessionMeta,
    renderStatusLine,
    resetTps,
    resolveMarkdownWorkspaceFile,
    resolveToolDownloadPath,
    resolveToolFiles,
    rosterGap,
    rosterLive,
    rosterRunning,
    rowElapsed,
    safeDownloadLeaf,
    setSheetOpen,
    syncBundleExportControls,
    syncRosterForSession,
    syncSessionMetaForSession,
    toWorkspaceRelPath,
    turnRunning,
    updateLiveTokens,
  };
  });
})();
