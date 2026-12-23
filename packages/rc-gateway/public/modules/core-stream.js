/* Permission/question cards, watch retry, warm session pool, background SSE, and startWatch. */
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

  register('core-stream', function (ctx) {
  const {
    $,
    PLACE_NAME,
    WAKE_STALE_STREAM_MS,
    WATCHED_KEY,
    WINDOW_KEY,
    agentsGap,
    agentsOn,
    agentsRunningCount,
    agentsSchedule,
    applyRenamedTitle,
    artifactToFileSpec,
    autoGrowPrompt,
    bridge,
    cancelPlaceRestore,
    cards,
    catalogState,
    clearCrashBanner,
    clearIdleGhost,
    clearPendingAttachmentsForSession,
    clearSessionError,
    clearTranscript,
    clearUnsent,
    closeListToChat,
    closePendingImagePreview,
    closeTaskOutputSheet,
    closeWfSheet,
    cmdPickClose,
    daemonSessionDead,
    describeFailure,
    disarmWtReset,
    drainOutbox,
    dropAllCards,
    endTurn,
    endedOnPurpose,
    failureOf,
    fetchContext,
    fetchContextUsage,
    findClose,
    folderRows,
    hideJoinedNote,
    isNativeShell,
    isSessionLiveInList,
    isThread,
    listHostLabel,
    liveRowMeta,
    liveStripOrder,
    loadDraft,
    loadOutbox,
    loadPermRules,
    loadRecentWorkspaces,
    loadSessionUsage,
    log,
    markPrevTurnEnd,
    markSessionError,
    markStoredTurnEnds,
    notePlaceFrame,
    paintRowMarks,
    pairHtmlArtifactInMap,
    persistLiveStripOrder,
    pinnedCard,
    prewarmedIds,
    rcCall,
    readRoster,
    refreshIdleToggle,
    refreshPastConversations,
    renderFooter,
    renderFrame,
    renderLineage,
    renderList,
    renderLiveStrip,
    renderLoadEarlier,
    renderPendingAttachments,
    renderPlanStrip,
    renderQueueControl,
    renderQueued,
    renderStatusLine,
    renderStored,
    renderWtResetNote,
    requestHostTerminal,
    resolveToolFiles,
    retireCard,
    rosterCounts,
    rosterGap,
    rosterRunning,
    rowFolder,
    runningToolIds,
    saveDraft,
    savePlace,
    selfEchoes,
    sessionAsstFiles,
    sessionErrors,
    setListOpen,
    setProcessing,
    setStatus,
    setStatusDot,
    showProcessing,
    stopQuietWatch,
    strOr,
    swapActiveModel,
    syncAgentsForSession,
    syncArtifactsForSession,
    syncBtwForSession,
    syncNativeDispatchedOutbox,
    syncPinnedCards,
    syncRecapForSession,
    syncRosterForSession,
    syncStoredForSession,
    token,
    transcriptModel,
    turnRunning,
    uiSessionWrite,
    warmHistory,
    warmSessions,
  } = ctx;


  // #186. The body below is what the old card sent, byte for byte, for
  // Allow, Deny and an answer: the daemon side is not this page's to
  // change. `done` is the line the card folds to once the vote lands.
  async function vote(
    sessionId,
    requestId,
    outcome,
    optionId,
    answers,
    done,
  ) {
    const entry = cards.get(requestId);
    // A second tap while the first POST is in flight would vote twice, and
    // a thumb on a sofa double-taps. The card's controls are held until the
    // answer is in, and a failure hands them back for the retry.
    if (entry) {
      entry.busy(true);
      entry.note('');
    }
    try {
      const res = await fetch(
        '/session/' +
          encodeURIComponent(sessionId) +
          '/permission/' +
          encodeURIComponent(requestId),
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + token(),
          },
          // answers: ask_user_question responses, keyed by question
          // index - the keying the tool's parser expects.
          body: JSON.stringify(
            outcome === 'selected'
              ? { outcome, optionId, ...(answers ? { answers } : {}) }
              : { outcome },
          ),
        },
      );
      if (entry) {
        if (res.status === 200)
          retireCard(requestId, done || 'voted: ' + outcome);
        else if (res.status === 404)
          retireCard(requestId, 'Already answered');
        else if (res.status === 401 || res.status === 403)
          retireCard(requestId, 'Not authorized to answer from here');
        // Anything else leaves the request pending on the daemon, so the
        // card stays pressable: a dead card the user cannot retry is the
        // pile this function is meant to clear. A retry whose first POST
        // did land comes back 404 and retires then.
        else {
          entry.busy(false);
          const failBody = await res.json().catch(() => null);
          entry.note(describeFailure(res, failBody, 'the vote'));
        }
      }
    } catch (e) {
      if (entry) {
        entry.busy(false);
        entry.note(describeFailure(null, null, { did: 'the vote', err: e }));
      }
    }
  }

  // #186. What the tool wants, in words, from the ACP kind the frame
  // carries (the status poll's action.type is the same kind).
  const CARD_KINDS = {
    execute: { title: 'Wants to run a command' },
    exec: { title: 'Wants to run a command' },
    edit: { title: 'Wants to edit a file' },
    read: { title: 'Wants to read a file' },
    search: { title: 'Wants to search the files' },
    fetch: { title: 'Wants to fetch from the web' },
    delete: { title: 'Wants to delete a file' },
    move: { title: 'Wants to move a file' },
    think: { title: 'Wants to think it through' },
    switch_mode: { title: 'Wants to switch mode' },
    plan: { title: 'Wants to leave plan mode' },
    mcp: { title: 'Wants to use an MCP tool' },
    info: { title: 'Wants to fetch from the web' },
  };
  function cardKind(kind) {
    return typeof kind === 'string' &&
      Object.prototype.hasOwnProperty.call(CARD_KINDS, kind)
      ? CARD_KINDS[kind]
      : { title: 'Wants to use a tool' };
  }
  // #186. The full command or arguments, never a preview. A shell call is
  // its command as typed; anything else is its arguments one per line, a
  // string as itself (an edit's new text keeps its line breaks) and
  // anything else as JSON. The description is left out because the why
  // line says it. Nothing else is left out: a background flag or a working
  // directory changes what Allow means.
  function cardArgText(v) {
    if (typeof v === 'string') return v;
    try {
      return JSON.stringify(v);
    } catch {
      return String(v);
    }
  }
  function cardCommandText(toolCall) {
    const tc = toolCall && typeof toolCall === 'object' ? toolCall : {};
    const raw = tc.rawInput;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const lines = [];
      const keys = Object.keys(raw).filter((k) => k !== 'description');
      const shell = typeof raw.command === 'string';
      if (shell) lines.push(raw.command);
      const rest = keys.filter((k) => !(shell && k === 'command'));
      if (shell && rest.length) lines.push('');
      for (const k of rest) lines.push(k + ': ' + cardArgText(raw[k]));
      if (lines.length) return lines.join('\n');
    }
    // No arguments to show (an older daemon, a tool that takes none): the
    // title and whatever text the call carries, which is what the daemon
    // gave the terminal to ask with.
    const parts = [];
    if (typeof tc.title === 'string' && tc.title) parts.push(tc.title);
    for (const c of Array.isArray(tc.content) ? tc.content : []) {
      if (c && c.type === 'diff') {
        parts.push((c.path || '') + '\n' + (c.newText || ''));
      } else if (c && c.content && typeof c.content.text === 'string') {
        parts.push(c.content.text);
      }
    }
    for (const l of Array.isArray(tc.locations) ? tc.locations : []) {
      if (l && typeof l.path === 'string') parts.push(l.path);
    }
    return parts.join('\n');
  }

  // #186. The why line's policy half: what the gateway's policy decided
  // about this request, read from the decision it recorded. The frame
  // carries no decision, so the record is the only place it is said. It
  // exists only where the gateway evaluates requests (push configured), and
  // only an owner token may read it, so anywhere else the line keeps to the
  // agent's own description rather than guessing at a policy. undefined
  // means "no record yet", null means "none to be had".
  let cardPolicyDenied = false;
  async function cardPolicyReason(requestId) {
    if (cardPolicyDenied || !token()) return null;
    let rows;
    try {
      const res = await fetch('/rc/audit?action=policy_decision&limit=50', {
        headers: { Authorization: 'Bearer ' + token() },
      });
      if (res.status === 401 || res.status === 403) {
        cardPolicyDenied = true;
        return null;
      }
      if (!res.ok) return null;
      rows = await res.json();
    } catch {
      return null;
    }
    const row = (Array.isArray(rows) ? rows : []).find(
      (r) => r && r.detail && r.detail.requestId === requestId,
    );
    if (!row) return undefined;
    const d = row.detail;
    const rule =
      typeof d.ruleId === 'string' && d.ruleId ? 'rule ' + d.ruleId : 'a rule';
    if (d.reason === 'eval-error') {
      return 'Policy: the gateway could not evaluate it, so it asks.';
    }
    if (d.action === 'prompt') {
      return d.decisionSource === 'default'
        ? 'Policy: no rule matched, so it asks.'
        : 'Policy: ' + rule + ' asks.';
    }
    return (
      'Policy: ' +
      rule +
      ' says ' +
      d.action +
      ', but the gateway could not answer for it, so it asks.'
    );
  }
  async function explainCard(entry, requestId, why, desc) {
    let line = await cardPolicyReason(requestId);
    // The gateway records its decision as it relays the request, so a card
    // drawn from the same frame can be a moment ahead of the record.
    if (line === undefined) {
      await new Promise((r) => setTimeout(r, 1500));
      if (cards.get(requestId) !== entry) return;
      line = await cardPolicyReason(requestId);
    }
    if (!line || cards.get(requestId) !== entry) return;
    why.textContent = desc ? desc + ' ' + line : line;
  }

  const CARD_ICON_WARN =
    '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#d29922" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 9v4M12 17h.01M10.3 3.9L2.5 17.4A2 2 0 004.2 20.5h15.6a2 2 0 001.7-3.1L13.7 3.9a2 2 0 00-3.4 0z"/></svg>';
  const CARD_ICON_ASK =
    '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#d29922" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 015 0c0 1.5-2.5 2-2.5 3.5M12 17h.01"/></svg>';
  function cardEl(tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  // #186. A permission or question card, pinned between the transcript
  // and the composer (syncPinnedCards decides which one shows). Drawn as
  // the spec's Permission and Question drawings: a header with what it
  // wants and where, the body, then the action rows last, where the thumb
  // is.
  function renderPermissionCard(data, sessionId) {
    const requestId = data.requestId;
    if (!requestId || cards.has(requestId)) return;
    const rawInput =
      data.toolCall && typeof data.toolCall === 'object'
        ? data.toolCall.rawInput
        : null;
    const questions =
      rawInput && Array.isArray(rawInput.questions)
        ? rawInput.questions
        : [];
    const kind = questions.length > 0 ? 'question' : 'permission';
    const card = cardEl('div', 'pcard');
    card.dataset.kind = kind;
    card.dataset.requestId = requestId;
    card.setAttribute('role', 'group');
    const head = cardEl('div', 'pc-head');
    head.insertAdjacentHTML(
      'afterbegin',
      kind === 'question' ? CARD_ICON_ASK : CARD_ICON_WARN,
    );
    const title = cardEl('span', 'pc-title');
    const side = cardEl('span', 'pc-side');
    const more = cardEl('span', 'pc-more');
    head.append(title, side);
    const body = cardEl('div', 'pc-body');
    const note = cardEl('div', 'pc-note');
    note.setAttribute('aria-live', 'polite');
    const actions = cardEl('div', 'pc-actions');
    card.append(head, body, note, actions);
    // Controls the request itself rules out (no option to submit with)
    // stay off when a vote hands the card back.
    const controls = () =>
      Array.from(card.querySelectorAll('button, input, textarea'));
    const entry = {
      el: card,
      // issue #46: which session this card belongs to - the pending
      // poll auto-resolves only cards of the session it polled.
      sessionId,
      kind,
      disable: () => controls().forEach((el) => (el.disabled = true)),
      busy: (on) => {
        if (!on && entry.retireTimer !== undefined) return;
        controls().forEach((el) => {
          el.disabled = on || el.dataset.off === '1';
        });
      },
      note: (m) => {
        note.textContent = m;
      },
      setWaiting: (n) => {
        more.textContent = n ? '+' + n + ' waiting' : '';
      },
    };
    if (kind === 'question') {
      // ask_user_question: render the real questions, answerable.
      renderQuestionBlock(
        questions,
        data.options || [],
        (optionId, answers) =>
          vote(sessionId, requestId, 'selected', optionId, answers, 'Answered'),
        { card, title, side, body, actions, note, more, requestId },
      );
      const cancel = cardEl('button', 'pc-cancel', 'Cancel');
      cancel.type = 'button';
      cancel.onclick = () =>
        vote(sessionId, requestId, 'cancelled', undefined, undefined, 'Cancelled');
      actions.querySelector('.pc-row').prepend(cancel);
    } else {
      buildPermissionBody(data, sessionId, requestId, entry, {
        title,
        side,
        body,
        actions,
        more,
      });
    }
    card.setAttribute('aria-label', title.textContent);
    $('cards').appendChild(card);
    cards.set(requestId, entry);
    syncPinnedCards();
    if (kind === 'permission') {
      const why = body.querySelector('.pc-why');
      void explainCard(entry, requestId, why, why.textContent);
    }
  }

  // The permission card's header, command, why line and buttons. Every
  // option the daemon offers stays reachable: the first allow_once is
  // Allow once, a reject_once is Deny (the daemon resolves Deny's
  // `cancelled` to the same Cancel outcome as that option), and anything
  // else (an allow_always, a second allow_once, a reject_always) is a
  // plain button under its own name, voting exactly as the old card's
  // "Approve: <option>" buttons did.
  function buildPermissionBody(data, sessionId, requestId, entry, parts) {
    const tc =
      data.toolCall && typeof data.toolCall === 'object' ? data.toolCall : {};
    const raw =
      tc.rawInput && typeof tc.rawInput === 'object' ? tc.rawInput : {};
    const kind = cardKind(tc.kind);
    parts.title.textContent = kind.title;
    const host = listHostLabel();
    parts.side.append(parts.more);
    if (host) parts.side.append(cardEl('span', 'pc-host', 'on ' + host));
    const cmd = cardEl('pre', 'pc-cmd', cardCommandText(tc));
    cmd.tabIndex = 0;
    cmd.setAttribute('aria-label', 'What it wants to run');
    const desc =
      typeof raw.description === 'string' ? raw.description.trim() : '';
    const why = cardEl('div', 'pc-why', desc);
    parts.body.append(cmd, why);

    const opts = Array.isArray(data.options) ? data.options : [];
    const onces = opts.filter((o) => o && o.kind === 'allow_once');
    const primary = onces[0] || null;
    const extras = opts.filter(
      (o) => o && o !== primary && o.kind !== 'reject_once',
    );
    const extraRow = cardEl('div', 'pc-extra');
    for (const opt of extras) {
      const label = String(opt.name || opt.optionId);
      const b = cardEl('button', 'pc-opt', label);
      b.type = 'button';
      b.dataset.optionId = String(opt.optionId);
      b.onclick = () =>
        vote(sessionId, requestId, 'selected', opt.optionId, undefined, 'Chose: ' + label);
      extraRow.append(b);
    }
    parts.actions.append(extraRow);

    const row = cardEl('div', 'pc-row');
    const deny = cardEl('button', 'pc-deny', 'Deny');
    deny.type = 'button';
    deny.onclick = () =>
      vote(sessionId, requestId, 'cancelled', undefined, undefined, 'Denied');
    row.append(deny);
    if (primary) {
      // Several allow-once choices differ in what else they do (plan mode's
      // "restore previous mode" against "manually approve edits"), so the
      // green button then says which one it is in the daemon's words.
      const label =
        onces.length > 1
          ? String(primary.name || primary.optionId)
          : 'Allow once';
      const allow = cardEl('button', 'pc-allow', label);
      allow.type = 'button';
      allow.dataset.optionId = String(primary.optionId);
      allow.onclick = () =>
        vote(sessionId, requestId, 'selected', primary.optionId, undefined, 'Allowed once');
      row.append(allow);
    }
    parts.actions.append(row);
  }

  // Answerable body of an ask_user_question card, one question a page:
  // radios for a single choice, checkboxes for multi-select, and a free
  // answer under them (the tool always lets the user type their own).
  // Submitting votes the allow_once option with answers keyed by question
  // index, the keying the tool's parseAnswerQuestionIndex expects; the
  // keying and what each answer holds are unchanged from the strip card.
  function renderQuestionBlock(questions, permOptions, submit, parts) {
    const { card, title, side, body, actions, note, more, requestId } =
      parts;
    const selected = {}; // qi -> label (single-select)
    const multi = {}; // qi -> [labels] (multi-select)
    const custom = {}; // qi -> free-text
    const pages = [];
    const inputsByQ = {}; // qi -> [radio/checkbox inputs]
    const freeByQ = {}; // qi -> free-text input
    let at = 0;
    const back = cardEl('button', 'pq-back');
    back.type = 'button';
    back.setAttribute('aria-label', 'Back to the question before');
    back.innerHTML =
      '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>';
    const count = cardEl('span', 'pq-count');
    side.append(more, back, count);
    questions.forEach((q, qi) => {
      const isMulti = Boolean(q.multiSelect);
      const page = cardEl('div', 'pq-page');
      const group = cardEl('div', 'pq-opts');
      group.setAttribute('role', isMulti ? 'group' : 'radiogroup');
      group.setAttribute('aria-label', String(q.question || q.header || ''));
      const name = 'pq-' + requestId + '-' + qi;
      const inputs = [];
      (q.options || []).forEach((opt) => {
        const row = cardEl('label', 'pq-opt');
        const inp = document.createElement('input');
        inp.type = isMulti ? 'checkbox' : 'radio';
        inp.name = name;
        const lbl = cardEl('span', 'pq-lbl', String(opt.label));
        row.append(inp, lbl);
        const d = typeof opt.description === 'string' ? opt.description : '';
        // A short detail (a size, a count) is the column on the right, as
        // drawn; a sentence goes under the label (see the CSS above).
        if (d && d.length <= 24) row.append(cardEl('span', 'pq-detail', d));
        else if (d) lbl.append(cardEl('span', 'pq-sub', d));
        inp.onchange = () => {
          if (isMulti) {
            const cur = multi[qi] || [];
            const i = cur.indexOf(opt.label);
            if (i >= 0) cur.splice(i, 1);
            if (inp.checked) cur.push(opt.label);
            multi[qi] = cur;
          } else if (inp.checked) {
            selected[qi] = opt.label;
            custom[qi] = '';
            if (freeByQ[qi]) freeByQ[qi].value = '';
          }
        };
        inputs.push(inp);
        group.append(row);
      });
      inputsByQ[qi] = inputs;
      const free = cardEl('label', 'pq-free', 'Or type an answer');
      const fin = document.createElement('input');
      fin.type = 'text';
      fin.placeholder = 'Something else';
      fin.oninput = () => {
        custom[qi] = fin.value;
        if (!isMulti && fin.value.trim()) {
          selected[qi] = '';
          inputs.forEach((i) => (i.checked = false));
        }
      };
      fin.onkeydown = (e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        primary.click();
      };
      freeByQ[qi] = fin;
      free.append(fin);
      page.append(group, free);
      body.append(page);
      pages.push(page);
      // Default to the first option (the model marks its recommendation
      // first), matching the TUI/web-shell behavior.
      if (!isMulti && (q.options || []).length > 0) {
        selected[qi] = q.options[0].label;
        inputs[0].checked = true;
      }
    });
    const row = cardEl('div', 'pc-row');
    const primary = cardEl('button', 'pc-answer', 'Answer');
    primary.type = 'button';
    row.append(primary);
    actions.append(row);
    const allowOnce = (permOptions || []).find(
      (o) => o.kind === 'allow_once',
    );
    function showPage(n) {
      at = n;
      pages.forEach((p, i) => (p.hidden = i !== at));
      const q = questions[at] || {};
      title.textContent = String(q.question || q.header || 'Question');
      const tags = [];
      if (q.header) tags.push(String(q.header));
      if (q.multiSelect) tags.push('pick any');
      tags.push(at + 1 + ' of ' + questions.length);
      count.textContent = tags.join(' · ');
      back.hidden = at === 0;
      const last = at === questions.length - 1;
      primary.textContent = last ? 'Answer' : 'Next';
      // Without a submit option only the last page's Answer is dead; Next
      // still pages, so every question can be read before Cancel.
      const off = !allowOnce && last;
      primary.dataset.off = off ? '1' : '';
      primary.disabled = off;
      card.setAttribute('aria-label', title.textContent);
      body.scrollTop = 0;
    }
    back.onclick = () => {
      if (at > 0) showPage(at - 1);
    };
    primary.onclick = () => {
      if (at < questions.length - 1) {
        showPage(at + 1);
        return;
      }
      if (!allowOnce) return;
      const out = {};
      questions.forEach((qq, qi) => {
        const c = (custom[qi] || '').trim();
        if (qq.multiSelect) {
          const parts = [...(multi[qi] || [])];
          if (c) parts.push(c);
          out[String(qi)] = parts.join(', ');
        } else {
          out[String(qi)] = selected[qi] || c;
        }
      });
      submit(allowOnce.optionId, out);
    };
    if (!allowOnce) {
      note.textContent = 'no submit option in this request';
    }
    showPage(0);
  }

  function resolveCard(requestId) {
    // Answered somewhere else (another window, the terminal). Same exit as
    // a local vote: confirm it, then leave the strip.
    retireCard(requestId, 'Answered elsewhere');
  }

  // issue #46: recovery for question/permission cards the event
  // stream lost (ring overflow, daemon restart, page reload mid-
  // question). The daemon's GET /session/:id/status reports the
  // pendingInteractions still awaiting an answer; the gateway relays
  // it. Redraw anything still pending, then mark resolved any card
  // we hold for this session that the daemon no longer reports
  // (answered elsewhere or expired). renderPermissionCard's
  // cards.has(requestId) dedupe makes overlap with live frames
  // harmless.
  // #186: `early` is the push deep link's read, made before anything is
  // watched so the card is pinned before the transcript arrives.
  // #190: the service worker tells an open page about a push (sw.js
  // tellPages). A permission request for the conversation on screen is
  // asked for now, even while the page is hidden and its poll is paused,
  // so the card is there when the reader comes back.
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (e) => {
      const d = e && e.data;
      if (!d || d.type !== 'rc-push') return;
      if (d.kind !== 'permission.required') return;
      if (!d.sessionId || d.sessionId !== ctx.watchedSessionId) return;
      void refreshPendingCards(d.sessionId);
    });
  }
  async function refreshPendingCards(sessionId, early) {
    if (!token()) return;
    if (!early && resumeInFlight && resumeInFlight.sessionId === sessionId) {
      return;
    }
    // #172: and the visit it was asked in. The deep link's early read is
    // the one exception: it is made before its own watch opens, on
    // purpose, and the id check below already drops it if the reader goes
    // anywhere else.
    const gen = ctx.switchGen;
    const superseded = () =>
      (sessionId !== ctx.watchedSessionId && sessionId !== ctx.deepLinkSessionId) ||
      (!early && gen !== ctx.switchGen) ||
      (!early && resumeInFlight && resumeInFlight.sessionId === sessionId);
    let res;
    try {
      res = await fetch(
        '/session/' + encodeURIComponent(sessionId) + '/status',
        { headers: { Authorization: 'Bearer ' + token() } },
      );
    } catch {
      return; // transport blip - the stream's own reconnect handles it
    }
    // #186: the answer is about `sessionId`. A reader who has moved to
    // another conversation since it was asked would otherwise get a card
    // nobody can answer from here pinned over theirs, and a 404 would
    // forget the conversation they moved to.
    if (superseded()) return;
    if (res.status === 404) {
      // The deep link's read comes before any watch, and the watch it
      // then opens reports a gone conversation itself.
      if (early && sessionId !== ctx.watchedSessionId) return;
      const failBody = await res.json().catch(() => null);
      if (superseded()) return;
      if (
        failBody &&
        failBody.code === 'session_not_found' &&
        ctx.watchedSessionId === sessionId
      ) {
        const ok = await autoResumeGoneSession(
          sessionId,
          ctx.watchedSessionTitle,
        );
        if (ok || ctx.watchedSessionId !== sessionId || lastResumeRetryable) {
          if (
            !ok &&
            ctx.watchedSessionId === sessionId &&
            lastResumeRetryable &&
            !ctx.watchStreamAlive
          ) {
            scheduleWatchRetry(503);
          }
          return;
        }
      }
      // Gone, not busy: nothing to redraw now or later (#59).
      forgetGoneSession(
        endedOnPurpose.has(sessionId)
          ? ENDED_ON_PURPOSE_NOTE // #294
          : 'session ended on the host - start or resume one',
      );
      return;
    }
    if (res.status !== 200) return; // 502 - nothing to draw, keep polling
    goneResumed.delete(sessionId);
    const body = await res.json().catch(() => null);
    if (superseded()) return; // #172: the body is a second await
    if (!body || typeof body !== 'object') return;
    if (sessionId === ctx.watchedSessionId) {
      const hasPending =
        Array.isArray(body.pendingInteractions) &&
        body.pendingInteractions.length > 0;
      if (
        body.hasActivePrompt === true &&
        (body.activeWorkState === 'active' ||
          (body.activeWorkState === undefined && !hasPending))
      ) {
        ctx.daemonTurnActive = true;
        if (!ctx.turnOpen) showProcessing();
      } else if (
        body.hasActivePrompt === false &&
        (body.activeWorkState === 'idle' ||
          body.activeWorkState === undefined ||
          ctx.daemonTurnActive)
      ) {
        ctx.daemonTurnActive = false;
        if (
          ctx.abandonPendingSend !== null &&
          Date.now() - ctx.pendingSendStartedAt >= 4000
        ) {
          ctx.abandonPendingSend('turn');
        }
        if (
          (ctx.turnOpen || runningToolIds.size > 0) &&
          ctx.abandonPendingSend === null
        ) {
          endTurn();
        }
        if (ctx.outbox.length > 0 && !turnRunning()) {
          drainOutbox(0);
        }
      }
      if (
        (body.hasRunningBackgroundTasks === true ||
          body.activeWorkState === 'active') &&
        ctx.roster.sessionId === sessionId &&
        ctx.roster.listed &&
        rosterRunning().length === 0 &&
        !ctx.rosterReading
      ) {
        void readRoster(sessionId);
      }
    }
    if (!Array.isArray(body.pendingInteractions)) return;
    // Older daemons omit pendingInteractions entirely - the absence
    // also skips the auto-resolve below (can't distinguish "none
    // pending" from "unknown").
    const pending = new Set();
    for (const p of body.pendingInteractions) {
      if (!p || !p.requestId) continue;
      pending.add(p.requestId);
      // Bridge options carry label; the card buttons read name.
      const options = (p.options || []).map((o) => ({
        optionId: o.optionId,
        name: o.label,
        kind: o.kind,
      }));
      if (p.kind === 'user_question') {
        renderPermissionCard(
          {
            requestId: p.requestId,
            toolCall: { rawInput: { questions: p.questions || [] } },
            options,
          },
          sessionId,
        );
      } else if (p.kind === 'permission') {
        const a = p.action || {};
        renderPermissionCard(
          {
            requestId: p.requestId,
            toolCall: {
              kind: a.type,
              title: a.title,
              content: a.content,
              locations: a.locations,
              rawInput: a.input,
            },
            options,
          },
          sessionId,
        );
      }
    }
    // Anything held for this session that the daemon no longer reports is
    // over, answered here or elsewhere. Retiring is idempotent, so a card
    // already on its way out is not re-noted or re-timed.
    for (const requestId of cards.keys()) {
      const entry = cards.get(requestId);
      if (!entry || entry.sessionId !== sessionId) continue;
      if (pending.has(requestId)) continue;
      retireCard(requestId, 'Answered elsewhere');
    }
  }

  let controller = null;
  // Called wherever the watched conversation changes or a change is asked
  // for: startWatch onto another id, a resume, a new conversation, a fork,
  // forgetGoneSession and Unwatch. An ask counts as well as the arrival,
  // because two asks in flight are settled by the later tap, not by the
  // answer that happens to land last.
  function noteConversationSwitch() {
    ctx.switchGen += 1;
    if (ctx.drainOutboxTimer) {
      clearTimeout(ctx.drainOutboxTimer);
      ctx.drainOutboxTimer = null;
    }
    if (ctx.abandonPendingSend) {
      ctx.abandonPendingSend('switch');
    }
    // #190: the usage figure names the conversation being left.
    ctx.sessionUsage = null;
    ctx.sessionUsageGen += 1;
    // #201: an upload's progress note belongs to the conversation it was
    // for. The files themselves are kept per conversation and the strip is
    // redrawn for the new one once watchedSessionId has moved.
    ctx.pendingNote = '';
    closePendingImagePreview(false);
    renderPendingAttachments();
    // A page of history in flight is for the visit being left and is
    // dropped when it lands, so the one-at-a-time flag it holds goes now.
    ctx.transcriptPaging = false;
    // #129: and so is a walk looking for a turn of it.
    ctx.jumpTarget = null;
    ctx.jumpNote = '';
    renderLoadEarlier();
    // The pickers below were filled from the conversation being left. Left
    // up, a turn picked on A was posted to B, with B's id in the confirm.
    $('rewind-pick').style.display = 'none';
    $('rewind-pick-result').textContent = '';
    const models = $('model-picker-dialog');
    if (models && models.open) models.close();
    // The fork sheet names a turn of the conversation being left; Cancel
    // is its own way out, so it resolves null and nothing is forked.
    const ask = $('h1-ask');
    if (ask && !ask.hidden) {
      const cancel = ask.querySelector('.cancel');
      if (cancel) cancel.click();
    }
    if (typeof cmdPickClose === 'function') cmdPickClose();
    if (typeof closeWfSheet === 'function') closeWfSheet(false);
    if (typeof closeTaskOutputSheet === 'function') closeTaskOutputSheet(false);
  }
  // issue #46: sessions whose from-0 resume replay was met with
  // state_resync_required. A second from-0 attempt for them would loop
  // (resume → from-0 → resync → resume …), so they re-resume at the
  // watermark instead - the status poll still recovers the card.
  const noReplayResynced = new Set();
  // Set by resumeConversation when it demotes a resume watch to a from-0
  // replay; consumed by the resync branch to attribute the eviction to
  // the fallback rather than to live ring overflow.
  let noReplayFallbackSessionId = null;
  // Set when a state_resync_required frame arrives; consumed by the
  // startWatch teardown (after the loop has fully exited, so the new
  // watch's state is not clobbered by this one's finally).
  let pendingResyncCwd = null;
  const watchRetryDelays = [1000, 2000, 4000, 8000, 15000, 30000];
  const watchRetryMax = 10;
  // issue #85: the second line of defence. The gateway's heartbeat makes a
  // dead socket detectable, but that detection still depends on the write
  // failing and surfacing as a close. A path that black-holes writes without
  // ever failing them leaves the reader parked on reader.read() forever,
  // which is the reported freeze. So the page also keeps its own clock: no
  // byte inside this window cancels the reader, and the existing teardown
  // routes the reconnect through scheduleWatchRetry rather than a second
  // retry path. Three of the server's 25s pings, so two consecutive missed
  // heartbeats are tolerated before anything is concluded, and it stays
  // above the 60s a recovery attach may hold the stream without a frame.
  // Not a const: a page scenario lowers it to watch a stall inside a run.
  let watchStallMs = 75_000;

  function clearWatchRetry() {
    if (ctx.watchRetryTimer) {
      clearTimeout(ctx.watchRetryTimer);
      ctx.watchRetryTimer = null;
    }
  }

  // 401/403 (re-pair) and 404 (session gone) are terminal: retrying
  // cannot help. Everything else (502 daemon blip, 412 truncated
  // replay, network error, clean end) retries up to watchRetryMax
  // times, then hands back to the user with an enabled Watch button
  // in Diagnostics.
  // issue #113: replayFrom replays ids STRICTLY GREATER than the cursor
  // and truncates when the cursor is older than `earliest - 1`, so
  // `earliest - 1` is the oldest cursor that still replays the earliest
  // retained frame. Asking for `earliest` itself would drop that frame.
  // An unreadable body or a null earliestAvailableId (reason 'no_wal',
  // nothing left on disk) falls back to the old null cursor rather than
  // inventing one.
  // #150: from the 412 body's `data`, read once by its caller.
  function replayCursorFromData(data) {
    const earliest = data && data.earliestAvailableId;
    return Number.isFinite(earliest) && earliest >= 0 ? earliest - 1 : null;
  }

  // #150. A 412 past the WAL horizon can say `recovery: 'reload'`: the
  // conversation is intact on disk, so instead of retrying from the oldest
  // id the WAL keeps (and showing a transcript with its start missing) the
  // page resumes it, which draws the whole history from the resume's own
  // frames and watches from the resume's watermark, already in the
  // gateway's numbering. Only with the folder the resume needs, a token
  // that may call it (WRITE, `writeScope` from /rc/capabilities), and once
  // per conversation per page load: a resumed watch that 412s again takes
  // the retry, so the two cannot loop.
  const walReloaded = new Set();
  const goneResumed = new Set();
  const ENDED_ON_PURPOSE_NOTE =
    'conversation ended - tap it in the list to resume it';
  let resumeInFlight = null; // { sessionId, promise }
  let lastResumeRetryable = false;
  function tokenCanResume() {
    return !!(
      ctx.caps &&
      ctx.caps.remoteControl &&
      ctx.caps.remoteControl.writeScope === true
    );
  }
  function resolveWatchedSessionCwd(id) {
    if (id === ctx.watchedSessionId && ctx.watchedSessionCwd) return ctx.watchedSessionCwd;
    const row = ctx.pastConvos.find((s) => s && s.sessionId === id && s.cwd);
    if (row && row.cwd) {
      if (id === ctx.watchedSessionId) {
        ctx.watchedSessionCwd = row.cwd;
        persistWatch();
      }
      return row.cwd;
    }
    if (id === ctx.watchedSessionId && ctx.ctxInfo && ctx.ctxInfo.cwd) {
      ctx.watchedSessionCwd = ctx.ctxInfo.cwd;
      persistWatch();
      return ctx.ctxInfo.cwd;
    }
    return null;
  }
  // Coalesce concurrent 404 self-heal resumes (startWatch + refreshPendingCards)
  // so the second 404 waits on the in-flight POST /session/:id/resume rather
  // than seeing goneResumed.has(id) === true and calling forgetGoneSession()
  // while the resume is still loading the transcript on the daemon.
  async function autoResumeGoneSession(sessionId, title) {
    if (resumeInFlight && resumeInFlight.sessionId === sessionId) {
      return resumeInFlight.promise;
    }
    if (endedOnPurpose.has(sessionId)) {
      // #294: final, not a failure to retry; an earlier resume's flag
      // must not schedule watch retries for it.
      lastResumeRetryable = false;
      return false;
    }
    if (
      !tokenCanResume() ||
      goneResumed.has(sessionId) ||
      ctx.watchedSessionId !== sessionId
    ) {
      return false;
    }
    let cwd = resolveWatchedSessionCwd(sessionId);
    if (!cwd) {
      const gen = ctx.switchGen;
      for (const candidate of loadRecentWorkspaces()) {
        try {
          const r = await fetch(
            '/rc/sessions?cwd=' + encodeURIComponent(candidate),
            { headers: { Authorization: 'Bearer ' + token() } },
          );
          if (gen !== ctx.switchGen || ctx.watchedSessionId !== sessionId) return false;
          if (!r.ok) continue;
          const b = await r.json().catch(() => null);
          if (gen !== ctx.switchGen || ctx.watchedSessionId !== sessionId) return false;
          const hit =
            b && Array.isArray(b.sessions)
              ? b.sessions.find((x) => x && x.sessionId === sessionId)
              : null;
          if (hit) {
            cwd = candidate;
            ctx.watchedSessionCwd = candidate;
            if (!title && hit.title) {
              ctx.watchedSessionTitle = strOr(hit.title, '');
              title = ctx.watchedSessionTitle;
            }
            persistWatch();
            break;
          }
        } catch {
          /* unreachable workspace: keep probing */
        }
      }
    }
    if (resumeInFlight && resumeInFlight.sessionId === sessionId) {
      return resumeInFlight.promise;
    }
    if (!cwd || goneResumed.has(sessionId) || ctx.watchedSessionId !== sessionId) {
      return false;
    }
    goneResumed.add(sessionId);
    // #294: nobody tapped for this one, so the gateway may refuse it.
    return resumeConversation(sessionId, cwd, title);
  }
  // The retry the 412 always had, from the oldest id the WAL keeps, and a
  // word that what is older is not on screen.
  function retryPastWalHorizon(data) {
    ctx.lastSeenEventId = replayCursorFromData(data);
    scheduleWatchRetry(412);
    const oldest = data && data.earliestAvailableId;
    setStatus(
      'earlier history is not displayed: it is older than the gateway keeps' +
        (Number.isFinite(oldest)
          ? ' (HTTP 412 ' +
            ((data && data.reason) || 'replay_truncated') +
            ', the oldest id kept is ' +
            oldest +
            ')'
          : ' (HTTP 412)'),
    );
  }
  async function reloadPastWalHorizon(id, cwd, title, data) {
    walReloaded.add(id);
    const at =
      Number.isFinite(data.lastEventId) && data.lastEventId >= 0
        ? data.lastEventId
        : null;
    const ok = await resumeConversation(id, cwd, title, { walReloadFrom: at });
    if (!ok && ctx.watchedSessionId === id) retryPastWalHorizon(data);
  }

  function scheduleWatchRetry(status) {
    clearWatchRetry();
    if (!ctx.watchedSessionId || !token()) return;
    if (status === 401 || status === 403 || status === 404) return;
    if (ctx.watchRetryAttempt >= watchRetryMax) {
      // Budget exhausted: hand back to the user via the Chat-tab
      // Reconnect button (a fresh watch or Unwatch hides it).
      $('reconnect').style.display = '';
      renderStatusLine();
      if (typeof renderLiveStrip === 'function') renderLiveStrip();
      setStatus(
        'reconnect failed after ' +
          watchRetryMax +
          ' tries - tap Reconnect in the toolbar',
      );
      return;
    }
    const delay =
      watchRetryDelays[
        Math.min(ctx.watchRetryAttempt, watchRetryDelays.length - 1)
      ];
    ctx.watchRetryAttempt += 1;
    renderStatusLine();
    if (typeof renderLiveStrip === 'function') renderLiveStrip();
    setStatus(
      'reconnecting (attempt ' +
        ctx.watchRetryAttempt +
        '/' +
        watchRetryMax +
        ', in ' +
        delay / 1000 +
        's)…',
    );
    ctx.watchRetryTimer = setTimeout(() => {
      ctx.watchRetryTimer = null;
      // Guards: the user may have unwatched or switched sessions, a
      // fresh watch may already be running, or the tab may be hidden
      // (in web browsers visibilitychange reconnects on return; in the
      // native Android shell keep reconnecting in the background).
      if (document.hidden && !isNativeShell()) return;
      if (!ctx.watchedSessionId || !token() || ctx.watchStreamAlive) return;
      // A watch button still disabled means some OTHER startWatch is
      // already in flight (it sets the flag at its top and the finally
      // clears it on the way out), so standing down is right. Reading
      // this the other way round made the whole self-heal dead: this
      // timer is always scheduled from inside a startWatch that has
      // already unwound through that finally, so the flag is always
      // false here, and the old `!disabled` test returned on every
      // attempt. See issue #113.
      if ($('watch').disabled) return;
      startWatch(ctx.watchedSessionId, ctx.lastSeenEventId, ctx.watchedSessionTitle);
    }, delay);
  }

  function showSessionTitle(title) {
    const el = $('session-title');
    if (title) {
      el.textContent = title;
      el.hidden = false;
    } else {
      el.textContent = '';
      el.hidden = true;
    }
    // #50: the switcher marks which option is the conversation on screen, so it
    // has to be redrawn whenever the conversation on screen changes. Hooked
    // here rather than at each call site because every route that names a
    // conversation comes through this function, manual watch, resume, deep
    // link, restore, and the unwatch and gone-session paths that name none.
    renderList();
    // #70: the queue strip and the way to queue ride this same route, since
    // both are about the conversation on screen rather than about the folder.
    renderQueueControl();
  }
  function renderStreamStateReadout() {
    const el = $('stream-state-readout');
    if (!el) return;
    const sid = ctx.watchedSessionId || '(none)';
    const cur = ctx.lastSeenEventId !== null && ctx.lastSeenEventId !== undefined
      ? String(ctx.lastSeenEventId)
      : '(none)';
    const stop = ctx.lastTurnStopReason || '(none)';
    el.textContent =
      'session: ' + sid + '  cursor: ' + cur + '  lastStop: ' + stop;
  }
  $('copy-stream-state').onclick = async () => {
    const statusWord = (($('h1-status') && $('h1-status').textContent) || '').trim();
    const line =
      (ctx.watchedSessionId || '(none)') +
      ' ' +
      (ctx.lastSeenEventId !== null && ctx.lastSeenEventId !== undefined
        ? String(ctx.lastSeenEventId)
        : '(none)') +
      ' ' +
      (ctx.lastTurnStopReason || '(none)') +
      (statusWord ? ' [' + statusWord + ']' : '');
    const note = $('copy-stream-state-note');
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(line);
        if (note) note.textContent = 'copied: ' + line;
        return;
      }
    } catch {
      /* fall through to showing the text directly so it is selectable */
    }
    if (note) note.textContent = line;
  };

  const BRIDGE_WATCH_THROTTLE_MS = 10_000;
  let lastBridgeWatchSig = null;
  let lastBridgeWatchAt = 0;
  function persistWatch() {
    renderStreamStateReadout();
    if (ctx.watchedSessionId) {
      const pointer = JSON.stringify({
        sessionId: ctx.watchedSessionId,
        lastEventId: ctx.lastSeenEventId,
        title: ctx.watchedSessionTitle,
        // issue #46: the resync self-heal (re-resume after a bus-epoch
        // change) needs the workspace cwd, which a fresh page load
        // otherwise has no source for - persist it with the watch.
        cwd: ctx.watchedSessionCwd,
      });
      localStorage.setItem(WATCHED_KEY, pointer);
      // #50: the same record per-window. sessionStorage is not shared between
      // windows on the origin, so this is what lets a second window keep a
      // second conversation instead of being moved by whoever wrote last.
      sessionStorage.setItem(WINDOW_KEY, pointer);
      try {
        const st =
          history.state && typeof history.state === 'object'
            ? history.state
            : {};
        history.replaceState(
          Object.assign({}, st, { [WINDOW_KEY]: pointer }),
          '',
        );
      } catch {
        /* ignore history errors */
      }
      if (
        'setWatchedSession' in bridge &&
        typeof bridge.setWatchedSession === 'function'
      ) {
        const outboxSnap = Array.isArray(ctx.outbox) ? ctx.outbox.slice() : [];
        const sig =
          String(ctx.watchedSessionId) +
          '\n' +
          String(ctx.watchedSessionTitle || '') +
          '\n' +
          String(ctx.watchedSessionCwd || '') +
          '\n' +
          JSON.stringify(outboxSnap);
        const now = Date.now();
        if (
          sig !== lastBridgeWatchSig ||
          ctx.lastSeenEventId === null ||
          now - lastBridgeWatchAt >= BRIDGE_WATCH_THROTTLE_MS
        ) {
          lastBridgeWatchSig = sig;
          lastBridgeWatchAt = now;
          try {
            void bridge.setWatchedSession({
              sessionId: ctx.watchedSessionId,
              lastEventId: ctx.lastSeenEventId,
              title: ctx.watchedSessionTitle || null,
              cwd: ctx.watchedSessionCwd || null,
              outbox: outboxSnap,
            });
          } catch {
            /* best-effort native sync */
          }
        }
      }
    }
  }

  function clearPersistedWatch() {
    lastBridgeWatchSig = null;
    lastBridgeWatchAt = 0;
    if (
      'setWatchedSession' in bridge &&
      typeof bridge.setWatchedSession === 'function'
    ) {
      try {
        void bridge.setWatchedSession(null);
      } catch {
        /* best-effort native sync */
      }
    }
    try {
      const raw = localStorage.getItem(WATCHED_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (
          !parsed ||
          !parsed.sessionId ||
          !ctx.watchedSessionId ||
          parsed.sessionId === ctx.watchedSessionId
        ) {
          localStorage.removeItem(WATCHED_KEY);
        }
      }
    } catch {
      localStorage.removeItem(WATCHED_KEY);
    }
    // #50: Unwatch / gone-session clears this window's watched session id,
    // but keeps a per-window sentinel ({ sessionId: null }) rather than
    // removing WINDOW_KEY. Removing WINDOW_KEY made restoreWatchedSession()
    // treat an unloaded tab as a brand-new window and fall back to
    // localStorage[WATCHED_KEY], causing all unloaded tabs to load
    // whichever conversation was opened next in any other tab.
    const emptyPointer = JSON.stringify({ sessionId: null });
    sessionStorage.setItem(WINDOW_KEY, emptyPointer);
    try {
      const st =
        history.state && typeof history.state === 'object'
          ? history.state
          : {};
      history.replaceState(
        Object.assign({}, st, { [WINDOW_KEY]: emptyPointer }),
        '',
      );
    } catch {
      /* ignore history errors */
    }
    ctx.lastSeenEventId = null;
    ctx.watchedSessionCwd = null;
    ctx.lastTurnStopReason = null;
    renderStreamStateReadout();
  }

  // #59: a 404 means the daemon no longer knows this session, so the
  // stream can never resume and the status poll has nothing left to
  // redraw. Drop the watch the way Unwatch does, including
  // watchedSessionId itself - the pending-cards poll is gated only on
  // that, so leaving it set keeps the poll running against a dead id.
  // A 502 (daemon blip) is the opposite case and keeps polling.
  function forgetGoneSession(message) {
    clearWatchRetry();
    ctx.watchRetryAttempt = 0;
    $('reconnect').style.display = 'none';
    clearPersistedWatch();
    showSessionTitle(null);
    ctx.watchedSessionTitle = null;
    noteConversationSwitch(); // #172: nothing for the gone one lands now
    // #201: its files can never be sent, the session is gone.
    if (ctx.watchedSessionId) {
      clearPendingAttachmentsForSession(ctx.watchedSessionId);
    }
    ctx.watchedSessionId = null;
    // #190: its cards go with it, as a switch takes them (a push deep
    // link's card for the conversation being opened stays).
    dropAllCards(ctx.deepLinkSessionId || undefined);
    renderPendingAttachments();
    syncStoredForSession();
    syncRecapForSession();
    syncBtwForSession();
    syncAgentsForSession(); // #110: its agents go with it
    syncRosterForSession();
    syncArtifactsForSession();
    // #50: showSessionTitle above ran while watchedSessionId was still set, so
    // the switcher was drawn against the conversation being left. Redrawn here,
    // after the clear, or the control stays on screen offering a folder this
    // window is no longer on. The clear order is #59's and is left alone.
    renderList();
    // #70: same ordering, same reason. The strip holds the leaving
    // conversation's queue, so it comes down after the clear. The stored
    // record is left on purpose: the conversation still exists, and a message
    // the reader queued for it should still be waiting when they come back.
    ctx.outbox = [];
    renderQueued();
    // Same ordering: the paging control names a conversation, so it comes
    // down with it rather than staying to page a session no longer watched.
    renderLoadEarlier();
    if (typeof abortForegroundWatch === 'function') abortForegroundWatch();
    else if (controller) controller.abort();
    setStatus(message);
  }

  $('stop').onclick = () => {
    // Unwatch is a deliberate stop: cancel any pending self-heal
    // retry, so the watch is not resurrected after the user left it.
    clearWatchRetry();
    ctx.watchRetryAttempt = 0;
    $('reconnect').style.display = 'none';
    clearPersistedWatch();
    showSessionTitle(null);
    ctx.watchedSessionTitle = null;
    // The pending-cards poll is gated only on watchedSessionId, so an
    // Unwatch that left it set kept polling the daemon every 5s (#59).
    noteConversationSwitch(); // #172: nor anything asked for it before
    ctx.watchedSessionId = null;
    // #190: the cards of the conversation left go with it, as a switch
    // takes them, rather than staying pinned over a chat that is empty.
    dropAllCards(ctx.deepLinkSessionId || undefined);
    renderPendingAttachments(); // #201: nothing watched, nothing staged
    syncStoredForSession();
    syncRecapForSession();
    syncBtwForSession();
    syncAgentsForSession(); // #110: nothing watched, no agents
    syncRosterForSession();
    syncArtifactsForSession();
    // #50: redrawn after the clear for the same reason as in
    // forgetGoneSession. Unwatch is the path a reader takes on purpose to
    // leave a conversation, so a switcher still naming that folder here would
    // be the control lying about where they are.
    renderList();
    // #70: the strip goes with the conversation for the same reason. The
    // stored queue is kept, so a message queued for this conversation is
    // still waiting if the reader comes back to it.
    ctx.outbox = [];
    renderQueued();
    // Same ordering: the paging control names a conversation, so it comes
    // down with it rather than staying to page a session no longer watched.
    renderLoadEarlier();
    if (typeof abortForegroundWatch === 'function') abortForegroundWatch();
    else if (controller) controller.abort();
  };

  // The give-up button: mirrors the self-heal timer's retry, from the
  // last seen event (the transcript stays intact). A 412 falls back to
  // a from-0 full replay via the connect-failure path.
  $('reconnect').onclick = () => {
    if (!ctx.watchedSessionId || !token()) return;
    ctx.watchRetryAttempt = 0;
    startWatch(ctx.watchedSessionId, ctx.lastSeenEventId, ctx.watchedSessionTitle);
  };

  // ---- Warm session pool & background live SSE multiplexer --------------
  // Keeps active and recently visited conversations resident in memory so
  // switching between conversations (especially active daemon-attached ones)
  // renders in a single animation frame without clearing the transcript or
  // running a full POST /session/:id/resume reload.
  const WARM_SESSION_CAP = 32;
  const WARM_HYDRATE_PAGE_SIZE = 200;
  function maxBgStreams() {
    // #311: over HTTPS, http2Front multiplexes all SSE streams over one TLS
    // socket; over cleartext HTTP/1.1, browsers enforce 6 connections/origin.
    return typeof location !== 'undefined' &&
      location &&
      location.protocol === 'http:'
      ? 3
      : 32;
  }
  let foregroundUsesBgStream = null;
  function abortForegroundWatch() {
    if (foregroundUsesBgStream) {
      const bg = foregroundUsesBgStream;
      foregroundUsesBgStream = null;
      if (bg.slot) {
        stopBgStream(bg.slot);
      } else {
        bg.alive = false;
        try {
          bg.controller.abort();
        } catch {
          /* ignore */
        }
      }
    }
    if (controller) controller.abort();
  }
  const BG_STALL_MS = 45_000;
  const BG_RETRY_DELAYS = [1000, 2000, 5000, 10000, 20000];

  function patchRowLiveState(sid, patch) {
    if (!sid || !patch || typeof patch !== 'object') return;
    for (const c of ctx.pastConvos) {
      if (c && c.sessionId === sid) {
        if (typeof patch.hasActivePrompt === 'boolean') {
          c.hasActivePrompt = patch.hasActivePrompt;
          if (!patch.hasActivePrompt && c.activity === 'running') {
            c.activity = 'idle';
          } else if (patch.hasActivePrompt) {
            c.activity = 'running';
          }
        }
        if (
          typeof patch.isWaitingForPermission === 'boolean' ||
          typeof patch.isWaitingForUserQuestion === 'boolean'
        ) {
          const waitPerm =
            typeof patch.isWaitingForPermission === 'boolean'
              ? patch.isWaitingForPermission
              : Boolean(c.liveState && c.liveState.isWaitingForPermission);
          const waitQ =
            typeof patch.isWaitingForUserQuestion === 'boolean'
              ? patch.isWaitingForUserQuestion
              : Boolean(c.liveState && c.liveState.isWaitingForUserQuestion);
          c.hasPendingPermission = waitPerm || waitQ;
          c.isWaitingForPermission = waitPerm;
        }
        if (c.liveState && typeof c.liveState === 'object') {
          Object.assign(c.liveState, patch);
        } else if (c.live) {
          c.liveState = { ...patch };
        }
      }
    }
    if (typeof folderRows === 'object' && folderRows) {
      for (const got of folderRows.values()) {
        if (got && got.live && got.live.has && got.live.has(sid)) {
          const l = got.live.get(sid);
          if (l && typeof l === 'object') {
            Object.assign(l, patch);
            if (typeof patch.hasActivePrompt === 'boolean') {
              if (!patch.hasActivePrompt && l.activity === 'running') {
                l.activity = 'idle';
              }
            }
            // Advance liveSeq so an in-flight poll sent before this local
            // SSE transition cannot overwrite the fresher state.
            if (typeof ctx.liveSeqNext === 'number') {
              got.liveSeq = ++ctx.liveSeqNext;
            }
          }
        }
      }
    }
    if (typeof paintRowMarks === 'function') paintRowMarks();
  }

  function setRowIdleInList(sid) {
    if (!sid) return;
    patchRowLiveState(sid, {
      hasActivePrompt: false,
      activeWorkState: 'idle',
      isWaitingForPermission: false,
      isWaitingForUserQuestion: false,
    });
  }

  function armBgIdleVerify(slot) {
    if (!slot) return;
    if (slot.bgIdleVerifyTimer) {
      clearTimeout(slot.bgIdleVerifyTimer);
      slot.bgIdleVerifyTimer = null;
    }
    if (!slot.turnOpen && !slot.daemonTurnActive) return;
    slot.bgIdleVerifyTimer = setTimeout(() => {
      slot.bgIdleVerifyTimer = null;
      if (!warmSessions.has(slot.sessionId) || !token()) return;
      if (slot.sessionId === ctx.watchedSessionId) return;
      if (!slot.turnOpen && !slot.daemonTurnActive) return;
      void rcCall(
        '/session/' + encodeURIComponent(slot.sessionId) + '/status',
      ).then((st) => {
        if (!st.ok || !st.body || typeof st.body !== 'object') return;
        if (
          st.body.hasActivePrompt === false &&
          (st.body.activeWorkState !== 'active' ||
            st.body.hasRunningBackgroundTasks === true)
        ) {
          slot.turnOpen = false;
          slot.daemonTurnActive = false;
          slot.runningToolIds.clear();
          slot.bgHasBgTasks = st.body.hasRunningBackgroundTasks === true;
          setRowIdleInList(slot.sessionId);
          if (typeof paintRowMarks === 'function') paintRowMarks();
          renderLiveStrip();
        }
      });
    }, 2500);
  }

  function stopBgStream(slot) {
    if (!slot) return;
    if (slot.bgIdleVerifyTimer) {
      clearTimeout(slot.bgIdleVerifyTimer);
      slot.bgIdleVerifyTimer = null;
    }
    if (slot.bgRetryTimer) {
      clearTimeout(slot.bgRetryTimer);
      slot.bgRetryTimer = null;
    }
    if (!slot.bgStream) return;
    const bg = slot.bgStream;
    slot.bgStream = null;
    if (foregroundUsesBgStream === bg) {
      foregroundUsesBgStream = null;
    }
    bg.alive = false;
    if (bg.stallTimer) {
      clearTimeout(bg.stallTimer);
      bg.stallTimer = null;
    }
    try {
      bg.controller.abort();
    } catch {
      /* ignore */
    }
  }

  function evictWarmSession(sid) {
    sessionErrors.delete(sid);
    daemonSessionDead.delete(sid);
    prewarmedIds.delete(sid);
    // #309: do NOT splice liveStripOrder on warm-cache LRU eviction or
    // transient stream disconnect; a session that is still live on the
    // daemon must keep its chip slot instead of jumping to the end.
    const slot = warmSessions.get(sid);
    if (slot) {
      stopBgStream(slot);
      warmSessions.delete(sid);
      const idx = warmHistory.indexOf(sid);
      if (idx >= 0) warmHistory.splice(idx, 1);
    }
    renderLiveStrip();
  }

  function purgeRemovedSessionFromClientState(sid) {
    if (!sid) return;
    ctx.pastConvos = ctx.pastConvos.filter((s) => s && s.sessionId !== sid);
    for (const got of folderRows.values()) {
      if (!got) continue;
      if (Array.isArray(got.raw)) {
        got.raw = got.raw.filter((s) => s && s.sessionId !== sid);
      }
      if (got.live && typeof got.live.delete === 'function') {
        got.live.delete(sid);
      }
      got.liveSeq = ++ctx.liveSeqNext;
    }
    catalogState.rows.delete(sid);
    rosterCounts.delete(sid);
    const stripIdx = liveStripOrder.indexOf(sid);
    if (stripIdx >= 0) {
      liveStripOrder.splice(stripIdx, 1);
      if (typeof persistLiveStripOrder === 'function') {
        persistLiveStripOrder();
      }
    }
    evictWarmSession(sid);
  }

  function clearWarmSessions() {
    warmSessions.forEach((slot) => stopBgStream(slot));
    warmSessions.clear();
    warmHistory.length = 0;
    liveStripOrder.length = 0;
    if (typeof persistLiveStripOrder === 'function') {
      persistLiveStripOrder();
    }
    sessionErrors.clear();
    daemonSessionDead.clear();
    prewarmedIds.clear();
    renderLiveStrip();
  }

  function evictOldestWarmVictim(excludeId) {
    let coldVictim = null;
    let fallbackVictim = null;
    for (const k of warmSessions.keys()) {
      if (!k || k === excludeId || k === ctx.watchedSessionId) continue;
      if (!fallbackVictim) fallbackVictim = k;
      if (!isSessionLiveInList(k)) {
        coldVictim = k;
        break;
      }
    }
    const victim = coldVictim || fallbackVictim;
    if (!victim) return false;
    evictWarmSession(victim);
    return true;
  }

  function enforceBgStreamCap() {
    const cap = maxBgStreams();
    const idleRunning = [];
    const activeRunning = [];
    warmSessions.forEach((slot) => {
      if (!slot.bgStream || !slot.bgStream.alive) return;
      if (slot.bgStream === foregroundUsesBgStream) return;
      if (slot.turnOpen || slot.daemonTurnActive) activeRunning.push(slot);
      else idleRunning.push(slot);
    });
    const running = idleRunning.concat(activeRunning);
    while (running.length > cap) {
      const victim = running.shift();
      if (victim) stopBgStream(victim);
    }
  }

  function markBgSlotAdvanced(slot) {
    if (!slot) return;
    slot.bgAdvanced = true;
    slot.savedPlace = { end: true };
    uiSessionWrite(PLACE_NAME, slot.sessionId, undefined);
  }

  function applyBackgroundFrame(slot, ev, eventId) {
    if (!slot || !ev || typeof ev !== 'object') return;
    if (Number.isFinite(eventId)) slot.lastSeenEventId = eventId;
    const sentAt = TranscriptModel.frameStamp(ev);
    if (ev.type === 'permission_request' && ev.data) {
      slot.hasPendingPermission = true;
      patchRowLiveState(slot.sessionId, { isWaitingForPermission: true });
      markBgSlotAdvanced(slot);
      renderLiveStrip();
      return;
    }
    if (ev.type === 'permission_resolved') {
      slot.hasPendingPermission = false;
      patchRowLiveState(slot.sessionId, {
        isWaitingForPermission: false,
        isWaitingForUserQuestion: false,
      });
      renderLiveStrip();
      return;
    }
    if (ev.type === 'session_metadata_updated') {
      const d = ev.data && typeof ev.data === 'object' ? ev.data : null;
      const sid =
        (d && typeof d.sessionId === 'string' && d.sessionId) ||
        slot.sessionId;
      const name =
        d && typeof d.displayName === 'string' ? d.displayName.trim() : '';
      if (sid && name && typeof applyRenamedTitle === 'function') {
        applyRenamedTitle(sid, name);
      }
      return;
    }
    if (ev.type === 'session_update') {
      const d = ev.data;
      const u =
        d && typeof d === 'object'
          ? d.update && typeof d.update === 'object' && !Array.isArray(d.update)
            ? d.update
            : typeof d.sessionUpdate === 'string'
              ? d
              : null
          : null;
      if (!u) return;
      if (!slot.insideReplay) {
        clearSessionError(slot.sessionId);
        if (slot.turnOpen || slot.daemonTurnActive) {
          armBgIdleVerify(slot);
        }
      }
      const su = u.sessionUpdate;
      const text = u.content && u.content.text;
      const parentId =
        u._meta && typeof u._meta.parentToolCallId === 'string'
          ? u._meta.parentToolCallId
          : '';
      markBgSlotAdvanced(slot);
      if (parentId) {
        slot.model.setSubagentType(parentId, u._meta.subagentType);
        if (su === 'agent_thought_chunk' && text)
          slot.model.appendSubagentThought(parentId, text, sentAt);
        else if (su === 'agent_message_chunk' && text)
          slot.model.appendSubagentText(parentId, text, sentAt);
        else if (su === 'tool_call' || su === 'tool_call_update')
          slot.model.upsertSubagentTool(u, parentId, sentAt);
        return;
      }
      const usage = u._meta && u._meta.usage;
      if (usage && typeof usage === 'object') {
        if (typeof usage.inputTokens === 'number') slot.liveIn = usage.inputTokens;
        if (typeof usage.outputTokens === 'number') slot.liveOut = usage.outputTokens;
      }
      if (su === 'user_message_chunk') {
        if (!slot.insideReplay) clearSessionError(slot.sessionId);
        const recId = TranscriptModel.recordIdOf(ev, u);
        if (
          u._meta &&
          u._meta.source === 'mid_turn_message_injected' &&
          typeof text === 'string' &&
          text
        ) {
          slot.model.addMidTurnUser(text, sentAt, recId);
          return;
        }
        const part = TranscriptModel.userBlockOf
          ? TranscriptModel.userBlockOf(u.content)
          : null;
        if (part) {
          const added = slot.model.addUserPart(part, sentAt, recId);
          if (!added.merged) {
            slot.userTurnsSeen += 1;
            slot.asstThisTurn = false;
          }
          if (!slot.insideReplay) {
            slot.turnOpen = true;
            slot.hasPendingPermission = false;
            patchRowLiveState(slot.sessionId, {
              hasActivePrompt: true,
              activeWorkState: 'active',
              isWaitingForPermission: false,
              isWaitingForUserQuestion: false,
            });
            armBgIdleVerify(slot);
            renderLiveStrip();
          }
          return;
        }
        if (typeof text !== 'string' || !text) return;
        const added = slot.model.addUserChunk(text, sentAt, recId);
        if (!added.merged) {
          slot.userTurnsSeen += 1;
          slot.asstThisTurn = false;
        }
        if (!slot.insideReplay) {
          slot.turnOpen = true;
          slot.hasPendingPermission = false;
          patchRowLiveState(slot.sessionId, {
            hasActivePrompt: true,
            activeWorkState: 'active',
            isWaitingForPermission: false,
            isWaitingForUserQuestion: false,
          });
          armBgIdleVerify(slot);
          renderLiveStrip();
        }
        return;
      }
      if (su === 'agent_message_chunk') {
        if (!slot.insideReplay && !slot.turnOpen) {
          slot.turnOpen = true;
          patchRowLiveState(slot.sessionId, {
            hasActivePrompt: true,
            activeWorkState: 'active',
          });
          armBgIdleVerify(slot);
          renderLiveStrip();
        }
        if (
          u.content &&
          u.content.type === 'image' &&
          !u.content.attachmentId &&
          !u.content.uri
        ) {
          if (slot.userTurnsSeen > slot.forkTurnCount)
            slot.forkTurnCount = slot.userTurnsSeen;
          slot.asstThisTurn = true;
          slot.model.addImage(u.content.mimeType, u.content.data);
          return;
        }
        const apart = TranscriptModel.asstBlockOf
          ? TranscriptModel.asstBlockOf(u.content)
          : null;
        if (apart) {
          if (slot.userTurnsSeen > slot.forkTurnCount)
            slot.forkTurnCount = slot.userTurnsSeen;
          slot.asstThisTurn = true;
          slot.model.addAssistantPart(apart, sentAt);
          return;
        }
        if (text) {
          if (slot.userTurnsSeen > slot.forkTurnCount)
            slot.forkTurnCount = slot.userTurnsSeen;
          slot.asstThisTurn = true;
          slot.model.appendAssistant(text, sentAt);
        }
        return;
      }
      if (su === 'agent_thought_chunk' && text) {
        if (!slot.insideReplay && !slot.turnOpen) {
          slot.turnOpen = true;
          patchRowLiveState(slot.sessionId, {
            hasActivePrompt: true,
            activeWorkState: 'active',
          });
          armBgIdleVerify(slot);
          renderLiveStrip();
        }
        slot.model.appendThought(text, sentAt);
        return;
      }
      if (su === 'tool_call' || su === 'tool_call_update') {
        const st = TranscriptModel.toolStatusOf(u);
        if (u.toolCallId) {
          if (st === 'completed' || st === 'failed' || st === 'cancelled') {
            slot.runningToolIds.delete(u.toolCallId);
          } else if (su === 'tool_call' || st) {
            slot.runningToolIds.add(u.toolCallId);
            if (!slot.insideReplay && !slot.turnOpen) {
              slot.turnOpen = true;
              patchRowLiveState(slot.sessionId, {
                hasActivePrompt: true,
                activeWorkState: 'active',
              });
              armBgIdleVerify(slot);
              renderLiveStrip();
            }
          }
        }
        slot.model.upsertTool(u, sentAt);
        return;
      }
      if (su === 'plan') {
        slot.planFramesSeen += 1;
        slot.model.setPlan(u.entries);
        return;
      }
      return;
    }
    if (ev.type === 'replay_complete') {
      slot.insideReplay = false;
      slot.bgResyncCount = 0;
      armBgIdleVerify(slot);
      renderLiveStrip();
      return;
    }
    if (ev.type === 'turn_complete') {
      const tc = ev.data && typeof ev.data === 'object' ? ev.data : {};
      slot.lastTurnStopReason = strOr(tc.stopReason, '') || 'end_turn';
      slot.model.finishThought();
      slot.model.settleAllSubagents();
      slot.turnOpen = false;
      slot.daemonTurnActive = false;
      slot.hasPendingPermission = false;
      slot.runningToolIds.clear();
      if (slot.bgIdleVerifyTimer) {
        clearTimeout(slot.bgIdleVerifyTimer);
        slot.bgIdleVerifyTimer = null;
      }
      if (slot.asstThisTurn && slot.model.curAsst) {
        slot.model.placeFork(slot.forkTurnCount);
        if (slot.model.forkItem) slot.model.forkItem.hideActs = true;
        slot.model.curAsst.turnEnd = true;
      }
      setRowIdleInList(slot.sessionId);
      markBgSlotAdvanced(slot);
      clearSessionError(slot.sessionId);
      if (typeof paintRowMarks === 'function') paintRowMarks();
      renderLiveStrip();
      return;
    }
    if (ev.type === 'turn_error') {
      const d = ev.data && typeof ev.data === 'object' ? ev.data : {};
      const failKey =
        typeof d.promptId === 'string' && d.promptId ? d.promptId : ev.id;
      slot.model.failTurn(TranscriptModel.turnErrorText(d), failKey);
      slot.turnOpen = false;
      slot.daemonTurnActive = false;
      slot.hasPendingPermission = false;
      slot.runningToolIds.clear();
      setRowIdleInList(slot.sessionId);
      markBgSlotAdvanced(slot);
      if (!slot.insideReplay) {
        markSessionError(slot.sessionId, 'turn error', false);
      } else {
        renderLiveStrip();
      }
      return;
    }
    if (ev.type === 'session_interrupted') {
      const d = ev.data && typeof ev.data === 'object' ? ev.data : {};
      slot.turnOpen = false;
      slot.daemonTurnActive = false;
      slot.hasPendingPermission = false;
      slot.runningToolIds.clear();
      setRowIdleInList(slot.sessionId);
      if (!slot.insideReplay && d.recovered === false) {
        markSessionError(slot.sessionId, 'daemon stopped', true);
      }
      renderLiveStrip();
      return;
    }
    if (ev.type === 'session_recovered') {
      clearSessionError(slot.sessionId);
      renderLiveStrip();
      return;
    }
    if (
      ev.type === 'stream_error' ||
      ev.type === 'session_died' ||
      ev.type === 'client_evicted'
    ) {
      slot.model.finishThought();
      slot.turnOpen = false;
      slot.daemonTurnActive = false;
      slot.hasPendingPermission = false;
      slot.runningToolIds.clear();
      markBgSlotAdvanced(slot);
      if (!slot.insideReplay && ev.type === 'session_died') {
        const diedReason = strOr(ev.data && ev.data.reason, '');
        const endedDeliberately =
          diedReason === 'ended_by_client' ||
          (typeof endedOnPurpose === 'object' &&
            endedOnPurpose &&
            endedOnPurpose.has(slot.sessionId));
        if (endedDeliberately) {
          evictWarmSession(slot.sessionId);
        } else {
          markSessionError(slot.sessionId, 'session ended', true);
        }
      } else if (!slot.insideReplay && ev.type === 'stream_error') {
        markSessionError(slot.sessionId, 'stream error', false);
      } else {
        renderLiveStrip();
      }
      return;
    }
    if (ev.type === 'artifact_changed' && ev.data && ev.data.change) {
      const ch = ev.data.change;
      if (
        (ch.action === 'created' || ch.action === 'updated') &&
        ch.artifact &&
        (ch.artifact.source === 'tool' || ch.artifact.source === 'hook')
      ) {
        const rawSpec = artifactToFileSpec(ch.artifact);
        if (rawSpec) {
          const spec = pairHtmlArtifactInMap(
            rawSpec,
            slot.asstFiles,
            slot.model,
          );
          slot.asstFiles.set(spec.key, spec);
          slot.model.upsertAssistantFile(spec, sentAt);
          markBgSlotAdvanced(slot);
        }
      } else if (ch.action === 'removed') {
        const goneId = strOr(ch.artifactId, '');
        if (goneId) {
          slot.asstFiles.forEach((v, k) => {
            if (v && v.artifactId === goneId) slot.asstFiles.delete(k);
          });
          slot.model.removeAssistantFile('art:' + goneId);
          slot.model.removeAssistantFile(goneId);
        }
      }
    }
  }

  function noteWarmSlotAssistantFilesFromRows(slot, rows) {
    if (!slot || !Array.isArray(rows)) return;
    for (const item of rows) {
      if (!item) continue;
      if (item.kind === 'tool') {
        for (const f of resolveToolFiles(item)) {
          if (f && f.key) slot.asstFiles.set(f.key, f);
        }
      } else if (item.kind === 'file' && item.file && item.file.key) {
        slot.asstFiles.set(item.file.key, item.file);
      } else if (item.kind === 'asst_file' && item.file && item.file.key) {
        slot.asstFiles.set(item.file.key, item.file);
      }
    }
  }

  async function hydrateLiveWarmSlotReadOnly(slot, stBody) {
    const res = await fetch(
      '/session/' +
        encodeURIComponent(slot.sessionId) +
        '/transcript?limit=' +
        String(WARM_HYDRATE_PAGE_SIZE) +
        '&direction=backward',
      { headers: { Authorization: 'Bearer ' + token() } },
    );
    if (!res.ok || slot.sessionId === ctx.watchedSessionId) return false;
    const page = await res.json();
    if (slot.sessionId === ctx.watchedSessionId) return false;
    const freshModel = TranscriptModel.createTranscriptModel();
    const rows = TranscriptModel.replayStoredPage(
      page && Array.isArray(page.events) ? page.events : [],
    );
    markStoredTurnEnds(rows);
    freshModel.prependItems(rows, () => {});
    slot.model = freshModel;
    slot.userTurnsSeen = rows.filter(
      (r) => r && r.kind === 'user' && !r.midTurn,
    ).length;
    slot.forkTurnCount = 0;
    slot.asstThisTurn = false;
    slot.runningToolIds.clear();
    slot.asstFiles.clear();
    noteWarmSlotAssistantFilesFromRows(slot, rows);
    slot.insideReplay = false;
    slot.transcriptAnchorRecordId = null;
    slot.transcriptCursor = strOr(page && page.nextCursor, '') || null;
    slot.transcriptExhausted =
      !page || page.hasMore !== true || !slot.transcriptCursor;
    const watermark =
      stBody && typeof stBody.lastEventId === 'number' && stBody.lastEventId >= 0
        ? stBody.lastEventId
        : !slot.needsResync &&
            typeof slot.lastSeenEventId === 'number' &&
            slot.lastSeenEventId > 0
          ? slot.lastSeenEventId
          : null;
    slot.lastSeenEventId = watermark;
    slot.daemonTurnActive = !!(stBody && stBody.hasActivePrompt === true);
    slot.turnOpen = slot.daemonTurnActive;
    slot.bgHasBgTasks = !!(stBody && stBody.hasRunningBackgroundTasks === true);
    slot.hasPendingPermission = !!(
      stBody &&
      (stBody.isWaitingForPermission === true ||
        stBody.isWaitingForUserQuestion === true)
    );
    slot.needsResync = false;
    slot.everConnected = true;
    markBgSlotAdvanced(slot);
    clearSessionError(slot.sessionId);
    return true;
  }

  async function resyncWarmSlotInBackground(slot) {
    if (!slot || !token() || slot.resyncing || slot.sessionId === ctx.watchedSessionId)
      return false;
    // #294: a background slot never brings back a conversation ended on purpose.
    if (endedOnPurpose.has(slot.sessionId)) {
      evictWarmSession(slot.sessionId);
      return false;
    }
    slot.resyncing = true;
    try {
      // Prefer read-only /status + /transcript hydration whenever the
      // session is already loaded in its workspace daemon: POST /resume
      // triggers daemon `load`, which costs ~1-2s per session and clears
      // the SSE event ring for other attached streams.
      const st = await rcCall(
        '/session/' + encodeURIComponent(slot.sessionId) + '/status',
      );
      if (slot.sessionId === ctx.watchedSessionId) return false;
      if (st.ok && st.body) {
        // #311: for an actively running Qwen turn, GET /transcript only has
        // completed on-disk records (missing in-flight liveJournal chunks).
        // Attach Last-Event-ID: 0 so SessionEventsHub replays the full WAL
        // + live turn chunks read-only without disturbing the daemon via
        // POST /resume. Antigravity's /transcript serves rec.events directly.
        if (
          st.body.hasActivePrompt === true &&
          st.body.engine !== 'antigravity' &&
          !slot.needsResync
        ) {
          slot.model = TranscriptModel.createTranscriptModel();
          slot.userTurnsSeen = 0;
          slot.forkTurnCount = 0;
          slot.asstThisTurn = false;
          slot.runningToolIds.clear();
          slot.asstFiles.clear();
          slot.insideReplay = true;
          slot.lastSeenEventId = 0;
          slot.daemonTurnActive = true;
          slot.turnOpen = true;
          slot.bgHasBgTasks = !!(
            st.body.hasRunningBackgroundTasks === true
          );
          slot.hasPendingPermission = !!(
            st.body.isWaitingForPermission === true ||
            st.body.isWaitingForUserQuestion === true
          );
          slot.everConnected = true;
          clearSessionError(slot.sessionId);
          return true;
        }
        const hydrated = await hydrateLiveWarmSlotReadOnly(slot, st.body);
        if (hydrated) return true;
      } else if (st.status >= 500) {
        markSessionError(slot.sessionId, 'daemon unavailable', true);
        return false;
      }

      const cwd = slot.cwd || (liveRowMeta(slot.sessionId) || {}).cwd || '';
      if (!cwd || !tokenCanResume()) {
        slot.needsResync = true;
        return false;
      }
      const res = await fetch(
        '/session/' + encodeURIComponent(slot.sessionId) + '/resume',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + token(),
          },
          // #294: not explicit, so refused for a session ended on purpose.
          body: JSON.stringify({ cwd }),
        },
      );
      if (res.status === 409) {
        const refused = await res.json().catch(() => null);
        if (refused && refused.code === 'session_ended') {
          endedOnPurpose.add(slot.sessionId);
          evictWarmSession(slot.sessionId);
          return false;
        }
      }
      if (!res.ok || slot.sessionId === ctx.watchedSessionId) {
        if (res.status >= 500) {
          markSessionError(slot.sessionId, 'daemon unavailable', true);
        }
        return false;
      }
      const j = await res.json();
      if (slot.sessionId === ctx.watchedSessionId) return false;
      const freshModel = TranscriptModel.createTranscriptModel();
      slot.model = freshModel;
      slot.userTurnsSeen = 0;
      slot.forkTurnCount = 0;
      slot.asstThisTurn = false;
      slot.runningToolIds.clear();
      slot.asstFiles.clear();
      slot.insideReplay = true;
      const replay = [].concat(
        Array.isArray(j.compactedReplay) ? j.compactedReplay : [],
        Array.isArray(j.liveJournal) ? j.liveJournal : [],
      );
      let from = 0;
      for (const f of replay) {
        if (f && Number.isFinite(f.id) && f.id > from) from = f.id;
        applyBackgroundFrame(slot, f, f && Number.isFinite(f.id) ? f.id : null);
      }
      slot.insideReplay = false;
      if (typeof j.lastEventId === 'number' && j.lastEventId >= 0) {
        from = j.lastEventId;
      }
      slot.lastSeenEventId = from;
      slot.daemonTurnActive = j.hasActivePrompt === true;
      slot.turnOpen = j.hasActivePrompt === true;
      if (j.historyHasMore === true && typeof j.historyAnchorRecordId === 'string') {
        slot.transcriptAnchorRecordId = j.historyAnchorRecordId;
        slot.transcriptExhausted = false;
      } else if (j.historyHasMore === false && replay.length > 0) {
        slot.transcriptAnchorRecordId = null;
        slot.transcriptExhausted = true;
      }
      slot.needsResync = false;
      slot.everConnected = true;
      markBgSlotAdvanced(slot);
      clearSessionError(slot.sessionId);
      return true;
    } catch {
      return false;
    } finally {
      slot.resyncing = false;
    }
  }

  function scheduleBgStreamRetry(slot) {
    if (!slot || !warmSessions.has(slot.sessionId)) return;
    if (slot.sessionId === ctx.watchedSessionId && ctx.watchStreamAlive) return;
    if (slot.bgRetryTimer) return;
    const attempt = slot.bgRetryAttempt || 0;
    if (attempt >= 8) return;
    const delay =
      BG_RETRY_DELAYS[Math.min(attempt, BG_RETRY_DELAYS.length - 1)];
    slot.bgRetryAttempt = attempt + 1;
    slot.bgRetryTimer = setTimeout(() => {
      slot.bgRetryTimer = null;
      if (!warmSessions.has(slot.sessionId) || !token()) return;
      if (document.hidden && !isNativeShell()) return;
      if (slot.sessionId === ctx.watchedSessionId && ctx.watchStreamAlive) return;
      startBackgroundWarmStream(slot, false);
    }, delay);
  }

  function startBackgroundWarmStream(initialSlot, parkingNow) {
    if (
      !initialSlot ||
      !token() ||
      (!parkingNow &&
        initialSlot.sessionId === ctx.watchedSessionId &&
        ctx.watchStreamAlive)
    )
      return;
    if (initialSlot.bgStream && initialSlot.bgStream.alive) return;
    stopBgStream(initialSlot);
    const ctl = new AbortController();
    const bg = {
      controller: ctl,
      alive: true,
      connected: false,
      stallTimer: null,
      slot: initialSlot,
    };
    initialSlot.bgStream = bg;
    enforceBgStreamCap();
    if (initialSlot.bgStream !== bg) return;
    void (async () => {
      let shouldRetry = false;
      let needsBgResync = false;
      let fgStalled = false;
      const slotOf = () => bg.slot || initialSlot;
      const isFg = () =>
        ctx.watchedSessionId === slotOf().sessionId &&
        foregroundUsesBgStream === bg;
      const armStall = () => {
        if (bg.stallTimer) clearTimeout(bg.stallTimer);
        const timeoutMs = isFg() ? watchStallMs : BG_STALL_MS;
        bg.stallTimer = setTimeout(() => {
          bg.stallTimer = null;
          if (slotOf().bgStream !== bg) return;
          shouldRetry = true;
          if (isFg()) fgStalled = true;
          try {
            ctl.abort();
          } catch {
            /* ignore */
          }
        }, timeoutMs);
      };
      try {
        const slot = slotOf();
        const headers = { Authorization: 'Bearer ' + token() };
        const from = slot.lastSeenEventId;
        slot.insideReplay = from != null;
        if (from != null) {
          headers['Last-Event-ID'] = String(from);
        }
        const res = await fetch(
          '/session/' + encodeURIComponent(slot.sessionId) + '/events',
          { headers, signal: ctl.signal },
        );
        if (!res.ok || slotOf().bgStream !== bg) {
          const cur = slotOf();
          if (res && cur.bgStream === bg) {
            if (res.status === 412) {
              cur.needsResync = true;
              needsBgResync = true;
            } else if (res.status >= 500) {
              markSessionError(cur.sessionId, 'daemon unavailable', true);
              shouldRetry = true;
            } else if (
              res.status === 404 &&
              (cur.everConnected || cur.model.items.length > 0)
            ) {
              if (cur.turnOpen || cur.daemonTurnActive) {
                markSessionError(
                  cur.sessionId,
                  'stopped prematurely',
                  true,
                );
              }
              cur.turnOpen = false;
              cur.daemonTurnActive = false;
            }
          }
          return;
        }
        bg.connected = true;
        slotOf().everConnected = true;
        slotOf().bgRetryAttempt = 0;
        slotOf().lastBgByteAt = Date.now();
        if (daemonSessionDead.has(slotOf().sessionId)) {
          clearSessionError(slotOf().sessionId);
        }
        armBgIdleVerify(slotOf());
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        armStall();
        for (;;) {
          const { value, done } = await reader.read();
          if (done || slotOf().bgStream !== bg) {
            if (done && slotOf().bgStream === bg) shouldRetry = true;
            break;
          }
          if (value && value.length > 0) {
            const nowMs = Date.now();
            slotOf().lastBgByteAt = nowMs;
            if (isFg()) ctx.lastWatchByteAt = nowMs;
            armStall();
          }
          buf += dec.decode(value, { stream: true });
          const blocks = buf.split('\n\n');
          buf = blocks.pop() || '';
          for (const block of blocks) {
            if (slotOf().bgStream !== bg) break;
            const lines = block.split('\n');
            const idLine = lines.find((l) => l.startsWith('id:'));
            let eid = null;
            if (idLine) {
              const p = Number(idLine.slice(3).trim());
              if (Number.isFinite(p)) eid = p;
            }
            const dataLine = lines.find((l) => l.startsWith('data:'));
            if (!dataLine) continue;
            let ev;
            try {
              ev = JSON.parse(dataLine.slice(5).trim());
            } catch {
              continue;
            }
            if (eid === null && ev && Number.isFinite(ev.id)) {
              eid = ev.id;
            }
            const cur = slotOf();
            if (isFg()) {
              if (Number.isFinite(eid)) {
                ctx.lastSeenEventId = eid;
                cur.lastSeenEventId = eid;
                persistWatch();
              }
              if (ev && ev.type === 'state_resync_required') {
                pendingResyncCwd = resolveWatchedSessionCwd(cur.sessionId);
                if (ctx.roster.sessionId === cur.sessionId) rosterGap();
                if (ctx.agentsState && ctx.agentsState.sessionId === cur.sessionId)
                  agentsGap();
                ctl.abort();
                break;
              } else if (
                ev &&
                ev.type === 'permission_request' &&
                ev.data
              ) {
                renderPermissionCard(ev.data, cur.sessionId);
              } else if (
                ev &&
                ev.type === 'permission_resolved' &&
                ev.data &&
                ev.data.requestId
              ) {
                resolveCard(ev.data.requestId);
              }
              log(JSON.stringify(ev));
              ctx.frameEventId = eid;
              try {
                renderFrame(ev);
              } finally {
                ctx.frameEventId = null;
              }
              notePlaceFrame(ev && ev.type === 'replay_complete');
              continue;
            }
            if (ev && ev.type === 'state_resync_required') {
              cur.needsResync = true;
              needsBgResync = true;
              ctl.abort();
              break;
            }
            if (!cur.insideReplay && ev && ev.type === 'session_update') {
              cur.bgResyncCount = 0;
            }
            applyBackgroundFrame(cur, ev, eid);
          }
        }
      } catch {
        if (!ctl.signal.aborted) shouldRetry = true;
      } finally {
        if (bg.stallTimer) {
          clearTimeout(bg.stallTimer);
          bg.stallTimer = null;
        }
        const cur = slotOf();
        const wasFg =
          ctx.watchedSessionId === cur.sessionId &&
          foregroundUsesBgStream === bg;
        if (foregroundUsesBgStream === bg) {
          foregroundUsesBgStream = null;
        }
        if (cur.bgStream === bg) {
          bg.alive = false;
          bg.connected = false;
          cur.bgStream = null;
          if (wasFg) {
            ctx.watchStreamAlive = false;
            if (pendingResyncCwd) {
              const rcwd = pendingResyncCwd;
              pendingResyncCwd = null;
              void resumeConversation(
                cur.sessionId,
                rcwd,
                ctx.watchedSessionTitle,
              );
            } else if (shouldRetry || fgStalled) {
              setStatus(fgStalled ? 'stream stalled' : 'stream ended');
              if (ctx.roster.sessionId === cur.sessionId) rosterGap();
              if (ctx.agentsState && ctx.agentsState.sessionId === cur.sessionId)
                agentsGap();
              void refreshPastConversations(ctx.curDirPath);
              scheduleWatchRetry(0);
            }
          } else if (needsBgResync) {
            const resyncAttempt = (cur.bgResyncCount || 0) + 1;
            cur.bgResyncCount = resyncAttempt;
            if (resyncAttempt > 4) {
              scheduleBgStreamRetry(cur);
            } else {
              void resyncWarmSlotInBackground(cur).then((ok) => {
                if (!ok || warmSessions.get(cur.sessionId) !== cur) return;
                if (resyncAttempt === 1) {
                  startBackgroundWarmStream(cur, false);
                } else {
                  scheduleBgStreamRetry(cur);
                }
              });
            }
          } else if (shouldRetry) {
            if (cur.turnOpen || cur.daemonTurnActive) {
              void rcCall(
                '/session/' + encodeURIComponent(cur.sessionId) + '/status',
              ).then((st) => {
                if (!st.ok && (st.status >= 500 || st.status === 404)) {
                  cur.turnOpen = false;
                  cur.daemonTurnActive = false;
                  markSessionError(cur.sessionId, 'daemon stopped', true);
                }
              });
            }
            if (
              cur.turnOpen ||
              cur.daemonTurnActive ||
              isSessionLiveInList(cur.sessionId)
            ) {
              scheduleBgStreamRetry(cur);
            }
          }
          renderLiveStrip();
        }
      }
    })();
  }

  function ensureWarmStreamsAlive(waking) {
    if (!token()) return;
    const now = Date.now();
    warmSessions.forEach((slot, sid) => {
      if (sid === ctx.watchedSessionId) return;
      if (slot.bgRetryTimer) {
        clearTimeout(slot.bgRetryTimer);
        slot.bgRetryTimer = null;
      }
      slot.bgRetryAttempt = 0;
      if (
        slot.bgStream &&
        slot.bgStream.alive &&
        now - (slot.lastBgByteAt || 0) >
          (waking ? WAKE_STALE_STREAM_MS : BG_STALL_MS)
      ) {
        stopBgStream(slot);
      }
      if (slot.needsResync) {
        void resyncWarmSlotInBackground(slot).then((ok) => {
          if (ok && warmSessions.get(sid) === slot) {
            startBackgroundWarmStream(slot, false);
          }
        });
        return;
      }
      if (
        (!slot.bgStream || !slot.bgStream.alive) &&
        (slot.turnOpen || slot.daemonTurnActive || isSessionLiveInList(sid))
      ) {
        startBackgroundWarmStream(slot, false);
      }
    });
  }

  function prewarmLiveStripSessions() {
    if (!ctx.watchedSessionId || !token()) return;
    for (const s of ctx.pastConvos) {
      if (
        !s ||
        !s.live ||
        s.parentSessionId ||
        (typeof isThread === 'function'
          ? isThread(s)
          : Boolean(
              s.spawnedBy ||
                (s.liveState &&
                  (s.liveState.parentSessionId || s.liveState.spawnedBy)),
            )) ||
        !s.sessionId
      ) {
        continue;
      }
      if (s.sessionId === ctx.watchedSessionId) continue;
      if (warmSessions.has(s.sessionId) || prewarmedIds.has(s.sessionId)) continue;
      if (warmSessions.size >= WARM_SESSION_CAP) {
        if (!evictOldestWarmVictim(s.sessionId)) break;
      }
      prewarmedIds.add(s.sessionId);
      const ls = s.liveState;
      const slot = {
        sessionId: s.sessionId,
        title: strOr(s.title, ''),
        cwd: rowFolder(s) || '',
        model: TranscriptModel.createTranscriptModel(),
        lastSeenEventId: null,
        transcriptCursor: null,
        transcriptAnchorRecordId: null,
        transcriptExhausted: false,
        userTurnsSeen: 0,
        forkTurnCount: 0,
        asstThisTurn: false,
        turnOpen: !!(
          s.hasActivePrompt ||
          s.activity === 'running' ||
          (ls &&
            (ls.hasActivePrompt ||
              (ls.activeWorkState === 'active' &&
                ls.hasRunningBackgroundTasks !== true)))
        ),
        daemonTurnActive: !!(
          s.hasActivePrompt ||
          s.activity === 'running' ||
          (ls &&
            (ls.hasActivePrompt ||
              (ls.activeWorkState === 'active' &&
                ls.hasRunningBackgroundTasks !== true)))
        ),
        insideReplay: true,
        runningToolIds: new Set(),
        lastTurnStopReason: '',
        planFramesSeen: 0,
        ctxInfo: null,
        ctxUsage: null,
        liveIn: 0,
        liveOut: 0,
        asstFiles: new Map(),
        savedPlace: { end: true },
        bgAdvanced: true,
        everConnected: false,
        hasPendingPermission: !!(
          s.hasPendingPermission ||
          (ls && (ls.isWaitingForPermission || ls.isWaitingForUserQuestion))
        ),
        needsResync: false,
        resyncing: false,
        bgRetryAttempt: 0,
        bgRetryTimer: null,
        bgStream: null,
        lastBgByteAt: 0,
      };
      warmSessions.set(s.sessionId, slot);
      // Hydrate read-only via /status + /transcript first so we attach at
      // the live watermark instead of overflowing Last-Event-ID: 0 and
      // triggering a heavy POST /session/:id/load across all live daemons.
      void resyncWarmSlotInBackground(slot).then((ok) => {
        if (warmSessions.get(s.sessionId) !== slot) return;
        if (ok || slot.lastSeenEventId > 0) {
          startBackgroundWarmStream(slot, false);
        } else {
          startBackgroundWarmStream(slot, false);
        }
      });
    }
  }

  function parkCurrentSession(nextSessionId) {
    const curId = ctx.watchedSessionId;
    if (!curId || curId === nextSessionId) return;
    const hasContent =
      ctx.activeModel.items.length > 0 || ctx.lastSeenEventId != null;
    if (!hasContent) return;
    const prevSlot = warmSessions.get(curId);
    const reuseBg =
      prevSlot &&
      prevSlot.bgStream &&
      prevSlot.bgStream.alive &&
      prevSlot.bgStream.connected
        ? prevSlot.bgStream
        : null;
    if (!reuseBg && prevSlot) stopBgStream(prevSlot);
    ctx.activeModel.hideProcessing();
    const savedPlace =
      ctx.transcriptView && typeof ctx.transcriptView.readerAnchor === 'function'
        ? ctx.transcriptView.readerAnchor()
        : { end: true };
    const slot = {
      sessionId: curId,
      title:
        ctx.watchedSessionTitle ||
        (prevSlot && prevSlot.title) ||
        '',
      cwd:
        ctx.watchedSessionCwd ||
        (ctx.ctxInfo && ctx.ctxInfo.cwd) ||
        (prevSlot && prevSlot.cwd) ||
        '',
      model: ctx.activeModel,
      lastSeenEventId: ctx.lastSeenEventId,
      transcriptCursor: ctx.transcriptCursor,
      transcriptAnchorRecordId: ctx.transcriptAnchorRecordId,
      transcriptExhausted: ctx.transcriptExhausted,
      userTurnsSeen: ctx.userTurnsSeen,
      forkTurnCount: ctx.forkTurnCount,
      asstThisTurn: ctx.asstThisTurn,
      turnOpen: ctx.turnOpen,
      daemonTurnActive: ctx.daemonTurnActive,
      insideReplay: false,
      runningToolIds: new Set(runningToolIds),
      lastTurnStopReason: ctx.lastTurnStopReason,
      planFramesSeen: ctx.planFramesSeen,
      ctxInfo: ctx.ctxInfo ? { ...ctx.ctxInfo } : null,
      ctxUsage: ctx.ctxUsage ? { ...ctx.ctxUsage } : null,
      liveIn: ctx.liveIn,
      liveOut: ctx.liveOut,
      asstFiles: new Map(sessionAsstFiles),
      savedPlace,
      bgAdvanced: false,
      everConnected: true,
      hasPendingPermission: Boolean(pinnedCard()),
      bgHasBgTasks: Boolean(
        (typeof rosterRunning === 'function' && rosterRunning().length > 0) ||
          (typeof agentsOn === 'function' &&
            agentsOn() &&
            typeof agentsRunningCount === 'function' &&
            agentsRunningCount() > 0),
      ),
      needsResync: false,
      resyncing: false,
      bgRetryAttempt: 0,
      bgRetryTimer: null,
      bgStream: reuseBg,
      lastBgByteAt: reuseBg ? prevSlot.lastBgByteAt || Date.now() : Date.now(),
    };
    if (reuseBg) {
      reuseBg.slot = slot;
    }
    warmSessions.delete(curId);
    warmSessions.set(curId, slot);
    while (warmSessions.size > WARM_SESSION_CAP) {
      if (!evictOldestWarmVictim(curId)) break;
    }
    const hIdx = warmHistory.indexOf(curId);
    if (hIdx >= 0) warmHistory.splice(hIdx, 1);
    warmHistory.push(curId);
    if (warmHistory.length > 12) warmHistory.shift();

    // Save place & detach the outgoing foreground stream BEFORE detaching
    // activeModel so neither savePlace() nor an in-flight SSE chunk sees
    // the empty transitional model while a cold /resume is in flight.
    savePlace();
    ctx.placeSavedBeforeClear = curId;
    clearWatchRetry();
    if (reuseBg && foregroundUsesBgStream === reuseBg) {
      foregroundUsesBgStream = null;
    }
    const prevCtl = controller;
    controller = null;
    ctx.watchStreamAlive = false;
    if (prevCtl) {
      try {
        prevCtl.abort();
      } catch {
        /* ignore */
      }
    }

    // Detach onto a fresh empty model BEFORE clearTranscript/resume runs so
    // the outgoing session's model stays untouched in warmSessions.
    swapActiveModel(TranscriptModel.createTranscriptModel(), null);

    if (slot.turnOpen || slot.daemonTurnActive || isSessionLiveInList(curId)) {
      startBackgroundWarmStream(slot, true);
    }
    renderLiveStrip();
  }

  function activateWarmSession(sessionId, opts) {
    const slot = warmSessions.get(sessionId);
    if (!slot || slot.needsResync) return false;
    if (ctx.watchedSessionId && ctx.watchedSessionId !== sessionId) {
      parkCurrentSession(sessionId);
    }
    const canAdoptBg = !!(
      slot.bgStream &&
      slot.bgStream.alive &&
      slot.bgStream.connected
    );
    if (!canAdoptBg) {
      stopBgStream(slot);
    }
    warmSessions.delete(sessionId);
    warmSessions.set(sessionId, slot);

    const nextTitle = strOr(opts && opts.title, '') || slot.title || null;
    const nextCwd = strOr(opts && opts.cwd, '') || slot.cwd || null;
    slot.title = nextTitle || '';
    slot.cwd = nextCwd || '';

    findClose(false);
    stopQuietWatch();
    ctx.processingShown = false;
    clearCrashBanner();
    clearUnsent();
    selfEchoes.length = 0;

    ctx.watchedSessionCwd = nextCwd;
    ctx.lastSeenEventId = slot.lastSeenEventId;
    ctx.transcriptCursor = slot.transcriptCursor;
    ctx.transcriptAnchorRecordId = slot.transcriptAnchorRecordId;
    ctx.transcriptExhausted = slot.transcriptExhausted;
    ctx.transcriptPaging = false;
    ctx.userTurnsSeen = slot.userTurnsSeen;
    ctx.forkTurnCount = slot.forkTurnCount;
    ctx.asstThisTurn = slot.asstThisTurn;
    ctx.turnOpen = slot.turnOpen;
    ctx.daemonTurnActive = slot.daemonTurnActive;
    runningToolIds.clear();
    slot.runningToolIds.forEach((id) => runningToolIds.add(id));
    ctx.lastTurnStopReason = slot.lastTurnStopReason || '';
    ctx.planFramesSeen = slot.planFramesSeen;
    ctx.ctxInfo = slot.ctxInfo ? { ...slot.ctxInfo } : null;
    ctx.ctxUsage = slot.ctxUsage ? { ...slot.ctxUsage } : null;
    ctx.liveIn = slot.liveIn || 0;
    ctx.liveOut = slot.liveOut || 0;
    sessionAsstFiles.clear();
    slot.asstFiles.forEach((v, k) => sessionAsstFiles.set(k, v));
    slot.hasPendingPermission = false;
    const targetPlace = slot.bgAdvanced ? { end: true } : slot.savedPlace;
    slot.bgAdvanced = false;
    cancelPlaceRestore();

    swapActiveModel(slot.model, targetPlace);
    if (ctx.turnOpen && runningToolIds.size === 0) {
      setProcessing(true);
    }
    renderPlanStrip();
    renderFooter();
    renderStatusLine();
    renderStored();

    const watchCursor =
      slot.lastSeenEventId != null
        ? slot.lastSeenEventId
        : slot.model.items.length > 0 || slot.everConnected
          ? null
          : 0;
    void startWatch(sessionId, watchCursor, nextTitle, {
      keepWarm: true,
      adoptBgStream: canAdoptBg,
    });
    if (opts && opts.hostTerminal) {
      void requestHostTerminal(sessionId);
    }
    renderLiveStrip();
    return true;
  }

  function switchToConversation(sessionId, cwd, title, opts) {
    if (!sessionId) return;
    closeListToChat();
    if (
      sessionId === ctx.watchedSessionId &&
      ctx.watchStreamAlive &&
      transcriptModel.items.length > 0
    ) {
      if (opts && opts.hostTerminal) void requestHostTerminal(sessionId);
      return;
    }
    // #294: a tap on a conversation ended on purpose asks for it back. Its
    // warm slot is from before the end and its row may still say live, so
    // both are passed over for the resume, the only path that revives it.
    const endedHere = endedOnPurpose.has(sessionId);
    if (endedHere) evictWarmSession(sessionId);
    const warm = endedHere ? undefined : warmSessions.get(sessionId);
    if (warm && !warm.needsResync && (warm.model.items.length > 0 || warm.lastSeenEventId != null)) {
      activateWarmSession(sessionId, { cwd, title, ...opts });
      return;
    }
    const liveRow = liveRowMeta(sessionId);
    const isLive =
      !endedHere &&
      (!!(opts && opts.live) || !!(liveRow && liveRow.live));
    const effCwd = strOr(cwd, '') || (liveRow && strOr(liveRow.cwd, '')) || '';
    const effTitle = strOr(title, '') || (liveRow && strOr(liveRow.title, '')) || '';
    parkCurrentSession(sessionId);
    if (isLive) {
      // Daemon already has this session open in memory: attach directly to
      // its SSE stream without running a full disk POST /session/:id/resume.
      ctx.lastSeenEventId = null;
      ctx.watchedSessionCwd = effCwd || null;
      void startWatch(sessionId, 0, effTitle || null);
      if (opts && opts.hostTerminal) void requestHostTerminal(sessionId);
      renderLiveStrip();
      return;
    }
    // A switch is a tap: explicit (#294).
    void resumeConversation(sessionId, effCwd, effTitle, {
      ...opts,
      explicit: true,
    });
    renderLiveStrip();
  }

  // issue #46: while a session is watched, the event stream is the
  // only card source - if a permission_request frame was lost (ring
  // overflow, daemon restart, reload mid-question) the card never
  // arrives. A light status poll covers the gap: it redraws still-
  // pending interactions and marks locally stale cards resolved.
  // 5 s keeps a stuck question recoverable without hammering the
  // daemon; the fetch is one small JSON summary. Pauses while the tab
  // is backgrounded or nothing is watched, like startHealthPoll.
  // issue #46: NOT gated on watchStreamAlive - a dead stream (minimize
  // killed the SSE, a failed connect, a pending resync) is exactly when
  // this safety net has to keep redrawing the pending card.
  let pendingCardsPollId = null;
  function startPendingCardsPoll() {
    if (pendingCardsPollId) return;
    pendingCardsPollId = setInterval(() => {
      if (document.hidden || !ctx.watchedSessionId) return;
      void refreshPendingCards(ctx.watchedSessionId);
    }, 5000);
  }

  // POST /session/<id>/resume { cwd } (Bearer). On 200, hand off to the
  // SAME watch flow the New-conversation button uses.
  //
  // issue #67: opts.hostTerminal asks the host for a terminal mirroring the
  // conversation this call brings on screen, which the create button has
  // always done and no switch path ever did. It is a caller flag rather than
  // an unconditional call because this function is also the #39 resync
  // self-heal, reached from startWatch's finally with nobody behind it: a
  // request there would open a tab on every recovery, and a resync storm
  // would open one per resync. The ask belongs to the tap, not to the
  // hand-off. Default off, so a new caller cannot inherit it by accident.
  // Resolves true once the resume answered 200 and its watch started.
  // #150: opts.walReloadFrom (a number, or null) is the 412's lastEventId
  // on the WAL reload path, used when an older daemon's answer has no
  // watermark or no frames.
  // #294: opts.explicit marks a resume a person asked for (a tap, Join,
  // Retry resume, a send to an unloaded conversation). Only that brings
  // back a conversation ended on purpose; the gateway refuses any other
  // resume of one 409 session_ended (the self-heal, a WAL reload, the #39
  // re-resume). Default off, so a new caller cannot revive one by accident.
  async function resumeConversation(sessionId, cwd, title, opts) {
    if (!token()) {
      setStatus('pair first');
      return false;
    }
    lastResumeRetryable = false;
    // #172: a resume is a switch asked for, so it moves the number at the
    // tap. A cold A then a warm B used to end on A, because A's answer
    // landed last, cleared B's transcript and aborted B's watch. The
    // resync self-heal and the deep link come through here too.
    noteConversationSwitch();
    const gen = ctx.switchGen;
    const label = title || 'session ' + sessionId.slice(0, 8);
    setStatus('resuming ' + label + '…');
    const run = (async () => {
      try {
        const res = await fetch(
          '/session/' + encodeURIComponent(sessionId) + '/resume',
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: 'Bearer ' + token(),
            },
            body: JSON.stringify(
              opts && opts.explicit ? { cwd, explicit: true } : { cwd },
            ),
          },
        );
        if (gen !== ctx.switchGen) return false;
        if (res.status === 200) {
          endedOnPurpose.delete(sessionId); // #294: running again
          const j = await res.json();
          if (gen !== ctx.switchGen) return false;
          goneResumed.delete(sessionId);
          ctx.lastSeenEventId = null;
          // Resume is a conversation SWITCH, not a reconnect: startWatch
          // only self-clears when fromEventId is null (which would skip the
          // replay), so wipe the stale transcript here for the replayed
          // history to render on a clean slate. #186: the cards of the
          // conversation being resumed stay; they are still answerable in it.
          clearTranscript(sessionId);
          // issue #39: the daemon's load action returns the transcript in
          // THIS RESPONSE - compactedReplay + liveJournal are DaemonEvent[]
          // (the same shape as SSE frames) - and clears the bus ring after
          // seeding it, so a cursor-0 watch would replay nothing. Render
          // the in-band frames now, then watch from the lastEventId
          // watermark: at the watermark the daemon emits no resync frame,
          // only live events follow. No watermark (older gateway/daemon)
          // → fall back to the max replay-frame id, or cursor 0.
          const replay = [].concat(
            Array.isArray(j.compactedReplay) ? j.compactedReplay : [],
            Array.isArray(j.liveJournal) ? j.liveJournal : [],
          );
          // These frames are the load response's history, not the stream's, so the
          // cursor below has not been sent yet and cannot have armed the gate.
          // They are replay by definition, so the gate is set by hand here.
          // Without this the historical user records would arm the indicator
          // and nothing would ever stand it down, which is the exact failure
          // the gate exists to prevent. startWatch re-derives it from its own
          // cursor immediately after.
          ctx.insideReplay = true;
          for (const f of replay) renderFrame(f);
          if (j.hasActivePrompt !== true) {
            endTurn();
            markPrevTurnEnd();
          }
          let from = 0;
          if (typeof j.lastEventId === 'number') {
            from = j.lastEventId;
          } else {
            for (const f of replay)
              if (f && Number.isFinite(f.id) && f.id > from) from = f.id;
          }
          // issue #46: daemons that predate the in-band resume transcript
          // (e.g. published 0.24.x) return no replay frames, and their
          // lastEventId watermark sits AFTER a pending question's
          // permission_request frame - a watermark watch replays nothing,
          // so the question is invisible and the session looks stuck.
          // With no in-band frames, replay from 0 instead: the daemon's
          // journal still holds the history, the transcript rebuilds, and
          // the question frame re-renders. If that replay is met with a
          // resync (cursor fell out of the ring), the self-heal re-runs
          // this resume and noReplayResynced stops a second from-0
          // attempt (a loop) - the watermark watch plus the status poll
          // still recover the card.
          const walReload =
            !!opts &&
            Object.prototype.hasOwnProperty.call(opts, 'walReloadFrom');
          if (
            walReload &&
            (typeof j.lastEventId !== 'number' || replay.length === 0)
          ) {
            // #150: never from 0 here, which is the cursor that just 412'd:
            // the 412's own lastEventId, or with none (an empty WAL) the
            // newest frame drawn, or no cursor when nothing was.
            if (typeof opts.walReloadFrom === 'number') {
              from = opts.walReloadFrom;
            } else if (from === 0) {
              from = null;
            }
          } else if (
            replay.length === 0 &&
            !noReplayResynced.has(j.sessionId)
          ) {
            from = 0;
            noReplayFallbackSessionId = j.sessionId;
          } else if (
            replay.length === 0 &&
            from === 0 &&
            typeof j.lastEventId !== 'number'
          ) {
            from = null;
          }
          ctx.lastSeenEventId =
            typeof from === 'number' && from > 0 ? from : null;
          ctx.watchedSessionCwd = cwd || null;
          startWatch(
            j.sessionId,
            typeof from === 'number' && Number.isFinite(from) && from >= 0
              ? from
              : null,
            title,
          );
          // #277: chunked loadSession replay supplies historyAnchorRecordId
          // when older stored records precede the resumed tail, so the
          // first Load earlier tap fetches immediately before that anchor.
          if (
            j.historyHasMore === true &&
            typeof j.historyAnchorRecordId === 'string' &&
            j.historyAnchorRecordId
          ) {
            ctx.transcriptAnchorRecordId = j.historyAnchorRecordId;
            ctx.transcriptExhausted = false;
            renderLoadEarlier();
          } else if (j.historyHasMore === false && replay.length > 0) {
            ctx.transcriptAnchorRecordId = null;
            ctx.transcriptExhausted = true;
            renderLoadEarlier();
          }
          if (j.hasActivePrompt === true) {
            ctx.daemonTurnActive = true;
            if (!ctx.turnOpen) showProcessing();
          }
          if (
            j.hasRunningBackgroundTasks === true &&
            ctx.roster.sessionId === j.sessionId &&
            !ctx.rosterReading
          ) {
            void readRoster(j.sessionId);
          }
          // Asked only once the resume has actually succeeded: the route
          // answers 404 for a session the daemon does not know, so a request
          // fired from the call site would queue a tab for a conversation this
          // tap failed to open. Still best-effort in the #49 sense, which is
          // non-blocking rather than silent: requestHostTerminal reports why.
          if (opts && opts.hostTerminal)
            void requestHostTerminal(j.sessionId);
          return true;
        } else {
          // #211: the answer's own status, code and message, and the next
          // step when it names one (a 412 says `recovery: reload`), never a
          // bare "resume failed". The folder, "session not found" and
          // "workspace busy" lines these replaced are in the message the
          // gateway sent (invalid_workspace, session_not_found,
          // workspace_pool_full); the body is the cause and the page only
          // adds what was attempted.
          const body = await res.json().catch(() => null);
          if (body && body.code === 'session_ended') {
            endedOnPurpose.add(sessionId); // #294: not asked again here
          }
          if (gen !== ctx.switchGen) return false;
          if (res.status >= 500 || res.status === 429) {
            lastResumeRetryable = true;
            goneResumed.delete(sessionId);
          }
          const base = describeFailure(res, body, 'resume of ' + label);
          setStatus(
            res.status === 401 || res.status === 403
              ? 'not authorized: ' + base
              : base,
          );
        }
      } catch (e) {
        if (gen !== ctx.switchGen) return false;
        lastResumeRetryable = true;
        goneResumed.delete(sessionId);
        setStatus(
          describeFailure(null, null, {
            did: 'resume of ' + label,
            err: e,
          }),
        );
      }
      return false;
    })();
    const tracked = { sessionId, promise: run };
    resumeInFlight = tracked;
    try {
      return await run;
    } finally {
      if (resumeInFlight === tracked) resumeInFlight = null;
    }
  }

  async function startWatch(id, fromEventId, title, watchOpts) {
    const keepWarm = !!(watchOpts && watchOpts.keepWarm);
    const existingWarm = warmSessions.get(id);
    const adoptBg = !!(
      keepWarm &&
      watchOpts &&
      watchOpts.adoptBgStream &&
      existingWarm &&
      existingWarm.bgStream &&
      existingWarm.bgStream.alive &&
      existingWarm.bgStream.connected
    );
    if (!adoptBg && existingWarm) stopBgStream(existingWarm);
    if (
      foregroundUsesBgStream &&
      (!adoptBg || foregroundUsesBgStream !== existingWarm.bgStream)
    ) {
      const staleBg = foregroundUsesBgStream;
      foregroundUsesBgStream = null;
      if (staleBg.slot && staleBg.slot.sessionId === id) {
        stopBgStream(staleBg.slot);
      }
    }
    // A fresh watch makes any pending self-heal retry stale.
    clearWatchRetry();
    // Any fresh watch (manual, deep-link, resume, or the user tapping
    // Reconnect) dismisses the give-up button; self-heal re-shows it
    // only if the budget exhausts again.
    $('reconnect').style.display = 'none';
    if (id !== ctx.watchedSessionId) clearIdleGhost();
    // #175, #185: reaching another conversation is what the list and the
    // folder screen were opened for (a row, #193's Start here, New
    // conversation in this folder), so they shut rather than sit over it.
    // Keyed on a change of conversation so a self-heal re-watch of the
    // same one does not shut them under a reader still browsing folders.
    if (id !== ctx.watchedSessionId) setListOpen(false);
    if (id !== ctx.deepLinkSessionId) ctx.deepLinkSessionId = null;
    // #182: the draft belongs to the conversation it was typed for, the
    // same rule the outbox (#70) follows, so a switch files the composer's
    // text under the conversation being left and brings back the one being
    // opened. A re-watch of the same conversation (a self-heal) leaves the
    // composer alone.
    const switching = id !== ctx.watchedSessionId;
    if (switching) {
      // #173: the note says this window joined the conversation it is
      // leaving, so it goes with it.
      hideJoinedNote();
      saveDraft();
      // The reader's place in the conversation being left is saved now,
      // while its rows are still the ones on screen (unless clearTranscript
      // already saved it right before wiping the rows).
      if (ctx.placeSavedBeforeClear !== ctx.watchedSessionId) savePlace();
      ctx.placeSavedBeforeClear = null;
      cancelPlaceRestore();
      // #172: before watchedSessionId moves, so nothing asked for the
      // conversation being left can land in this one.
      noteConversationSwitch();
    } else {
      ctx.placeSavedBeforeClear = null;
    }
    ctx.watchedSessionId = id;
    // #255: a thread being opened is listed though threads are hidden.
    if (switching && ctx.uiHideThreads === true) renderList();
    // #201: the strip follows the conversation, so A's files come back
    // when A is watched again.
    renderPendingAttachments();
    if (switching) {
      $('prompt').value = loadDraft(id);
      autoGrowPrompt();
      // #184: arriving in a conversation is what the list was opened for.
      setListOpen(false);
    }
    // The stored list names a conversation, so a switch refetches it rather
    // than leaving the previous session's files under this heading.
    syncStoredForSession(switching, keepWarm);
    // Same rule for the summary: it describes the conversation it was
    // asked about, so it cannot stay on screen through a switch.
    syncRecapForSession();
    // #133: same rule for the side answer, but it clears without re-asking
    // -- the question was typed and costs a model call, so a swipe must not
    // spend another one behind the reader's back.
    syncBtwForSession();
    // #110: the agents roster names a conversation too.
    syncAgentsForSession();
    // #222: so does the background roster. Called here rather than only
    // from the status line, because a switch draws no status line: hooking
    // it there alone leaves a conversation with no turn ever run in it
    // unread, which is the one case this read exists for.
    syncRosterForSession();
    // #127: so does the Artifacts sheet.
    syncArtifactsForSession();
    // #134: an armed handover belongs to the conversation that was on
    // screen when it was armed, so a switch disarms it -- otherwise the next
    // press hands over whatever conversation the reader swiped to, which is
    // not the one they were warned about. The note itself is not cleared: it
    // names a conversation, so coming back to that conversation finds it
    // still true, and any other conversation leaves it off screen.
    disarmWtReset();
    renderWtResetNote();
    // #70: the queue belongs to the conversation, not to the window, so it is
    // loaded by session id here. Moving to another conversation takes the
    // strip off screen rather than discarding it, and coming back finds it
    // still waiting. A queued message that followed the reader into some
    // other conversation would be the failure this control exists to avoid.
    ctx.outbox = loadOutbox(id);
    renderQueueControl();
    void syncNativeDispatchedOutbox(id);
    ctx.watchedSessionTitle = title || null;
    showSessionTitle(ctx.watchedSessionTitle);
    // issue #46: a re-tap / deep link / resume replaces the previous
    // watch - abort it, so two streams cannot keep appending frames at
    // once. The aborted predecessor's teardown ignores the shared state
    // unless it is still current (the controller-identity checks below),
    // so it cannot clobber the new watch.
    const prevController = controller;
    if (adoptBg && existingWarm && existingWarm.bgStream) {
      // #311: promote the already-connected background SSE stream directly
      // to foreground with zero network reconnect and zero 2s attach stall.
      controller = null;
      if (prevController) prevController.abort();
      foregroundUsesBgStream = existingWarm.bgStream;
      existingWarm.bgStream.slot = existingWarm;
      $('watch').disabled = true;
      $('stop').disabled = false;
      ctx.insideReplay = false;
      goneResumed.delete(id);
      if (!ctx.gatewayOk) setStatusDot(true);
      setStatus('streaming');
      ctx.watchStreamAlive = true;
      ctx.lastWatchByteAt = existingWarm.lastBgByteAt || Date.now();
      ctx.watchRetryAttempt = 0;
      if (daemonSessionDead.has(id)) {
        clearSessionError(id);
      }
      persistWatch();
      renderStatusLine();
      $('composer').style.display = '';
      renderLiveStrip();
      renderLoadEarlier();
      void fetchContext(id);
      void fetchContextUsage(id);
      void loadSessionUsage(id);
      void renderLineage(id);
      void refreshIdleToggle();
      void loadPermRules(false);
      if (
        agentsOn() &&
        (ctx.agentsState.stale ||
          !!ctx.agentsState.err ||
          (ctx.agentsState.rows === null &&
            !ctx.agentsState.reading &&
            !ctx.agentsState.timer))
      ) {
        agentsSchedule(0);
      }
      if (
        ctx.rosterStale ||
        ctx.roster.failed ||
        (!ctx.roster.listed && !ctx.rosterReading)
      ) {
        ctx.rosterStale = false;
        void readRoster(id);
      }
      void refreshPendingCards(id);
      return;
    }
    const myController = (controller = new AbortController());
    if (prevController && prevController !== myController)
      prevController.abort();
    $('watch').disabled = true;
    $('stop').disabled = false;
    ctx.watchStreamAlive = false;
    setStatus('connecting…');
    persistWatch();
    // issue #85: the stall watchdog's state lives out here, not inside the
    // try, so the finally can see it. The reader it watches only exists
    // once the connect succeeds, which is why it is armed further down.
    let stalled = false;
    let stallTimer = null;
    const stopStallWatch = () => {
      if (stallTimer !== null) {
        clearTimeout(stallTimer);
        stallTimer = null;
      }
    };
    try {
      const headers = { Authorization: 'Bearer ' + token() };
      // Asking for a cursor is what asks for a replay, so this is the one
      // place that can say whether the frames about to arrive are history.
      // No cursor means the daemon replays nothing at all, which is why this
      // is set from the cursor and not from the sentinel. See insideReplay.
      ctx.insideReplay = fromEventId != null;
      if (fromEventId != null) {
        headers['Last-Event-ID'] = String(fromEventId);
      }
      const res = await fetch(
        '/session/' + encodeURIComponent(id) + '/events',
        { headers, signal: myController.signal },
      );
      if (controller !== myController || ctx.watchedSessionId !== id) {
        return;
      }
      if (!res.ok) {
        const terminal =
          res.status === 401 || res.status === 403 || res.status === 404;
        // A clone, because the 412 branch below reads the body itself.
        const failBody = await res
          .clone()
          .json()
          .catch(() => null);
        if (controller !== myController || ctx.watchedSessionId !== id) {
          return;
        }
        if (
          res.status === 404 &&
          failBody &&
          failBody.code === 'session_not_found' &&
          ctx.watchedSessionId === id
        ) {
          const ok = await autoResumeGoneSession(id, title);
          if (ok || ctx.watchedSessionId !== id || controller !== myController) {
            return;
          }
          if (lastResumeRetryable) {
            scheduleWatchRetry(503);
            return;
          }
          if (endedOnPurpose.has(id)) {
            // #294: ended on purpose, here or on another device: let go
            // like any gone conversation, said plainly rather than
            // flagged as an error. A tap brings it back.
            forgetGoneSession(ENDED_ON_PURPOSE_NOTE);
            return;
          }
        }
        if (controller !== myController || ctx.watchedSessionId !== id) {
          return;
        }
        const failLine = describeFailure(
          res,
          failBody,
          'connecting to the event stream',
        );
        if (res.status === 401 || res.status === 403) {
          setStatus('not authorized, re-pair: ' + failLine);
        } else if (res.status === 404) {
          markSessionError(id, 'session gone', true);
          setStatus('session gone, pick another conversation: ' + failLine);
        } else {
          if (res.status >= 500) {
            markSessionError(id, 'daemon unavailable', true);
          }
          setStatus(failLine);
        }
        if (terminal) {
          // Re-pair / gone session: nothing to re-attach to.
          $('reconnect').style.display = 'none';
          clearPersistedWatch();
        } else {
          // issue #113: the 412 body names the oldest id the WAL still
          // holds. A null cursor sends no Last-Event-ID header, and the
          // comment above startWatch says that means the daemon replays
          // nothing at all - so the retry reconnected onto an empty
          // stream and clearTranscript() blanked a conversation that is
          // intact on disk. Retry from the boundary replayFrom vouches
          // for instead.
          if (res.status === 412) {
            let body = null;
            try {
              body = await res.json();
            } catch {
              body = null;
            }
            const data =
              body && body.data && typeof body.data === 'object'
                ? body.data
                : {};
            const cwd = resolveWatchedSessionCwd(id);
            if (
              data.recovery === 'reload' &&
              cwd &&
              tokenCanResume() &&
              !walReloaded.has(id) &&
              ctx.watchedSessionId === id
            ) {
              // Its watch starts after an await, so this teardown is done
              // with the shared state by the time it runs.
              void reloadPastWalHorizon(id, cwd, title, data);
            } else {
              retryPastWalHorizon(data);
            }
          } else {
            scheduleWatchRetry(res.status);
          }
        }
        // issue #46: a failed stream connect must not strand a pending
        // question - the status fetch still redraws the card the
        // stream will not deliver.
        if (ctx.watchedSessionId === id) void refreshPendingCards(id);
        return;
      }
      goneResumed.delete(id);
      if (!ctx.gatewayOk) setStatusDot(true);
      setStatus('streaming');
      ctx.watchStreamAlive = true;
      ctx.lastWatchByteAt = Date.now();
      ctx.watchRetryAttempt = 0; // healthy connect: reset the self-heal backoff
      if (daemonSessionDead.has(id)) {
        clearSessionError(id);
      }
      renderStatusLine();
      $('composer').style.display = '';
      if (fromEventId == null && !keepWarm) clearTranscript(id);
      renderLiveStrip();
      // Drawn on every watch, not only the ones that cleared: a watermark
      // watch keeps the rows it already has (and so keeps the cursor that
      // goes with them), but it still has to show whether more exists.
      renderLoadEarlier();
      void fetchContext(id);
      void fetchContextUsage(id);
      void loadSessionUsage(id); // #190
      void renderLineage(id);
      void refreshIdleToggle();
      void loadPermRules(false); // task #27: refresh the rules for this workspace
      if (
        agentsOn() &&
        (ctx.agentsState.stale ||
          !!ctx.agentsState.err ||
          (ctx.agentsState.rows === null &&
            !ctx.agentsState.reading &&
            !ctx.agentsState.timer))
      ) {
        agentsSchedule(0);
      }
      if (
        ctx.rosterStale ||
        ctx.roster.failed ||
        (!ctx.roster.listed && !ctx.rosterReading)
      ) {
        ctx.rosterStale = false;
        void readRoster(id);
      }
      // issue #35: this session just (re)started - the list may predate
      // it. If its transcript file does not exist yet (lazy creation),
      // the startPastConvosPoll interval picks it up once the first
      // record lands.
      void refreshPastConversations(ctx.curDirPath);
      // issue #46: every watch open (fresh tap, deep link, resume,
      // resync self-heal, reload restore) funnels through here - redraw
      // any question/permission cards the stream has not (yet) replayed.
      void refreshPendingCards(id);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      // issue #85: arm the stall watchdog. Every byte counts, the gateway's
      // `: ping` comment lines included - a ping is exactly the proof that
      // the socket still carries writes, which is the one thing a
      // dead-but-open connection stops producing. Cancelling the reader is
      // the whole action: the parked read() below resolves done, the loop
      // exits, and its existing teardown runs scheduleWatchRetry, so
      // recovery keeps the Last-Event-ID contract and the 412/resync
      // self-heal instead of gaining a second reconnect path.
      const armStall = () => {
        if (stallTimer !== null) clearTimeout(stallTimer);
        stallTimer = setTimeout(() => {
          stallTimer = null;
          if (controller !== myController) return;
          stalled = true;
          void reader.cancel().catch(() => {});
        }, watchStallMs);
      };
      armStall();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value.length > 0) {
          ctx.lastWatchByteAt = Date.now();
          armStall();
        }
        buf += decoder.decode(value, { stream: true });
        const blocks = buf.split('\n\n');
        buf = blocks.pop() || '';
        for (const block of blocks) {
          const lines = block.split('\n');
          const idLine = lines.find((l) => l.startsWith('id:'));
          let blockEventId = null; // #182: stamps the rows this frame makes
          if (idLine) {
            const parsed = Number(idLine.slice(3).trim());
            if (Number.isFinite(parsed)) {
              ctx.lastSeenEventId = parsed;
              blockEventId = parsed;
              persistWatch();
            }
          }
          const dataLine = lines.find((l) => l.startsWith('data:'));
          if (!dataLine) continue;
          const payload = dataLine.slice(5).trim();
          let ev;
          try {
            ev = JSON.parse(payload);
          } catch {
            log(payload);
            continue;
          }
          if (ev && ev.type === 'state_resync_required') {
            // issue #39: the daemon's bus epoch changed (daemon restart)
            // or our cursor fell out of the ring - this stream no longer
            // carries the history. Abort this watch; the finally below
            // re-runs the resume flow (in-band reload + fresh watermark)
            // once teardown has completed. Unknown workspace → the
            // finally surfaces a re-tap prompt instead.
            if (controller === myController && ctx.watchedSessionId === id) {
              // issue #46: attribute a resync on the from-0 fallback
              // replay, so the self-heal re-resume demotes to the
              // watermark instead of looping on from-0.
              if (noReplayFallbackSessionId === id) {
                noReplayResynced.add(id);
                noReplayFallbackSessionId = null;
              }
              pendingResyncCwd = resolveWatchedSessionCwd(id);
              // #230: the bus epoch changed, so whatever the roster is
              // showing missed everything between here and the reload.
              if (ctx.roster.sessionId === id) rosterGap();
              if (ctx.agentsState && ctx.agentsState.sessionId === id) agentsGap();
              myController.abort();
            }
            continue;
          } else if (ev && ev.type === 'permission_request' && ev.data) {
            renderPermissionCard(ev.data, id);
          } else if (
            ev &&
            ev.type === 'permission_resolved' &&
            ev.data &&
            ev.data.requestId
          ) {
            resolveCard(ev.data.requestId);
          }
          log(JSON.stringify(ev));
          ctx.frameEventId = blockEventId;
          try {
            renderFrame(ev);
          } finally {
            ctx.frameEventId = null;
          }
          notePlaceFrame(ev && ev.type === 'replay_complete');
        }
      }
      // issue #85: name which of the two it was. A silent socket is not the
      // session finishing, and the retry after it is the recovery.
      setStatus(stalled ? 'stream stalled' : 'stream ended');
      // #230: either way the frames stopped arriving, so a run that moved
      // during the gap moved unseen. The replay boundary reads once.
      if (ctx.roster.sessionId === id) rosterGap();
      if (ctx.agentsState && ctx.agentsState.sessionId === id) agentsGap();
      // issue #35: the session just finished - refresh so it lands in
      // the list with its final mtime/title instead of waiting for the
      // next interval tick.
      void refreshPastConversations(ctx.curDirPath);
      // Self-heal: a clean end while the tab is on the session is
      // usually a dropped subscription (daemon/gateway blip), not a
      // finished session - retry from where we last saw. A truly gone
      // session just keeps failing until the attempts run out.
      scheduleWatchRetry(0);
    } catch (e) {
      // issue #46: a superseded watch must not overwrite the new
      // watch's status with its own 'stopped'/'stream error'.
      if (controller !== myController) return;
      const aborted = myController.signal.aborted;
      setStatus(aborted ? 'stopped' : failureOf(e, 'the event stream'));
      // Self-heal: a network-level death (not an Unwatch abort)
      // retries from where we last saw.
      if (!aborted) {
        // #230: the same hole as a clean end, and an abort is not one: an
        // Unwatch or a switch tears the roster down anyway.
        if (ctx.roster.sessionId === id) rosterGap();
        if (ctx.agentsState && ctx.agentsState.sessionId === id) agentsGap();
        scheduleWatchRetry(0);
      }
    } finally {
      // issue #85: first thing, above the superseded-watch return below -
      // a watch that got replaced still owns a pending stall timer, and
      // only this frame can clear it.
      stopStallWatch();
      // issue #46: a newer startWatch already replaced this one (its
      // abort fired) - that watch's teardown owns the shared state now,
      // so do not clobber it.
      if (controller !== myController) return;
      ctx.watchStreamAlive = false;
      $('watch').disabled = false;
      $('stop').disabled = true;
      // issue #39: a resync was flagged while the loop was live - run
      // the re-resume now that this teardown has finished, so the new
      // watch's state is not clobbered by this finally.
      if (pendingResyncCwd && ctx.watchedSessionId === id) {
        const cwd = pendingResyncCwd;
        pendingResyncCwd = null;
        if (cwd) {
          void resumeConversation(id, cwd, title);
        } else {
          // No cwd for the re-resume: re-watch directly. A stale
          // cursor 412s into a from-0 full replay (self-heal).
          void startWatch(id, ctx.lastSeenEventId, title);
        }
      }
    }
  }

  $('watch').onclick = () => {
    if (!token()) return setStatus('pair first');
    // No freeform id field: Watch re-attaches to the session on screen.
    // A new watch starts from the past-conversations list (or the
    // New-conversation button), which runs its own watch hand-off.
    if (!ctx.watchedSessionId)
      return setStatus('pick a conversation from the list first');
    // #173: the rows are still on screen (Watch is only live once the
    // stream has ended), so this is the Reconnect button's move: carry on
    // from the last event seen. With no cursor startWatch cleared the
    // transcript and the daemon replayed nothing.
    startWatch(ctx.watchedSessionId, ctx.lastSeenEventId ?? 0, ctx.watchedSessionTitle);
  };
  return {
    activateWarmSession,
    clearWarmSessions,
    clearWatchRetry,
    ensureWarmStreamsAlive,
    evictWarmSession,
    noteConversationSwitch,
    parkCurrentSession,
    patchRowLiveState,
    persistWatch,
    prewarmLiveStripSessions,
    purgeRemovedSessionFromClientState,
    refreshPendingCards,
    renderStreamStateReadout,
    resolveWatchedSessionCwd,
    resumeConversation,
    setRowIdleInList,
    showSessionTitle,
    startPendingCardsPoll,
    startWatch,
    switchToConversation,
    tokenCanResume,
  };
  });
})();
