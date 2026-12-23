/* OWNER interactive web terminal panel (#330). */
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

  register('terminal', function (ctx) {
    const {
      $,
      activePanelWorkspaceCwd,
      panelAuthHeaders,
      describeFailure,
      failureOf,
      token,
    } = ctx;

    const MAX_SCROLLBACK_LINES = 500;
    const SPECIAL_KEY_MAP = {
      'ctrl-c': '\x03',
      'ctrl-d': '\x04',
      'ctrl-z': '\x1a',
      esc: '\x1b',
      tab: '\t',
      up: '\x1b[A',
      down: '\x1b[B',
    };

    function webTerminalOn() {
      const rc = ctx.caps && ctx.caps.remoteControl;
      return !!(rc && rc.ownerScope === true && rc.webTerminal === true);
    }

    function styleClassFor(style) {
      const cls = [];
      if (style.bold) cls.push('ansi-bold');
      if (style.dim) cls.push('ansi-dim');
      if (style.italic) cls.push('ansi-italic');
      if (style.underline) cls.push('ansi-ul');
      if (style.fg !== null) cls.push('ansi-fg-' + style.fg);
      if (style.bg !== null) cls.push('ansi-bg-' + style.bg);
      return cls.join(' ');
    }

    function cloneStyle(s) {
      return {
        bold: s.bold,
        dim: s.dim,
        italic: s.italic,
        underline: s.underline,
        fg: s.fg,
        bg: s.bg,
      };
    }

    function defaultStyle() {
      return {
        bold: false,
        dim: false,
        italic: false,
        underline: false,
        fg: null,
        bg: null,
      };
    }

    function applySgr(style, paramStr) {
      const parts = paramStr === '' ? ['0'] : paramStr.split(';');
      for (const raw of parts) {
        const code = raw === '' ? 0 : Number.parseInt(raw, 10);
        if (!Number.isFinite(code)) continue;
        if (code === 0) {
          style.bold = false;
          style.dim = false;
          style.italic = false;
          style.underline = false;
          style.fg = null;
          style.bg = null;
        } else if (code === 1) {
          style.bold = true;
        } else if (code === 2) {
          style.dim = true;
        } else if (code === 3) {
          style.italic = true;
        } else if (code === 4) {
          style.underline = true;
        } else if (code === 22) {
          style.bold = false;
          style.dim = false;
        } else if (code === 23) {
          style.italic = false;
        } else if (code === 24) {
          style.underline = false;
        } else if (code >= 30 && code <= 37) {
          style.fg = code - 30;
        } else if (code === 39) {
          style.fg = null;
        } else if (code >= 40 && code <= 47) {
          style.bg = code - 40;
        } else if (code === 49) {
          style.bg = null;
        } else if (code >= 90 && code <= 97) {
          style.fg = code - 90 + 8;
        } else if (code >= 100 && code <= 107) {
          style.bg = code - 100 + 8;
        }
      }
    }

    /**
     * Lightweight, XSS-safe ANSI terminal screen buffer.
     * Supports SGR colors/styles, CR overwrite, backspace, clear-screen,
     * clear-to-EOL, and bounded scrollback.
     */
    function createTerminalBuffer(maxLines) {
      const cap = Math.max(10, maxLines || MAX_SCROLLBACK_LINES);
      let lines = [[]];
      let row = 0;
      let col = 0;
      let style = defaultStyle();
      let pendingEsc = '';

      function clear() {
        lines = [[]];
        row = 0;
        col = 0;
        pendingEsc = '';
      }

      function ensureRow(r) {
        while (lines.length <= r) {
          lines.push([]);
        }
        if (lines.length > cap) {
          const drop = lines.length - cap;
          lines.splice(0, drop);
          row = Math.max(0, row - drop);
        }
      }

      function putChar(ch) {
        ensureRow(row);
        const line = lines[row];
        const cls = styleClassFor(style);
        while (line.length < col) {
          line.push({ ch: ' ', cls: '' });
        }
        line[col] = { ch, cls };
        col += 1;
      }

      function handleCsi(params, cmd) {
        if (cmd === 'm') {
          applySgr(style, params);
        } else if (cmd === 'J') {
          const n = params === '' ? 0 : Number.parseInt(params, 10);
          if (n === 2 || n === 3) {
            lines = [[]];
            row = 0;
            col = 0;
          } else if (n === 0) {
            ensureRow(row);
            lines[row].length = Math.min(lines[row].length, col);
            lines.length = row + 1;
          }
        } else if (cmd === 'K') {
          const n = params === '' ? 0 : Number.parseInt(params, 10);
          ensureRow(row);
          if (n === 0) {
            lines[row].length = Math.min(lines[row].length, col);
          } else if (n === 2) {
            lines[row] = [];
            col = 0;
          }
        } else if (cmd === 'H' || cmd === 'f') {
          // Cursor home / positioning: reset to top/start cleanly for clear-redraws.
          if (params === '' || params === '1;1' || params === ';') {
            row = 0;
            col = 0;
            ensureRow(0);
          }
        }
      }

      function write(chunk) {
        if (!chunk) return;
        const input = pendingEsc + String(chunk);
        pendingEsc = '';
        let i = 0;
        while (i < input.length) {
          const ch = input[i];
          if (ch === '\x1b') {
            if (i + 1 >= input.length) {
              pendingEsc = input.slice(i);
              break;
            }
            const next = input[i + 1];
            if (next === '[') {
              // CSI sequence: ESC [ <params> <final byte 0x40..0x7E>
              let j = i + 2;
              while (j < input.length) {
                const code = input.charCodeAt(j);
                if (code >= 0x40 && code <= 0x7e) break;
                j += 1;
              }
              if (j >= input.length) {
                pendingEsc = input.slice(i);
                break;
              }
              handleCsi(input.slice(i + 2, j), input[j]);
              i = j + 1;
              continue;
            }
            if (next === ']') {
              // OSC sequence: terminated by BEL (\x07) or ST (ESC \)
              let j = i + 2;
              let found = false;
              while (j < input.length) {
                if (input[j] === '\x07') {
                  i = j + 1;
                  found = true;
                  break;
                }
                if (
                  input[j] === '\x1b' &&
                  j + 1 < input.length &&
                  input[j + 1] === '\\'
                ) {
                  i = j + 2;
                  found = true;
                  break;
                }
                j += 1;
              }
              if (!found) {
                pendingEsc = input.slice(i);
                break;
              }
              continue;
            }
            // Two-byte escape: skip ESC + next char.
            i += 2;
            continue;
          }
          if (ch === '\r') {
            if (i + 1 < input.length && input[i + 1] === '\n') {
              row += 1;
              col = 0;
              ensureRow(row);
              i += 2;
              continue;
            }
            col = 0;
            i += 1;
            continue;
          }
          if (ch === '\n') {
            row += 1;
            col = 0;
            ensureRow(row);
            i += 1;
            continue;
          }
          if (ch === '\b') {
            if (col > 0) col -= 1;
            i += 1;
            continue;
          }
          if (ch === '\t') {
            const spaces = 8 - (col % 8);
            for (let s = 0; s < spaces; s++) putChar(' ');
            i += 1;
            continue;
          }
          const code = ch.charCodeAt(0);
          if (code < 0x20 || code === 0x7f) {
            i += 1;
            continue;
          }
          putChar(ch);
          i += 1;
        }
      }

      function renderInto(preEl) {
        if (!preEl) return;
        const frag = document.createDocumentFragment();
        for (let r = 0; r < lines.length; r++) {
          const cells = lines[r];
          let segCls = '';
          let segText = '';
          const flushSeg = () => {
            if (!segText) return;
            if (segCls) {
              const span = document.createElement('span');
              span.className = segCls;
              span.textContent = segText;
              frag.appendChild(span);
            } else {
              frag.appendChild(document.createTextNode(segText));
            }
            segText = '';
          };
          for (let c = 0; c < cells.length; c++) {
            const cell = cells[c];
            if (cell.cls !== segCls) {
              flushSeg();
              segCls = cell.cls;
            }
            segText += cell.ch;
          }
          flushSeg();
          if (r < lines.length - 1) {
            frag.appendChild(document.createTextNode('\n'));
          }
        }
        preEl.textContent = '';
        preEl.appendChild(frag);
      }

      function plainText() {
        return lines
          .map((cells) => cells.map((c) => c.ch).join(''))
          .join('\n');
      }

      return {
        write,
        clear,
        renderInto,
        plainText,
        get lineCount() {
          return lines.length;
        },
        get styleSnapshot() {
          return cloneStyle(style);
        },
      };
    }

    const termState = {
      workspace: '',
      terminalId: 'term-1',
      knownIds: ['term-1'],
      nextCounter: 2,
      status: 'disconnected', // disconnected | connecting | connected | reconnecting | exited
      exitCode: null,
      note: '',
      abortController: null,
      reconnectTimer: null,
      resizeTimer: null,
      renderQueued: false,
      connectSeq: 0,
      buffer: createTerminalBuffer(MAX_SCROLLBACK_LINES),
    };

    function setTermNote(text, isError) {
      termState.note = text || '';
      const el = $('term-note');
      if (!el) return;
      el.textContent = termState.note;
      el.hidden = !termState.note;
      el.classList.toggle('term-note-err', !!isError);
    }

    function setTermStatus(status, extra) {
      termState.status = status;
      const el = $('term-status');
      if (!el) return;
      el.dataset.state = status;
      if (status === 'connected') el.textContent = 'Connected';
      else if (status === 'connecting') el.textContent = 'Connecting...';
      else if (status === 'reconnecting') el.textContent = 'Reconnecting...';
      else if (status === 'exited') {
        el.textContent =
          typeof extra === 'number' ? 'Exited (' + extra + ')' : 'Exited';
      } else {
        el.textContent = 'Disconnected';
      }
      const valEl = $('more-terminal-val');
      if (valEl) {
        valEl.textContent = status === 'connected' ? 'Live' : '';
      }
    }

    function scheduleRender() {
      if (termState.renderQueued) return;
      termState.renderQueued = true;
      const run = () => {
        termState.renderQueued = false;
        const pre = $('term-output');
        termState.buffer.renderInto(pre);
        const screen = $('term-screen');
        if (screen) {
          screen.scrollTop = screen.scrollHeight;
        }
      };
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(run);
      } else {
        setTimeout(run, 0);
      }
    }

    function syncTermWorkspaceOptions() {
      const sel = $('term-workspace');
      if (!sel) return;
      const seen = [];
      const add = (cwd) => {
        if (typeof cwd === 'string') {
          const c = cwd.trim().replace(/\/+$/, '');
          if (c && !seen.includes(c)) seen.push(c);
        }
      };
      add(activePanelWorkspaceCwd());
      if (Array.isArray(ctx.wsKnownWorkspaces)) {
        for (const w of ctx.wsKnownWorkspaces) add(w);
      }
      if (ctx.caps && ctx.caps.workspaceCwd) add(ctx.caps.workspaceCwd);
      if (
        ctx.caps &&
        ctx.caps.remoteControl &&
        ctx.caps.remoteControl.daemon &&
        Array.isArray(ctx.caps.remoteControl.daemon.workspaces)
      ) {
        for (const w of ctx.caps.remoteControl.daemon.workspaces) {
          if (w && w.cwd) add(w.cwd);
        }
      }
      const current = termState.workspace || seen[0] || '';
      sel.textContent = '';
      if (seen.length === 0) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = 'Default workspace';
        sel.appendChild(opt);
        termState.workspace = '';
        return;
      }
      for (const cwd of seen) {
        const opt = document.createElement('option');
        opt.value = cwd;
        opt.textContent = cwd;
        if (cwd === current) opt.selected = true;
        sel.appendChild(opt);
      }
      termState.workspace = sel.value;
    }

    function syncTerminalIdSelect() {
      const sel = $('term-id-select');
      if (!sel) return;
      sel.textContent = '';
      for (const id of termState.knownIds) {
        const opt = document.createElement('option');
        opt.value = id;
        opt.textContent = id;
        if (id === termState.terminalId) opt.selected = true;
        sel.appendChild(opt);
      }
    }

    function currentWorkspace() {
      const sel = $('term-workspace');
      const v = sel ? sel.value : termState.workspace;
      return v && v.trim() ? v.trim() : '';
    }

    function computeViewportSize() {
      const screen = $('term-screen');
      if (!screen) return { cols: 80, rows: 24 };
      const w = screen.clientWidth || 0;
      const h = screen.clientHeight || 0;
      if (w < 40 || h < 40) return { cols: 80, rows: 24 };
      // Approximate 13px monospace cell (~7.8px wide x 18px tall).
      const cols = Math.max(20, Math.min(240, Math.floor((w - 16) / 7.8)));
      const rows = Math.max(8, Math.min(120, Math.floor((h - 16) / 18)));
      return { cols, rows };
    }

    async function sendTerminalResize() {
      if (!token() || !webTerminalOn()) return;
      if (termState.status !== 'connected') return;
      const dims = computeViewportSize();
      const payload = {
        terminalId: termState.terminalId,
        cols: dims.cols,
        rows: dims.rows,
      };
      const cwd = currentWorkspace();
      if (cwd) payload.workspace = cwd;
      try {
        await fetch('/rc/web-terminal/resize', {
          method: 'POST',
          headers: panelAuthHeaders(true),
          body: JSON.stringify(payload),
        });
      } catch {
        // Best-effort resize.
      }
    }

    async function sendTerminalInput(data) {
      if (!token() || !webTerminalOn() || typeof data !== 'string' || !data) {
        return;
      }
      const payload = {
        terminalId: termState.terminalId,
        data,
      };
      const cwd = currentWorkspace();
      if (cwd) payload.workspace = cwd;
      try {
        const res = await fetch('/rc/web-terminal/input', {
          method: 'POST',
          headers: panelAuthHeaders(true),
          body: JSON.stringify(payload),
        });
        if (!res.ok) {
          const body = await res.json().catch(() => null);
          setTermNote(describeFailure(res, body, 'sending terminal input'), true);
        }
      } catch (e) {
        setTermNote(failureOf(e, 'sending terminal input'), true);
      }
    }

    function stopStream(silent) {
      if (termState.reconnectTimer !== null) {
        clearTimeout(termState.reconnectTimer);
        termState.reconnectTimer = null;
      }
      if (termState.abortController) {
        try {
          termState.abortController.abort();
        } catch {
          // ignore
        }
        termState.abortController = null;
      }
      if (!silent && termState.status !== 'exited') {
        setTermStatus('disconnected');
      }
    }

    function detachWebTerminal() {
      termState.connectSeq += 1;
      stopStream(false);
    }

    function dispatchSseFrame(rawFrame) {
      let eventName = 'message';
      const dataLines = [];
      for (const line of rawFrame.split(/\r?\n/)) {
        if (!line || line.startsWith(':')) continue;
        if (line.startsWith('event:')) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (dataLines.length === 0) return;
      let payload;
      try {
        payload = JSON.parse(dataLines.join('\n'));
      } catch {
        return;
      }
      if (eventName === 'snapshot') {
        termState.buffer.clear();
        setTermNote('');
        setTermStatus('connected');
        scheduleRender();
        void sendTerminalResize();
      } else if (eventName === 'output') {
        if (typeof payload.text === 'string') {
          termState.buffer.write(payload.text);
          scheduleRender();
        }
      } else if (eventName === 'exit') {
        termState.exitCode =
          typeof payload.exitCode === 'number' ? payload.exitCode : null;
        setTermStatus('exited', termState.exitCode);
        termState.buffer.write(
          '\r\n\x1b[2m[Process exited' +
            (termState.exitCode !== null ? ': code ' + termState.exitCode : '') +
            ']\x1b[0m\r\n',
        );
        scheduleRender();
      } else if (eventName === 'error') {
        setTermNote(
          (payload && payload.message) || 'Terminal connection error',
          true,
        );
      }
    }

    async function attachWebTerminal() {
      if (!token() || !webTerminalOn()) return;
      const seq = ++termState.connectSeq;
      stopStream(true);
      setTermNote('');
      setTermStatus('connecting');

      const ac = new AbortController();
      termState.abortController = ac;

      const qs = new URLSearchParams({ terminalId: termState.terminalId });
      const cwd = currentWorkspace();
      if (cwd) qs.set('workspace', cwd);

      try {
        const headers = panelAuthHeaders(false);
        headers.Accept = 'text/event-stream';
        const res = await fetch('/rc/web-terminal/stream?' + qs.toString(), {
          headers,
          signal: ac.signal,
        });
        if (seq !== termState.connectSeq) return;
        if (!res.ok) {
          const body = await res.json().catch(() => null);
          setTermStatus('disconnected');
          setTermNote(describeFailure(res, body, 'attaching terminal'), true);
          return;
        }
        if (!res.body || typeof res.body.getReader !== 'function') {
          setTermStatus('disconnected');
          setTermNote('Browser does not support streaming terminal output.', true);
          return;
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let buf = '';

        for (;;) {
          const { value, done } = await reader.read();
          if (seq !== termState.connectSeq) return;
          if (done) break;
          if (value && value.length > 0) {
            buf += decoder.decode(value, { stream: true });
            const parts = buf.split(/\r?\n\r?\n/);
            buf = parts.pop() || '';
            for (const frame of parts) {
              if (frame.trim()) dispatchSseFrame(frame);
            }
          }
        }
        if (buf.trim()) dispatchSseFrame(buf);

        if (
          seq === termState.connectSeq &&
          termState.status !== 'exited' &&
          ctx.openPanelKey === 'terminal'
        ) {
          setTermStatus('reconnecting');
          termState.reconnectTimer = setTimeout(() => {
            if (
              seq === termState.connectSeq &&
              ctx.openPanelKey === 'terminal'
            ) {
              void attachWebTerminal();
            }
          }, 1500);
        }
      } catch (e) {
        if (seq !== termState.connectSeq) return;
        if (e && e.name === 'AbortError') return;
        setTermStatus('disconnected');
        setTermNote(failureOf(e, 'streaming terminal'), true);
      }
    }

    async function killWebTerminal() {
      if (!token() || !webTerminalOn()) return;
      const targetId = termState.terminalId;
      termState.connectSeq += 1;
      stopStream(true);
      setTermNote('');
      try {
        const payload = { terminalId: targetId };
        const cwd = currentWorkspace();
        if (cwd) payload.workspace = cwd;
        const res = await fetch('/rc/web-terminal/release', {
          method: 'POST',
          headers: panelAuthHeaders(true),
          body: JSON.stringify(payload),
        });
        const body = await res.json().catch(() => null);
        if (!res.ok) {
          setTermNote(describeFailure(res, body, 'releasing terminal'), true);
          return;
        }
        setTermStatus('exited');
        setTermNote('Terminal "' + targetId + '" killed.', false);
      } catch (e) {
        setTermNote(failureOf(e, 'releasing terminal'), true);
      }
    }

    function openWebTerminalPanel() {
      syncTermWorkspaceOptions();
      syncTerminalIdSelect();
      void attachWebTerminal();
    }

    // Wire panel controls
    const wsSel = $('term-workspace');
    if (wsSel) {
      wsSel.addEventListener('change', () => {
        termState.workspace = wsSel.value;
        termState.buffer.clear();
        scheduleRender();
        void attachWebTerminal();
      });
    }

    const idSel = $('term-id-select');
    if (idSel) {
      idSel.addEventListener('change', () => {
        termState.terminalId = idSel.value;
        termState.buffer.clear();
        scheduleRender();
        void attachWebTerminal();
      });
    }

    const newBtn = $('term-new');
    if (newBtn) {
      newBtn.addEventListener('click', () => {
        const id = 'term-' + termState.nextCounter++;
        termState.knownIds.push(id);
        termState.terminalId = id;
        syncTerminalIdSelect();
        termState.buffer.clear();
        scheduleRender();
        void attachWebTerminal();
      });
    }

    const reattachBtn = $('term-reattach');
    if (reattachBtn) {
      reattachBtn.addEventListener('click', () => {
        void attachWebTerminal();
      });
    }

    const killBtn = $('term-kill');
    if (killBtn) {
      killBtn.addEventListener('click', () => {
        void killWebTerminal();
      });
    }

    const clearBtn = $('term-clear');
    if (clearBtn) {
      clearBtn.addEventListener('click', () => {
        termState.buffer.clear();
        scheduleRender();
      });
    }

    const keysBar = $('term-keys');
    if (keysBar) {
      keysBar.addEventListener('click', (e) => {
        const btn = e.target && e.target.closest
          ? e.target.closest('button[data-term-key]')
          : null;
        if (!btn) return;
        const seq = SPECIAL_KEY_MAP[btn.dataset.termKey];
        if (seq) void sendTerminalInput(seq);
        const inp = $('term-input');
        if (inp) inp.focus({ preventScroll: true });
      });
    }

    const inputForm = $('term-input-form');
    if (inputForm) {
      inputForm.addEventListener('submit', (e) => {
        e.preventDefault();
        const inp = $('term-input');
        if (!inp) return;
        const text = inp.value;
        inp.value = '';
        void sendTerminalInput(text + '\r');
      });
    }

    const termInput = $('term-input');
    if (termInput) {
      termInput.addEventListener('keydown', (e) => {
        if (e.ctrlKey && !e.altKey && !e.metaKey) {
          const k = e.key.toLowerCase();
          if (k === 'c' && termInput.selectionStart === termInput.selectionEnd) {
            e.preventDefault();
            void sendTerminalInput('\x03');
          } else if (k === 'd') {
            e.preventDefault();
            void sendTerminalInput('\x04');
          } else if (k === 'z') {
            e.preventDefault();
            void sendTerminalInput('\x1a');
          }
        } else if (e.key === 'Escape') {
          e.preventDefault();
          void sendTerminalInput('\x1b');
        } else if (e.key === 'Tab') {
          e.preventDefault();
          void sendTerminalInput(termInput.value + '\t');
          termInput.value = '';
        } else if (e.key === 'ArrowUp' && termInput.value === '') {
          e.preventDefault();
          void sendTerminalInput('\x1b[A');
        } else if (e.key === 'ArrowDown' && termInput.value === '') {
          e.preventDefault();
          void sendTerminalInput('\x1b[B');
        }
      });
    }

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('resize', () => {
        if (ctx.openPanelKey !== 'terminal') return;
        if (termState.resizeTimer !== null) {
          clearTimeout(termState.resizeTimer);
        }
        termState.resizeTimer = setTimeout(() => {
          termState.resizeTimer = null;
          void sendTerminalResize();
        }, 150);
      });
    }

    return {
      webTerminalOn,
      openWebTerminalPanel,
      detachWebTerminal,
      attachWebTerminal,
      killWebTerminal,
      sendTerminalInput,
      sendTerminalResize,
      createTerminalBuffer,
      SPECIAL_KEY_MAP,
      termState,
    };
  });
})();
