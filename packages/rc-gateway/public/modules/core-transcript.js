/* Failure reducers, card pinning, transcript view, paging, frames, and turn actions. */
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

  register('core-transcript', function (ctx) {
  const {
    $,
    PLACE_NAME,
    agentsOn,
    agentsSchedule,
    applyConfigOptionsUpdate,
    applyRenamedTitle,
    applyStampZone,
    cards,
    clean,
    clearAssistantFiles,
    clearSessionError,
    clearUnsent,
    doCancelSubagent,
    doCostSubagent,
    doDownloadAssistantFile,
    doDownloadToolFile,
    drainOutbox,
    endedOnPurpose,
    fetchContext,
    fetchContextUsage,
    findClose,
    finishTpsBurst,
    goalFromFrame,
    goalRefreshSoon,
    hideContinueNudge,
    hooksRefreshSoon,
    isPlainObject,
    loadWorkspaceThumb,
    log,
    markSessionError,
    noteArtifactChanged,
    noteAssistantFilesFromRow,
    noteConversationSwitch,
    noteDiscoveredAssistantFiles,
    noteTaskChanged,
    noteTpsChunk,
    noteTpsToolBoundary,
    noteUsageTick,
    openAgentTrace,
    openHtmlPreview,
    paneLayout,
    parkCurrentSession,
    patchRowLiveState,
    rcCall,
    readRoster,
    rebuildAssistantFilesFromTranscript,
    registerAssistantFile,
    renderFooter,
    renderLiveStrip,
    renderStatusLine,
    renderStreamStateReadout,
    resetTps,
    resolveMarkdownWorkspaceFile,
    resolveToolDownloadPath,
    resolveToolFiles,
    rewindToTurn,
    rewindUserTurns,
    runningToolIds,
    selfEchoes,
    setListOpen,
    setMoreOpen,
    setRowIdleInList,
    setStatus,
    showContinueNudge,
    startWatch,
    strOr,
    token,
    tpsState,
    transcriptModel,
    uiRead,
    uiSessionRead,
    uiSessionWrite,
    uiWrite,
    updateLiveTokens,
  } = ctx;

  // ---- Failure lines (issue #211) ------------------------------------
  // The owner's rule: a failure names what was attempted, the HTTP status,
  // the error code, the answer's own message and the next step when the
  // answer carries one. "resume failed" alone is a bug. EVERY failed fetch
  // or non-2xx answer on this page goes through describeFailure, so the
  // shape is the same everywhere:
  //
  //   <what was attempted> failed: <code> (HTTP <status>): <message>
  //     [(the daemon answered HTTP <s> <code>: <message>)]
  //     [. Next: <step>]
  //   could not reach the gateway at <origin>: <error name> (<message>)
  //     during <what was attempted>
  //
  // `context` is the attempted thing as a noun phrase ('resume of "x"'), or
  // { did, err } where err is the exception a dead network threw (pass res
  // = null). Nothing here shortens or hides the message for a token that
  // holds write or owner.
  //
  // READERS (a share token, session:read): the same shape, with the host
  // paths, client ids, ids of things in the conversation and internal error
  // strings taken out. That reduction is reduceFailureTextForReader, the
  // only place it is done on the page. The gateway reduces what it sends a
  // reader by the same rules (src/daemonHttpError.ts, reduceDetailForReader),
  // so this is the second layer, for a gateway that does not. The reduction
  // is also applied when the token's scope is unknown (an old gateway that
  // does not say): hiding a path from an owner is cheaper than showing one
  // to a guest.
  const FAILURE_NEXT = {
    reload: 'reload the conversation to redraw its history',
    retry: 'try again',
    repair: 'pair this phone again',
  };
  function failureDetailAllowed() {
    return !!(
      typeof ctx.caps !== 'undefined' &&
      ctx.caps &&
      ctx.caps.remoteControl &&
      ctx.caps.remoteControl.writeScope === true
    );
  }
  function reduceFailureTextForReader(text) {
    let t = String(text == null ? '' : text);
    // An internal error string (an errno, an exception class, a stack
    // frame, a module path) says nothing a reader can act on.
    if (
      /\b(E[A-Z]{3,}|errno|SQLITE_\w+|(?:Type|Range|Syntax|Reference|Eval|URI)Error|node_modules|stack trace)\b|\bat\s+\S+\s+\(/.test(
        t,
      )
    ) {
      return 'the daemon reported an internal error';
    }
    t = t
      // absolute paths, POSIX and Windows
      .replace(/(?:[A-Za-z]:\\|\/)(?:[\w.@~ -]+[\\/])+[\w.@~ -]*/g, '<path>')
      .replace(/\bclient_[A-Za-z0-9_-]+/g, '<client>')
      .replace(
        /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
        '<id>',
      )
      // the id after "artifact", "client" or "session" (it has a digit or
      // a separator; plain words are left alone)
      .replace(
        /\b(artifact|client|session)\s+(?!artifact\b|id\b)["']?[A-Za-z0-9._:-]*[0-9_:-][A-Za-z0-9._:-]*["']?/gi,
        '$1 <id>',
      );
    return t;
  }
  // A helper that has to throw (a page reader shared by two callers) throws
  // an Error whose message is already a describeFailure line and marks it;
  // the catch turns it back into a line, or describes a network error.
  function failureError(res, body, did) {
    const e = new Error(describeFailure(res, body, did));
    e.failureLine = true;
    return e;
  }
  function failureOf(err, did) {
    return err && err.failureLine
      ? err.message
      : describeFailure(null, null, { did, err });
  }
  // The text of a refused answer: "<code> (HTTP <status>): <message>", the
  // daemon's own answer in brackets when the gateway passes it, and the
  // next step. The code leads so a caller that prints "<did> failed: " in
  // front of it still reads "<did> failed: <code>".
  function failureDetailLine(res, body) {
    const full = failureDetailAllowed();
    const shown = (s) => (full ? s : reduceFailureTextForReader(s));
    const str = (v) =>
      typeof v === 'string' && v.trim() ? v.trim().slice(0, 500) : '';
    const b = body && typeof body === 'object' ? body : null;
    const nested =
      b && b.error && typeof b.error === 'object' ? b.error : null;
    const data = b && b.data && typeof b.data === 'object' ? b.data : null;
    const code =
      str(b && b.code) || str(nested && nested.code) || str(b && b.type);
    let message =
      str(b && b.error) ||
      str(nested && nested.message) ||
      str(b && b.message) ||
      str(data && data.reason);
    message = message ? shown(message) : '';
    let line = code ? code + ' (HTTP ' + res.status + ')' : 'HTTP ' + res.status;
    if (message && message !== code) line += ': ' + message;
    else if (!message && !code && res.statusText) {
      line += ' ' + res.statusText;
    }
    const d = b && b.daemon && typeof b.daemon === 'object' ? b.daemon : null;
    if (d) {
      const dm = str(d.message);
      line +=
        ' (the daemon answered' +
        (Number.isFinite(d.status) ? ' HTTP ' + d.status : '') +
        (str(d.code) ? ' ' + str(d.code) : '') +
        (dm ? ': ' + shown(dm) : '') +
        ')';
    }
    const recovery = str(b && b.recovery) || str(data && data.recovery);
    let next = recovery
      ? FAILURE_NEXT[recovery] || recovery
      : str(b && b.next) || str(b && b.hint);
    if (!next && res.status === 401) next = FAILURE_NEXT.repair;
    const retryAfter =
      res.headers && typeof res.headers.get === 'function'
        ? res.headers.get('retry-after')
        : null;
    if (!next && retryAfter) next = 'try again in ' + retryAfter + ' s';
    if (next) line += '. Next: ' + shown(next);
    return line;
  }
  // A fetch that threw: the dead network (or a refused preflight, which the
  // browser reports the same way), named by origin and by error.
  function networkFailureLine(err) {
    const full = failureDetailAllowed();
    const name = (err && err.name) || 'Error';
    let msg =
      err && typeof err.message === 'string' ? err.message.trim() : '';
    if (msg && !full) msg = reduceFailureTextForReader(msg);
    return (
      'could not reach the gateway at ' +
      location.origin +
      ': ' +
      name +
      (msg && msg !== name ? ' (' + msg.slice(0, 300) + ')' : '')
    );
  }
  function describeFailure(res, body, context) {
    const failCtx =
      typeof context === 'string' ? { did: context } : context || {};
    const did = failCtx.did || 'the request';
    if (!res) {
      const err = failCtx.err;
      // A SyntaxError is an answer that arrived and was not JSON, not a
      // dead network: say what it was.
      if (err && err.name === 'SyntaxError') {
        return (
          did +
          ' failed: the answer could not be read (SyntaxError: ' +
          String(err.message || '').slice(0, 200) +
          ')'
        );
      }
      return networkFailureLine(err) + ' during ' + did;
    }
    return did + ' failed: ' + failureDetailLine(res, body);
  }
  // #211: a peer daemon's failed read, as { error: 'TypeError (Failed to
  // fetch)' } for a fetch that threw, so its row can say which.
  function peerErrorLabel(e) {
    const name = (e && e.name) || 'Error';
    const msg = e && typeof e.message === 'string' ? e.message.trim() : '';
    return name + (msg && msg !== name ? ' (' + msg.slice(0, 200) + ')' : '');
  }
  // What a call made through rcCall printed after "<did> failed: ".
  function rcDetail(r) {
    return (r && (r.detail || r.code)) || 'unknown';
  }
  // An answered card is history, and history belongs in the transcript, not
  // in a strip that stays occupied for the rest of the page's life (#116).
  // The note is kept briefly so the vote is visibly confirmed, then the node
  // and its map entry go together, which also bounds the list
  // `refreshPendingCards` has to walk. The timer rides on the entry so a
  // conversation switch can cancel one that has not fired yet.
  const CARD_RETIRE_MS = 6000;
  function retireCard(requestId, message) {
    const entry = cards.get(requestId);
    if (!entry) return;
    // First word wins: the pending poll also retires cards it no longer
    // reports, and it must not overwrite "Allowed once" with "Answered
    // elsewhere".
    if (entry.retireTimer !== undefined) return;
    entry.disable();
    entry.note(message);
    entry.retireTimer = setTimeout(() => {
      entry.retireTimer = undefined;
      // Only if this exact entry is still what the map holds: a re-issued
      // requestId must not be removed by the older card's timer.
      if (cards.get(requestId) === entry) cards.delete(requestId);
      entry.el.remove();
      syncPinnedCards();
    }, CARD_RETIRE_MS);
    // #186: an answered card folds to its one confirming line at once, so
    // the next card (or the to-do strip and the composer's own words) has
    // the thumb zone back while the confirmation is still on screen. After
    // the timer is set, which is what marks this card answered.
    entry.el.classList.add('retiring');
    if (typeof patchRowLiveState === 'function' && entry.sessionId) {
      let stillPending = false;
      for (const other of cards.values()) {
        if (other.sessionId === entry.sessionId && other.retireTimer === undefined) {
          stillPending = true;
          break;
        }
      }
      if (!stillPending) {
        patchRowLiveState(entry.sessionId, {
          isWaitingForPermission: false,
          isWaitingForUserQuestion: false,
        });
      }
    }
    syncPinnedCards();
  }
  // Every card belongs to the conversation that raised it, so a switch drops
  // them at once rather than waiting on each retire timer. #186: except the
  // cards of the conversation being opened, when the caller names it. A
  // push deep link pins its card before the transcript is fetched, and the
  // resume that then clears the transcript must not take that card down
  // with it; the request it shows is still pending in that conversation.
  function dropAllCards(keepSessionId) {
    for (const [requestId, entry] of cards) {
      if (keepSessionId && entry.sessionId === keepSessionId) continue;
      if (entry.retireTimer !== undefined) clearTimeout(entry.retireTimer);
      entry.el.remove();
      cards.delete(requestId);
    }
    syncPinnedCards();
  }
  // #186. The card the reader is being asked to act on: the oldest one
  // still waiting. Cards keep the order they were raised in, and the map
  // keeps insertion order, so the first live entry is it.
  function pinnedCard() {
    for (const entry of cards.values()) {
      if (entry.retireTimer === undefined) return entry;
    }
    return null;
  }
  // One card at a time: the pinned one shows, every other live card waits
  // hidden behind it and the pinned card's header counts them. Everything
  // that reads "is a card pinned" follows from here: the status line's
  // amber word, the composer's placeholder and the to-do strip's fold.
  let lastPinnedCard = null;
  function syncPinnedCards() {
    const pin = pinnedCard();
    // A card arriving takes its height out of the transcript's box, which
    // is not a scroll, so a reader at the end would be left short of the
    // agent's last words: the message that says why it is asking. They
    // are kept at the end; a reader scrolled up to read is left alone.
    if (
      pin &&
      pin !== lastPinnedCard &&
      ctx.transcriptView &&
      ctx.transcriptView.isNearBottom()
    ) {
      ctx.transcriptView.scrollToEnd();
    }
    if (pin && pin !== lastPinnedCard) bringChatForward();
    lastPinnedCard = pin;
    let waiting = 0;
    for (const entry of cards.values()) {
      if (entry.retireTimer !== undefined) {
        entry.el.hidden = false;
        continue;
      }
      entry.el.hidden = entry !== pin;
      if (entry !== pin) waiting += 1;
    }
    if (pin) pin.setWaiting(waiting);
    const pane = $('pane-chat');
    if (pin) {
      pane.dataset.card = pin.kind;
      if (typeof patchRowLiveState === 'function' && pin.sessionId) {
        patchRowLiveState(
          pin.sessionId,
          pin.kind === 'question'
            ? { isWaitingForUserQuestion: true }
            : { isWaitingForPermission: true },
        );
      }
    } else delete pane.dataset.card;
    // The status line's word, and the placeholder with it (it is fitted
    // after renderRunControls has settled the row's width).
    renderStatusLine();
  }
  // #188 (the first item on #190). A card is the agent stopped until the
  // reader answers, and it pins in the chat. Under 1100px every screen
  // (More, a panel, the list and the two over it) covers the chat, so a
  // card that pins while one is up would wait where nobody can see it:
  // the screens shut and the chat comes forward. The status line's amber
  // word says why. Focus that was in a screen that shut goes to that
  // status line, never to the card: a reader typing into a panel's field
  // must not land on Allow with their next Enter. In the pane layout the
  // screens are beside the chat, so the card is on show already and
  // nothing moves.
  const CHAT_COVERS = [
    'more-screen',
    'panel-screen',
    'list-screen',
    'dir-picker',
    'archived-view',
  ];
  function bringChatForward() {
    if (paneLayout()) return;
    const up = CHAT_COVERS.map((id) => $(id)).filter((el) => !el.hidden);
    if (up.length === 0) return;
    const had = up.some((el) => el.contains(document.activeElement));
    setMoreOpen(false); // shuts the panel over it too
    setListOpen(false); // and the folder and archived screens over it
    if (had) $('h1-status').focus({ preventScroll: true });
  }
  // Under a permission card the field reads as the third answer: neither
  // allow nor deny, but something else. A pending permission keeps the
  // turn open, so Queue and Stop share the row and the field is narrower
  // than the sentence; a textarea's placeholder will not end in an
  // ellipsis, so where the whole sentence does not fit it stops at a word.
  const CARD_PLACEHOLDER = 'Or tell it what to do instead';
  const CARD_PLACEHOLDER_SHORT = 'Or tell it what to do';
  let placeholderCanvas = null;
  function syncPromptPlaceholder() {
    const el = $('prompt');
    const pin = pinnedCard();
    let ph = 'Message';
    if (pin && pin.kind === 'permission') {
      ph = CARD_PLACEHOLDER;
      const cs = getComputedStyle(el);
      const room =
        el.clientWidth -
        parseFloat(cs.paddingLeft) -
        parseFloat(cs.paddingRight);
      if (room > 0) {
        placeholderCanvas =
          placeholderCanvas || document.createElement('canvas');
        const drawCtx = placeholderCanvas.getContext('2d');
        drawCtx.font =
          cs.fontStyle +
          ' ' +
          cs.fontWeight +
          ' ' +
          cs.fontSize +
          ' ' +
          cs.fontFamily;
        if (drawCtx.measureText(ph).width > room) ph = CARD_PLACEHOLDER_SHORT;
      }
    }
    if (el.placeholder !== ph) el.placeholder = ph;
  }
  window.addEventListener('resize', () => syncPromptPlaceholder());

  // ---- Self-echo bookkeeping (issue #114) ------------------------------
  // The send path echoes what you typed immediately, so the daemon's
  // `user_message_chunk` for that same prompt used to be dropped on every
  // path. That was only ever correct in the window that typed it: a second
  // window, a reload, or a turn started on another device has no local
  // echo, so it rendered an assistant-only transcript.
  //
  // So the frame is drawn unless it is this window's own echo. The daemon
  // stamps no per-browser origin the viewer can read (the gateway is the
  // daemon's single client, so an origin id names the gateway, not the
  // person), which leaves the text itself as the only handle: a send
  // queues its cleaned text here and the matching frame consumes it, FIFO,
  // so two identical prompts in a row still pair up in order.
  //
  // Markers expire because a refused send never produces a frame to
  // consume one, and a stale marker would silently swallow someone else's
  // identical message later.
  const SELF_ECHO_TTL_MS = 60_000;
  function noteSelfSend(text) {
    selfEchoes.push({ text: clean(text || ''), at: Date.now() });
    if (selfEchoes.length > 32) selfEchoes.shift();
  }
  function claimSelfEcho(text) {
    const want = clean(text || '');
    const now = Date.now();
    while (selfEchoes.length && now - selfEchoes[0].at > SELF_ECHO_TTL_MS)
      selfEchoes.shift();
    const at = selfEchoes.findIndex((e) => e.text === want);
    if (at < 0) return false;
    selfEchoes.splice(at, 1);
    return true;
  }
  function unmarkSelfSend(text) {
    const at = selfEchoes.findIndex((e) => e.text === clean(text || ''));
    if (at >= 0) selfEchoes.splice(at, 1);
  }
  function transcriptFailed(msg) {
    const note = document.createElement('div');
    note.className = 'system err';
    note.textContent = msg + ' Reload the page to try again.';
    $('transcript').appendChild(note);
    setStatus(msg);
  }
  function attachTranscriptView(virtualCore, markdownIt) {
    if (TranscriptModel.missing || typeof TranscriptView === 'undefined') {
      transcriptFailed('The transcript viewer files failed to load.');
      return;
    }
    try {
      ctx.transcriptView = createTranscriptView(virtualCore, markdownIt);
    } catch (err) {
      console.error('transcript view failed to start:', err);
      try {
        if (virtualCore)
          ctx.transcriptView = createTranscriptView(null, markdownIt);
      } catch (again) {
        console.error('transcript view failed to start:', again);
      }
      const why = err && err.message ? err.message : String(err);
      if (!ctx.transcriptView) {
        transcriptFailed(
          'The transcript viewer failed to start (' + why + ').',
        );
        return;
      }
      setStatus(
        'The virtualized transcript failed to start (' +
          why +
          '); showing every message instead.',
      );
    }
    // The view reports changes only: seed the pill from its state now.
    $('jump-bottom').hidden = ctx.transcriptView.isNearBottom();
    applyStampZone();
  }
  // #197. A picture attached to a message is stored in the session, so its
  // thumbnail is fetched with the token (an <img src> cannot carry one) and
  // handed to the row as a blob: URL, which is also what the full-size tap
  // opens. Only a raster type is let through, whatever the daemon says it
  // holds: a blob: document runs on this origin, so an SVG must never get
  // here. The urls are kept per session and bounded; one let go is asked
  // for again by the row that still shows it.
  const ATTACHMENT_THUMB_TYPES = /^image\/(png|jpe?g|gif|webp|avif|bmp)$/;
  const ATTACHMENT_URL_CAP = 24;
  const attachmentUrls = new Map();
  function loadAttachmentThumb(attachmentId) {
    const sid = ctx.watchedSessionId;
    if (!sid || !attachmentId) return Promise.resolve(null);
    const key = sid + '/' + attachmentId;
    const known = attachmentUrls.get(key);
    if (known) return known;
    const pending = (async () => {
      try {
        const res = await fetch(
          '/session/' +
            encodeURIComponent(sid) +
            '/attachments/' +
            encodeURIComponent(attachmentId),
          { headers: { Authorization: 'Bearer ' + token() } },
        );
        if (!res.ok) return null;
        const body = await res.json();
        const mime = String((body && body.mimeType) || '')
          .split(';')[0]
          .trim()
          .toLowerCase();
        if (!body || typeof body.data !== 'string' || !body.data) return null;
        if (!ATTACHMENT_THUMB_TYPES.test(mime)) return null;
        const bin = atob(body.data);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return { url: URL.createObjectURL(new Blob([bytes], { type: mime })) };
      } catch {
        return null;
      }
    })();
    attachmentUrls.set(key, pending);
    void pending.then((r) => {
      if (!r && attachmentUrls.get(key) === pending) attachmentUrls.delete(key);
    });
    while (attachmentUrls.size > ATTACHMENT_URL_CAP) {
      const oldest = attachmentUrls.keys().next().value;
      const gone = attachmentUrls.get(oldest);
      attachmentUrls.delete(oldest);
      void gone.then((r) => {
        if (r) URL.revokeObjectURL(r.url);
      });
    }
    return pending;
  }

  function createTranscriptView(virtualCore, markdownIt) {
    return TranscriptView.createTranscriptView({
      model: ctx.activeModel,
      scroller: $('transcript'),
      virtualCore,
      markdownIt,
      // #190: the pills (load earlier, the recap) and what they open are
      // the list's header row: they sit above the first row and scroll
      // away with the rows, and the view keeps a reader's row in place
      // when the row changes height above them (#177's reserved inset,
      // under pills that floated over whatever row was at the top, is
      // retired with it).
      header: $('tx-top'),
      // While the user is reading history (scrolled up), show the
      // floating "jump to bottom" pill; it hides again once we reach
      // the bottom ("near" = within a bubble's height of the end).
      onNearBottomChange: (near) => {
        $('jump-bottom').hidden = near;
      },
      // #184: a finished turn's Fork here, Rewind to here and Copy, from
      // the fork row and from every answer marked as ending a turn.
      onTurnAct: (act, item) => void turnAct(act, item),
      // #184: retry on a refused message's marker.
      onRetry: (item) => retryNotSent(item),
      // #197: the picture on a message with an attachment.
      loadAttachment: (attachmentId) => loadAttachmentThumb(attachmentId),
      onCancelSubagent: (item) =>
        void doCancelSubagent(ctx.watchedSessionId, item),
      onCostSubagent: (item) =>
        void doCostSubagent(ctx.watchedSessionId, item),
      // #110: the block's trace opens that child in the Agents sheet,
      // offered only where the gateway and daemon serve the agent reads.
      onTraceSubagent: (item) => openAgentTrace(item && item.toolCallId),
      canTraceSubagent: () => agentsOn(),
      // #282: inline file cards + previews + downloads for assistant files.
      toolDownloadPath: (item) => resolveToolDownloadPath(item),
      onDownloadToolFile: (item, relPath) =>
        void doDownloadToolFile(item, relPath),
      resolveToolFiles: (item) => resolveToolFiles(item),
      resolveWorkspaceFile: (href, label) =>
        resolveMarkdownWorkspaceFile(href, label),
      loadWorkspaceThumb: (relPath) => loadWorkspaceThumb(relPath),
      onDownloadFile: (spec, item) =>
        void doDownloadAssistantFile(spec, item),
      onPreviewHtml: (spec) => void openHtmlPreview(spec),
      onDiscoverFiles: (files) => noteDiscoveredAssistantFiles(files),
      // May still be null if the boot read has not landed; the view then
      // starts in its own default and applyStampZone corrects it below.
      stampZone: ctx.stampZone,
    });
  }

  // #184. The transcript is the frame's flexible region, so the composer
  // is on the fold by construction and #175's fitted cap (fitTranscript,
  // with its 30vh and 75vh bounds) is gone. What the fit also did is kept:
  // a box that shrinks under a reader at the end (the sheet opening, the
  // keyboard coming up, a card arriving) leaves the newest rows below it,
  // and the virtualized path only re-anchors on an append, so nothing else
  // would bring them back. The test is #74's arithmetic: a pure height
  // change moves the gap by exactly the height lost, so a gap no larger
  // than the loss is a reader who was at the end. So is one the view
  // still counts as near the end: this observer was created before the
  // view's, so it runs before a scroll the shrink causes can update that
  // reading, and a reader a few pixels short of the end is still
  // following it. A larger gap is a reader who had scrolled up to read,
  // and they are left where they are.
  let transcriptBoxH = 0;
  function onTranscriptBox() {
    const tr = $('transcript');
    const h = tr.clientHeight;
    const lost = transcriptBoxH - h;
    transcriptBoxH = h;
    if (lost <= 0 || !ctx.transcriptView) return;
    const gap = tr.scrollHeight - tr.scrollTop - h;
    if (gap > 1 && (gap <= lost + 1 || ctx.transcriptView.isNearBottom())) {
      ctx.transcriptView.scrollToEnd();
    }
  }
  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(onTranscriptBox).observe($('transcript'));
  }

  // #182. The on-screen keyboard. Neither phone browser shrinks the layout
  // viewport for it any more: iOS Safari never did, and Chrome on Android
  // has resized only the visual viewport by default since 108. So
  // innerHeight, and every vh unit, still counts the screen the keyboard
  // covers, a frame sized by it runs the whole height, and the composer
  // the reader is typing into lands under the keys. The visual viewport is
  // the part still on screen. While it is shorter than the layout viewport
  // by more than KEYBOARD_MIN_PX, the frame takes its height (--app-h, read
  // by the :root.kb-open rule; #184 makes that the whole frame rather than
  // a floor under it), and the page is scrolled just far enough that the
  // composer's bottom edge is on screen.
  // The floor keeps out what is not a keyboard: a rounding remainder, a
  // browser toolbar sliding in or out, and a desktop's horizontal scrollbar
  // (innerHeight counts it, the visual viewport does not). The smallest
  // keyboard-like strip, the shortcut bar iOS shows with a hardware
  // keyboard, is taller than this.
  const KEYBOARD_MIN_PX = 40;
  let keyboardCovers = 0; // px of the layout viewport under the keyboard
  function syncKeyboardViewport() {
    const vv = window.visualViewport;
    if (!vv) return;
    // A pinch zoom shrinks the visual viewport by its scale too. That is
    // the reader looking closer, not a keyboard, and resizing the shell
    // under a zoomed page would move what they are looking at.
    const gap = window.innerHeight - vv.height;
    const covers =
      vv.scale > 1.01 || gap < KEYBOARD_MIN_PX ? 0 : Math.round(gap);
    if (covers === keyboardCovers) return;
    keyboardCovers = covers;
    const root = document.documentElement;
    if (covers > 0) {
      root.style.setProperty('--app-h', Math.round(vv.height) + 'px');
      root.classList.add('kb-open');
    } else {
      root.style.removeProperty('--app-h');
      root.classList.remove('kb-open');
    }
  }
  // Lines the composer's bottom edge up with the keyboard's top edge. Only
  // while the reader is typing in the composer: a keyboard raised for the
  // list's search field or a settings field must not drag the page to the
  // composer. Both ways, because the browser pans the page to the focused
  // field before this page has shrunk its layout, and once the layout fits
  // the visible height that pan leaves the page scrolled past its own end.
  // Rects are layout-viewport coordinates and the visual viewport's bottom
  // edge sits at offsetTop + height in that same space.
  function keepComposerInView() {
    const vv = window.visualViewport;
    const agSheet = $('agents-sheet');
    const inAgents = !!(
      agSheet &&
      !agSheet.hidden &&
      agSheet.contains(document.activeElement)
    );
    const box = inAgents ? $('agents-foot') || agSheet : $('composer');
    if (!vv || keyboardCovers === 0 || !box) return;
    if (!inAgents && !box.contains(document.activeElement)) return;
    const over = box.getBoundingClientRect().bottom - (vv.offsetTop + vv.height);
    if (over > 1) window.scrollBy(0, Math.ceil(over));
    else if (over < -1 && window.scrollY > 0) {
      window.scrollBy(0, Math.max(Math.floor(over), -window.scrollY));
    }
  }
  if (window.visualViewport) {
    const onViewport = () => {
      syncKeyboardViewport();
      // A frame later, so the composer is measured where the frame's new
      // height puts it.
      requestAnimationFrame(keepComposerInView);
    };
    window.visualViewport.addEventListener('resize', onViewport);
    window.visualViewport.addEventListener('scroll', onViewport);
  }

  $('jump-bottom').addEventListener('click', () => {
    scrollTranscript(true);
  });
  // A new user message (force) always jumps to the latest; otherwise
  // only follow if the user is still near the bottom, so scrolling up
  // to read history mid-stream doesn't yank them back down. A no-op
  // until the view attaches (it starts out following the end).
  function scrollTranscript(force) {
    if (!ctx.transcriptView) return;
    if (force) ctx.transcriptView.scrollToEnd();
    else ctx.transcriptView.followIfPinned();
  }
  // ---- Paging back through stored history --------------------------------
  // The transcript holds only what the stream has carried since this watch
  // opened, so a session that ran before the reader attached looks like it
  // began wherever they joined it. GET /session/:id/transcript returns the
  // stored records in the same frame envelope, and the model reduces them
  // (TranscriptModel.replayStoredPage). It cannot go through renderFrame:
  // that handler also drives the live turn, the token footer and the scroll
  // pin, and a page of history has to leave all three alone.
  const TRANSCRIPT_PAGE_SIZE = 80;

  function renderLoadEarlier() {
    const btn = $('load-earlier');
    btn.hidden = !ctx.watchedSessionId || ctx.transcriptExhausted;
    btn.disabled = ctx.transcriptPaging;
    btn.textContent =
      ctx.transcriptPaging && ctx.jumpNote
        ? ctx.jumpNote
        : ctx.transcriptPaging
          ? '↑ loading…'
          : '↑ load earlier';
  }

  // One page of stored history, read and spliced in front of the rows. It
  // returns { added, exhausted }, or null when the visit it was asked for
  // has gone (#172), and throws when the read fails, leaving the cursor
  // where it was so the next ask retries the same page.
  async function readEarlierPage(id, gen, size) {
    // #277: the daemon treats cursor, beforeRecordId and direction as
    // mutually exclusive anchors. Carry cursor once paging has started,
    // beforeRecordId on the first page after a chunked resume, and
    // direction=backward only when starting from the tail unanchored.
    const q = new URLSearchParams({ limit: String(size) });
    if (ctx.transcriptCursor) {
      q.set('cursor', ctx.transcriptCursor);
    } else if (ctx.transcriptAnchorRecordId) {
      q.set('beforeRecordId', ctx.transcriptAnchorRecordId);
    } else {
      q.set('direction', 'backward');
    }
    const res = await fetch(
      '/session/' + encodeURIComponent(id) + '/transcript?' + q,
      { headers: { Authorization: 'Bearer ' + token() } },
    );
    if (gen !== ctx.switchGen) return null;
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      throw failureError(res, body, 'reading earlier messages');
    }
    const page = await res.json();
    if (gen !== ctx.switchGen) return null;
    const rows = TranscriptModel.replayStoredPage(page.events);
    markStoredTurnEnds(rows); // #184: their finished turns get actions
    ctx.transcriptAnchorRecordId = null;
    ctx.transcriptCursor = strOr(page.nextCursor, '') || null;
    // Continuing needs the cursor as much as the daemon saying there is
    // more: without one a second tap would re-read the same newest page
    // and prepend it a second time.
    ctx.transcriptExhausted = page.hasMore !== true || !ctx.transcriptCursor;
    // Rows arriving above the viewport leave the scroll position aimed
    // at different content. Only the view puts the reader back; it owns
    // every other scroll correction, and the model calls this just
    // before rows go in (a page that adds none leaves nothing held).
    const added = transcriptModel.prependItems(rows, () => {
      if (ctx.transcriptView) ctx.transcriptView.anchorReader();
    });
    for (let i = 0; i < added; i++) {
      noteAssistantFilesFromRow(rows[i]);
    }
    let prependedUsers = 0;
    for (let i = 0; i < added; i++) {
      if (rows[i] && rows[i].kind === 'user' && !rows[i].midTurn) {
        prependedUsers += 1;
      }
    }
    if (prependedUsers > 0) {
      ctx.userTurnsSeen += prependedUsers;
      if (ctx.forkTurnCount > 0) ctx.forkTurnCount += prependedUsers;
      if (
        transcriptModel.forkItem &&
        Number.isInteger(transcriptModel.forkItem.turn)
      ) {
        transcriptModel.forkItem.turn += prependedUsers;
      }
    }
    return { added, exhausted: ctx.transcriptExhausted };
  }

  async function loadEarlierMessages() {
    const id = ctx.watchedSessionId;
    if (!id || ctx.transcriptPaging) return;
    // #172: the page and its cursor belong to this visit. One landing
    // after a switch was prepended into the next conversation and its
    // cursor kept there, so it is dropped instead (the cursor is not kept
    // per conversation, so there is nowhere else to put it).
    const gen = ctx.switchGen;
    ctx.transcriptPaging = true;
    renderLoadEarlier();
    try {
      // #171: the first page asked for (no cursor) is the newest, which the
      // resume has usually drawn already; the model drops the part of a
      // page the transcript holds. A page that was nothing but that drew
      // nothing, and stopping there would cost a tap per page of history
      // already on screen, so read on until something lands. Bounded: a
      // transcript that never yields a new row is not walked to its end.
      const MAX_HOPS = 6;
      let added = 0;
      for (let hop = 0; hop < MAX_HOPS && !added; hop++) {
        const r = await readEarlierPage(id, gen, TRANSCRIPT_PAGE_SIZE);
        if (!r) return;
        added = r.added;
        if (r.exhausted) break;
      }
      if (!added && !ctx.transcriptExhausted) {
        setStatus('nothing older to show');
      }
    } catch (err) {
      if (gen !== ctx.switchGen) return;
      // A failed page costs nothing already on screen and leaves the cursor
      // where it was, so the next tap retries the same page.
      setStatus(failureOf(err, 'reading earlier messages'));
    } finally {
      // #172: after a switch the flag is the new visit's, and
      // noteConversationSwitch already let go of this one's hold on it.
      if (gen === ctx.switchGen) {
        ctx.transcriptPaging = false;
        renderLoadEarlier();
      }
    }
  }

  // ---- Jump to a turn (#129) ---------------------------------------------
  // The turn index names a turn by turnId, the record id of its user
  // message, and the model keeps the record ids of the user rows it draws,
  // so a turn is found by id and never by its place in the list or its
  // wording. A turn whose row is drawn is scrolled to. Otherwise earlier
  // pages are read, through the same cursor load-earlier uses so that the
  // rows stay contiguous (a page fetched around the turn would sit beside
  // rows hundreds of records away with nothing drawn to say so), until it
  // is. Bounded: a turn further back than JUMP_MAX_PAGES pages says so, and
  // the pages already read stay, so tapping it again goes on from there.
  const JUMP_MAX_PAGES = 12;
  const JUMP_PAGE_SIZE = 200;
  const JUMP_TOP = 12; // px under the top edge the turn's row is put at
  function turnName(turn) {
    const n = Number(turn && turn.ordinal);
    return Number.isFinite(n) ? 'turn ' + (n + 1) : 'that turn';
  }
  function revealTurn(turn) {
    const row = transcriptModel.rowOfRecord(turn.turnId);
    if (!row || !ctx.transcriptView || typeof ctx.transcriptView.revealItem !== 'function')
      return false;
    ctx.transcriptView.revealItem(row, JUMP_TOP, true);
    return true;
  }
  // Whether the daemon still lists the turn: true or false when its whole
  // index fits one read, null when that could not be settled (a failed
  // read, or an index longer than a page). The list the reader tapped was
  // read earlier; a rewind or a deleted record since leaves a row in it
  // that no page of history will ever hold, and walking the whole
  // conversation to learn that would be a long way to find nothing.
  async function turnStillListed(id, turn) {
    const r = await rcCall(
      '/session/' + encodeURIComponent(id) + '/turn-index?limit=500',
    );
    if (!r.ok || !r.body || !Array.isArray(r.body.turns)) return null;
    if (r.body.turns.some((t) => t && t.turnId === turn.turnId)) return true;
    const total = Number(r.body.totalTurns);
    return Number.isFinite(total) && total <= r.body.turns.length
      ? false
      : null;
  }
  async function jumpToTurn(turn) {
    const id = ctx.watchedSessionId;
    if (!turn || !turn.turnId) return;
    if (!id || turn.sessionId !== id) {
      setStatus('that turn is from another conversation; read the turns again');
      return;
    }
    // The turn list is a screen over the chat; the jump is in the chat.
    setMoreOpen(false);
    if (ctx.jumpTarget) {
      ctx.jumpTarget = turn;
      setStatus('looking for ' + turnName(turn) + '…');
      return;
    }
    if (revealTurn(turn)) {
      setStatus('showing ' + turnName(turn));
      return;
    }
    if (ctx.transcriptPaging) {
      setStatus('earlier messages are loading; tap the turn again in a moment');
      return;
    }
    const gen = ctx.switchGen;
    ctx.jumpTarget = turn;
    ctx.transcriptPaging = true;
    ctx.jumpNote = '↑ looking for ' + turnName(turn) + '…';
    renderLoadEarlier();
    setStatus('looking for ' + turnName(turn) + '…');
    let listed = null;
    try {
      listed = await turnStillListed(id, turn);
      if (gen !== ctx.switchGen) return;
      if (listed === false) {
        setStatus(
          turnName(turn) +
            ' is no longer in this conversation (rewound or deleted)',
        );
        return;
      }
      for (let hop = 0; hop < JUMP_MAX_PAGES; hop++) {
        if (ctx.transcriptExhausted) break;
        const progress =
          'looking for ' + turnName(ctx.jumpTarget) + ', page ' + (hop + 1) +
          ' of up to ' + JUMP_MAX_PAGES;
        ctx.jumpNote = '↑ ' + progress + '…';
        renderLoadEarlier();
        setStatus(progress + '…');
        const r = await readEarlierPage(id, gen, JUMP_PAGE_SIZE);
        if (!r) return;
        if (revealTurn(ctx.jumpTarget)) {
          setStatus('showing ' + turnName(ctx.jumpTarget));
          return;
        }
        if (r.exhausted) break;
      }
      const name = turnName(ctx.jumpTarget);
      if (ctx.transcriptExhausted) {
        setStatus(
          listed === true
            ? 'the daemon lists ' + name + ', but its message is not in the history that was read'
            : name + ' is not in this conversation any more (rewound or deleted)',
        );
      } else {
        setStatus(
          name + ' is further back than ' + JUMP_MAX_PAGES +
            ' pages; tap it again to keep looking',
        );
      }
    } catch (err) {
      if (gen !== ctx.switchGen) return;
      // #211: the error's name too, and that it was the jump that failed.
      setStatus(
        failureOf(err, 'the jump to ' + turnName(ctx.jumpTarget || turn)),
      );
    } finally {
      if (gen === ctx.switchGen) {
        ctx.jumpTarget = null;
        ctx.jumpNote = '';
        ctx.transcriptPaging = false;
        renderLoadEarlier();
      }
    }
  }
  $('load-earlier').addEventListener('click', () => {
    void loadEarlierMessages();
  });
  // ---- Processing indicator (feedback while a turn is running) -------
  // After a send, the reply can take several seconds (gateway → daemon →
  // first model token). Show a quiet "thinking" row with a live elapsed
  // timer (ticked by the view); hide it the moment any first-frame of
  // the turn arrives.
  //
  // #71: that was its whole design, and it was too narrow. It was armed
  // once at send and disarmed by the first prose or thought chunk, so it
  // could not cover the rest of the turn. A turn that then ran several
  // tool calls, or a subagent, or simply paused before its next chunk,
  // showed nothing at all, which is the "long periods of time, maybe after
  // tool calls" the report described. It is now driven by whether the
  // transcript is quiet rather than by whether anything has arrived yet:
  // any frame hides it, because a frame is itself proof of work, and it
  // returns once the transcript has gone quiet for a beat while the turn is
  // still open. A running tool row also holds it back, so the two never
  // compete for the same attention.
  const PROCESSING_QUIET_MS = 1200;
  let quietTimer = null;
  function setProcessing(on) {
    if (on === ctx.processingShown) return;
    ctx.processingShown = on;
    if (on) {
      transcriptModel.showProcessing();
      scrollTranscript();
    } else {
      transcriptModel.hideProcessing();
    }
  }
  function stopQuietWatch() {
    if (quietTimer) {
      clearTimeout(quietTimer);
      quietTimer = null;
    }
  }
  // Called for every frame that reaches the transcript. Proof of work
  // arrives, so the indicator stands down and the beat restarts.
  function noteFrameActivity() {
    stopQuietWatch();
    setProcessing(false);
    if (!ctx.turnOpen) return;
    quietTimer = setTimeout(() => {
      quietTimer = null;
      // Re-check at fire time: a tool may have started during the beat.
      if (ctx.turnOpen && runningToolIds.size === 0) setProcessing(true);
    }, PROCESSING_QUIET_MS);
  }
  function endTurn() {
    if (typeof finishTpsBurst === 'function') finishTpsBurst();
    ctx.turnOpen = false;
    ctx.daemonTurnActive = false;
    runningToolIds.clear();
    stopQuietWatch();
    setProcessing(false);
    if (typeof setRowIdleInList === 'function' && ctx.watchedSessionId) {
      setRowIdleInList(ctx.watchedSessionId);
    }
    renderStatusLine(); // #184: Send comes back in Stop's place
    if (typeof renderLiveStrip === 'function') renderLiveStrip();
  }
  // A running tool row is itself proof of work, and a better one than a
  // spinner, so it holds the indicator back while it lasts. Terminal
  // statuses match the model's TERMINAL_TOOL_STATUSES.
  function noteToolFrame(id, status) {
    if (!id) return;
    if (status === 'completed' || status === 'failed' || status === 'cancelled') {
      runningToolIds.delete(id);
      if (runningToolIds.size === 0 && typeof tpsState === 'object') {
        tpsState.stepStartAt = Date.now();
      }
      // The row just settled, so the transcript went quiet. That is exactly
      // the gap this indicator exists for, so restart the beat.
      noteFrameActivity();
      return;
    }
    runningToolIds.add(id);
    stopQuietWatch();
    setProcessing(false);
  }
  function showProcessing() {
    if (typeof resetTps === 'function') resetTps(false);
    ctx.turnOpen = true;
    stopQuietWatch();
    setProcessing(true);
    if (typeof patchRowLiveState === 'function' && ctx.watchedSessionId) {
      patchRowLiveState(ctx.watchedSessionId, {
        hasActivePrompt: true,
        activeWorkState: 'active',
        isWaitingForPermission: false,
        isWaitingForUserQuestion: false,
      });
    }
    renderStatusLine(); // #184: Stop takes Send's place
    if (typeof renderLiveStrip === 'function') renderLiveStrip();
  }
  // ---- Crash-recovery banner (add-mid-turn-recovery §7) ---------------
  // `session_interrupted` / `session_recovered` are WAL-persisted markers,
  // so they re-render on reconnect replay. The banner is non-blocking and
  // sits above the transcript; when the session was NOT recovered it
  // persists until the user's next prompt is accepted (send handler) or a
  // new watch starts (clearTranscript).
  let crashBanner = null; // banner element, created lazily
  let recoveredNoteTimer = null;
  function ensureCrashBanner() {
    if (!crashBanner) {
      crashBanner = document.createElement('div');
      crashBanner.id = 'crash-banner';
      crashBanner.hidden = true;
      // #184: above the transcript's wrapper, which is a positioned box
      // the transcript fills; inside it the banner would sit under the rows.
      const w = $('transcript-wrap');
      w.parentNode.insertBefore(crashBanner, w);
    }
    return crashBanner;
  }
  function showCrashBanner(notRecovered) {
    if (recoveredNoteTimer) {
      clearTimeout(recoveredNoteTimer);
      recoveredNoteTimer = null;
    }
    const el = ensureCrashBanner();
    el.className = '';
    el.textContent =
      'Daemon crashed - this turn was interrupted' +
      (notRecovered ? ' and not recovered' : '');
    el.hidden = false;
    // Not recovered = the turn is over; stop the processing timer.
    if (notRecovered) endTurn();
  }
  function showRecoveredNote() {
    if (recoveredNoteTimer) clearTimeout(recoveredNoteTimer);
    const el = ensureCrashBanner();
    el.className = 'ok';
    el.textContent = 'session recovered';
    el.hidden = false;
    recoveredNoteTimer = setTimeout(() => {
      el.hidden = true;
      recoveredNoteTimer = null;
    }, 4000);
  }
  function clearCrashBanner() {
    if (recoveredNoteTimer) {
      clearTimeout(recoveredNoteTimer);
      recoveredNoteTimer = null;
    }
    if (crashBanner) crashBanner.hidden = true;
  }
  function clearTranscript(openingSessionId) {
    if (
      openingSessionId &&
      ctx.watchedSessionId &&
      openingSessionId !== ctx.watchedSessionId
    ) {
      savePlace();
      ctx.placeSavedBeforeClear = ctx.watchedSessionId;
    }
    findClose(false); // #138: a search belongs to the conversation it ran in
    // Every item, the tool/subagent bookkeeping and the turn pointers.
    transcriptModel.clear();
    clearAssistantFiles();
    // The cursor belongs to the conversation, not to the window: a page
    // read from one session must never be sent as a position in another.
    ctx.transcriptCursor = null;
    ctx.transcriptAnchorRecordId = null;
    ctx.transcriptExhausted = false;
    ctx.transcriptPaging = false;
    renderLoadEarlier();
    // #71: a new watch has not started any turn of ours, and replayed
    // history does not carry turn_complete, so the indicator has to be
    // closed out here rather than inherited from the session before.
    endTurn();
    ctx.ctxInfo = null;
    ctx.liveIn = 0;
    ctx.liveOut = 0;
    if (typeof resetTps === 'function') resetTps(true);
    ctx.ctxUsage = null;
    // A new watch starts with a fresh turn count (replayed history
    // re-establishes it frame by frame) and no placed fork button.
    ctx.userTurnsSeen = 0;
    ctx.forkTurnCount = 0;
    ctx.asstThisTurn = false;
    // A pending echo belongs to the conversation it was sent in. Carrying
    // it into the next one would let it eat that conversation's row.
    selfEchoes.length = 0;
    // Same for the question cards: a prompt raised in the previous
    // conversation cannot be answered from this one, and leaving it up
    // would keep the strip occupied by something now unanswerable. (#116)
    dropAllCards(openingSessionId);
    clearCrashBanner(); // a new watch starts with no crash banner
    clearUnsent(); // and with no leftover refused-send draft
    // The strip's per-session count goes with the session it counted, so the
    // next one does not inherit the last one's tally in the log. (#72)
    ctx.planFramesSeen = 0;
    renderPlanStrip(); // and no to-do list from the session before
    scrollTranscript(true); // a new watch follows the newest content
    renderFooter();
  }
  function addUser(text, time) {
    markPrevTurnEnd(); // #184: the turn before this one is finished
    const item = transcriptModel.addUser(text, time);
    scrollTranscript(true);
    return item;
  }
  function appendAssistant(text, time) {
    transcriptModel.appendAssistant(text, time);
    scrollTranscript();
  }
  // An image the assistant produced. The bytes ride inline in the frame, so
  // this fetches nothing and reaches no host the model named (#100).
  function addAssistantImage(mimeType, data) {
    transcriptModel.addImage(mimeType, data);
    const last =
      transcriptModel.items[transcriptModel.items.length - 1] || null;
    if (last && last.kind === 'image' && last.data) {
      const ext = String(last.mime || 'image/png')
        .split('/')[1]
        .replace('jpeg', 'jpg');
      registerAssistantFile({
        key: 'inline:' + last.id,
        name: 'assistant-image.' + (ext || 'png'),
        mimeType: last.mime || 'image/png',
        size: last.bytes || 0,
        kind: 'image',
        data: last.data,
      });
    }
    scrollTranscript();
  }
  function addAssistantPart(part, sentAt) {
    const res = transcriptModel.addAssistantPart(part, sentAt);
    if (res && res.item) noteAssistantFilesFromRow(res.item);
    scrollTranscript();
  }
  function appendThought(text, sentAt) {
    transcriptModel.appendThought(text, sentAt);
    scrollTranscript();
  }
  // A thought block ends when any non-thought frame arrives (assistant
  // text, tool call, user message, plan) or the turn completes. The model
  // folds it to a one-line "Thought for Ns" header (an empty thought is
  // dropped); clicking the header expands the full text and back.
  function finishThought() {
    transcriptModel.finishThought();
    scrollTranscript();
  }
  function addSystem(text, err) {
    transcriptModel.addSystem(text, err);
    scrollTranscript();
  }
  // ---- Subagent feedback -------------------------------------------------
  // Subagent (Agent tool) frames carry the parent tool call's id in
  // _meta.parentToolCallId (SubAgentTracker stamps it on the child's
  // tool calls and stream text). Nest them inside the parent's tool row -
  // a running indicator with an elapsed timer plus the child's own text
  // and tool calls - so a long subagent run is visible instead of
  // crowding (or vanishing from) the top-level transcript. The subagent
  // state (start/end time, type, text, child tools) lives on the parent
  // tool item; the view ticks the running timer.
  function appendSubagentThought(parentId, text, sentAt) {
    transcriptModel.appendSubagentThought(parentId, text, sentAt);
    scrollTranscript();
  }
  function appendSubagentText(parentId, text, sentAt) {
    transcriptModel.appendSubagentText(parentId, text, sentAt);
    scrollTranscript();
  }
  // Same "keep the first name" rule as the top-level tool rows.
  function renderSubagentTool(u, parentId, sentAt) {
    transcriptModel.upsertSubagentTool(u, parentId, sentAt);
    scrollTranscript();
  }
  // A later status-only update may omit title/kind - the model keeps the
  // name the first frame gave this call (mirrors the TUI reducer's
  // previous?.name). The parent agent tool reaching a terminal status
  // settles the nested subagent indicator (⏳ → ✔/✖ with total elapsed
  // time).
  function renderTool(u, sentAt) {
    const tool = transcriptModel.upsertTool(u, sentAt);
    if (tool) noteAssistantFilesFromRow(tool);
    scrollTranscript();
  }
  // The daemon re-emits the whole list every time it changes, so this upserts the
  // one to-do row (#65) instead of leaving a `Plan:` block per frame the way
  // the old dump did, which stacked a near-identical block per update.
  function renderPlan(entries) {
    ctx.planFramesSeen += 1;
    transcriptModel.setPlan(entries);
    // A frame arrived and the model kept nothing renderable from it. That
    // is a fault rather than an absence, and it is the one case the raw log
    // cannot already answer, since the log shows the frame but not what the
    // strip made of it. (#72)
    if (!transcriptModel.planItem) {
      log('plan frame ' + ctx.planFramesSeen + ' held nothing to show');
    }
    scrollTranscript();
    renderPlanStrip();
  }
  const PLAN_STRIP_ROWS = 3;
  // The same state read again, outside the transcript: the row scrolls away
  // with the history, and this is the answer to "where is the run up to".
  // Bounded tighter than the row, since this one is always on screen.
  // The strip appears when the model has put something in it and is absent
  // otherwise, the way the to-do list reads in the terminal. (#72 had the
  // absence speak instead, on the grounds that a hidden strip and a broken
  // one look alike. True as far as it goes, but it cost a strip standing on
  // screen for every session that never plans, which is most of them, and
  // this control sits over the transcript while it stands.) A plan frame
  // that yields nothing renderable is still a fault, and renderPlan logs
  // it, so it stays answerable from the raw log without holding a row.
  function renderPlanStrip() {
    const p = transcriptModel.planItem;
    const box = $('plan');
    // The strip stays on screen for as long as the run has a plan, including
    // once every item is done: it answers "where is the run up to", and "all
    // 4 done" is an answer. One that vanishes on the last frame is
    // indistinguishable from one that broke (#72). What goes quiet is the row
    // list, because planTally keeps no text for a done entry.
    if (!p) {
      box.hidden = true;
      return;
    }
    const open = p.open || [];
    $('plan-count').textContent =
      p.done > 0 ? p.done + ' of ' + p.total + ' done' : p.total + ' open';
    const shown = open.slice(0, PLAN_STRIP_ROWS);
    // #184: the drawn marks, \u25b8 for the one in hand and \u25ab for
    // the ones waiting, ahead of each row's own words.
    $('plan-rows').textContent = shown
      .map((e) => (e.status === 'in_progress' ? '\u25b8 ' : '\u25ab ') + e.text)
      .join('\n');
    $('plan-rows').hidden = shown.length === 0;
    const off = open.length - shown.length;
    $('plan-more').textContent = off > 0 ? off + ' more open' : '';
    $('plan-more').hidden = off <= 0;
    box.hidden = false;
    renderPlanFold();
  }
  // #184. A tap on the strip folds it to its count line and back. The
  // fold is the reader's, so it is kept across a reload (#182's store).
  const PLAN_FOLD_NAME = 'plan-folded';
  let planFolded = uiRead(PLAN_FOLD_NAME, (v) => v === true) === true;
  function renderPlanFold() {
    const box = $('plan');
    box.setAttribute('aria-expanded', String(!planFolded));
    $('plan-mark').textContent = planFolded ? 'show' : 'hide';
  }
  function togglePlanFold() {
    planFolded = !planFolded;
    uiWrite(PLAN_FOLD_NAME, planFolded ? true : undefined);
    renderPlanFold();
  }
  $('plan').addEventListener('click', togglePlanFold);
  $('plan').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    togglePlanFold();
  });

        // Fork-lineage breadcrumb (add-session-forking): GET /session/:id/lineage
  // (OWNER). chain[0] is the session itself, chain[1] its parent - show
  // "parent: <name> @ <id>" in #lineage above the transcript only for
  // FORKED sessions (chain.length > 1). Best-effort: a non-owner token
  // gets 403 (hidden), and a slow response for a superseded session must
  // not render (guarded by watchedSessionId).
  async function renderLineage(id) {
    const el = $('lineage');
    el.hidden = true;
    el.textContent = '';
    if (!token()) return;
    try {
      const res = await fetch(
        '/session/' + encodeURIComponent(id) + '/lineage',
        { headers: { Authorization: 'Bearer ' + token() } },
      );
      if (!res.ok) return; // 403 non-owner / 404 unknown -> no breadcrumb
      const body = await res.json();
      if (ctx.watchedSessionId !== id) return; // superseded by a newer watch
      const chain = Array.isArray(body.chain) ? body.chain : [];
      if (chain.length <= 1) return; // root session, not a fork
      const parent = chain[1];
      if (!parent || !parent.sessionId) return;
      const name = parent.title || String(parent.sessionId).slice(0, 8);
      el.textContent = 'parent: ' + name + ' @ ' + parent.sessionId;
      el.hidden = false;
    } catch {
      /* best-effort - the transcript never depends on the breadcrumb */
    }
  }

  function renderSessionUpdate(u, sentAt, ev) {
    if (!u || typeof u !== 'object') return;
    // #71: every frame that reaches here is proof that work is happening,
    // so it both stands the indicator down and restarts the quiet beat.
    // Doing it once here rather than at each branch is what keeps the
    // subagent path from being forgotten the way the first-frame path was.
    if (!ctx.insideReplay && typeof clearSessionError === 'function' && ctx.watchedSessionId) {
      clearSessionError(ctx.watchedSessionId);
    }
    noteFrameActivity();
    goalFromFrame(u);
    const su = u.sessionUpdate;
    const text = u.content && u.content.text;
    // Subagent frames are tagged with the parent Agent tool call's id -
    // nest them in that tool row (running indicator + elapsed time + the
    // child's own text/tools) instead of the top-level transcript. The
    // child's usage is not this session's, so skip updateLiveTokens.
    const parentId =
      u._meta && typeof u._meta.parentToolCallId === 'string'
        ? u._meta.parentToolCallId
        : '';
    if (parentId) {
      // The first non-empty type label wins.
      transcriptModel.setSubagentType(parentId, u._meta.subagentType);
      if (su === 'agent_thought_chunk' && text)
        return appendSubagentThought(parentId, text, sentAt);
      if (su === 'agent_message_chunk' && text)
        return appendSubagentText(parentId, text, sentAt);
      if (su === 'tool_call' || su === 'tool_call_update')
        return renderSubagentTool(u, parentId, sentAt);
      return;
    }
    // Token usage rides on agent_message_chunk _meta.usage (the frame may
    // carry empty text), so read it before the text guard below.
    updateLiveTokens(u._meta && u._meta.usage, u._meta);
    // Counted on every path: each user record arms the next turn
    // boundary. Drawn unless it is this window's own echo (#114), which
    // the send path already put on screen at the moment you typed it.
    if (su === 'user_message_chunk') {
      // #129: the record this frame came from, which the resume's replay
      // stamps (a live frame carries none), so the turn index can name the
      // row. Undefined is the ordinary case and draws the row all the same.
      const userRecordId = TranscriptModel.recordIdOf(ev || null, u);
      // #190: a message that joined a running turn (the resume's replay
      // marks its record so) is a row of that turn, not a new one: no turn
      // is counted for it and the turn above it is not closed.
      if (
        u._meta &&
        u._meta.source === 'mid_turn_message_injected' &&
        typeof text === 'string' &&
        text
      ) {
        transcriptModel.addMidTurnUser(text, sentAt, userRecordId);
        scrollTranscript();
        return;
      }
      // #197: a picture or file the sender attached is not text, and drawn
      // as text it was an empty bubble. It joins the message above it when
      // there is one, so it is not a second turn.
      // #171: a block with no picture of its own (audio, an unreadable
      // resource) is a chip naming its type, not an empty bubble.
      const part =
        typeof TranscriptModel.userBlockOf === 'function'
          ? TranscriptModel.userBlockOf(u.content)
          : null;
      if (part) {
        markPrevTurnEnd();
        const added = transcriptModel.addUserPart(part, sentAt, userRecordId);
        scrollTranscript(!added.merged);
        if (!added.merged) {
          ctx.userTurnsSeen += 1;
          ctx.asstThisTurn = false;
        }
        if (!ctx.insideReplay) showProcessing();
        return;
      }
      // #171: nothing to draw is nothing to count. An empty frame used to
      // open an empty bubble and move the turn count past the rows, so a
      // rewind cut inside a turn it meant to keep.
      if (typeof text !== 'string' || !text) return;
      // The daemon echoes one chunk per block, so a picture sent first has
      // already opened this message's row: the caption joins it, and it
      // is one turn, not two.
      let joined = false;
      // Drawn before the arm below, because the model closes the turn it
      // opens and the arm is what re-opens it.
      if (ctx.insideReplay || !claimSelfEcho(text)) {
        markPrevTurnEnd();
        const added = transcriptModel.addUserChunk(
          text,
          sentAt,
          userRecordId,
        );
        joined = added.merged;
        scrollTranscript(true);
      }
      if (!joined) {
        ctx.userTurnsSeen += 1;
        ctx.asstThisTurn = false;
      }
      // #73: the second arm point. A turn started on the laptop reaches this
      // transcript as one of these frames, and a live one means a prompt was
      // just accepted, so the work is real and this can say so at once
      // rather than waiting for the beat. Gated on insideReplay because a
      // replayed one means nothing of the kind: replay carries no
      // turn_complete to ever stand it down, so arming there would leave
      // every idle session with a prompt history claiming work forever on
      // every attach, which is the failure that made the ungated version
      // unusable.
      if (!ctx.insideReplay) {
        if (typeof clearSessionError === 'function' && ctx.watchedSessionId) {
          clearSessionError(ctx.watchedSessionId);
        }
        showProcessing();
      }
      return;
    }
    // An image the assistant produced arrives as an agent_message_chunk
    // whose content block is an image, not text, so it reaches none of the
    // text branches below and used to be dropped here (#100).
    if (
      su === 'agent_message_chunk' &&
      u.content &&
      u.content.type === 'image' &&
      !u.content.attachmentId &&
      !u.content.uri
    ) {
      if (ctx.userTurnsSeen > ctx.forkTurnCount) ctx.forkTurnCount = ctx.userTurnsSeen;
      ctx.asstThisTurn = true;
      return addAssistantImage(u.content.mimeType, u.content.data);
    }
    if (su === 'agent_message_chunk') {
      const apart =
        typeof TranscriptModel.asstBlockOf === 'function'
          ? TranscriptModel.asstBlockOf(u.content)
          : null;
      if (apart) {
        if (ctx.userTurnsSeen > ctx.forkTurnCount) ctx.forkTurnCount = ctx.userTurnsSeen;
        ctx.asstThisTurn = true;
        addAssistantPart(apart, sentAt);
        const fork = transcriptModel.forkItem;
        if (fork && fork.turn === ctx.forkTurnCount) placeForkButton();
        return;
      }
    }
    if (
      (su === 'config_options_update' || su === 'config_option_update') &&
      Array.isArray(u.configOptions)
    ) {
      if (ctx.ctxInfo) {
        applyConfigOptionsUpdate(u.configOptions);
        renderFooter();
      }
      return;
    }
    if (su === 'agent_message_chunk' && text) {
      noteTpsChunk(text, sentAt);
      // #71: the hide that used to sit here is now the quiet beat's job. It
      // runs once at the top of this function for every frame, which is
      // what the two separate hides here could not do: they stopped the
      // indicator and restarted nothing, so the rest of the turn was
      // uncovered.
      // First agent chunk after a user record = one completed turn
      // boundary (the value "Fork from here" posts as fromTurn).
      if (ctx.userTurnsSeen > ctx.forkTurnCount) ctx.forkTurnCount = ctx.userTurnsSeen;
      ctx.asstThisTurn = true;
      appendAssistant(text, sentAt);
      // A turn may span several assistant bubbles (tool calls between
      // them) - keep the current turn's fork button under the LATEST one.
      const fork = transcriptModel.forkItem;
      if (fork && fork.turn === ctx.forkTurnCount) placeForkButton();
      return;
    }
    if (su === 'agent_thought_chunk' && text) {
      noteTpsChunk(text, sentAt);
      return appendThought(text, sentAt);
    }
    if (su === 'tool_call' || su === 'tool_call_update') {
      if (su === 'tool_call') noteTpsToolBoundary();
      // #71: a running tool row is the better indicator while it lasts, and
      // the moment it settles is one of the gaps this indicator exists for,
      // so the frame carries its id and status to the quiet beat.
      const toolStatus = TranscriptModel.toolStatusOf(u);
      if (su === 'tool_call' || toolStatus) {
        noteToolFrame(u.toolCallId, toolStatus);
      }
      return renderTool(u, sentAt);
    }
    if (su === 'plan') return renderPlan(u.entries);
  }
  // Turn a relayed daemon frame into transcript UI. Permission cards are
  // handled separately (in #cards); noise frames are suppressed here and
  // remain visible via the raw-JSON toggle.
  // The send time normally rides the frame ENVELOPE. The EventBus stamps
  // `_meta.serverTimestamp` when it publishes, and the WAL keeps it, so a
  // replay from cursor 0 reports the same value the live row did. The
  // daemon's own replay can instead stamp the update itself, as
  // `_meta.timestamp`; the model reads both, in the order it reads a stored
  // page's frames (#202).
  function frameStamp(ev) {
    return TranscriptModel.frameStamp(ev);
  }
  function renderFrame(ev) {
    if (!ev || typeof ev !== 'object') return;
    switch (ev.type) {
      case 'session_metadata_updated': {
        const d = ev.data && typeof ev.data === 'object' ? ev.data : null;
        const sid =
          (d && typeof d.sessionId === 'string' && d.sessionId) ||
          ctx.watchedSessionId;
        const name =
          d && typeof d.displayName === 'string'
            ? d.displayName.trim()
            : '';
        if (sid && name && typeof applyRenamedTitle === 'function') {
          applyRenamedTitle(sid, name);
        }
        return;
      }
      case 'session_update': {
        const d = ev.data;
        const u =
          d && typeof d === 'object'
            ? d.update && typeof d.update === 'object' && !Array.isArray(d.update)
              ? d.update
              : typeof d.sessionUpdate === 'string'
                ? d
                : null
            : null;
        return renderSessionUpdate(u, frameStamp(ev), ev);
      }
      case 'stream_error': {
        // #71: these three end a session without ever sending
        // turn_complete, so without this the indicator would keep claiming
        // work for a session that has stopped. A dropped socket is
        // deliberately not among them: the turn really is still running
        // there (issue #38), and the replay on reconnect brings the frames
        // that close it out.
        finishThought();
        endTurn();
        if (!ctx.insideReplay) {
          if (ctx.abandonPendingSend) ctx.abandonPendingSend('turn');
          drainOutbox(0);
        }
        const se = ev.data && typeof ev.data === 'object' ? ev.data : {};
        if (se.code === 'prompt_timeout') {
          const secs =
            typeof se.timeoutMs === 'number' && se.timeoutMs > 0
              ? Math.max(1, Math.round(se.timeoutMs / 1000)) + 's'
              : '';
          const detail =
            'turn timed out' +
            (secs ? ' after ' + secs : '') +
            (se.reason === 'silence' ? ' of silence' : '');
          ctx.lastTurnStopReason = 'prompt_timeout';
          if (!ctx.insideReplay && typeof markSessionError === 'function' && ctx.watchedSessionId) {
            markSessionError(ctx.watchedSessionId, 'turn timed out', false);
          }
          renderStreamStateReadout();
          showContinueNudge(detail);
          return addSystem('error: ' + detail, true);
        }
        const errWord = strOr(se.error || se.code, 'stream_error');
        ctx.lastTurnStopReason = errWord;
        if (!ctx.insideReplay && typeof markSessionError === 'function' && ctx.watchedSessionId) {
          markSessionError(ctx.watchedSessionId, errWord, false);
        }
        renderStreamStateReadout();
        return addSystem('error: ' + errWord, true);
      }
      case 'session_died': {
        endTurn();
        const diedReason = strOr(ev.data && ev.data.reason, 'session_died');
        const endedDeliberately =
          diedReason === 'ended_by_client' ||
          (typeof endedOnPurpose === 'object' &&
            endedOnPurpose &&
            ctx.watchedSessionId &&
            endedOnPurpose.has(ctx.watchedSessionId));
        if (
          !ctx.insideReplay &&
          !endedDeliberately &&
          typeof markSessionError === 'function' &&
          ctx.watchedSessionId
        ) {
          markSessionError(
            ctx.watchedSessionId,
            'session ended',
            true,
          );
        }
        return addSystem(
          'session ended: ' + diedReason,
          !endedDeliberately,
        );
      }
      case 'client_evicted':
        endTurn();
        return addSystem(
          'disconnected: ' +
            strOr(ev.data && ev.data.reason, 'client_evicted'),
          true,
        );
      case 'session_interrupted': {
        // Crash marker (add-mid-turn-recovery §7). The unrecovered
        // variant persists until the next prompt is accepted.
        const d = ev.data && typeof ev.data === 'object' ? ev.data : {};
        if (
          !ctx.insideReplay &&
          d.recovered === false &&
          typeof markSessionError === 'function' &&
          ctx.watchedSessionId
        ) {
          markSessionError(ctx.watchedSessionId, 'daemon stopped', true);
        }
        return showCrashBanner(d.recovered === false);
      }
      case 'session_recovered':
        if (typeof clearSessionError === 'function' && ctx.watchedSessionId) {
          clearSessionError(ctx.watchedSessionId);
        }
        // Clear the crash banner; brief auto-fading note, and re-read
        // recovered/paused agents and background tasks now that the daemon
        // has restored the session (#274).
        if (typeof agentsOn === 'function' && agentsOn()) {
          agentsSchedule(0);
        }
        if (ctx.roster.sessionId && token()) {
          void readRoster(ctx.roster.sessionId);
        }
        return showRecoveredNote();
      case 'model_switched': {
        // The freshest model id - update the footer directly (the daemon's
        // /context doesn't reliably carry it for env-configured models).
        const mid = strOr(ev.data && ev.data.modelId, '');
        if (mid) {
          if (!ctx.ctxInfo)
            ctx.ctxInfo = {
              modelName: '',
              modeName: '',
              currentModeId: '',
              availableModes: [],
              availableModels: [],
              currentModelId: '',
              cwd: '',
            };
          ctx.ctxInfo.modelName = mid;
          ctx.ctxInfo.currentModelId = mid;
          renderFooter();
          if (ctx.watchedSessionId) void fetchContext(ctx.watchedSessionId);
        }
        return addSystem('model switched to ' + (mid || '?'), false);
      }
      case 'approval_mode_changed': {
        // The daemon publishes this on the session stream for ANY mode
        // change (footer picker, CLI /approval-mode, plan exit) as
        // {previous, next, persisted} - the session is implicit (this
        // stream belongs to the watched session), so sync the footer
        // selection whenever it fires.
        const d = ev.data && typeof ev.data === 'object' ? ev.data : {};
        const next = strOr(d.next, '');
        if (next && ctx.ctxInfo) {
          ctx.ctxInfo.currentModeId = next;
          const m = (ctx.ctxInfo.availableModes || []).find(
            (x) => x.id === next,
          );
          ctx.ctxInfo.modeName = m ? m.name : next;
          renderFooter();
        }
        return;
      }
      case 'turn_complete': {
        const tc = ev.data && typeof ev.data === 'object' ? ev.data : {};
        const tcStop = strOr(tc.stopReason, '');
        ctx.lastTurnStopReason = tcStop || 'end_turn';
        if (typeof clearSessionError === 'function' && ctx.watchedSessionId) {
          clearSessionError(ctx.watchedSessionId);
        }
        renderStreamStateReadout();
        // The just-finished turn is a valid fork point: place "Fork from
        // here" under the turn's last assistant bubble. Replayed history
        // carries no turn_complete, so historical turns stay button-less
        // by design (fork them from the Sessions/fork panels instead).
        finishThought();
        // #71: endTurn rather than the bare hide this used to be. The
        // indicator is now held open across the whole turn, so the turn's
        // end is the only thing that is allowed to stop it.
        endTurn();
        // #70: this turn is over, so the send button must come back now.
        // The prompt request awaits the whole turn and may never settle,
        // and its own finally is the only thing that re-enables the
        // button, so abandon it here rather than leaving the button
        // hostage to a request whose reason for existing has ended.
        if (!ctx.insideReplay) {
          if (ctx.abandonPendingSend) ctx.abandonPendingSend('turn');
          // #70: the turn is over, so anything waiting goes now. Drained after
          // the abandon rather than before, because the abandon is what starts
          // the send handler's finally freeing the button, and the drain waits
          // on that button.
          drainOutbox(0);
        }
        // A turn can't end while an Agent tool is still in flight -
        // settle any indicator whose terminal update never arrived.
        transcriptModel.settleAllSubagents();
        // The turn is what moved the fill, so re-read it now rather than
        // leaving the footer on the figure from before the turn ran.
        void fetchContextUsage(ctx.watchedSessionId);
        // #135: a turn is what moves a goal on (it can finish, pause or
        // block), so the row and an open sheet read it again.
        goalRefreshSoon();
        // #135: hooks are configuration, so a turn rarely moves them, but one
        // can register a hook (a skill does), so the row reads again.
        hooksRefreshSoon();
        if (
          tcStop === 'max_tokens' ||
          tcStop === 'length' ||
          tcStop === 'max_output_tokens' ||
          tcStop === 'max_turn_requests'
        ) {
          showContinueNudge(
            tcStop === 'max_turn_requests'
              ? 'reply paused at the turn request limit (' + tcStop + ')'
              : 'reply hit the output token limit (' + tcStop + ')',
          );
        } else {
          hideContinueNudge();
        }
        if (ctx.asstThisTurn && transcriptModel.curAsst) placeForkButton();
        return;
      }
      case 'turn_error': {
        // #199. The daemon sends this INSTEAD of turn_complete when a
        // prompt fails (a model request dying mid-stream, a rate limit, a
        // Stop hook outlasting the daemon's wait), for the turn this window
        // sent and for one it only watches. Without it the thinking row,
        // the timer and Stop stayed on a turn that had stopped. The reply
        // so far stays, one error row says why, and the turn ends the way
        // turn_complete ends it, minus the fork row, since there is no
        // finished answer to fork from.
        const d = ev.data && typeof ev.data === 'object' ? ev.data : {};
        // The prompt id names the failure; a daemon that omits it falls
        // back to the frame id. Either keeps one failure to one row when a
        // replay overlaps the live stream.
        const failKey =
          typeof d.promptId === 'string' && d.promptId
            ? d.promptId
            : ev.id != null
              ? ev.id
              : ctx.frameEventId;
        transcriptModel.failTurn(TranscriptModel.turnErrorText(d), failKey);
        if (!ctx.insideReplay && typeof markSessionError === 'function' && ctx.watchedSessionId) {
          markSessionError(ctx.watchedSessionId, 'turn error', false);
        }
        scrollTranscript();
        endTurn();
        // A prompt this window sent holds Send until its request settles;
        // the turn is over, so release it, as turn_complete does (#70).
        if (!ctx.insideReplay) {
          if (ctx.abandonPendingSend) ctx.abandonPendingSend('turn');
          drainOutbox(0);
        }
        return;
      }
      case 'session_rewound': {
        // The rewind truncates the daemon's history. Two producers
        // carry this frame: the daemon's own event (data.targetTurnIndex)
        // arrives live through the relay, and the gateway's WAL marker
        // (data.toTurn) would arrive on a from-0 replay when a WAL is
        // wired. A from-0 replay (the re-sync after a rewind, or any
        // later re-watch) re-renders every discarded turn before it
        // reaches the marker - which is always the LAST event of the
        // replay - so cut the rendered transcript here at the user-turn
        // count the rewind kept. Idempotent: re-watching replays the
        // marker and re-cuts, so the view stays correct.
        const d = ev.data && typeof ev.data === 'object' ? ev.data : {};
        const turn = Number.isInteger(d.toTurn)
          ? d.toTurn
          : Number.isInteger(d.targetTurnIndex)
            ? d.targetTurnIndex
            : -1;
        const keep = turn >= 0 ? turn : -1;
        if (keep >= 0) {
          // The keep-th user item (0-based) is the first one to drop,
          // along with everything after it. Fewer user items means the
          // replay already started past the rewind (412 resume) -
          // nothing to cut. Either way the model drops the tool and
          // subagent bookkeeping (kept turns are complete, so no frames
          // will reference those ids again), the fork row, the
          // processing row and the current-turn pointers.
          transcriptModel.cutAtUserTurn(keep);
          rebuildAssistantFilesFromTranscript();
          // The in-memory turn state must reflect the kept view, or
          // the next "Fork from here" posts a fromTurn past the tip.
          ctx.userTurnsSeen = keep;
          ctx.forkTurnCount = keep;
          ctx.asstThisTurn = false;
          markPrevTurnEnd();
          scrollTranscript(true);
        }
        return addSystem(
          'rewound to turn ' + (keep >= 0 ? keep : '?'),
          false,
        );
      }
      case 'replay_complete':
        // #73: the end of history. The bus pushes this id-less sentinel at
        // the close of a cursor replay even when the replay carried nothing
        // (acp-bridge/src/eventBus.ts:936), so it marks the transition on
        // every path that replays at all. From here the frames are live, so
        // the arm above becomes eligible. It carries no id, so it is never
        // written to the WAL and can never come back as a replayed boundary.
        ctx.insideReplay = false;
        if (!ctx.turnOpen) markPrevTurnEnd();
        // #230: a closed stream is a hole in the transitions, and with the
        // re-read retired nothing papers over it. From here the frames are
        // live again, so one read closes whatever the gap swallowed. It is
        // never set on a first watch, so the cold-start read stays the only
        // one that session ever asks for on its own.
        if (ctx.rosterStale) {
          ctx.rosterStale = false;
          if (ctx.roster.sessionId && token()) void readRoster(ctx.roster.sessionId);
        }
        if (ctx.agentsState && ctx.agentsState.stale) {
          ctx.agentsState.stale = false;
          if (ctx.watchedSessionId && agentsOn()) agentsSchedule(0);
        }
        return;
      // #190: the conversation's running usage, for the sheet and More.
      case 'usage_tick':
        return noteUsageTick(ev.data);
      // #190. Send now hands a queued message to the running turn through
      // the mid-turn route, and the daemon takes it at the turn's next tool
      // boundary. This frame is the only echo it sends for that (no
      // user_message_chunk), so the message is drawn here, where the turn
      // read it: a row of the same turn, not the start of another one.
      case 'mid_turn_message_injected': {
        const d = ev.data && typeof ev.data === 'object' ? ev.data : {};
        if (d.sessionId && d.sessionId !== ctx.watchedSessionId) return;
        const said = Array.isArray(d.messages) ? d.messages : [];
        const at = frameStamp(ev);
        for (const m of said) {
          const text = typeof m === 'string' ? clean(m) : '';
          if (!text.trim()) continue;
          transcriptModel.finishThought();
          transcriptModel.addMidTurnUser(text, at);
        }
        if (said.length) scrollTranscript();
        return;
      }
      // #127: an artifact was recorded, changed or removed. Assistant
      // file artifacts render inline in chat and under `+ -> Files`, and
      // an open Artifacts sheet re-reads once per burst.
      case 'artifact_changed':
        return noteArtifactChanged(ev.data, frameStamp(ev));
      // #230: a background run installed or settled. This is the roster's
      // transition feed, and it is what the once-a-second re-read used to
      // discover by asking again.
      case 'task_changed':
        return noteTaskChanged(ev.data);
      // suppressed noise (still in raw JSON): client_joined, client_left,
      // permission_* (rendered as cards)
      default:
        return;
    }
  }

  // ---- Per-turn "Fork here" (add-session-forking web gap) --------------
  // An action under the last assistant bubble of a completed turn: the
  // model's `fork` item (turn, mode, note, busy) for the latest turn, and
  // an answer marked turnEnd for an earlier one (#184). The view renders
  // Fork here, Rewind to here and Copy and reports the tap (onTurnAct);
  // the include/empty mode is asked on tap (askChoice) and kept on the
  // item.
  // Clicking POSTs /session/:id/fork { fromTurn, transcript, name? }
  // where fromTurn = the number of user turns answered so far (the
  // daemon's turnResolver reads it as "keep the first N user turns").
  // On success the viewer switches to the fork via the SAME hand-off
  // resumeConversation uses (a direct startWatch call, which clears the
  // transcript, resetting the turn counters).

  // Idempotent: re-calls for the same turn only re-position the button
  // (a late agent chunk may have started a newer assistant bubble).
  // #184, #233: every completed turn's last answer carries Fork, Rewind,
  // and Copy inline in its top role line (item.turnEnd); forkItem continues
  // tracking the latest completed turn's index and state while staying
  // hidden as a standalone row.
  function placeForkButton() {
    const was = transcriptModel.forkItem;
    const wasUnder = was ? was.under || asstBefore(was) : null;
    transcriptModel.placeFork(ctx.forkTurnCount);
    const now = transcriptModel.forkItem;
    if (!now) {
      scrollTranscript();
      return;
    }
    const under = asstBefore(now);
    if (was && was === now && wasUnder && wasUnder !== under) {
      markTurnEnd(wasUnder, false);
    } else if (was && was !== now && wasUnder) {
      markTurnEnd(wasUnder, true);
    }
    now.under = under;
    markTurnEnd(under, true);
    if (!now.hideActs) {
      now.hideActs = true;
      transcriptModel.touch(now);
    }
    scrollTranscript();
  }

  // The answer a fork row sits under: the nearest asst item before it.
  function asstBefore(item) {
    const items = transcriptModel.items;
    for (let i = items.lastIndexOf(item) - 1; i >= 0; i--) {
      if (items[i].kind === 'asst') return items[i];
      if (items[i].kind === 'user') return null;
    }
    return null;
  }
  function markTurnEnd(item, on) {
    if (!item || !!item.turnEnd === on) return;
    item.turnEnd = on;
    transcriptModel.touch(item);
  }
  // A new user message closes the turn before it. A turn that ended on a
  // turn_complete already has the fork row under its answer; one that did
  // not (a replay that carried none, a turn cut short) gets its answer
  // marked here, so it has the same actions. Bounded, because a turn is a
  // few dozen rows and this runs on every user row of a replay.
  function markPrevTurnEnd() {
    const items = transcriptModel.items;
    for (let i = items.length - 1, n = 0; i >= 0 && n < 400; i--, n++) {
      const k = items[i].kind;
      if (k === 'user' && items[i].midTurn) continue; // #190: same turn
      if (k === 'fork' || k === 'user') return;
      if (k === 'asst') return markTurnEnd(items[i], true);
    }
  }
  // A stored page arrives whole, so its turns are closed by the rows that
  // follow them: an answer followed by a user row, in the page or as the
  // first row already on screen, ended its turn.
  function markStoredTurnEnds(rows) {
    const first = transcriptModel.items[0];
    let closed = !!first && first.kind === 'user';
    for (let i = rows.length - 1; i >= 0; i--) {
      const k = rows[i].kind;
      if (k === 'user' && !rows[i].midTurn) closed = true;
      else if (k === 'asst') {
        if (closed) rows[i].turnEnd = true;
        closed = false;
      }
    }
  }

  // #184. One finished turn's actions. `src` is the fork row (the latest
  // turn) or an answer marked as ending an earlier one. The turn number is
  // the count of user rows up to it, the numbering the rewind picker uses
  // ("Turn K" keeps the first K); the fork row keeps the count it was
  // placed with, which is what Fork from here always posted.
  async function turnAct(act, src) {
    const asst = src.kind === 'fork' ? asstBefore(src) : src;
    const turn = turnNumberOf(src);
    const syncLatestFork = () => {
      const f = transcriptModel.forkItem;
      if (f && f !== src && f.under === src) {
        f.mode = src.mode;
        f.note = src.note;
        f.busy = src.busy;
      }
    };
    const say = (note) => {
      src.note = note;
      syncLatestFork();
      transcriptModel.touch(src);
    };
    if (act === 'copy') {
      const ok = await copyText(turnText(asst));
      say(ok ? 'copied' : 'copy failed: select the text instead');
      setTimeout(() => {
        if (src.note === 'copied' || /^copy failed/.test(src.note)) say('');
      }, 3000);
      return;
    }
    if (act === 'rewind') {
      if (turn >= rewindUserTurns().length) {
        return say('this is the latest turn: nothing after it to rewind');
      }
      say('');
      return rewindToTurn(turn);
    }
    if (act === 'fork') {
      const mode = await askChoice(
        'Fork from turn ' + turn,
        'A new conversation that starts from here.',
        [
          ['include', 'Fork with the conversation so far'],
          ['empty', 'Fork empty'],
        ],
      );
      if (!mode) return;
      src.mode = mode;
      if (src.kind !== 'fork') src.turn = turn;
      syncLatestFork();
      return doForkHere(ctx.watchedSessionId, src);
    }
  }
  function turnNumberOf(src) {
    if (src.kind === 'fork' && Number.isInteger(src.turn)) return src.turn;
    const f = transcriptModel.forkItem;
    if (f && f.under === src && Number.isInteger(f.turn)) return f.turn;
    const items = transcriptModel.items;
    const at = items.lastIndexOf(src);
    let n = 0;
    for (let i = 0; i < at; i++) {
      if (items[i].kind === 'user' && !items[i].midTurn) n++;
    }
    return n;
  }
  // The whole answer of the turn the asst row ends: every answer row since
  // the turn's user row, in order, which is what a reader means by "copy
  // the reply" when tool calls split it into bubbles.
  function turnText(asst) {
    const items = transcriptModel.items;
    const parts = [];
    for (let i = items.lastIndexOf(asst); i >= 0; i--) {
      if (items[i].kind === 'user' && !items[i].midTurn) break;
      if (items[i].kind === 'asst' && items[i].text) parts.unshift(items[i].text);
    }
    return parts.join('\n\n');
  }
  // The async clipboard needs a secure context, and a gateway reached
  // over a tailnet by plain http is not one, so the old selection copy is
  // the fallback rather than a failure.
  async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      /* fall through to the selection copy */
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    ta.remove();
    return ok;
  }

  // #184. A choice of two or three, asked as a sheet at the foot of the
  // screen rather than with window.confirm, whose OK and Cancel cannot
  // name two different forks. Resolves with the chosen value, or null for
  // Cancel, Escape or a tap on the scrim.
  function askChoice(title, sub, options) {
    let box = $('h1-ask');
    if (!box) {
      box = document.createElement('div');
      box.id = 'h1-ask';
      box.setAttribute('role', 'dialog');
      box.setAttribute('aria-modal', 'true');
      box.hidden = true;
      $('app-body').appendChild(box);
    }
    const back = document.activeElement;
    return new Promise((resolve) => {
      box.textContent = '';
      const card = document.createElement('div');
      card.className = 'ask-card';
      const t = document.createElement('div');
      t.className = 'ask-title';
      t.id = 'h1-ask-title';
      t.textContent = title;
      card.appendChild(t);
      if (sub) {
        const d = document.createElement('div');
        d.className = 'ask-sub';
        d.textContent = sub;
        card.appendChild(d);
      }
      box.setAttribute('aria-labelledby', 'h1-ask-title');
      const done = (v) => {
        box.hidden = true;
        box.textContent = '';
        box.onkeydown = null;
        box.onclick = null;
        if (back && back.isConnected) back.focus({ preventScroll: true });
        resolve(v);
      };
      for (const [value, label] of options) {
        const b = document.createElement('button');
        b.type = 'button';
        b.dataset.value = value;
        b.textContent = label;
        b.onclick = () => done(value);
        card.appendChild(b);
      }
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'cancel';
      cancel.textContent = 'Cancel';
      cancel.onclick = () => done(null);
      card.appendChild(cancel);
      box.appendChild(card);
      box.onclick = (e) => {
        if (e.target === box) done(null);
      };
      box.onkeydown = (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          done(null);
        }
      };
      box.hidden = false;
      card.querySelector('button').focus({ preventScroll: true });
    });
  }

  // #184. Retry on a refused message's marker: the same text, through the
  // same Send. Never over a draft, by the rule the queue's drain keeps,
  // and never while a send is held. The refused echo keeps its marker,
  // because it is still the record that that send did not go.
  function retryNotSent(item) {
    if (!item || !item.notSent || !item.text) return;
    if ($('prompt').value.trim()) {
      return setStatus('the composer has a draft: clear it to retry');
    }
    if ($('send').disabled) {
      return setStatus('a send is still in flight: retry when it ends');
    }
    if (ctx.unsent && ctx.unsent.text === item.text) clearUnsent();
    $('prompt').value = item.text;
    void $('send').onclick();
  }

  async function doForkHere(sessionId, item) {
    // Busy/note live on the item, so a row scrolled away and rebuilt
    // still shows them.
    const show = (busy, note) => {
      item.busy = busy;
      item.note = note;
      const f = transcriptModel.forkItem;
      if (f && f !== item && f.under === item) {
        f.busy = busy;
        f.note = note;
      }
      transcriptModel.touch(item);
    };
    if (!sessionId) return show(false, 'watch a session first');
    if (!token()) return show(false, 'pair first');
    // Optional human name (same field the Fork-session panel posts).
    const name = window.prompt('Fork name (optional):');
    if (name === null) return; // cancelled - no request
    show(true, 'forking…');
    const payload = {
      fromTurn: item.turn,
      transcript: item.mode || 'include',
    };
    if (name.trim()) payload.name = name.trim();
    // Only the watched session's workspace is known; pass it so the
    // gateway finds the parent transcript without scanning.
    if (sessionId === ctx.watchedSessionId && ctx.watchedSessionCwd) {
      payload.cwd = ctx.watchedSessionCwd;
    }
    // #172: forking moves the reader to the fork, so it is a switch asked
    // for. A late answer only takes the busy mark off the row, which is
    // harmless when the row went with a cleared transcript.
    noteConversationSwitch();
    const gen = ctx.switchGen;
    try {
      const res = await fetch(
        '/session/' + encodeURIComponent(sessionId) + '/fork',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + token(),
          },
          body: JSON.stringify(payload),
        },
      );
      if (gen !== ctx.switchGen) return show(false, '');
      if (!res.ok) {
        let code = res.status;
        try {
          const b = await res.json();
          if (b && b.code) code = b.code;
        } catch {
          /* non-JSON error body */
        }
        if (gen !== ctx.switchGen) return show(false, '');
        show(
          false,
          res.status === 401 || res.status === 403
            ? 'not authorized - needs write scope'
            : 'fork failed: ' + code,
        );
        return;
      }
      const data = await res.json();
      if (gen !== ctx.switchGen) return show(false, '');
      setStatus('forked → ' + String(data.sessionId).slice(0, 8) + '…');
      // Switch the viewer to the fork: abort any live stream first,
      // then run the standard watch hand-off (no freeform id field
      // anymore, so the hand-off is a direct startWatch call).
      const forkCwd = ctx.watchedSessionCwd;
      parkCurrentSession(data.sessionId);
      if ($('watch').disabled) $('stop').onclick();
      // #173: the fork route returns no cursor, so this is the rewind's
      // move: clear, then replay from 0. With no cursor startWatch sent no
      // Last-Event-ID and the fork opened blank.
      ctx.lastSeenEventId = null;
      ctx.watchedSessionCwd = forkCwd;
      clearTranscript(data.sessionId);
      startWatch(data.sessionId, 0);
    } catch (e) {
      if (gen !== ctx.switchGen) return show(false, '');
      show(false, failureOf(e, 'forking'));
    }
  } // set by the stream loop around renderFrame
  // A tool row is keyed by its call id, which the daemon assigns and the
  // replay repeats; anything else by the frame that made it.
  function rowKey(item) {
    if (item.kind === 'tool' && typeof item.toolCallId === 'string' && item.toolCallId) {
      return 'c:' + item.toolCallId;
    }
    return item.rcEv != null ? 'e:' + item.rcEv : null;
  }

  // Open thoughts and tool rows, per conversation, newest last and capped
  // so a long conversation cannot grow the record without bound.
  const EXPANDED_NAME = 'expanded';
  const EXPANDED_CAP = 200;
  let expandedCache = { sessionId: null, keys: [] };
  function expandedKeys() {
    if (expandedCache.sessionId !== ctx.watchedSessionId) {
      const saved = uiSessionRead(
        EXPANDED_NAME,
        ctx.watchedSessionId,
        (v) => Array.isArray(v) && v.every((k) => typeof k === 'string'),
      );
      expandedCache = {
        sessionId: ctx.watchedSessionId,
        keys: saved ? saved.slice(-EXPANDED_CAP) : [],
      };
    }
    return expandedCache.keys;
  }
  function setExpanded(key, open) {
    if (!key || !ctx.watchedSessionId) return;
    const keys = expandedKeys();
    const at = keys.indexOf(key);
    if (open === at >= 0) return;
    if (at >= 0) keys.splice(at, 1);
    if (open) keys.push(key);
    if (keys.length > EXPANDED_CAP) keys.splice(0, keys.length - EXPANDED_CAP);
    uiSessionWrite(
      EXPANDED_NAME,
      ctx.watchedSessionId,
      keys.length ? keys.slice() : undefined,
    );
  }
  // The model tells its listeners about every append and update, and this
  // listener is registered before the view's, so a restored row is already
  // open when the view first draws it. A tool row can be opened as it
  // arrives. A thought cannot: the model closes every thought when it
  // finishes (finishThought), so a restored one is reopened on that first
  // finished update instead, and only later updates, which only a tap
  // makes, are read as the reader opening or closing it.
  transcriptModel.subscribe((ev) => {
    const item = ev && ev.item;
    if (!item) return;
    if (ev.type === 'append') {
      if (item.rcEv === undefined) item.rcEv = ctx.frameEventId;
      if (item.kind === 'tool' && expandedKeys().includes(rowKey(item))) {
        item.expanded = true;
      }
      return;
    }
    if (ev.type !== 'update') return;
    if (item.kind === 'thought') {
      if (item.live) return;
      if (!item.rcSettled) {
        item.rcSettled = true;
        if (expandedKeys().includes(rowKey(item))) item.expanded = true;
        return;
      }
      setExpanded(rowKey(item), !!item.expanded);
    } else if (item.kind === 'tool') {
      setExpanded(rowKey(item), !!item.expanded);
    }
  });
  // How long the replay has to be quiet before the place is put back.
  // The daemon ends a replay with replay_complete, which applies it at
  // once; this covers a replay that carries no sentinel.
  const PLACE_QUIET_MS = 250;
  // A place that has not come back by then is given up, so a replay that
  // never reaches the saved row cannot hold the reader's own scrolling
  // hostage (the save below is off while a restore is pending).
  const PLACE_RESTORE_MS = 20_000;
  let placeRestore = null; // { sessionId, ev, nth, top, until }
  let placeTimer = null;
  let placeSaveTimer = null;
  function rowsOfFrame(ev) {
    return transcriptModel.items.filter((i) => i.rcEv === ev);
  }
  function readPlace() {
    if (!ctx.transcriptView || !ctx.watchedSessionId) return null;
    if (typeof ctx.transcriptView.readerAnchor !== 'function') return null;
    // A hidden transcript measures nothing; keep what was saved.
    if ($('transcript').getClientRects().length === 0) return null;
    const at = ctx.transcriptView.readerAnchor((i) => i.rcEv != null);
    if (!at || at.end) return at && at.end ? { end: true } : null;
    if (!at.item) return null;
    const nth = rowsOfFrame(at.item.rcEv).indexOf(at.item);
    if (nth < 0) return null;
    return { ev: at.item.rcEv, nth, top: Math.round(at.top) };
  }
  function savePlace() {
    if (placeSaveTimer !== null) clearTimeout(placeSaveTimer);
    placeSaveTimer = null;
    // A pending restore owns the position: the replay's own follow to the
    // end would otherwise overwrite the place before it is put back.
    if (placeRestore) return;
    const p = readPlace();
    if (!p) return;
    uiSessionWrite(PLACE_NAME, ctx.watchedSessionId, p.end ? undefined : p);
  }
  $('transcript').addEventListener(
    'scroll',
    () => {
      if (placeSaveTimer !== null) clearTimeout(placeSaveTimer);
      placeSaveTimer = setTimeout(savePlace, PLACE_QUIET_MS);
    },
    { passive: true },
  );
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      ctx.lastPageHiddenAt = Date.now();
      savePlace();
    }
  });
  window.addEventListener('pagehide', savePlace);

  function armPlaceRestore(sessionId) {
    cancelPlaceRestore();
    const saved = uiSessionRead(
      PLACE_NAME,
      sessionId,
      (v) =>
        isPlainObject(v) &&
        Number.isInteger(v.ev) &&
        Number.isInteger(v.nth) &&
        v.nth >= 0 &&
        typeof v.top === 'number' &&
        Number.isFinite(v.top),
    );
    if (!saved) return;
    placeRestore = {
      sessionId,
      ev: saved.ev,
      nth: saved.nth,
      top: saved.top,
      until: Date.now() + PLACE_RESTORE_MS,
    };
  }
  function cancelPlaceRestore() {
    placeRestore = null;
    if (placeTimer !== null) clearTimeout(placeTimer);
    placeTimer = null;
  }
  // Called after every rendered frame. Each frame pushes the attempt back,
  // so it runs once the replay has gone quiet (or at once on the replay's
  // own end marker).
  function notePlaceFrame(replayDone) {
    if (!placeRestore) return;
    if (placeTimer !== null) clearTimeout(placeTimer);
    placeTimer = setTimeout(applyPlaceRestore, replayDone ? 0 : PLACE_QUIET_MS);
  }
  function applyPlaceRestore() {
    placeTimer = null;
    const r = placeRestore;
    if (!r) return;
    if (r.sessionId !== ctx.watchedSessionId || Date.now() > r.until) {
      cancelPlaceRestore();
      return;
    }
    // The view attaches after its bundles load, which can trail the replay.
    if (!ctx.transcriptView) {
      placeTimer = setTimeout(applyPlaceRestore, 100);
      return;
    }
    const item = rowsOfFrame(r.ev)[r.nth];
    if (!item) {
      // The replay has carried the saved frame's id and still drew no such
      // row (a rewind cut it, or the history was trimmed): the place is
      // gone, so the reader stays at the end. Otherwise the frame is still
      // to come and the next one re-arms the attempt.
      if (ctx.lastSeenEventId !== null && ctx.lastSeenEventId >= r.ev) {
        cancelPlaceRestore();
      }
      return;
    }
    cancelPlaceRestore();
    if (typeof ctx.transcriptView.restorePlace === 'function') {
      ctx.transcriptView.restorePlace(item, r.top);
    }
  }
  // The reader moving the transcript themselves wins over a restore that
  // has not landed yet.
  for (const type of ['wheel', 'touchstart', 'keydown']) {
    $('transcript').addEventListener(type, cancelPlaceRestore, {
      passive: true,
    });
  }
  return {
    addSystem,
    addUser,
    armPlaceRestore,
    askChoice,
    attachTranscriptView,
    cancelPlaceRestore,
    clearCrashBanner,
    clearTranscript,
    copyText,
    describeFailure,
    dropAllCards,
    endTurn,
    failureDetailLine,
    failureError,
    failureOf,
    jumpToTurn,
    markPrevTurnEnd,
    markStoredTurnEnds,
    networkFailureLine,
    notePlaceFrame,
    noteSelfSend,
    peerErrorLabel,
    pinnedCard,
    rcDetail,
    renderFrame,
    renderLineage,
    renderLoadEarlier,
    renderPlanStrip,
    retireCard,
    savePlace,
    scrollTranscript,
    setProcessing,
    showProcessing,
    stopQuietWatch,
    syncPinnedCards,
    syncPromptPlaceholder,
    unmarkSelfSend,
  };
  });
})();
