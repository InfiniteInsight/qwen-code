/* Turn outline with bookmark toggle and filter (#126 & #321). */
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

  register("bookmarks", function (ctx) {
  const {
    $,
    jumpToTurn,
    rcCall,
    rcDetail,
    renderRows,
    setStatus,
    token,
    verbSessionId,
  } = ctx;

  // #126 & #321: Turn outline with bookmark toggle and filter.
  const turnsViewState = {
    sessionId: '',
    turns: [],
    total: 0,
    bookmarkedIds: new Set(),
    busyTurnId: '',
  };
  function setTurnsNote(msg) {
    const note = $('turns-note');
    if (!note) return;
    note.textContent = msg || '';
    note.hidden = !msg;
  }
  function renderTurnsList() {
    const out = $('turns-body');
    const id = turnsViewState.sessionId;
    const allTurns = turnsViewState.turns;
    const total = turnsViewState.total;
    const bookmarkedOnly = !!(
      $('turns-bookmarked-only') && $('turns-bookmarked-only').checked
    );
    const visible = bookmarkedOnly
      ? allTurns.filter((t) => {
          const tid = t && typeof t.turnId === 'string' ? t.turnId : '';
          return (
            (tid && turnsViewState.bookmarkedIds.has(tid)) ||
            (t && t.bookmarked === true)
          );
        })
      : allTurns;
    const rows = [];
    const turnWord = (n) => (n === 1 ? 'turn' : 'turns');
    const bmCount = turnsViewState.bookmarkedIds.size;
    rows.push(
      (allTurns.length === total
        ? total + ' ' + turnWord(total)
        : allTurns.length + ' of ' + total + ' ' + turnWord(total)) +
        (bmCount > 0 ? ' (' + bmCount + ' bookmarked)' : ''),
    );
    if (bookmarkedOnly && visible.length === 0) {
      rows.push('(no bookmarked turns)');
    } else if (!allTurns.length && total) {
      rows.push('the daemon listed none for this start');
    }
    renderRows(out, rows);
    const canWrite =
      !(ctx.caps && ctx.caps.remoteControl && ctx.caps.remoteControl.writeScope === false);
    for (const t of visible) {
      const n = Number(t && t.ordinal);
      const line =
        (Number.isFinite(n) ? n + 1 : '?') +
        '. ' +
        String((t && t.label) || '(untitled)') +
        ' [' +
        String((t && t.kind) || 'unknown') +
        ']' +
        (typeof (t && t.timestamp) === 'string'
          ? ' ' + new Date(t.timestamp).toLocaleTimeString()
          : '');
      const turnId = t && typeof t.turnId === 'string' ? t.turnId : '';
      const jumpable = !!turnId && id === ctx.watchedSessionId;
      const isBookmarked =
        (!!turnId && turnsViewState.bookmarkedIds.has(turnId)) ||
        (t && t.bookmarked === true);
      const wrap = document.createElement('div');
      wrap.className = 'turn-row';
      if (turnId) {
        const bm = document.createElement('button');
        bm.type = 'button';
        bm.className = 'turn-bm';
        bm.textContent = isBookmarked ? '\u2605' : '\u2606';
        bm.setAttribute('aria-pressed', String(isBookmarked));
        bm.setAttribute(
          'aria-label',
          isBookmarked ? 'Remove bookmark' : 'Bookmark turn',
        );
        bm.title = isBookmarked ? 'Remove bookmark' : 'Bookmark turn';
        bm.disabled = !canWrite || turnsViewState.busyTurnId === turnId;
        bm.addEventListener('click', () => {
          void toggleTurnBookmark(id, turnId, !isBookmarked);
        });
        wrap.appendChild(bm);
      }
      const row = document.createElement(jumpable ? 'button' : 'div');
      row.textContent = line;
      if (jumpable) {
        row.type = 'button';
        row.className = 'turn-jump';
        row.dataset.turnId = turnId;
        row.title = 'Go to this turn in the conversation';
        row.addEventListener('click', () => {
          void jumpToTurn({
            turnId,
            ordinal: Number.isFinite(n) ? n : null,
            sessionId: id,
          });
        });
      } else {
        row.className = 'turn-text';
      }
      wrap.appendChild(row);
      out.appendChild(wrap);
    }
  }
  async function toggleTurnBookmark(sessionId, turnId, shouldBookmark) {
    if (!sessionId || !turnId || !token()) return;
    turnsViewState.busyTurnId = turnId;
    setTurnsNote('');
    renderTurnsList();
    try {
      const r = await rcCall(
        '/session/' +
          encodeURIComponent(sessionId) +
          '/bookmarks/' +
          encodeURIComponent(turnId),
        { method: shouldBookmark ? 'PUT' : 'DELETE' },
      );
      if (!r.ok) {
        setTurnsNote('bookmark failed: ' + rcDetail(r));
        return;
      }
      if (r.body && Array.isArray(r.body.bookmarks)) {
        turnsViewState.bookmarkedIds = new Set(
          r.body.bookmarks
            .map((b) => (b && typeof b.turnId === 'string' ? b.turnId : ''))
            .filter(Boolean),
        );
      } else if (shouldBookmark) {
        turnsViewState.bookmarkedIds.add(turnId);
      } else {
        turnsViewState.bookmarkedIds.delete(turnId);
      }
      for (const t of turnsViewState.turns) {
        if (t && t.turnId === turnId) t.bookmarked = shouldBookmark;
      }
    } finally {
      turnsViewState.busyTurnId = '';
      renderTurnsList();
    }
  }
  $('turns-bookmarked-only').addEventListener('change', () => {
    if (turnsViewState.sessionId) renderTurnsList();
  });
  $('turns-load').onclick = async () => {
    if (!token()) return setStatus('pair first');
    const out = $('turns-body');
    const id = verbSessionId('turns-id');
    if (!id) {
      out.textContent = 'watch a session, or enter an id';
      return;
    }
    setTurnsNote('');
    out.textContent = 'loading\u2026';
    const r = await rcCall(
      '/session/' +
        encodeURIComponent(id) +
        '/turn-index?includeBookmarks=1',
    );
    if (!r.ok) {
      out.textContent = 'turns failed: ' + rcDetail(r);
      return;
    }
    const page = r.body || {};
    const turns = Array.isArray(page.turns) ? page.turns : [];
    const total = Number(page.totalTurns) || 0;
    const bmSet = new Set();
    if (Array.isArray(page.bookmarks)) {
      for (const b of page.bookmarks) {
        if (b && typeof b.turnId === 'string' && b.turnId) {
          bmSet.add(b.turnId);
        }
      }
    }
    for (const t of turns) {
      if (t && t.bookmarked === true && typeof t.turnId === 'string') {
        bmSet.add(t.turnId);
      }
    }
    turnsViewState.sessionId = id;
    turnsViewState.turns = turns;
    turnsViewState.total = total;
    turnsViewState.bookmarkedIds = bmSet;
    turnsViewState.busyTurnId = '';
    renderTurnsList();
  };

  return {
    turnsViewState,
    setTurnsNote,
    renderTurnsList,
    toggleTurnBookmark,
  };
  });
})();
