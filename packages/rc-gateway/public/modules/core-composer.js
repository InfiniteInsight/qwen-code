/* Drafts, idle ghost, command picker, outbox queue, pending attachments, and prompt send. */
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

  register('core-composer', function (ctx) {
    const {
      $,
      addSystem,
      addUser,
      autoGrowPrompt,
      bridge,
      clearCrashBanner,
      describeFailure,
      endTurn,
      endedOnPurpose,
      formatBytes,
      hideContinueNudge,
      loadCommandSources,
      networkFailureLine,
      noteSelfSend,
      persistWatch,
      rcCall,
      rcDetail,
      renderStatusLine,
      resumeConversation,
      setStatus,
      showProcessing,
      token,
      tokenCanResume,
      transcriptModel,
      turnRunning,
      uiSessionRead,
      uiSessionWrite,
      unmarkSelfSend,
    } = ctx;

    // The composer's draft, per conversation. Saved on every keystroke and
    // after every write the page makes itself; an empty composer removes it.
    const DRAFTS_NAME = 'drafts';
    function loadDraft(sessionId) {
      return (
        uiSessionRead(DRAFTS_NAME, sessionId, (v) => typeof v === 'string') ||
        ''
      );
    }
    function saveDraft() {
      autoGrowPrompt(); // #184: every write the page makes passes here
      if (!ctx.watchedSessionId) return;
      const text = $('prompt').value;
      uiSessionWrite(
        DRAFTS_NAME,
        ctx.watchedSessionId,
        text.trim() ? text : undefined,
      );
    }
    $('prompt').addEventListener('input', saveDraft);

    // Idle suggestions (add-idle-suggestions), #120. One suggestion, painted
    // inside the field as ghost text rather than as a chip below it: the sheet
    // says one at a time and forbids the pill stack outright. So a frame
    // carrying three suggestions (the daemon's default cap) draws the first
    // and drops the rest. That is a real loss of reach, recorded rather than
    // quietly accepted.
    // The ghost cannot be a node inside the field, because a native textarea
    // takes no children, so it is a layer behind a transparent field. A tap
    // therefore lands on the TEXTAREA, not on the ghost, and the ghost itself
    // is pointer-events:none. Accepting is the field's decision, hit-tested
    // against the ghost's own rect: a tap further right, in the empty part of
    // the box, is someone starting to type and is not an accept. Accepting
    // FILLS the prompt and never sends it (never auto-send: a terse later
    // "yes" must never bind to a suggestion the user did not choose).
    // textContent only (server strings, never innerHTML).
    let idleGhostTimer = null;
    function clearIdleGhost() {
      const g = $('idle-ghost');
      if (g) {
        g.textContent = '';
        delete g.dataset.suggestion;
        g.hidden = true;
      }
      if (idleGhostTimer) {
        clearTimeout(idleGhostTimer);
        idleGhostTimer = null;
      }
    }
    // Visible only while the box is empty, which is also why any typed
    // character removes it without this being a second source of truth.
    function syncIdleGhost() {
      const g = $('idle-ghost');
      if (!g) return;
      g.hidden = !g.dataset.suggestion || $('prompt').value !== '';
    }
    function acceptIdleGhost() {
      const g = $('idle-ghost');
      if (!g || g.hidden || !g.dataset.suggestion) return false;
      const ta = $('prompt');
      ta.value = g.dataset.suggestion;
      saveDraft(); // #182: a programmatic write fires no input event
      clearIdleGhost();
      ta.focus();
      return true;
    }
    function renderIdleGhost(frame) {
      const g = $('idle-ghost');
      if (!g) return;
      // Send targets watchedSessionId, so only paint for that session.
      if (!frame || frame.sessionId !== ctx.watchedSessionId) return;
      const list = Array.isArray(frame.suggestions) ? frame.suggestions : [];
      clearIdleGhost();
      const first = list.find((s) => typeof s === 'string' && s);
      if (!first) return;
      g.dataset.suggestion = first;
      // #184: the suggestion in a span of its own, so a long one ellipsizes
      // and the accept mark stays on screen beside it.
      g.textContent = '';
      const gt = document.createElement('span');
      gt.className = 'gt';
      gt.textContent = first;
      const use = document.createElement('span');
      use.className = 'use';
      use.textContent = ' \u21a9 use';
      g.append(gt, use);
      syncIdleGhost();
      // Auto-expire so a stale suggestion does not linger after you move on.
      idleGhostTimer = setTimeout(clearIdleGhost, 60000);
    }
    // The prompt's own listeners carry both accept paths, because the box is
    // the only thing under the pointer or the keyboard here. Separate
    // addEventListener calls so they do not disturb the Enter-to-send path.
    $('prompt').addEventListener('input', syncIdleGhost);
    $('prompt').addEventListener('click', (e) => {
      const g = $('idle-ghost');
      if (!g || g.hidden) return;
      const r = g.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right) return;
      if (e.clientY < r.top || e.clientY > r.bottom) return;
      acceptIdleGhost();
    });
    // #240. The slash command picker. A leading `/` in the composer opens the
    // commands that exist and typing after it narrows the list, because on a
    // phone the only other route to a slash command is to recall its whole
    // name and spell it on a touchscreen keyboard. And a misspelling is not an
    // error on this page: the send path posts the text verbatim, so `/stauts`
    // asks the model about status instead of failing. That silence is the
    // reason this exists.
    //
    // It opens ONLY while the caret sits inside that first token, so a message
    // that happens to begin with a path (`/etc/hosts says`) keeps its field to
    // itself. Rows come from loadCommandSources(), the same two reads the
    // Commands panel makes, so the two cannot disagree about what is offered.
    //
    // Completing INSERTS the command and leaves the box open for arguments,
    // which is what the terminal does. Not sending is the deliberate half: a
    // command that takes an argument cannot be guessed at, so a completion that
    // fired immediately would be wrong for every one of those to pay for the
    // ones that take none. The insert leaves text in the box, so the #70 drain
    // sees a draft and waits, which is that drain's existing rule rather than a
    // new exception made for the picker.
    const cmdPick = {
      open: false,
      sel: 0,
      shown: [],
      token: '',
      dismissed: null, // the text Escape shut, so that keyup cannot undo it; null
      // means nothing is shut. It is null and not '' because a bare slash
      // filters on the empty string, and '' would read as that slash dismissed.
      sources: null, // the last loadCommandSources() answer,
      forSession: '', // read for this conversation,
      at: 0, // at this moment.
    };

    function cmdPickClose() {
      cmdPick.open = false;
      cmdPick.shown = [];
      cmdPick.token = '';
      cmdPick.sel = 0;
      const box = $('cmd-pick');
      box.hidden = true;
      box.textContent = '';
      $('prompt').setAttribute('aria-expanded', 'false');
      $('prompt').removeAttribute('aria-activedescendant');
    }

    /**
     * The `/token` the caret sits inside, lowercased for matching, or null
     * when this is not text the picker may act on: no leading slash, or the
     * caret has passed the token, a space or a newline ending it.
     */
    function cmdPickToken() {
      const el = $('prompt');
      const caret =
        typeof el.selectionStart === 'number'
          ? el.selectionStart
          : el.value.length;
      const before = el.value.slice(0, caret);
      if (before.charAt(0) !== '/') return null;
      if (/\s/.test(before)) return null;
      return before.slice(1).toLowerCase();
    }

    /**
     * The two sources, read once per watched conversation and kept: a keystroke
     * must not cost two requests. A stale list is worse than a slow one, so the
     * answer is keyed by session and dropped after a minute, which is also how
     * long a session restart that changed the command list has to wait out.
     *
     * One flight is shared, not one per caller: every keystroke reaches this
     * twice (the input handler and the keyup one), so without the handoff the
     * first character would buy two copies of both reads before either landed.
     */
    function cmdPickSources() {
      const key = ctx.watchedSessionId || '';
      if (
        cmdPick.sources &&
        cmdPick.forSession === key &&
        Date.now() - cmdPick.at < 60000
      ) {
        return Promise.resolve(cmdPick.sources);
      }
      if (cmdPick.flight && cmdPick.flightFor === key) return cmdPick.flight;
      const gen = ctx.switchGen;
      const flight = (async () => {
        const got = await loadCommandSources(ctx.watchedSessionId);
        // A reply about a conversation nobody watches any more must not fill
        // the picker for the one that arrived (the page's own switchGen rule).
        if (gen !== ctx.switchGen) return null;
        cmdPick.sources = got;
        cmdPick.forSession = key;
        cmdPick.at = Date.now();
        return got;
      })();
      cmdPick.flight = flight;
      cmdPick.flightFor = key;
      void flight.finally(() => {
        if (cmdPick.flight === flight) {
          cmdPick.flight = null;
          cmdPick.flightFor = '';
        }
      });
      return flight;
    }

    /**
     * Prefix matches first, then the substring ones. Prefix is the useful
     * default because that is how a command name is recalled; the substring
     * fallback is kept for the half-remembered middle, for the same reason the
     * terminal does both. Session rows win a tie, because they act on the
     * conversation on screen.
     */
    function cmdPickFilter(rows, needle) {
      const pre = [];
      const sub = [];
      for (const r of rows) {
        const name = String(r.name || '').toLowerCase();
        if (!needle || name.startsWith(needle)) pre.push(r);
        else if (name.includes(needle)) sub.push(r);
      }
      const rank = (a, b) =>
        String(a.name).localeCompare(String(b.name)) ||
        (a.kind === b.kind ? 0 : a.kind === 'session' ? -1 : 1);
      return pre.sort(rank).concat(sub.sort(rank));
    }

    function cmdPickRender(needle) {
      const box = $('cmd-pick');
      box.textContent = '';
      const shown = cmdPickFilter(
        cmdPick.sources ? cmdPick.sources.rows : [],
        needle,
      );
      cmdPick.shown = shown;
      cmdPick.token = needle;
      // A source that failed is named above the rows, because the rows it would
      // have added are missing and a short list must never read as a complete
      // one. The Commands panel prints the same notes from the same array.
      const notes = cmdPick.sources ? cmdPick.sources.notes : [];
      if (notes.length) {
        const n = document.createElement('div');
        n.className = 'cmd-note';
        n.textContent = notes.join('; ');
        box.appendChild(n);
      }
      if (shown.length === 0) {
        const n = document.createElement('div');
        n.className = 'cmd-note';
        n.textContent = 'no command matches /' + needle;
        box.appendChild(n);
      }
      shown.forEach((r, i) => {
        const row = document.createElement('div');
        row.className = 'cmdopt';
        row.id = 'cmd-opt-' + i;
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', i === cmdPick.sel ? 'true' : 'false');
        const name = document.createElement('span');
        name.className = 'cmd-name';
        name.textContent = '/' + r.name;
        const desc = document.createElement('span');
        desc.className = 'cmd-desc';
        desc.textContent = r.description;
        const tag = document.createElement('span');
        tag.className = 'cmd-tag';
        // Which of the two sources the row came from, which is the one fact
        // the reader cannot get any other way. The panel adds the file row's
        // scope because there it gates the Invoke button; here completing
        // inserts text, so the gate is not the reader's concern.
        tag.textContent = r.kind === 'session' ? 'session' : 'file';
        row.appendChild(name);
        row.appendChild(desc);
        row.appendChild(tag);
        // pointerdown rather than click, and its default stopped: a plain div
        // takes focus on mousedown, which blurs the field and closes the list
        // a beat before the tap would have landed.
        row.addEventListener('pointerdown', (e) => {
          e.preventDefault();
          cmdPickComplete(i);
        });
        box.appendChild(row);
      });
    }

    /** Moves the highlight, and keeps the row it is on inside the bounded box
     * the way a keyboard user needs it: the panel scrolls, the page does not. */
    function cmdPickPaint() {
      for (let i = 0; i < cmdPick.shown.length; i++) {
        const row = $('cmd-opt-' + i);
        if (row)
          row.setAttribute(
            'aria-selected',
            i === cmdPick.sel ? 'true' : 'false',
          );
      }
      const cur = $('cmd-opt-' + cmdPick.sel);
      if (cur) {
        if (cur.scrollIntoView) cur.scrollIntoView({ block: 'nearest' });
        $('prompt').setAttribute('aria-activedescendant', cur.id);
      } else {
        $('prompt').removeAttribute('aria-activedescendant');
      }
    }

    /** Re-decides the whole thing from what the box holds now. */
    async function cmdPickSync() {
      // Named for what it is: a local called `token` would shadow the page's
      // token() pairing accessor, which this has to call to know whether there
      // is anything to read a command list with.
      const needle = cmdPickToken();
      if (needle === null || !token()) {
        cmdPick.dismissed = null;
        return cmdPickClose();
      }
      // Escape shut this exact text, and the keyup for that same keypress is
      // what usually lands here. Typing past it, or back to nothing, lifts it.
      if (needle === cmdPick.dismissed) return cmdPickClose();
      cmdPick.dismissed = null;
      const src = await cmdPickSources();
      if (!src) return;
      // The box can have moved while the two reads were in flight, so this
      // re-reads it: a fast typist can pass the space, and the list must not
      // reopen over text that stopped asking for it.
      const now = cmdPickToken();
      if (now === null || now === cmdPick.dismissed) return cmdPickClose();
      if (now !== cmdPick.token) cmdPick.sel = 0;
      cmdPickRender(now);
      cmdPick.open = true;
      $('cmd-pick').hidden = false;
      $('prompt').setAttribute('aria-expanded', 'true');
      cmdPickPaint();
    }

    function cmdPickMove(delta) {
      const n = cmdPick.shown.length;
      if (n === 0) return;
      cmdPick.sel = (cmdPick.sel + delta + n) % n;
      cmdPickPaint();
    }

    /**
     * Insert, do not send. Only the leading token is replaced, so an argument
     * already typed past the caret survives the completion, and the caret lands
     * after one space so the next keystroke is the first argument character.
     */
    function cmdPickComplete(i) {
      const r = cmdPick.shown[i];
      if (!r) return;
      const el = $('prompt');
      const value = el.value;
      // The whole leading token is what gets replaced, wherever inside it the
      // caret happens to sit. The token runs to the first whitespace, and
      // everything from there on is an argument that has to survive: cutting
      // at the caret instead would leave the tail of the old name in place, so
      // completing /rev|iew --path x onto /review read
      // "/review iew --path x".
      const tokenEnd = (/^\S*/.exec(value) || [''])[0].length;
      const insert = '/' + r.name;
      const rest = value.slice(tokenEnd);
      // Exactly one space between the name and what follows, so completing a
      // second time does not stack spaces. Only spaces and tabs are folded
      // here; a newline the reader typed on purpose is left alone.
      el.value = insert + ' ' + rest.replace(/^[ \t]+/, '');
      const at = insert.length + 1;
      el.setSelectionRange(at, at);
      // #182: a programmatic write fires no input event, so the draft is saved
      // here or a phone that evicts the tab loses the completion.
      saveDraft();
      cmdPickClose();
      el.focus({ preventScroll: true });
    }

    /**
     * True when the picker took the key. Every other key still goes to the box,
     * which is what makes typing while the list is open remain typing. Tab only
     * reaches this with the list up, so the idle ghost keeps that key the rest
     * of the time. Enter is taken rather than sent: while browsing, that key
     * means this row, and the field is a textarea where the key would otherwise
     * drop a newline into the middle of the command name.
     */
    function cmdPickKey(e) {
      if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return false;
      if (e.key === 'Escape') {
        e.preventDefault();
        // Remember what was dismissed. The keyup for this same key reaches the
        // sync handler a beat later, and the text under the caret has not
        // changed, so without this the list it just shut would open again
        // before the reader's thumb left the key.
        cmdPick.dismissed = cmdPickToken();
        cmdPickClose();
        return true;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        cmdPickMove(1);
        return true;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        cmdPickMove(-1);
        return true;
      }
      if (e.key === 'Tab' || e.key === 'Enter') {
        e.preventDefault();
        if (cmdPick.shown.length > 0 && cmdPick.sel >= 0)
          cmdPickComplete(cmdPick.sel);
        else cmdPickClose();
        return true;
      }
      return false;
    }

    // input for the text, click and keyup for the caret moving without one
    // (an arrow key, or a thumb putting the cursor back inside the token).
    $('prompt').addEventListener('input', cmdPickSync);
    $('prompt').addEventListener('keyup', cmdPickSync);
    $('prompt').addEventListener('click', cmdPickSync);
    $('prompt').addEventListener('blur', cmdPickClose);
    $('prompt').addEventListener('keydown', (e) => {
      if (cmdPick.open && cmdPickKey(e)) return;
      if (e.key !== 'Tab') return;
      const g = $('idle-ghost');
      if (!g || g.hidden) return;
      e.preventDefault();
      acceptIdleGhost();
    });

    // Per-session idle-suggestion toggle (`/suggest on|off|status`). Reads the
    // EFFECTIVE state from GET so it never shows a lie (the POST narrows-only:
    // a `true` intent under a global-off reports back as disabled).
    const IDLE_NAME = 'idle-suggest'; // #182: last state set here, per session
    function renderIdleToggle(s) {
      const cb = $('idle-suggest-toggle');
      const st = $('idle-suggest-status');
      if (!cb || !st) return;
      cb.checked = !!(s && s.enabled);
      if (!s || !s.available) {
        cb.disabled = true;
        // #187: a line of its own under the switch now, so no lead-in.
        st.textContent = 'unavailable (no model configured on the workstation)';
        return;
      }
      if (!s.globalEnabled) {
        // The toggle can't widen past a global-off → disable + show the
        // operator how to enable it (the privacy-preserving opt-in).
        cb.disabled = true;
        st.textContent =
          'off globally; set enabled:true in ~/.qwen/rc/idle.yaml' +
          ' (or QWEN_RC_IDLE_SUGGESTIONS=1)';
        return;
      }
      cb.disabled = false;
      const rem =
        typeof s.remainingThisHour === 'number' ? s.remainingThisHour : '?';
      const cap =
        typeof s.maxSuggestionsPerHour === 'number'
          ? s.maxSuggestionsPerHour
          : '?';
      st.textContent = rem + '/' + cap + ' left this hour';
      // #182: the box shows the gateway's effective state, never the saved
      // one, by the same rule as the approval mode (see renderFooter). The
      // per-session switch lives in the gateway's memory, so a gateway
      // restart forgets it; when the state reported differs from the one
      // last set here, the line says so and the reader can tick it back.
      const setHere = uiSessionRead(
        IDLE_NAME,
        ctx.watchedSessionId,
        (v) => typeof v === 'boolean',
      );
      if (setHere !== undefined && setHere !== !!s.enabled) {
        st.textContent += ' · last set here: ' + (setHere ? 'on' : 'off');
      }
    }
    async function refreshIdleToggle() {
      const cb = $('idle-suggest-toggle');
      const st = $('idle-suggest-status');
      if (!cb || !st) return;
      cb.disabled = true;
      if (!ctx.watchedSessionId || !token()) {
        st.textContent = '';
        return;
      }
      // #172: the switch is the conversation on screen's, so A's state
      // landing after a switch would tick or untick it for B.
      const gen = ctx.switchGen;
      try {
        const res = await fetch(
          '/session/' +
            encodeURIComponent(ctx.watchedSessionId) +
            '/idle-suggest-toggle',
          { headers: { Authorization: 'Bearer ' + token() } },
        );
        if (gen !== ctx.switchGen) return;
        if (!res.ok) {
          st.textContent = '';
          return;
        }
        const s = await res.json();
        if (gen !== ctx.switchGen) return;
        renderIdleToggle(s);
      } catch {
        if (gen !== ctx.switchGen) return;
        st.textContent = '';
      }
    }
    $('idle-suggest-toggle').onchange = async () => {
      if (!ctx.watchedSessionId || !token()) return;
      const askedFor = ctx.watchedSessionId;
      const gen = ctx.switchGen; // #172: as refreshIdleToggle, above
      const cb = $('idle-suggest-toggle');
      const desired = cb.checked;
      cb.disabled = true;
      try {
        const res = await fetch(
          '/session/' +
            encodeURIComponent(ctx.watchedSessionId) +
            '/idle-suggest-toggle',
          {
            method: 'POST',
            headers: {
              Authorization: 'Bearer ' + token(),
              'content-type': 'application/json',
            },
            body: JSON.stringify({ enabled: desired }),
          },
        );
        if (res.ok) {
          const s = await res.json();
          // #182: the state the gateway reports back, which under a global
          // off is not the one asked for (the POST only narrows). #172:
          // kept after a switch, filed under the id it was set for.
          if (s && typeof s.enabled === 'boolean') {
            uiSessionWrite(IDLE_NAME, askedFor, s.enabled);
          }
          if (gen !== ctx.switchGen) return;
          renderIdleToggle(s); // reflect EFFECTIVE state
        } else {
          const failBody = await res.json().catch(() => null);
          if (gen !== ctx.switchGen) return;
          setStatus(describeFailure(res, failBody, 'the idle toggle'));
          await refreshIdleToggle();
        }
      } catch {
        if (gen !== ctx.switchGen) return;
        await refreshIdleToggle();
      }
    }; // { text, note }
    function clearUnsent() {
      ctx.unsent = null;
      $('unsent').hidden = true;
      $('unsent-note').textContent = '';
      $('unsent-text').textContent = '';
    }
    function offerUnsent(text, note) {
      if ($('prompt').value.trim()) {
        addSystem('not sent (' + note + '): ' + text, true);
        return;
      }
      ctx.unsent = { text, note };
      $('unsent-note').textContent = 'not sent: ' + note;
      $('unsent-text').textContent = text;
      $('unsent').hidden = false;
      // #182: the card lives in memory, so a reload before the reader acts on
      // it would lose the text. It is saved as this conversation's draft
      // instead, which a reload puts back in the composer. The composer is
      // empty on this path (checked above), so nothing typed is overwritten.
      if (ctx.watchedSessionId)
        uiSessionWrite(DRAFTS_NAME, ctx.watchedSessionId, text);
    }
    $('unsent-restore').onclick = () => {
      if (!ctx.unsent) return clearUnsent();
      if ($('prompt').value.trim()) {
        return setStatus('the composer has a draft: clear it to restore');
      }
      $('prompt').value = ctx.unsent.text;
      saveDraft(); // #182: back in the composer, so a draft again
      clearUnsent();
      $('prompt').focus();
    };
    $('unsent-dismiss').onclick = clearUnsent;

    // ---- #70 outbox ------------------------------------------------------
    // "I should be able to queue messages whenever." Send is held for the
    // whole turn on purpose, so queueing arrives as its own control rather
    // than by making Send mean two things.
    //
    // It lives in localStorage keyed by session, not in a variable. An
    // in-memory queue is gone on a refresh and says nothing when it goes,
    // which is the failure mode this must not ship with: a message you are
    // told is waiting and that then silently is not is worse than never
    // having offered to wait. Keyed by session because a message typed for
    // this conversation must not arrive in some other one.
    //
    // Dispatch goes through the Send button itself rather than a second copy
    // of the send path. A second copy is a second thing to keep honest about
    // retries, echoing, the watchdog and every status branch, and the send
    // path is the most-reported-confusing part of this page.
    const OUTBOX_PREFIX = 'qwen-rc:outbox:';

    function outboxKey(id) {
      return OUTBOX_PREFIX + id;
    }

    function loadOutbox(id) {
      if (!id) return [];
      try {
        const raw = localStorage.getItem(outboxKey(id));
        const arr = raw ? JSON.parse(raw) : [];
        return Array.isArray(arr)
          ? arr.filter((t) => typeof t === 'string' && t.trim())
          : [];
      } catch (e) {
        // A corrupt record is reported rather than swallowed: it holds text
        // the reader believes is waiting. #211: and why it could not be read.
        setStatus(
          'a queued message could not be read and was dropped: ' +
            ((e && e.name) || 'Error') +
            (e && e.message ? ' (' + e.message + ')' : ''),
        );
        return [];
      }
    }

    function saveOutbox() {
      if (!ctx.watchedSessionId) return;
      if (ctx.outbox.length === 0) {
        localStorage.removeItem(outboxKey(ctx.watchedSessionId));
        persistWatch();
        return;
      }
      try {
        localStorage.setItem(
          outboxKey(ctx.watchedSessionId),
          JSON.stringify(ctx.outbox),
        );
      } catch (e) {
        // #211: the browser's own reason (a full or blocked store says so).
        setStatus(
          'could not keep the queued message across a reload: ' +
            ((e && e.name) || 'Error') +
            (e && e.message ? ' (' + e.message + ')' : ''),
        );
      }
      persistWatch();
    }

    async function syncNativeDispatchedOutbox(id) {
      const targetId = id || ctx.watchedSessionId;
      if (
        !targetId ||
        !('consumeDispatchedOutbox' in bridge) ||
        typeof bridge.consumeDispatchedOutbox !== 'function'
      ) {
        return;
      }
      try {
        const sent = await bridge.consumeDispatchedOutbox(targetId);
        if (!Array.isArray(sent) || sent.length === 0) return;
        const current =
          targetId === ctx.watchedSessionId
            ? ctx.outbox.slice()
            : loadOutbox(targetId);
        let changed = false;
        for (const item of sent) {
          if (typeof item !== 'string' || !item) continue;
          const idx = current.indexOf(item);
          if (idx >= 0) {
            current.splice(idx, 1);
            changed = true;
          }
        }
        if (!changed) return;
        if (targetId === ctx.watchedSessionId) {
          ctx.outbox = current;
          saveOutbox();
          renderQueued();
        } else if (current.length === 0) {
          localStorage.removeItem(outboxKey(targetId));
        } else {
          localStorage.setItem(outboxKey(targetId), JSON.stringify(current));
        }
      } catch {
        /* best-effort native outbox sync */
      }
    }

    function renderQueued() {
      const box = $('queued');
      if (!box) return;
      if (ctx.outbox.length === 0) {
        box.hidden = true;
        $('queued-note').textContent = '';
        $('queued-text').textContent = '';
        return;
      }
      $('queued-note').textContent =
        ctx.outbox.length === 1
          ? 'queued \u00b7 sends after this turn'
          : 'queued: ' +
            ctx.outbox.length +
            ' \u00b7 send in order as turns end';
      // Shown, not summarised. A reader who cannot see what is waiting cannot
      // tell a queued message from a wrong one.
      $('queued-text').textContent = ctx.outbox.join('\n');
      box.hidden = false;
    }

    // The control only means something while a turn holds Send, which is
    // exactly when a send is in flight (abandonPendingSend, set at the top of
    // the send handler and cleared in its finally) or, since #184, while a
    // turn started elsewhere runs (turnOpen). Its place is decided with
    // Send's and Stop's (renderRunControls), so this redraws that.
    function renderQueueControl() {
      renderStatusLine();
      renderQueued();
    }

    $('queue').onclick = () => {
      const text = $('prompt').value.trim();
      if (!text) return setStatus('nothing to queue');
      if (!ctx.watchedSessionId) return setStatus('watch a session first');
      ctx.outbox = ctx.outbox.concat([text]);
      // Cleared here, so the composer is free for the next thought. The text
      // is not lost: it is on the queued strip and in storage.
      $('prompt').value = '';
      saveDraft(); // #182: the queue holds it now, not the draft
      saveOutbox();
      renderQueued();
      setStatus('queued, sends when this turn ends');
    };

    // #184: send now. The turn that is running takes the queued text as a
    // mid-turn message (the route Operations > Mid-turn messages writes),
    // which is what "now" can mean while Send is held for the turn. With no
    // turn running there is nothing to hand it to, so it goes the ordinary
    // way, through the drain. Each message leaves the queue only when the
    // daemon says it holds it; a refusal leaves it queued and says why.
    $('queued-now').onclick = async () => {
      if (!ctx.watchedSessionId || ctx.outbox.length === 0) return;
      if (!turnRunning()) {
        const draft = $('prompt').value;
        if (draft.trim()) $('prompt').value = '';
        drainOutbox(0);
        if (draft.trim()) {
          $('prompt').value = draft;
          saveDraft();
        }
        return;
      }
      const id = ctx.watchedSessionId;
      const btn = $('queued-now');
      btn.disabled = true;
      try {
        while (ctx.outbox.length && ctx.watchedSessionId === id) {
          const r = await rcCall(
            '/session/' + encodeURIComponent(id) + '/mid-turn-message',
            {
              method: 'POST',
              body: JSON.stringify({ message: ctx.outbox[0] }),
            },
          );
          if (!r.ok) {
            setStatus(
              'send now failed: ' +
                rcDetail(r) +
                '; it still sends after this turn',
            );
            return;
          }
          if (r.body.accepted === false) {
            setStatus(
              'the turn already ended' +
                (r.body.reason ? ' (' + r.body.reason + ')' : '') +
                '; it sends as the next prompt',
            );
            return drainOutbox(0);
          }
          ctx.outbox = ctx.outbox.slice(1);
          saveOutbox();
          renderQueued();
          setStatus('handed to the running turn');
        }
      } finally {
        btn.disabled = false;
      }
    };

    $('queued-discard').onclick = () => {
      const gone = ctx.outbox.length;
      ctx.outbox = [];
      saveOutbox();
      renderQueued();
      setStatus(
        gone === 1 ? 'queued message discarded' : 'queued messages discarded',
      );
    };

    // Drain is bounded rather than instant. turn_complete abandons the in
    // flight send, but the handler's finally, which is what frees Send, runs
    // when that abandoned request settles, a beat later. Pressing a disabled
    // Send would do nothing and the message would sit queued with no reason
    // given, so this waits for the button and says so if it never comes.
    // #294: set by drainOutbox just before it presses Send, read and reset
    // by the send handler as it starts. A queued message going out on its
    // own is not a person asking for an unloaded conversation back, so its
    // fallback resume is not explicit (a turn_error on End drains it).
    let sendFromOutbox = false;
    function drainOutbox(attempt) {
      if (ctx.drainOutboxTimer) {
        clearTimeout(ctx.drainOutboxTimer);
        ctx.drainOutboxTimer = null;
      }
      if (ctx.outbox.length === 0) return;
      // The send path clears the composer at dispatch. Dispatching over text
      // the reader is typing would take that text with no way to get it back,
      // so the queue waits and the reason is on screen.
      if ($('prompt').value.trim()) {
        setStatus('a queued message is waiting: clear the composer to send it');
        return;
      }
      if ($('send').disabled) {
        if (attempt >= 60) {
          setStatus('a queued message is waiting: send is still held');
          return;
        }
        const drainGen = ctx.switchGen;
        ctx.drainOutboxTimer = setTimeout(() => {
          ctx.drainOutboxTimer = null;
          if (drainGen !== ctx.switchGen) return;
          drainOutbox(attempt + 1);
        }, 50);
        return;
      }
      if (!ctx.watchedSessionId) return;
      // #294: kept queued; the conversation was ended on purpose.
      if (endedOnPurpose.has(ctx.watchedSessionId)) return;
      if (pendingFor(ctx.watchedSessionId).some((entry) => !entry.reference)) {
        setStatus('a queued message is waiting: a file is still uploading');
        return;
      }
      const text = ctx.outbox[0];
      // Shifted before the press, so a send that is refused still does not
      // leave the item queued behind an offer to put it back. A double send
      // across two windows is settled by the gateway, which refuses the
      // second with 409/503 and hands the text back through the unsent card.
      ctx.outbox = ctx.outbox.slice(1);
      saveOutbox();
      renderQueued();
      $('prompt').value = text;
      saveDraft();
      sendFromOutbox = true;
      $('send').click();
    }

    // #70. POST /session/:id/prompt is long-lived by design (it awaits the
    // whole turn and returns its stopReason) and this request carried no
    // timeout, so a connection that neither resolved nor rejected left the
    // send button disabled until a page refresh. The request is bounded two
    // ways: the watchdog abandons a request that cannot settle, and
    // turn_complete abandons one whose turn is provably over. Both go through
    // one channel so the await always settles and the finally below is the
    // only place that returns the button.
    const SEND_HOLD_LIMIT_MS = 3 * 60 * 1000;

    // #109: the files picked for the next prompt. They are uploaded when they
    // are chosen, not when Send is pressed, because the daemon's answer IS
    // the thing the prompt has to carry: the route returns
    // `{ attachment: reference }` (routes/sessionAttachments.ts:230) and the
    // store chooses `type` itself from the name it actually stored
    // (packages/acp-bridge/src/sessionAttachments.ts:586-594). So each entry
    // keeps that answer verbatim. Rebuilding the block here would put a
    // second copy of the store's rule between the phone and the daemon, and
    // the daemon's own validator reads `attachmentId`, `size` and `mimeType`
    // off exactly what was returned
    // (packages/cli/src/serve/routes/session.ts:357-408).
    //
    // #201: kept per conversation, keyed by the session id the file was
    // uploaded to (the daemon's attachment ids are per session, so a
    // reference is only good in the session that issued it). The strip shows
    // the watched conversation's entry and nothing else, a send takes only
    // that entry, and an upload that finishes after the reader left lands in
    // the entry of the conversation it was posted to.
    const pendingAttachmentsBySession = new Map();
    const pendingFor = (sessionId) =>
      (sessionId && pendingAttachmentsBySession.get(sessionId)) || [];
    // #334: inline draft image preview state & ObjectURL lifecycle helpers.
    let activePendingPreviewEntry = null;
    let activePendingPreviewSessionId = null;

    function createPendingPreviewUrl(file) {
      if (!file || !/^image\//i.test(file.type || '')) return null;
      if (
        typeof URL === 'undefined' ||
        typeof URL.createObjectURL !== 'function'
      ) {
        return null;
      }
      try {
        return URL.createObjectURL(file);
      } catch {
        return null;
      }
    }

    function closePendingImagePreview(restoreFocus) {
      activePendingPreviewEntry = null;
      activePendingPreviewSessionId = null;
      const box = $('pending-img-preview');
      const img = $('pending-img-preview-img');
      const cap = $('pending-img-preview-caption');
      if (box) box.hidden = true;
      if (img) {
        img.removeAttribute('src');
        img.alt = '';
      }
      if (cap) cap.textContent = '';
      const list = $('pending-list');
      if (list) {
        for (const btn of list.querySelectorAll('.pending-thumb-btn')) {
          btn.setAttribute('aria-expanded', 'false');
        }
      }
      if (restoreFocus) {
        const ta = $('prompt');
        if (ta && typeof ta.focus === 'function') ta.focus();
      }
    }

    function togglePendingImagePreview(entry, sessionId) {
      if (!entry || !entry.previewUrl) return;
      if (activePendingPreviewEntry === entry) {
        closePendingImagePreview(false);
        return;
      }
      activePendingPreviewEntry = entry;
      activePendingPreviewSessionId = sessionId;
      const box = $('pending-img-preview');
      const img = $('pending-img-preview-img');
      const cap = $('pending-img-preview-caption');
      if (img) {
        img.src = entry.previewUrl;
        img.alt = entry.name || 'Image attachment preview';
      }
      if (cap) cap.textContent = entry.name || 'Image';
      if (box) box.hidden = false;
      const list = $('pending-list');
      if (list) {
        for (const btn of list.querySelectorAll('.pending-thumb-btn')) {
          btn.setAttribute(
            'aria-expanded',
            btn._pendingEntry === entry ? 'true' : 'false',
          );
        }
      }
    }

    function revokePendingPreview(entry) {
      if (!entry) return;
      if (activePendingPreviewEntry === entry) {
        closePendingImagePreview(false);
      }
      if (entry.previewUrl) {
        const url = entry.previewUrl;
        entry.previewUrl = null;
        try {
          if (
            typeof URL !== 'undefined' &&
            typeof URL.revokeObjectURL === 'function'
          ) {
            URL.revokeObjectURL(url);
          }
        } catch {
          /* ignore */
        }
      }
    }

    function clearPendingAttachmentsForSession(sessionId) {
      if (!sessionId) return;
      for (const e of pendingFor(sessionId)) {
        if (e.up) abandonUpload(sessionId, e);
        revokePendingPreview(e);
      }
      pendingAttachmentsBySession.delete(sessionId);
      if (activePendingPreviewSessionId === sessionId) {
        closePendingImagePreview(false);
      }
    }

    function revokeAllPendingPreviews() {
      closePendingImagePreview(false);
      for (const list of pendingAttachmentsBySession.values()) {
        for (const entry of list) revokePendingPreview(entry);
      }
    }

    if ($('pending-img-preview-close')) {
      $('pending-img-preview-close').addEventListener('click', () => {
        closePendingImagePreview(true);
      });
    }
    window.addEventListener('beforeunload', revokeAllPendingPreviews);
    window.addEventListener('pagehide', revokeAllPendingPreviews);

    function renderPendingAttachments() {
      const box = $('pending');
      const list = $('pending-list');
      if (!box || !list) return;
      list.textContent = '';
      const shownFor = ctx.watchedSessionId;
      const shown = pendingFor(shownFor);
      if (
        activePendingPreviewEntry &&
        (activePendingPreviewSessionId !== shownFor ||
          !shown.includes(activePendingPreviewEntry) ||
          !activePendingPreviewEntry.previewUrl)
      ) {
        closePendingImagePreview(false);
      }
      for (const entry of shown) {
        const row = document.createElement('span');
        row.className = 'pending-row';
        if (entry.previewUrl) {
          const thumbBtn = document.createElement('button');
          thumbBtn.type = 'button';
          thumbBtn.className = 'pending-thumb-btn';
          thumbBtn._pendingEntry = entry;
          thumbBtn.setAttribute(
            'aria-label',
            'Preview ' + (entry.name || 'image'),
          );
          thumbBtn.setAttribute('aria-controls', 'pending-img-preview');
          thumbBtn.setAttribute(
            'aria-expanded',
            activePendingPreviewEntry === entry ? 'true' : 'false',
          );
          // Prevent stealing focus / dismissing mobile keyboard or breaking IME.
          thumbBtn.addEventListener('mousedown', (e) => {
            e.preventDefault();
          });
          thumbBtn.onclick = () => togglePendingImagePreview(entry, shownFor);
          const thumbImg = document.createElement('img');
          thumbImg.className = 'pending-thumb-img';
          thumbImg.src = entry.previewUrl;
          thumbImg.alt = entry.name || 'Image attachment';
          thumbBtn.appendChild(thumbImg);
          row.appendChild(thumbBtn);
        }
        const label = document.createElement('span');
        label.className = 'pending-label';
        // #130: a file still going up has no reference yet; its row shows how
        // far it is, and says so when it has stopped.
        label.textContent = entry.up
          ? uploadLabel(entry)
          : entry.name +
            ' (' +
            formatBytes(Number(entry.reference.size) || 0) +
            ')';
        const drop = document.createElement('button');
        drop.type = 'button';
        drop.textContent = 'Drop';
        drop.style.marginLeft = '6px';
        // Drops the pending entry only. The file stays in the session's
        // store, because removing it there is DELETE
        // /session/:id/attachments/:attachmentId, a different action on a
        // different thing than "do not send this one".
        drop.onclick = () => {
          const left = pendingFor(shownFor).filter((e) => e !== entry);
          if (left.length) pendingAttachmentsBySession.set(shownFor, left);
          else pendingAttachmentsBySession.delete(shownFor);
          // An upload still going is stopped, and what the gateway staged
          // for it is let go.
          if (entry.up) abandonUpload(shownFor, entry);
          revokePendingPreview(entry);
          renderPendingAttachments();
        };
        row.appendChild(label);
        if (entry.up && entry.up.state === 'stalled') {
          const again = document.createElement('button');
          again.type = 'button';
          again.textContent = 'Resume';
          again.style.marginLeft = '6px';
          again.onclick = () => void driveUpload(entry, shownFor);
          row.appendChild(again);
        }
        row.appendChild(drop);
        list.appendChild(row);
      }
      $('pending-note').textContent = ctx.pendingNote;
      box.hidden = shown.length === 0 && ctx.pendingNote === '';
      // #130: coming back to a conversation whose upload had stopped tries
      // it once more. Once per visit: a stop records the visit it happened
      // in, so a connection that is still down cannot loop.
      for (const entry of shown) {
        if (
          entry.up &&
          entry.up.state === 'stalled' &&
          entry.up.stalledGen !== ctx.switchGen &&
          shownFor === ctx.watchedSessionId
        ) {
          queueMicrotask(() => void driveUpload(entry, shownFor));
        }
      }
    }

    const setPendingNote = (m) => {
      ctx.pendingNote = m;
      renderPendingAttachments();
    };

    // #196: the upload limit the gateway reports on /rc/capabilities. An
    // older gateway says nothing and enforced 8 MiB, so that is the fallback.
    const LEGACY_ATTACHMENT_LIMIT = 8 * 1024 * 1024;
    function attachmentLimit() {
      const n =
        ctx.caps && ctx.caps.remoteControl
          ? ctx.caps.remoteControl.maxAttachmentBytes
          : undefined;
      return typeof n === 'number' && Number.isFinite(n) && n > 0
        ? n
        : LEGACY_ATTACHMENT_LIMIT;
    }

    // The shrink ladder. Longest sides to try, largest first; only the ones
    // below the picture's own size are used (a picture is never enlarged), and
    // its own size is always the first rung so a file that is merely heavy,
    // not large, gets a lower quality before it loses pixels.
    const IMAGE_SIDE_STEPS = [4096, 3072, 2048, 1600, 1280, 1024, 768, 512];
    // JPEG qualities tried at each size.
    const IMAGE_JPEG_QUALITY = [0.9, 0.8, 0.7, 0.55];
    // A PNG that has transparency stays a PNG while it still fits at this
    // longest side or more. Below that it is flattened onto white as a JPEG,
    // because a thumbnail-sized PNG is worse than a photo-sized JPEG.
    const PNG_KEEP_MIN_SIDE = 1024;
    const RESIZABLE_IMAGE = /^image\/(jpeg|png|webp|bmp)$/;

    function canvasBlob(canvas, type, quality) {
      return new Promise((resolve) => {
        try {
          canvas.toBlob((b) => resolve(b), type, quality);
        } catch {
          resolve(null);
        }
      });
    }

    async function decodeImage(file) {
      if (typeof createImageBitmap === 'function') {
        try {
          return await createImageBitmap(file);
        } catch {
          /* fall through to the element decoder */
        }
      }
      const url = URL.createObjectURL(file);
      try {
        const img = new Image();
        img.src = url;
        await img.decode();
        return img;
      } catch {
        return null;
      } finally {
        URL.revokeObjectURL(url);
      }
    }

    // True when any pixel of the picture is not opaque, judged on a small
    // copy: a photograph-sized getImageData would cost more than the encode.
    function hasTransparency(img) {
      const c = document.createElement('canvas');
      const k = Math.min(1, 128 / Math.max(img.width, img.height));
      c.width = Math.max(1, Math.round(img.width * k));
      c.height = Math.max(1, Math.round(img.height * k));
      const g = c.getContext('2d');
      g.drawImage(img, 0, 0, c.width, c.height);
      const px = g.getImageData(0, 0, c.width, c.height).data;
      for (let i = 3; i < px.length; i += 4) if (px[i] < 255) return true;
      return false;
    }

    function renamed(name, ext) {
      const dot = name.lastIndexOf('.');
      return (dot > 0 ? name.slice(0, dot) : name) + ext;
    }

    // Re-encodes a picture until it is at most `limit` bytes, or gives up
    // with null. Returns { file, width, height } for the first that fits.
    async function shrinkImage(file, limit) {
      const img = await decodeImage(file);
      if (!img) return null;
      try {
        const longest = Math.max(img.width, img.height);
        const sides = [longest].concat(
          IMAGE_SIDE_STEPS.filter((side) => side < longest),
        );
        const canvas = document.createElement('canvas');
        const draw = (side, flatten) => {
          const k = side / longest;
          canvas.width = Math.max(1, Math.round(img.width * k));
          canvas.height = Math.max(1, Math.round(img.height * k));
          const g = canvas.getContext('2d');
          if (flatten) {
            g.fillStyle = '#ffffff';
            g.fillRect(0, 0, canvas.width, canvas.height);
          }
          g.imageSmoothingQuality = 'high';
          g.drawImage(img, 0, 0, canvas.width, canvas.height);
        };
        const keepPng = file.type === 'image/png' && hasTransparency(img);
        if (keepPng) {
          for (const side of sides) {
            if (side < PNG_KEEP_MIN_SIDE && side !== longest) break;
            draw(side, false);
            const blob = await canvasBlob(canvas, 'image/png');
            if (blob && blob.size <= limit) {
              return {
                file: new File([blob], file.name, { type: 'image/png' }),
                width: canvas.width,
                height: canvas.height,
              };
            }
          }
        }
        for (const side of sides) {
          draw(side, true);
          for (const q of IMAGE_JPEG_QUALITY) {
            const blob = await canvasBlob(canvas, 'image/jpeg', q);
            if (blob && blob.size <= limit) {
              return {
                file: new File([blob], renamed(file.name, '.jpg'), {
                  type: 'image/jpeg',
                }),
                width: canvas.width,
                height: canvas.height,
              };
            }
          }
        }
        return null;
      } finally {
        if (typeof img.close === 'function') img.close();
      }
    }

    // #130: a file over one chunk goes up in pieces the gateway keeps by
    // index (POST /session/:id/attachment-uploads, then PUT .../chunks/:i,
    // GET the status, POST .../complete). A connection that drops costs the
    // chunks that had not landed, not the file: the upload id lives on the
    // pending entry (`entry.up`), so a stop is picked up again by asking the
    // gateway which chunks it holds. A gateway without the routes says
    // nothing on /rc/capabilities and gets the single POST below.
    const RESUMABLE_MIN_BYTES = 512 * 1024;
    // Waits between the tries of one request: three retries, then it stops.
    const UPLOAD_BACKOFF_MS = [500, 1500, 4000];
    const resumableUploadsOn = () =>
      !!(
        ctx.caps &&
        ctx.caps.remoteControl &&
        ctx.caps.remoteControl.resumableAttachmentUploads === true
      );

    function uploadLabel(entry) {
      const up = entry.up;
      const pct = up.chunkCount
        ? Math.floor((100 * up.landed.size) / up.chunkCount)
        : 0;
      return up.state === 'stalled'
        ? entry.name +
            ' paused at ' +
            pct +
            '% (' +
            formatBytes(up.file.size) +
            ')'
        : entry.name + ' ' + pct + '% (' + formatBytes(up.file.size) + ')';
    }

    const uploadsBase = (target) =>
      '/session/' + encodeURIComponent(target) + '/attachment-uploads';

    // One request of an upload. A dropped connection, a 5xx, a 429 and a
    // 408 are tried again after a wait, up to three times; anything else is
    // the gateway's answer and is returned for the caller to read.
    async function uploadCall(up, method, url, init) {
      for (let attempt = 0; ; attempt++) {
        if (up.dropped) throw new Error('dropped');
        let res = null;
        try {
          res = await fetch(url, {
            ...init,
            method,
            headers: {
              Authorization: 'Bearer ' + token(),
              ...(init && init.headers),
            },
          });
        } catch {
          res = null;
        }
        if (
          res &&
          !(res.status >= 500 || res.status === 429 || res.status === 408)
        ) {
          const body = await res.json().catch(() => null);
          return { status: res.status, body };
        }
        if (attempt >= UPLOAD_BACKOFF_MS.length) {
          const stop = new Error('stalled');
          stop.stalled = true;
          throw stop;
        }
        await new Promise((r) => setTimeout(r, UPLOAD_BACKOFF_MS[attempt]));
      }
    }

    function abandonUpload(target, entry) {
      const up = entry.up;
      up.dropped = true;
      if (up.uploadId) {
        // Best effort: an upload the gateway keeps is let go on its own
        // when it has been idle long enough.
        fetch(uploadsBase(target) + '/' + encodeURIComponent(up.uploadId), {
          method: 'DELETE',
          headers: { Authorization: 'Bearer ' + token() },
        }).catch(() => {});
      }
    }

    const noteUpload = (target, m) => {
      if (target !== ctx.watchedSessionId) return;
      ctx.pendingNote = m;
      renderPendingAttachments();
    };

    // Runs (or runs again) the upload of one pending entry until it is done,
    // has stopped, or was dropped. Safe to call twice: a running one is left.
    async function driveUpload(entry, target) {
      const up = entry.up;
      if (up.running || up.dropped) return;
      up.running = true;
      up.state = 'running';
      if (target === ctx.watchedSessionId) renderPendingAttachments();
      const gone = () => up.dropped || !pendingFor(target).includes(entry);
      try {
        let restarted = false;
        for (let round = 0; round < 4; round++) {
          if (!up.uploadId) {
            const r = await uploadCall(up, 'POST', uploadsBase(target), {
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                name: entry.name,
                mimeType: up.file.type || 'application/octet-stream',
                size: up.file.size,
              }),
            });
            if (gone())
              return abandonDriven(target, entry, r.body && r.body.uploadId);
            if (r.status !== 201 || !r.body || !r.body.uploadId) {
              return refusedUpload(target, entry, r);
            }
            up.uploadId = r.body.uploadId;
            up.chunkSize = r.body.chunkSize;
            up.chunkCount = r.body.chunkCount;
            up.landed = new Set();
          } else {
            // Resuming: ask which chunks the gateway holds rather than
            // trusting what this page counted.
            const r = await uploadCall(
              up,
              'GET',
              uploadsBase(target) + '/' + encodeURIComponent(up.uploadId),
            );
            if (gone()) return abandonDriven(target, entry);
            if (
              r.status === 404 &&
              r.body &&
              r.body.code === 'attachment_upload_not_found' &&
              !restarted
            ) {
              // The gateway no longer has it (restarted, or idle too long):
              // begin again from nothing, once.
              restarted = true;
              up.uploadId = null;
              up.landed = new Set();
              continue;
            }
            if (r.status !== 200 || !r.body)
              return refusedUpload(target, entry, r);
            if (r.body.state === 'completed' && r.body.attachment) {
              return finishedUpload(target, entry, r.body.attachment);
            }
            up.landed = new Set(r.body.landed || []);
          }
          for (let i = 0; i < up.chunkCount; i++) {
            if (up.landed.has(i)) continue;
            const r = await uploadCall(
              up,
              'PUT',
              uploadsBase(target) +
                '/' +
                encodeURIComponent(up.uploadId) +
                '/chunks/' +
                i,
              {
                headers: { 'Content-Type': 'application/octet-stream' },
                body: up.file.slice(
                  i * up.chunkSize,
                  Math.min(up.file.size, (i + 1) * up.chunkSize),
                ),
              },
            );
            if (gone()) return abandonDriven(target, entry);
            if (
              r.status === 404 &&
              r.body &&
              r.body.code === 'attachment_upload_not_found' &&
              !restarted
            ) {
              restarted = true;
              up.uploadId = null;
              break;
            }
            if (r.status !== 200) return refusedUpload(target, entry, r);
            up.landed.add(i);
            if (target === ctx.watchedSessionId) renderPendingAttachments();
          }
          if (!up.uploadId) continue;
          const done = await uploadCall(
            up,
            'POST',
            uploadsBase(target) +
              '/' +
              encodeURIComponent(up.uploadId) +
              '/complete',
          );
          if (gone()) return abandonDriven(target, entry);
          if (done.status === 201 && done.body && done.body.attachment) {
            return finishedUpload(target, entry, done.body.attachment);
          }
          if (
            done.status === 409 &&
            done.body &&
            done.body.code === 'attachment_upload_incomplete'
          ) {
            // Told which chunks are missing: go round and send those.
            up.landed = new Set(
              Array.from({ length: up.chunkCount }, (_, i) => i).filter(
                (i) => !(done.body.missing || []).includes(i),
              ),
            );
            continue;
          }
          if (
            done.status === 404 &&
            done.body &&
            done.body.code === 'attachment_upload_not_found' &&
            !restarted
          ) {
            restarted = true;
            up.uploadId = null;
            continue;
          }
          return refusedUpload(target, entry, done);
        }
        return refusedUpload(target, entry, {
          status: 0,
          body: { code: 'upload_incomplete' },
        });
      } catch (err) {
        if (gone()) return;
        if (err && err.stalled) {
          // Out of retries. The id and the landed set stay on the entry, so
          // a reconnect, Resume, or coming back here picks up from them.
          up.state = 'stalled';
          up.stalledGen = ctx.switchGen;
          noteUpload(target, entry.name + ': connection lost, will resume');
          if (target === ctx.watchedSessionId) renderPendingAttachments();
          return;
        }
        refusedUpload(target, entry, {
          status: 0,
          body: { code: 'upload_failed' },
        });
      } finally {
        up.running = false;
      }
    }

    function dropEntry(target, entry) {
      const left = pendingFor(target).filter((e) => e !== entry);
      if (left.length) pendingAttachmentsBySession.set(target, left);
      else pendingAttachmentsBySession.delete(target);
      revokePendingPreview(entry);
    }

    // The entry was dropped (or its conversation went away) while a request
    // was in flight: let the gateway's copy go, including an upload that was
    // begun in the meantime.
    function abandonDriven(target, entry, lateId) {
      entry.up.dropped = true;
      if (lateId && !entry.up.uploadId) entry.up.uploadId = lateId;
      abandonUpload(target, entry);
    }

    function refusedUpload(target, entry, r) {
      const code = (r.body && r.body.code) || String(r.status);
      abandonUpload(target, entry);
      dropEntry(target, entry);
      noteUpload(target, entry.name + ': refused (' + code + ')');
      if (target === ctx.watchedSessionId) renderPendingAttachments();
    }

    function finishedUpload(target, entry, reference) {
      const reduced = entry.up.reduced;
      entry.reference = reference;
      delete entry.up;
      if (target === ctx.watchedSessionId) {
        ctx.pendingNote = '';
        renderPendingAttachments();
        if (reduced) setStatus(reduced);
      }
    }

    // A connection that comes back picks every stopped upload up again.
    window.addEventListener('online', () => {
      for (const [sid, list] of pendingAttachmentsBySession) {
        for (const entry of list) {
          if (entry.up && entry.up.state === 'stalled')
            void driveUpload(entry, sid);
        }
      }
    });

    async function uploadAttachment(picked) {
      if (!ctx.watchedSessionId) {
        setPendingNote('watch a session first');
        return;
      }
      // #201: the conversation this file is for, fixed before the first
      // await. Shrinking and the upload both outlive a swipe, and
      // watchedSessionId is whatever is on screen when they finish.
      const target = ctx.watchedSessionId;
      const gen = ctx.switchGen;
      // A note about this upload is only true while its conversation is the
      // one on screen; after a switch it would read as B's.
      const setUploadNote = (m) => {
        if (gen === ctx.switchGen) ctx.pendingNote = m;
        if (gen === ctx.switchGen) renderPendingAttachments();
      };
      let file = picked;
      const limit = attachmentLimit();
      let reduced = '';
      if (file.size > limit) {
        if (!RESIZABLE_IMAGE.test(file.type)) {
          // Refused here, with the number, rather than sent to be refused.
          setUploadNote(
            file.name +
              ': ' +
              formatBytes(file.size) +
              ' is over the ' +
              formatBytes(limit) +
              ' limit',
          );
          return;
        }
        setUploadNote('reducing ' + file.name + '…');
        const fit = await shrinkImage(file, limit);
        if (!fit) {
          setUploadNote(
            file.name +
              ': ' +
              formatBytes(file.size) +
              ' is over the ' +
              formatBytes(limit) +
              ' limit and could not be reduced to fit',
          );
          return;
        }
        reduced =
          file.name +
          ' reduced from ' +
          formatBytes(file.size) +
          ' to ' +
          formatBytes(fit.file.size) +
          ' (' +
          fit.width +
          'x' +
          fit.height +
          ') to fit the ' +
          formatBytes(limit) +
          ' limit';
        file = fit.file;
      }
      // #130: over one chunk, and the gateway can resume: in pieces, filed
      // on the pending strip from the first byte so it shows how far it is.
      if (resumableUploadsOn() && file.size > RESUMABLE_MIN_BYTES) {
        const entry = {
          name: file.name,
          mimeType: file.type || '',
          previewUrl: createPendingPreviewUrl(file),
          reference: null,
          up: {
            file,
            reduced,
            uploadId: null,
            chunkSize: 0,
            chunkCount: 0,
            landed: new Set(),
            state: 'running',
            running: false,
            dropped: false,
            stalledGen: -1,
          },
        };
        pendingAttachmentsBySession.set(target, [...pendingFor(target), entry]);
        setUploadNote('');
        renderPendingAttachments();
        await driveUpload(entry, target);
        return;
      }
      setUploadNote('uploading ' + file.name + '…');
      let res;
      try {
        res = await fetch(
          '/session/' +
            encodeURIComponent(target) +
            '/attachments?name=' +
            encodeURIComponent(file.name),
          {
            method: 'POST',
            headers: {
              Authorization: 'Bearer ' + token(),
              'Content-Type': file.type || 'application/octet-stream',
            },
            body: file,
          },
        );
      } catch {
        setUploadNote(file.name + ': upload failed (network)');
        return;
      }
      const body = await res.json().catch(() => null);
      if (!res.ok || !body || !body.attachment) {
        // The reason is the daemon's code, not a bare "failed": 413 is the
        // byte cap, 404 with no envelope is a daemon without these routes,
        // and those need different answers from the reader.
        const code = (body && body.code) || String(res.status);
        setUploadNote(file.name + ': refused (' + code + ')');
        return;
      }
      // Filed under the conversation it was uploaded to, not the one on
      // screen now. Keep previewUrl and mimeType directly on the entry (#334).
      pendingAttachmentsBySession.set(target, [
        ...pendingFor(target),
        {
          name: file.name,
          mimeType: file.type || '',
          previewUrl: createPendingPreviewUrl(file),
          reference: body.attachment,
        },
      ]);
      // The reason this upload started is now spent. Left in place it reads
      // as still-running forever beside a file that is plainly listed. After
      // a switch the note is not this upload's to clear.
      if (gen === ctx.switchGen) ctx.pendingNote = '';
      renderPendingAttachments();
      if (reduced && gen === ctx.switchGen) setStatus(reduced);
    }

    $('attach').onclick = () => {
      if (!ctx.watchedSessionId) return setStatus('watch a session first');
      $('attach-file').click();
    };

    $('attach-file').onchange = async () => {
      const picked = Array.from($('attach-file').files || []);
      // Emptied before uploading so the same file can be picked again after a
      // Drop, and so a refused upload does not stay selected and re-fire.
      $('attach-file').value = '';
      for (const file of picked) await uploadAttachment(file);
    };

    // #334: clipboard image paste into #prompt. Plain text paste is left
    // untouched; image files are prevented from pasting raw and uploaded.
    $('prompt').addEventListener('paste', (e) => {
      const cd = e && e.clipboardData;
      if (!cd) return;
      const images = [];
      if (cd.files && cd.files.length) {
        for (const file of Array.from(cd.files)) {
          if (file && /^image\//i.test(file.type || '')) images.push(file);
        }
      }
      if (!images.length && cd.items && cd.items.length) {
        for (const item of Array.from(cd.items)) {
          if (
            item &&
            item.kind === 'file' &&
            /^image\//i.test(item.type || '')
          ) {
            const file =
              typeof item.getAsFile === 'function' ? item.getAsFile() : null;
            if (file) images.push(file);
          }
        }
      }
      if (!images.length) return;
      e.preventDefault();
      void (async () => {
        for (const file of images) {
          let toUpload = file;
          if (!file.name && typeof File === 'function') {
            const ext =
              (file.type || 'image/png')
                .split('/')[1]
                ?.replace(/[^a-z0-9]/gi, '') || 'png';
            try {
              toUpload = new File([file], 'pasted-image.' + ext, {
                type: file.type || 'image/png',
              });
            } catch {
              toUpload = file;
            }
          }
          await uploadAttachment(toUpload);
        }
      })();
    });

    $('send').onclick = async () => {
      const fromOutbox = sendFromOutbox; // #294
      sendFromOutbox = false;
      const prompt = $('prompt').value.trim();
      if (!prompt) return setStatus('empty prompt');
      if (!ctx.watchedSessionId) return setStatus('watch a session first');
      // #130: a file still going up would be left behind by this message.
      if (pendingFor(ctx.watchedSessionId).some((entry) => !entry.reference))
        return setStatus('a file is still uploading; wait for it or drop it');
      hideContinueNudge();
      $('send').disabled = true;
      // The reason line goes to #status, which is not where the reader is
      // looking, so the held button carries it too. #184: in its label,
      // because the button is an icon and writing its textContent would
      // take the icon with it.
      const sendLbl = $('send').querySelector('.lbl');
      const sendLabel = sendLbl.textContent;
      sendLbl.textContent = 'waiting…';
      const sendSessionId = ctx.watchedSessionId;
      const sendAbort = new AbortController();
      let sendAbandoned = null;
      const abandon = (why) => {
        sendAbandoned = why;
        sendAbort.abort();
      };
      ctx.abandonPendingSend = abandon;
      ctx.pendingSendStartedAt = Date.now();
      // #70: the way to queue is on screen for exactly as long as Send is
      // held, because that hold is the reason it exists.
      renderQueueControl();
      const sendWatchdog = setTimeout(
        () => ctx.abandonPendingSend && ctx.abandonPendingSend('watchdog'),
        SEND_HOLD_LIMIT_MS,
      );
      setStatus('sending…');
      // Cleared on dispatch, not on the response. POST /session/:id/prompt is
      // long-lived by design (it awaits the whole turn and returns its
      // stopReason), so clearing after it holds the sent text on screen for
      // the duration of the turn and then discards whatever was typed in the
      // meantime.
      $('prompt').value = '';
      // #182: the saved draft goes at the same moment. The send awaits the
      // whole turn, and a phone that evicts the tab mid-turn would otherwise
      // come back with the sent text offered as a draft to send again. A
      // refusal hands the text back through the unsent card, and restoring
      // it from there makes it a draft again.
      saveDraft();
      // #109: taken here rather than at the fetch, because the strip is
      // cleared on dispatch for the same reason the text is: a send whose
      // socket dies must not leave a file staged that the reader already
      // counts as sent.
      // #201: only the watched conversation's own files; another one's
      // stay filed under it.
      // #130: a file still going up has no reference to send; it stays on
      // the strip and finishes into the next message.
      const sentEntries = pendingFor(ctx.watchedSessionId).filter(
        (entry) => entry.reference,
      );
      const sentAttachments = sentEntries.map((entry) => entry.reference);
      const unfinished = pendingFor(ctx.watchedSessionId).filter(
        (entry) => !entry.reference,
      );
      for (const entry of sentEntries) revokePendingPreview(entry);
      if (unfinished.length)
        pendingAttachmentsBySession.set(ctx.watchedSessionId, unfinished);
      else pendingAttachmentsBySession.delete(ctx.watchedSessionId);
      // Clear any stale error note from an earlier refused upload on dispatch (#337).
      ctx.pendingNote = '';
      renderPendingAttachments();
      // Echo locally for the immediate feedback, and queue the text so the
      // daemon's echo of THIS prompt is recognised and not drawn twice
      // (#114). A frame that matches nothing here is someone else's turn -
      // another window, another device - and now gets drawn.
      noteSelfSend(prompt);
      let echoed = addUser(prompt, Date.now());
      showProcessing(); // visible feedback until the turn's first frame
      // Set only when the daemon refused before the turn began, so the echo
      // can say so. A dropped socket is NOT in this set: #38, the turn keeps
      // running when a backgrounded client's socket dies, so its outcome is
      // unknown rather than failed.
      let refused = null;
      const promptBody = JSON.stringify(
        // With a file picked the prompt goes as content blocks, so the
        // references the daemon handed back travel unchanged; the
        // gateway forwards this array as-is (routes/prompt.ts:92-93).
        // Without one it keeps the {prompt} shape it has always sent.
        sentAttachments.length
          ? {
              blocks: [{ type: 'text', text: prompt }, ...sentAttachments],
            }
          : { prompt },
      );
      try {
        let res = await fetch(
          '/session/' + encodeURIComponent(ctx.watchedSessionId) + '/prompt',
          {
            method: 'POST',
            signal: sendAbort.signal,
            headers: {
              'Content-Type': 'application/json',
              Authorization: 'Bearer ' + token(),
            },
            body: promptBody,
          },
        );
        if (res.status === 409 && ctx.watchedSessionCwd && tokenCanResume()) {
          const failBody409 = await res
            .clone()
            .json()
            .catch(() => null);
          if (failBody409 && failBody409.code === 'session_not_loaded') {
            unmarkSelfSend(prompt);
            const targetSessionId = ctx.watchedSessionId;
            const resumedOk = await resumeConversation(
              targetSessionId,
              ctx.watchedSessionCwd,
              ctx.watchedSessionTitle,
              // #294: a person pressing Send asks for it back; a queued
              // message going out on its own does not.
              { explicit: !fromOutbox },
            );
            if (resumedOk && ctx.watchedSessionId === targetSessionId) {
              noteSelfSend(prompt);
              echoed = addUser(prompt, Date.now());
              showProcessing();
              res = await fetch(
                '/session/' +
                  encodeURIComponent(ctx.watchedSessionId) +
                  '/prompt',
                {
                  method: 'POST',
                  signal: sendAbort.signal,
                  headers: {
                    'Content-Type': 'application/json',
                    Authorization: 'Bearer ' + token(),
                  },
                  body: promptBody,
                },
              );
            }
          }
        }
        if (res.status === 200) {
          const json = await res.json().catch(() => ({}));
          setStatus('sent: ' + (json.stopReason || 'ok'));
          clearCrashBanner(); // a prompt was accepted: the banner is stale
          clearUnsent(); // an earlier refusal is now stale
        } else {
          // #71: the daemon refused before the turn began, so there is no
          // turn to keep an indicator open for.
          endTurn();
          if (res.status === 400) {
            setStatus('empty prompt');
            refused = 'rejected: empty prompt';
          } else if (res.status === 401 || res.status === 403) {
            setStatus('not authorized');
            refused = 'not authorized';
          } else if (res.status === 409) {
            const failBody = await res.json().catch(() => null);
            setStatus(describeFailure(res, failBody, 'sending the prompt'));
            refused = (failBody && failBody.code) || 'session not loaded';
          } else if (res.status === 502) {
            // #211: the daemon's answer rides the 502 body (the gateway adds
            // it for a write token), so the line says what it said.
            const failBody = await res.json().catch(() => null);
            setStatus(describeFailure(res, failBody, 'sending the prompt'));
            refused = 'daemon unavailable';
          } else if (res.status === 503) {
            // The per-session slot was still held when queueWaitMs ran out:
            // the prompt never reached the daemon.
            setStatus('session was busy');
            refused = 'session was busy';
          } else {
            // 504 is a turn the gateway cancelled after it ran, and any other
            // status says nothing about delivery: report, mark nothing.
            const failBody = await res.json().catch(() => null);
            setStatus(describeFailure(res, failBody, 'sending the prompt'));
          }
        }
      } catch (e) {
        if (
          sendAbandoned === 'switch' ||
          ctx.watchedSessionId !== sendSessionId
        ) {
          // Left this conversation while the prompt request was in flight;
          // do not overwrite the new conversation's status line.
        } else if (sendAbandoned === 'watchdog') {
          // Abandoned here rather than lost by the network, and said so: the
          // turn may still be running, so this is not reported as a failed
          // send, but the button is back and the next prompt is the user's
          // call.
          setStatus(
            'send still running after 3 min, you can send again; a second prompt may be refused until this turn ends',
          );
        } else if (sendAbandoned === 'turn') {
          setStatus('sent: turn ended');
        } else {
          // issue #38: the common network failure here is a backgrounded
          // app's socket dying mid-turn, the daemon keeps running the turn,
          // so this is not a failed send; the reply streams in when the
          // watch reconnects (visibilitychange).
          setStatus(
            'connection dropped, the reply may still be streaming (' +
              networkFailureLine(e) +
              ' during sending the prompt)',
          );
        }
      } finally {
        clearTimeout(sendWatchdog);
        // Only the send still holding the registration may touch the button.
        // A turn_complete-abandoned send can settle after the user has
        // already sent again, and letting it re-enable would free the button
        // mid-turn of a send that is genuinely still running.
        if (ctx.abandonPendingSend === abandon) {
          ctx.abandonPendingSend = null;
          ctx.pendingSendStartedAt = 0;
          $('send').disabled = false;
          sendLbl.textContent = sendLabel;
          // #70: the hold is gone, so the reason to queue rather than send is
          // gone with it. Redrawn here rather than in the drain, because a send
          // that ends with nothing queued still has to take the control off.
          renderQueueControl();
        }
      }
      if (refused && ctx.watchedSessionId === sendSessionId) {
        // The daemon never ran this prompt, so no frame is coming to consume
        // the marker. Leaving it would let it swallow someone else's
        // identical message later.
        unmarkSelfSend(prompt);
        echoed.notSent = refused;
        transcriptModel.touch(echoed);
        offerUnsent(prompt, refused);
      }
    };
    return {
      attachmentLimit,
      clearIdleGhost,
      clearPendingAttachmentsForSession,
      clearUnsent,
      closePendingImagePreview,
      cmdPickClose,
      drainOutbox,
      loadDraft,
      loadOutbox,
      refreshIdleToggle,
      renderIdleGhost,
      renderPendingAttachments,
      renderQueueControl,
      renderQueued,
      saveDraft,
      syncNativeDispatchedOutbox,
    };
  });
})();
