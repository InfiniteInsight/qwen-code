/* Workspace file browser, editor, memory/context editor, daemon reload, and folder operations. */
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

  register('workspace-files', function (ctx) {
  const {
    $,
    attachmentLimit,
    formatBytes,
    setStatus,
    token,
    wsLastData,
    wsSectionStatusEl,
    wsTargetBody,
    wsTargetQuery,
  } = ctx;

  function daemonHasFeature(name) {
    const dm = ctx.caps && ctx.caps.remoteControl && ctx.caps.remoteControl.daemon;
    return !!(
      dm &&
      dm.available &&
      Array.isArray(dm.features) &&
      dm.features.includes(name)
    );
  }

  // The gateway's own refusal says scope_required; a daemon refusal
  // relays its errorKind (path_outside_workspace, not_found, trust...).
  // Collapsing the two would tell someone to fetch a better token when
  // the token is fine and the path is the problem.
  function wsFilesErrorText(status, e) {
    if (e.code === 'scope_required') return 'requires write scope';
    if (e.code === 'file_reads_unsupported')
      return 'this daemon has no file routes';
    return (
      (e.error || 'failed') +
      ' (' +
      status +
      ')' +
      (e.hint ? ' - ' + e.hint : '')
    );
  }

  function wsFilesJoin(dir, name) {
    return !dir || dir === '.' ? name : dir + '/' + name;
  }

  function wsFilesParent(p) {
    const i = p.lastIndexOf('/');
    return i < 0 ? '.' : p.slice(0, i);
  }

  // GET /rc/workspace/list. The listing is the daemon's, including its
  // order and its ignored flags, so neither is re-sorted or filtered here.
  async function loadWorkspaceFiles(notify) {
    const body = $('ws-files-body');
    try {
      const res = await fetch(
        wsTargetQuery(
          '/rc/workspace/list?path=' + encodeURIComponent(ctx.wsFilesPath),
        ),
        { headers: { Authorization: 'Bearer ' + token() } },
      );
      body.innerHTML = '';
      const status = wsSectionStatusEl('ws-files-status');
      if (!res.ok) {
        const e = await res.json().catch(() => ({}));
        status.textContent = wsFilesErrorText(res.status, e);
        body.append(status);
        if (notify)
          setStatus('workspace files load failed: ' + status.textContent);
        return;
      }
      const data = await res.json();
      wsLastData.files = data;
      renderWorkspaceListing(data);
    } catch (err) {
      body.innerHTML = '';
      const status = wsSectionStatusEl('ws-files-status');
      status.textContent = 'load failed: ' + err.message;
      body.append(status);
      if (notify) setStatus('workspace files load failed: ' + err.message);
    }
  }

  function renderWorkspaceListing(data) {
    const body = $('ws-files-body');
    const path = typeof data.path === 'string' ? data.path : ctx.wsFilesPath;
    ctx.wsFilesPath = path;
    const head = document.createElement('div');
    // Wraps (#123): with Delete beside up and refresh, a long folder name
    // would otherwise be squeezed to a sliver on a phone.
    head.style.cssText = 'display:flex;flex-wrap:wrap;align-items:center;gap:8px';
    const here = document.createElement('strong');
    here.textContent = path || '.';
    here.style.cssText = 'font-size:12px;flex:1 1 40%;word-break:break-all';
    head.appendChild(here);
    if (path && path !== '.') {
      const up = document.createElement('button');
      up.textContent = 'up';
      up.addEventListener('click', () => {
        ctx.wsFilesPath = wsFilesParent(path);
        void loadWorkspaceFiles(false);
      });
      head.appendChild(up);
    }
    const refresh = document.createElement('button');
    refresh.textContent = 'refresh';
    refresh.addEventListener('click', () => void loadWorkspaceFiles(false));
    head.appendChild(refresh);
    // #123: Delete on an open folder (never the workspace root, which
    // the daemon refuses and the head does not offer).
    if (path && path !== '.' && wsfDirGate('workspace_directory_delete')) {
      const del = wsfFileButton('Delete', () => wsfDeleteFolder(path));
      del.dataset.wsf = 'deldir';
      head.appendChild(del);
    }

    const findRow = document.createElement('div');
    findRow.style.cssText = 'display:flex;gap:6px';
    const find = document.createElement('input');
    find.placeholder = 'find by pattern, e.g. src/**/*.ts';
    find.style.flex = '1';
    find.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') void runWorkspaceGlob(find.value.trim());
    });
    const findBtn = document.createElement('button');
    findBtn.textContent = 'find';
    findBtn.addEventListener('click', () =>
      void runWorkspaceGlob(find.value.trim()),
    );
    findRow.append(find, findBtn);

    const list = document.createElement('div');
    list.style.cssText = 'display:flex;flex-direction:column;gap:4px';
    const entries = Array.isArray(data.entries) ? data.entries : [];
    if (!entries.length) {
      const none = document.createElement('div');
      none.textContent = '(empty directory)';
      none.style.cssText = 'font-size:12px;opacity:0.5';
      list.appendChild(none);
    }
    for (const entry of entries) {
      if (!entry || typeof entry.name !== 'string') continue;
      const isDir = entry.kind === 'directory';
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:center;gap:8px';
      const btn = document.createElement('button');
      btn.textContent = isDir ? entry.name + '/' : entry.name;
      btn.style.cssText = 'text-align:left';
      const child = wsFilesJoin(path, entry.name);
      btn.addEventListener('click', () => {
        if (isDir) {
          ctx.wsFilesPath = child;
          void loadWorkspaceFiles(false);
        } else {
          void openWorkspaceFile(child);
        }
      });
      const note = document.createElement('span');
      note.style.cssText = 'font-size:12px;opacity:0.6';
      const parts = [];
      if (entry.kind && entry.kind !== 'file' && entry.kind !== 'directory')
        parts.push(entry.kind);
      if (entry.ignored) parts.push('ignored');
      note.textContent = parts.join(' \u00b7 ');
      row.append(btn, note);
      list.appendChild(row);
    }
    const status = wsSectionStatusEl('ws-files-status');
    if (data.truncated)
      status.textContent = 'listing truncated at the daemon cap';
    // #123: New file and Upload act on the directory the head names, so
    // they sit right under it; null when this gateway, token or daemon
    // cannot write.
    const acts = wsfListingActions(path);
    if (acts) body.append(head, acts, findRow, list, status);
    else body.append(head, findRow, list, status);
  }

  // GET /rc/workspace/glob. The daemon returns names only and no kinds,
  // so every hit is offered as a file: a directory match simply fails when
  // opened, and the daemon's own message is shown rather than guessed at.
  async function runWorkspaceGlob(pattern) {
    if (!pattern) return;
    const gen = ++wsViewGen; // #172: see wsViewGen
    const view = wsFilesViewEl();
    view.innerHTML = '';
    // Its own status element: borrowing the listing's would move it out of
    // the listing and leave that section with no line to report into.
    const status = wsSectionStatusEl('ws-files-glob-status');
    const head = document.createElement('div');
    head.style.cssText = 'display:flex;align-items:center;gap:8px';
    const title = document.createElement('strong');
    title.textContent = 'find: ' + pattern;
    title.style.cssText = 'font-size:12px;flex:1;word-break:break-all';
    const close = document.createElement('button');
    close.textContent = 'close';
    close.addEventListener('click', () => view.remove());
    head.append(title, close);
    view.appendChild(head);
    try {
      const res = await fetch(
        wsTargetQuery(
          '/rc/workspace/glob?pattern=' + encodeURIComponent(pattern),
        ),
        { headers: { Authorization: 'Bearer ' + token() } },
      );
      if (!res.ok) {
        const e = await res.json().catch(() => ({}));
        if (gen !== wsViewGen) return;
        status.textContent = wsFilesErrorText(res.status, e);
        view.appendChild(status);
        return;
      }
      const data = await res.json();
      if (gen !== wsViewGen) return;
      const matches = Array.isArray(data.matches) ? data.matches : [];
      const list = document.createElement('div');
      list.style.cssText = 'display:flex;flex-direction:column;gap:4px';
      if (!matches.length) {
        const none = document.createElement('div');
        none.textContent = '(no matches)';
        none.style.cssText = 'font-size:12px;opacity:0.5';
        list.appendChild(none);
      }
      for (const m of matches) {
        if (typeof m !== 'string') continue;
        const row = document.createElement('div');
        const btn = document.createElement('button');
        btn.textContent = m;
        btn.style.cssText = 'text-align:left;word-break:break-all';
        btn.addEventListener('click', () => void openWorkspaceFile(m));
        row.appendChild(btn);
        list.appendChild(row);
      }
      const bits = [];
      if (typeof data.count === 'number') bits.push(data.count + ' matches');
      if (data.truncated) bits.push('truncated at the daemon cap');
      status.textContent = bits.join(' \u00b7 ');
      view.append(list, status);
    } catch (err) {
      if (gen !== wsViewGen) return;
      status.textContent = 'find failed: ' + err.message;
      view.appendChild(status);
    }
  }

  // #172: which open of the file view a read belongs to. The view is one
  // box that a file, its next page or a find all write into, so a file
  // opened while another was still reading got the first one's bytes in
  // its <pre> with its own appended after them. Moved by each fresh open
  // and each find; a "more" page reads it without moving it, and is the
  // same open. The same pattern as switchGen, kept apart from it because
  // what changes here is the file, not the conversation.
  let wsViewGen = 0;

  function wsFilesViewEl() {
    let v = $('ws-files-view');
    if (!v) {
      v = document.createElement('div');
      v.id = 'ws-files-view';
      v.style.cssText =
        'display:flex;flex-direction:column;gap:6px;border-top:1px solid #333;padding-top:6px';
      $('ws-files-body').appendChild(v);
    }
    return v;
  }

  // GET /rc/workspace/file. The window fields are the contract: a
  // truncated read says so, and nextCursor/hasMore page the rest, so a
  // long file is never shown as though it were whole.
  async function openWorkspaceFile(relPath, cursor) {
    const gen = cursor ? wsViewGen : ++wsViewGen;
    const view = wsFilesViewEl();
    if (!cursor) {
      view.innerHTML = '';
      const head = document.createElement('div');
      head.style.cssText = 'display:flex;align-items:center;gap:8px';
      const title = document.createElement('strong');
      title.textContent = relPath;
      title.style.cssText = 'font-size:12px;flex:1;word-break:break-all';
      const close = document.createElement('button');
      close.textContent = 'close';
      close.addEventListener('click', () => view.remove());
      head.append(title, close);
      // #123: Delete is offered on the open file, text or binary; Edit
      // joins it once the read below says the file is text.
      if (wsfGate('workspace_file_delete')) {
        head.insertBefore(wsfFileButton('Delete', () => wsfDelete(relPath)), close);
      }
      view.appendChild(head);
    }
    const status = wsSectionStatusEl('ws-files-file-status');
    if (!status.isConnected) view.appendChild(status);
    status.textContent = 'reading...';
    try {
      let url = '/rc/workspace/file?path=' + encodeURIComponent(relPath);
      if (cursor) url += '&cursor=' + encodeURIComponent(cursor);
      const res = await fetch(wsTargetQuery(url), {
        headers: { Authorization: 'Bearer ' + token() },
      });
      if (res.status === 422) {
        const e = await res.json().catch(() => ({}));
        if (gen !== wsViewGen) return;
        if (e.code === 'binary_file') return void renderWorkspaceBytes(relPath);
        status.textContent = wsFilesErrorText(422, e);
        return;
      }
      if (!res.ok) {
        const e = await res.json().catch(() => ({}));
        if (gen !== wsViewGen) return;
        status.textContent = wsFilesErrorText(res.status, e);
        return;
      }
      const data = await res.json();
      if (gen !== wsViewGen) return;
      let pre = view.querySelector('pre');
      if (!pre) {
        pre = document.createElement('pre');
        pre.style.cssText =
          'margin:0;padding:6px;background:#111;border:1px solid #333;max-height:420px;overflow:auto;font-size:12px;white-space:pre-wrap;word-break:break-word';
        view.appendChild(pre);
      }
      if (typeof data.content === 'string') pre.textContent += data.content;
      // #123: the first page of a text read is where Edit becomes
      // possible. The editor reads the file again itself, whole and with
      // its hash, so what this page showed is never what gets saved.
      if (
        !cursor &&
        wsfGate('workspace_file_write') &&
        !view.querySelector('[data-wsf=edit]')
      ) {
        const head = view.firstElementChild;
        const edit = wsfFileButton('Edit', () => wsfStartEdit(relPath));
        edit.dataset.wsf = 'edit';
        if (head) head.insertBefore(edit, head.children[1] || null);
      }
      const bits = [];
      if (typeof data.sizeBytes === 'number')
        bits.push(data.sizeBytes + ' bytes');
      if (data.truncated) bits.push('window truncated');
      status.textContent = bits.join(' \u00b7 ');
      const oldMore = view.querySelector('[data-role=more]');
      if (oldMore) oldMore.remove();
      if (data.hasMore && data.nextCursor) {
        const more = document.createElement('button');
        more.textContent = 'more';
        more.dataset.role = 'more';
        // #172: one page at a time. A double tap read the same cursor
        // twice and appended its window twice. A page that lands removes
        // this button and draws the next; one that fails lets it go.
        more.addEventListener('click', () => {
          if (more.disabled) return;
          more.disabled = true;
          void openWorkspaceFile(relPath, data.nextCursor).finally(() => {
            more.disabled = false;
          });
        });
        view.appendChild(more);
      }
    } catch (err) {
      if (gen !== wsViewGen) return;
      status.textContent = 'read failed: ' + err.message;
    }
  }


  async function renderWorkspaceBytes(relPath) {
    const gen = wsViewGen; // #172: the open that found the file binary
    const view = wsFilesViewEl();
    const status = wsSectionStatusEl('ws-files-file-status');
    if (!status.isConnected) view.appendChild(status);
    status.textContent = 'binary file, fetching bytes...';
    try {
      const res = await fetch(
        wsTargetQuery(
          '/rc/workspace/file/bytes?path=' + encodeURIComponent(relPath),
        ),
        { headers: { Authorization: 'Bearer ' + token() } },
      );
      if (!res.ok) {
        const e = await res.json().catch(() => ({}));
        if (gen !== wsViewGen) return;
        status.textContent = wsFilesErrorText(res.status, e);
        return;
      }
      const data = await res.json();
      if (gen !== wsViewGen) return;
      const b64 =
        typeof data.contentBase64 === 'string' ? data.contentBase64 : '';
      const old = $('ws-files-dl');
      if (old) old.remove();
      const a = document.createElement('a');
      a.id = 'ws-files-dl';
      a.textContent = 'download ' + String(data.returnedBytes || 0) + ' bytes';
      a.href = 'data:application/octet-stream;base64,' + b64;
      a.download = relPath.split('/').pop() || 'file';
      a.style.cssText = 'font-size:12px';
      view.appendChild(a);
      status.textContent =
        (typeof data.sizeBytes === 'number'
          ? data.sizeBytes + ' bytes'
          : 'bytes') + (data.truncated ? ' (window truncated)' : '');
    } catch (err) {
      if (gen !== wsViewGen) return;
      status.textContent = 'byte read failed: ' + err.message;
    }
  }

  // -- Workspace file writes (#123) ------------------------------------
  // New file, Edit, Upload and Delete in the browser above. A control is
  // drawn only when all three say yes: this gateway mounts the routes
  // (remoteControl.workspaceFileWrites, which an older gateway omits),
  // this token holds write (remoteControl.writeScope, false for a reader
  // and absent for a share guest), and the daemon advertises that route's
  // own tag. Any one missing and the browser stays as #107 shipped it.
  function wsfGate(tag) {
    const rc = ctx.caps && ctx.caps.remoteControl;
    return !!(
      rc &&
      rc.workspaceFileWrites === true &&
      rc.writeScope === true &&
      daemonHasFeature(tag)
    );
  }

  // The directory pair (#123) has its own gateway flag, because a gateway
  // can have the file writes and not these; the rest of the gate is the
  // same: write scope and the daemon's own tag for the route.
  function wsfDirGate(tag) {
    const rc = ctx.caps && ctx.caps.remoteControl;
    return !!(
      rc &&
      rc.workspaceDirectoryWrites === true &&
      rc.writeScope === true &&
      daemonHasFeature(tag)
    );
  }

  // The editor takes a file of up to 256 KB: the most the daemon hands
  // over in one read (MAX_READ_BYTES, cli/src/serve/fs/policy.ts). The
  // text and the hash a save is checked against then come from one read,
  // and a file the daemon would only give out in pages is never edited
  // from part of it.
  const WSF_EDIT_MAX_BYTES = 256 * 1024;

  function wsfAuth(extra) {
    return Object.assign(
      { Authorization: 'Bearer ' + token() },
      extra || {},
    );
  }

  // A JSON post to one of the write routes, with the workspace target
  // the rest of the section uses. A 204 has no body to read.
  async function wsfPost(url, body) {
    const res = await fetch(url, {
      method: 'POST',
      headers: wsfAuth({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(Object.assign({}, wsTargetBody(), body)),
    });
    const data =
      res.status === 204 ? {} : await res.json().catch(() => ({}));
    return { res, data };
  }

  // The #196 words, the same ones the composer's attach uses for a file
  // over the limit.
  function wsfTooLargeText(name, size, limit) {
    return (
      name +
      ': ' +
      formatBytes(size) +
      ' is over the ' +
      formatBytes(limit) +
      ' limit'
    );
  }

  // A path on the host in full, for a sheet that has to name it: the
  // target workspace's folder, when known, and the path inside it.
  function wsfFullPath(rel) {
    const root = ctx.wsTargetCwd || (ctx.caps && ctx.caps.workspaceCwd) || '';
    const inside = !rel || rel === '.' ? '' : rel;
    if (!root) return inside || '.';
    const base = root.replace(/\/+$/, '');
    return inside ? base + '/' + inside : base;
  }

  function wsfFileButton(label, onClick) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.style.minHeight = '44px';
    b.addEventListener('click', () => void onClick());
    return b;
  }

  // The browser's one sheet, for a new file's name, an unsaved edit's
  // discard and a delete's confirmation. Resolves with the typed name
  // (or true) for the go button, and null for Cancel, Escape or a tap on
  // the scrim. Cancel is first in the tab order, and it takes the focus
  // when nothing is typed, so a stray Enter cannot delete anything.
  function wsfAsk(o) {
    let box = $('wsf-ask');
    if (!box) {
      box = document.createElement('div');
      box.id = 'wsf-ask';
      box.setAttribute('role', 'dialog');
      box.setAttribute('aria-modal', 'true');
      box.setAttribute('aria-labelledby', 'wsf-ask-title');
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
      t.id = 'wsf-ask-title';
      t.textContent = o.title;
      card.appendChild(t);
      if (o.path) {
        const p = document.createElement('div');
        p.className = 'wsf-path';
        p.dataset.wsf = 'path';
        p.textContent = o.path;
        card.appendChild(p);
      }
      let subEl = null;
      if (o.sub || o.onOpen) {
        subEl = document.createElement('div');
        subEl.className = 'ask-sub';
        subEl.dataset.wsf = 'sub';
        subEl.textContent = o.sub || '';
        card.appendChild(subEl);
      }
      let input = null;
      if (o.input) {
        input = document.createElement('input');
        input.type = 'text';
        input.value = o.input.value || '';
        input.placeholder = o.input.placeholder || '';
        input.setAttribute('aria-label', o.input.label);
        input.setAttribute('autocapitalize', 'off');
        input.setAttribute('autocorrect', 'off');
        input.spellcheck = false;
        card.appendChild(input);
      }
      const note = document.createElement('div');
      note.className = 'wsf-note';
      note.setAttribute('role', 'alert');
      card.appendChild(note);
      const acts = document.createElement('div');
      acts.className = 'wsf-acts';
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.dataset.wsf = 'cancel';
      cancel.textContent = 'Cancel';
      const go = document.createElement('button');
      go.type = 'button';
      go.dataset.wsf = 'go';
      go.className = o.danger ? 'danger' : 'primary';
      go.textContent = o.go;
      if (o.goDisabled) go.disabled = true;
      acts.append(cancel, go);
      card.appendChild(acts);
      box.appendChild(card);
      const done = (v) => {
        box.hidden = true;
        box.textContent = '';
        box.onkeydown = null;
        box.onclick = null;
        if (back && back.isConnected) back.focus({ preventScroll: true });
        resolve(v);
      };
      cancel.onclick = () => done(null);
      go.onclick = () => {
        if (!input) return done(true);
        const v = input.value.trim();
        const why = o.input.check ? o.input.check(v) : '';
        if (why) {
          note.textContent = why;
          input.focus({ preventScroll: true });
          return;
        }
        done(v);
      };
      if (input) {
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            go.click();
          }
        });
      }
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
      (input || cancel).focus({ preventScroll: true });
      // A sheet whose words arrive after it opens (a folder's count)
      // gets two handles: the sub line and the go button. Cancel stays
      // first and focused throughout.
      if (o.onOpen) {
        o.onOpen({
          setSub: (t) => {
            if (subEl) subEl.textContent = t;
          },
          setGo: (enabled) => {
            go.disabled = !enabled;
          },
          isOpen: () => !box.hidden && box.contains(go),
        });
      }
    });
  }

  // A line under the listing's actions for what New file and Upload did.
  // Kept across re-renders: an upload reloads the listing when it ends,
  // and its lines have to survive that.
  let wsfNoteEl = null;
  function wsfNote() {
    if (!wsfNoteEl) {
      wsfNoteEl = document.createElement('div');
      wsfNoteEl.id = 'ws-files-write-note';
      wsfNoteEl.setAttribute('role', 'status');
      wsfNoteEl.setAttribute('aria-live', 'polite');
      wsfNoteEl.style.cssText =
        'font-size:12px;display:flex;flex-direction:column;gap:2px';
    }
    return wsfNoteEl;
  }

  function wsfSetNote(text) {
    const n = wsfNote();
    n.textContent = '';
    if (text) {
      const line = document.createElement('div');
      line.textContent = text;
      n.appendChild(line);
    }
  }

  // The listing's New file and Upload, for the directory it shows.
  function wsfListingActions(dir) {
    const canNew = wsfGate('workspace_file_write');
    const canUp = wsfGate('workspace_file_upload');
    const canDir = wsfDirGate('workspace_directory_create');
    // The folder delete sits in the listing's head, but its outcome is
    // told on the line under the actions, so that line has to be drawn.
    const canDirDel = wsfDirGate('workspace_directory_delete');
    if (!canNew && !canUp && !canDir && !canDirDel) return null;
    const wrap = document.createElement('div');
    wrap.style.cssText = 'display:flex;flex-direction:column;gap:6px';
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px';
    if (canNew) {
      const b = wsfFileButton('New file', () => wsfNewFile(dir));
      b.dataset.wsf = 'new';
      row.appendChild(b);
    }
    if (canDir) {
      const b = wsfFileButton('New folder', () => wsfNewFolder(dir));
      b.dataset.wsf = 'newdir';
      row.appendChild(b);
    }
    if (canUp) {
      const b = wsfFileButton('Upload', () => wsfPickUpload(dir));
      b.dataset.wsf = 'upload';
      row.appendChild(b);
    }
    if (row.childNodes.length) wrap.append(row);
    wrap.append(wsfNote());
    return wrap;
  }

  // New file: ask for a name, create it empty (mode create, which the
  // daemon refuses rather than clobbers when the name is taken), then
  // open it in the editor with the hash the create returned.
  async function wsfNewFile(dir) {
    const name = await wsfAsk({
      title: 'New file',
      path: wsfFullPath(dir) + '/',
      sub: 'An empty file in this folder. It opens in the editor once it exists.',
      input: {
        label: 'File name',
        placeholder: 'notes.md',
        check: (v) =>
          !v
            ? 'Type a name for the file.'
            : v.includes('/')
              ? 'A name, not a path: open the folder first.'
              : v === '.' || v === '..'
                ? 'That is not a file name.'
                : '',
      },
      go: 'Create',
    });
    if (name === null) return;
    const rel = wsFilesJoin(dir, name);
    wsfSetNote('creating ' + rel + '...');
    try {
      const { res, data } = await wsfPost('/rc/workspace/file/write', {
        path: rel,
        content: '',
        mode: 'create',
      });
      if (!res.ok) {
        wsfSetNote(
          data.code === 'file_already_exists'
            ? rel + ' already exists: open it from the list instead'
            : 'not created: ' + wsFilesErrorText(res.status, data),
        );
        return;
      }
      wsfSetNote('created ' + rel);
      void loadWorkspaceFiles(false);
      wsfOpenEditor(rel, '', data.hash);
    } catch (err) {
      wsfSetNote('not created: ' + err.message);
    }
  }

  // Edit: read the file whole, with its hash, and open the editor on it.
  // Refused here, with the reason, when the daemon would not give the
  // whole file in one read or sends no hash to check a save against.
  async function wsfStartEdit(relPath) {
    const status = wsSectionStatusEl('ws-files-file-status');
    status.textContent = 'opening ' + relPath + ' to edit...';
    try {
      const res = await fetch(
        wsTargetQuery(
          '/rc/workspace/file?path=' +
            encodeURIComponent(relPath) +
            '&maxBytes=' +
            WSF_EDIT_MAX_BYTES,
        ),
        { headers: wsfAuth() },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        status.textContent =
          data.code === 'binary_file'
            ? 'not editable here: a binary file'
            : 'cannot edit: ' + wsFilesErrorText(res.status, data);
        return;
      }
      const size = typeof data.sizeBytes === 'number' ? data.sizeBytes : 0;
      if (data.truncated || data.hasMore || size > WSF_EDIT_MAX_BYTES) {
        status.textContent =
          'too large to edit here: ' +
          formatBytes(size) +
          ', the editor takes files up to ' +
          formatBytes(WSF_EDIT_MAX_BYTES);
        return;
      }
      if (typeof data.hash !== 'string' || !data.hash) {
        status.textContent =
          'not editable: this daemon sends no content hash, so a save could not be checked against a change made on the host';
        return;
      }
      status.textContent = '';
      wsfOpenEditor(
        relPath,
        typeof data.content === 'string' ? data.content : '',
        data.hash,
      );
    } catch (err) {
      status.textContent = 'cannot edit: ' + err.message;
    }
  }

  // The open edit: its path, the text as opened (as the field holds it,
  // so a CRLF file does not read as changed the moment it opens), and the
  // hash the daemon checks a save against.
  let wsfEditing = null;

  function wsfEditorEls() {
    let box = $('wsf-editor');
    if (!box) {
      box = document.createElement('div');
      box.id = 'wsf-editor';
      box.setAttribute('role', 'dialog');
      box.setAttribute('aria-modal', 'true');
      box.setAttribute('aria-labelledby', 'wsf-editor-path');
      box.hidden = true;
      const head = document.createElement('div');
      head.className = 'wsf-head';
      const path = document.createElement('div');
      path.className = 'wsf-path';
      path.id = 'wsf-editor-path';
      path.tabIndex = -1;
      const dirty = document.createElement('div');
      dirty.className = 'wsf-dirty';
      dirty.id = 'wsf-editor-dirty';
      head.append(path, dirty);
      const text = document.createElement('textarea');
      text.id = 'wsf-text';
      text.spellcheck = false;
      text.setAttribute('autocapitalize', 'off');
      text.setAttribute('autocorrect', 'off');
      text.setAttribute('autocomplete', 'off');
      text.setAttribute('aria-label', 'File contents');
      text.addEventListener('input', wsfRenderDirty);
      // A standing note under the field (the memory editor's, #123): what a
      // save here does not check. Empty, so hidden, for a file.
      const note = document.createElement('div');
      note.className = 'wsf-status';
      note.id = 'wsf-editor-note';
      const status = document.createElement('div');
      status.className = 'wsf-status';
      status.id = 'wsf-editor-status';
      status.setAttribute('role', 'status');
      status.setAttribute('aria-live', 'polite');
      const foot = document.createElement('div');
      foot.className = 'wsf-foot';
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.id = 'wsf-cancel';
      cancel.textContent = 'Cancel';
      cancel.addEventListener('click', () => void wsfCloseEditor());
      const save = document.createElement('button');
      save.type = 'button';
      save.id = 'wsf-save';
      save.className = 'primary';
      save.textContent = 'Save';
      save.addEventListener('click', () => void wsfSave());
      foot.append(cancel, save);
      box.append(head, text, note, status, foot);
      box.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && $('wsf-ask')?.hidden !== false) {
          e.preventDefault();
          e.stopPropagation();
          void wsfCloseEditor();
        }
      });
      $('app-body').appendChild(box);
    }
    return {
      box,
      path: $('wsf-editor-path'),
      dirty: $('wsf-editor-dirty'),
      text: $('wsf-text'),
      status: $('wsf-editor-status'),
      save: $('wsf-save'),
      cancel: $('wsf-cancel'),
    };
  }

  function wsfDirty() {
    return !!wsfEditing && $('wsf-text').value !== wsfEditing.original;
  }

  function wsfRenderDirty() {
    const d = $('wsf-editor-dirty');
    if (d) d.textContent = wsfDirty() ? 'unsaved changes' : '';
  }

  function wsfEditorStatus(text, tone) {
    const s = $('wsf-editor-status');
    if (!s) return;
    s.textContent = text;
    if (tone) s.dataset.tone = tone;
    else delete s.dataset.tone;
  }

  // `memory` (#123) marks the open text as the workspace's context file:
  // `{cwd, note}`, the workspace it was read from and the standing note.
  // Such a save goes through POST /rc/workspace/memory, not file/write.
  function wsfOpenEditor(path, text, hash, memory) {
    const ed = wsfEditorEls();
    ed.path.textContent = memory ? path + ' (workspace memory)' : path;
    ed.text.value = text;
    wsfEditing = {
      path,
      original: ed.text.value,
      hash,
      saving: false,
      memory: memory || null,
      cwd: ctx.wsTargetCwd || null,
    };
    $('wsf-editor-note').textContent = memory ? memory.note : '';
    wsfEditorStatus('');
    wsfRenderDirty();
    ed.save.disabled = false;
    ed.cancel.disabled = false;
    ed.box.hidden = false;
    // The heading, not the field: focusing the field would raise a
    // phone's keyboard over a file the reader may only want to look at.
    ed.path.focus({ preventScroll: true });
  }

  function wsfHideEditor() {
    const box = $('wsf-editor');
    if (box) box.hidden = true;
    wsfEditing = null;
  }

  // Cancel, Escape: closes, and asks first when there is unsaved text.
  async function wsfCloseEditor() {
    if (!wsfEditing || wsfEditing.saving) return;
    if (wsfDirty()) {
      const ok = await wsfAsk({
        title: 'Discard your changes?',
        path: wsfFullPath(wsfEditing.path),
        sub: 'What you typed has not been saved.',
        go: 'Discard',
        danger: true,
      });
      if (!ok) return;
    }
    wsfHideEditor();
  }

  // Save: the whole text through file/write in replace mode, carrying the
  // hash of the version opened. The daemon compares it under its own lock
  // and answers 409 hash_mismatch when the file changed since, and then
  // nothing is written and the reader's text stays in the field.
  async function wsfSave() {
    const ed = wsfEditorEls();
    const cur = wsfEditing;
    if (!cur || cur.saving) return;
    const text = ed.text.value;
    if (text === cur.original) {
      wsfHideEditor();
      setStatus('no changes to save in ' + cur.path);
      return;
    }
    const size = new Blob([text]).size;
    const limit = attachmentLimit();
    if (size > limit) {
      wsfEditorStatus('Not saved: ' + wsfTooLargeText(cur.path, size, limit), 'error');
      return;
    }
    cur.saving = true;
    ed.save.disabled = true;
    ed.cancel.disabled = true;
    wsfEditorStatus('saving...');
    try {
      if (cur.memory) {
        await wsmSaveMemory(cur, ed, text, size, limit);
        return;
      }
      const { res, data } = await wsfPost('/rc/workspace/file/write', {
        path: cur.path,
        content: text,
        mode: 'replace',
        expectedHash: cur.hash,
        ...(cur.cwd ? { cwd: cur.cwd } : {}),
      });
      if (res.ok) {
        wsfHideEditor();
        setStatus(
          'saved ' +
            cur.path +
            (typeof data.sizeBytes === 'number'
              ? ' (' + formatBytes(data.sizeBytes) + ')'
              : ''),
        );
        void openWorkspaceFile(cur.path);
        return;
      }
      if (data.code === 'hash_mismatch') {
        wsfEditorStatus(
          'Not saved: ' +
            cur.path +
            ' changed on the host after you opened it, and saving would overwrite that change. Your text is still here: copy what you need, then Cancel and open the file again to see the current version.',
          'error',
        );
      } else if (res.status === 413 || data.code === 'file_too_large') {
        wsfEditorStatus(
          'Not saved: ' +
            wsfTooLargeText(
              cur.path,
              size,
              typeof data.maxBytes === 'number' ? data.maxBytes : limit,
            ),
          'error',
        );
      } else if (data.code === 'path_not_found') {
        wsfEditorStatus(
          'Not saved: ' + cur.path + ' is no longer there on the host.',
          'error',
        );
      } else {
        wsfEditorStatus(
          'Not saved: ' + wsFilesErrorText(res.status, data),
          'error',
        );
      }
    } catch (err) {
      wsfEditorStatus('Not saved: ' + err.message, 'error');
    } finally {
      cur.saving = false;
      ed.save.disabled = false;
      ed.cancel.disabled = false;
    }
  }

  // -- Workspace memory write and Reload workspace (#123) ----------------
  // Edit on the workspace's context file (QWEN.md) in the Memory and
  // skills panel, and a Reload workspace row in More's Workspace group.
  // Each is drawn only when this gateway mounts its route (a flag an older
  // gateway omits), this token holds write (remoteControl.writeScope), and
  // the daemon advertises the route's own tag.
  function wsmGate(flag, tag) {
    const rc = ctx.caps && ctx.caps.remoteControl;
    return !!(
      rc &&
      rc[flag] === true &&
      rc.writeScope === true &&
      daemonHasFeature(tag)
    );
  }

  // The daemon's memory write carries no hash and no version, so a save
  // cannot be checked against a change made on the host the way a file
  // save is. The editor says so under the field instead of implying it.
  const WSM_NOTE =
    'Saving replaces the whole file. This daemon does not check whether it changed on the host since you opened it, so a change made there meanwhile is overwritten.';

  // The context file's name relative to the workspace folder it was read
  // from. The daemon lists them at the folder's root, so this is the last
  // segment unless the path says otherwise.
  function wsmRelPath(path, root) {
    const base = typeof root === 'string' ? root.replace(/\/+$/, '') : '';
    if (base && path.startsWith(base + '/')) return path.slice(base.length + 1);
    return path.split('/').filter(Boolean).pop() || path;
  }

  // Under the context-file list: one Edit button for each file in the
  // workspace scope. The global file gets none: this gateway never reads
  // it (src/routes/workspaceContext.ts) and refuses to write it, so there
  // is nothing it could open.
  function wsmDrawEdits(out, st) {
    // The text is read through the file read, so a daemon without that
    // route has nothing for Edit to open.
    if (
      !wsmGate('workspaceMemoryWrite', 'workspace_memory') ||
      !daemonHasFeature('workspace_file_read')
    )
      return;
    const files = (Array.isArray(st.files) ? st.files : []).filter(
      (f) => f && f.scope === 'workspace' && typeof f.path === 'string',
    );
    if (!files.length) return;
    // The workspace this list was read for, kept with each button: the
    // target can change before a button is tapped.
    const cwd = ctx.wsTargetCwd || '';
    const wrap = document.createElement('div');
    wrap.dataset.wsm = 'edits';
    wrap.style.cssText =
      'display:flex;flex-wrap:wrap;gap:8px;margin-top:6px;align-items:center';
    const status = document.createElement('div');
    status.dataset.wsm = 'status';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    status.style.cssText = 'font-size:12px;flex:1 1 100%';
    for (const f of files) {
      const rel = wsmRelPath(f.path, st.workspaceCwd);
      const b = wsfFileButton('Edit ' + rel, () =>
        wsmStartEdit(rel, cwd, status),
      );
      b.dataset.wsm = 'edit';
      wrap.appendChild(b);
    }
    wrap.appendChild(status);
    out.appendChild(wrap);
  }

  // Edit: read the file whole through the sandboxed file read and open
  // the editor on it. Refused here, with the reason, for a file the
  // memory write would not round-trip: the daemon replaces a context file
  // with exactly the text it is sent, as UTF-8 with plain newlines, so a
  // file with a byte order mark, Windows line endings or another encoding
  // would be changed by a save that touched nothing else.
  async function wsmStartEdit(rel, cwd, status) {
    status.textContent = 'opening ' + rel + ' to edit...';
    try {
      const res = await fetch(
        '/rc/workspace/file?path=' +
          encodeURIComponent(rel) +
          '&maxBytes=' +
          WSF_EDIT_MAX_BYTES +
          (cwd ? '&workspace=' + encodeURIComponent(cwd) : ''),
        { headers: wsfAuth() },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        status.textContent =
          data.code === 'binary_file'
            ? 'not editable here: a binary file'
            : 'cannot edit: ' + wsFilesErrorText(res.status, data);
        return;
      }
      const size = typeof data.sizeBytes === 'number' ? data.sizeBytes : 0;
      if (data.truncated || data.hasMore || size > WSF_EDIT_MAX_BYTES) {
        status.textContent =
          'too large to edit here: ' +
          formatBytes(size) +
          ', the editor takes files up to ' +
          formatBytes(WSF_EDIT_MAX_BYTES);
        return;
      }
      if (
        data.bom === true ||
        data.lineEnding === 'crlf' ||
        (typeof data.encoding === 'string' &&
          !/^utf-?8$/i.test(data.encoding))
      ) {
        status.textContent =
          'not editable here: ' +
          rel +
          ' uses ' +
          (data.bom === true
            ? 'a byte order mark'
            : data.lineEnding === 'crlf'
              ? 'Windows line endings'
              : data.encoding) +
          ', which a memory save would not keep';
        return;
      }
      status.textContent = '';
      wsfOpenEditor(
        rel,
        typeof data.content === 'string' ? data.content : '',
        typeof data.hash === 'string' ? data.hash : undefined,
        { cwd, note: WSM_NOTE },
      );
    } catch (err) {
      status.textContent = 'cannot edit: ' + err.message;
    }
  }

  // Save for an open memory edit: the whole text through
  // POST /rc/workspace/memory in replace mode. Called from wsfSave, inside
  // its try, so the buttons come back on whatever happens here.
  async function wsmSaveMemory(cur, ed, text, size, limit) {
    const body = { scope: 'workspace', content: text, mode: 'replace' };
    if (cur.memory.cwd) body.workspace = cur.memory.cwd;
    const res = await fetch('/rc/workspace/memory', {
      method: 'POST',
      headers: wsfAuth({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      wsfHideEditor();
      setStatus(
        data.changed === false
          ? 'no change made to ' + cur.path
          : 'saved ' +
              cur.path +
              (typeof data.bytesWritten === 'number'
                ? ' (' + formatBytes(data.bytesWritten) + ')'
                : ''),
      );
      const kind = document.querySelector('input[name="ctx-kind"]:checked');
      if (kind && kind.value === 'memory') $('ctx-load').click();
      return;
    }
    // Not saved, and the text stays in the field. The daemon's own words
    // come first: they are what a person can act on.
    wsfEditorStatus(
      'Not saved: ' +
        (data.code === 'file_too_large'
          ? wsfTooLargeText(
              cur.path,
              size,
              typeof data.maxBytes === 'number' ? data.maxBytes : limit,
            )
          : wsFilesErrorText(res.status, data)) +
        '. Your text is still here.',
      'error',
    );
  }

  // Reload workspace. The row is More's, so it follows the same pattern as
  // Organize and Sources: hidden unless offered, drawn as More opens.
  let wsmReloadBusy = false;
  function wsmRenderReloadRow() {
    const row = $('more-reload');
    const on = wsmGate('workspaceReload', 'workspace_reload');
    if (row.hidden !== !on) row.hidden = !on;
    if (!on && !wsmReloadBusy) $('more-reload-result').textContent = '';
  }
  new MutationObserver(() => {
    if ($('more-screen').hidden) return;
    // A new visit starts without the last visit's answer.
    if (!wsmReloadBusy) {
      const r = $('more-reload-result');
      r.textContent = '';
      delete r.dataset.tone;
    }
    wsmRenderReloadRow();
  }).observe($('more-screen'), {
    attributes: true,
    attributeFilter: ['hidden'],
  });

  // The daemon's DaemonReloadResponse in words: the settings keys that
  // changed, whether the agent process took them, which conversations
  // were refreshed or skipped, and the daemon's own error when it had one.
  function wsmReloadText(d) {
    const changed = Array.isArray(d.changedKeys) ? d.changedKeys : [];
    const parts = [
      changed.length
        ? 'Reloaded: ' +
          changed.length +
          (changed.length === 1 ? ' setting' : ' settings') +
          ' changed (' +
          changed.join(', ') +
          ')'
        : 'Reloaded: nothing changed',
    ];
    if (d.childReloaded === true) {
      const n = Array.isArray(d.sessionsRefreshed)
        ? d.sessionsRefreshed.length
        : 0;
      const k = Array.isArray(d.sessionsSkipped)
        ? d.sessionsSkipped.length
        : 0;
      parts.push(
        'agent reloaded, ' +
          n +
          (n === 1 ? ' conversation' : ' conversations') +
          ' refreshed' +
          (k ? ', ' + k + ' skipped' : ''),
      );
    } else {
      parts.push('agent not reloaded');
    }
    if (typeof d.childError === 'string' && d.childError)
      parts.push('the agent said: ' + d.childError);
    if (d.runtimeEnvironmentApplied === false)
      parts.push('the environment was not applied to the daemon');
    return parts.join('. ') + '.';
  }

  async function wsmReload() {
    if (wsmReloadBusy) return;
    const ok = await wsfAsk({
      title: 'Reload workspace?',
      path: wsfFullPath('.'),
      sub: "Re-reads this workspace's settings and environment and applies them to its agent and open conversations.",
      go: 'Reload',
    });
    if (!ok) return;
    wsmReloadBusy = true;
    const row = $('more-reload');
    const out = $('more-reload-result');
    row.disabled = true;
    $('more-reload-val').textContent = 'reloading...';
    out.textContent = '';
    delete out.dataset.tone;
    try {
      const { res, data } = await wsfPost('/rc/workspace/reload', {});
      if (res.ok) {
        out.textContent = wsmReloadText(data);
      } else {
        out.textContent = 'Not reloaded: ' + wsFilesErrorText(res.status, data);
        out.dataset.tone = 'error';
      }
    } catch (err) {
      out.textContent = 'Not reloaded: ' + err.message;
      out.dataset.tone = 'error';
    } finally {
      wsmReloadBusy = false;
      row.disabled = false;
      $('more-reload-val').textContent = '';
    }
  }
  $('more-reload').addEventListener('click', () => void wsmReload());

  // Upload: the phone's own picker, then one POST per file, in turn, each
  // with its own progress line. A file over the #196 limit is refused here
  // with the number rather than sent to be refused; one the gateway or
  // the daemon refuses anyway gets the same words with the limit it named.
  let wsfUploadInput = null;
  function wsfPickUpload(dir) {
    if (!wsfUploadInput) {
      wsfUploadInput = document.createElement('input');
      wsfUploadInput.type = 'file';
      wsfUploadInput.multiple = true;
      wsfUploadInput.id = 'ws-files-upload-input';
      wsfUploadInput.hidden = true;
      // Outside the listing body, which every reload empties.
      ($('ws-files') || document.body).appendChild(wsfUploadInput);
    }
    const input = wsfUploadInput;
    input.value = '';
    input.onchange = () => {
      const files = Array.from(input.files || []);
      input.value = '';
      if (files.length) void wsfUploadAll(dir, files);
    };
    input.click();
  }

  function wsfUploadOne(rel, file, onProgress) {
    return new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      xhr.open(
        'POST',
        wsTargetQuery(
          '/rc/workspace/file/upload?path=' + encodeURIComponent(rel),
        ),
      );
      xhr.setRequestHeader('Authorization', 'Bearer ' + token());
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) onProgress(e.loaded, e.total);
      };
      xhr.onload = () => {
        let data = {};
        try {
          data = JSON.parse(xhr.responseText || '{}');
        } catch {
          data = {};
        }
        resolve({
          ok: xhr.status >= 200 && xhr.status < 300,
          status: xhr.status,
          data,
        });
      };
      xhr.onerror = () =>
        resolve({ ok: false, status: 0, data: { error: 'network error' } });
      xhr.send(file);
    });
  }

  async function wsfUploadAll(dir, files) {
    const note = wsfNote();
    note.textContent = '';
    const limit = attachmentLimit();
    for (const file of files) {
      const line = document.createElement('div');
      line.dataset.wsf = 'upload-line';
      note.appendChild(line);
      if (file.size > limit) {
        line.textContent = wsfTooLargeText(file.name, file.size, limit);
        continue;
      }
      const rel = wsFilesJoin(dir, file.name);
      const show = (pct) => {
        line.textContent =
          file.name + ' ' + pct + '% (' + formatBytes(file.size) + ')';
      };
      show(0);
      const r = await wsfUploadOne(rel, file, (loaded, total) =>
        show(total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0),
      );
      if (r.ok) {
        // The daemon never overwrites, so a taken name comes back
        // numbered; say which name the file got.
        const got = typeof r.data.path === 'string' ? r.data.path : rel;
        line.textContent =
          file.name + ' uploaded' + (got !== rel ? ' as ' + got : '');
      } else if (r.status === 413 || r.data.code === 'file_too_large') {
        line.textContent = wsfTooLargeText(
          file.name,
          file.size,
          typeof r.data.maxBytes === 'number' ? r.data.maxBytes : limit,
        );
      } else {
        line.textContent =
          file.name + ': not uploaded, ' + wsFilesErrorText(r.status, r.data);
      }
    }
    void loadWorkspaceFiles(false);
  }

  // Delete: stat first, so the sheet can name the size and refuse a path
  // that is not a regular file (the daemon deletes files only), then a
  // confirmation that names the full path, then the delete itself.
  async function wsfDelete(relPath) {
    const status = wsSectionStatusEl('ws-files-file-status');
    status.textContent = 'checking ' + relPath + '...';
    let size = 0;
    try {
      const res = await fetch(
        wsTargetQuery(
          '/rc/workspace/stat?path=' + encodeURIComponent(relPath),
        ),
        { headers: wsfAuth() },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        status.textContent =
          'cannot delete: ' + wsFilesErrorText(res.status, data);
        return;
      }
      if (data.type && data.type !== 'file') {
        status.textContent =
          relPath + ' is a ' + data.type + ': only files can be deleted here';
        return;
      }
      size = typeof data.sizeBytes === 'number' ? data.sizeBytes : 0;
    } catch (err) {
      status.textContent = 'cannot delete: ' + err.message;
      return;
    }
    status.textContent = '';
    const ok = await wsfAsk({
      title: 'Delete this file?',
      path: wsfFullPath(relPath),
      sub:
        'Size ' +
        formatBytes(size) +
        ' (' +
        size +
        ' bytes). It is removed from the host, not moved to a trash.',
      go: 'Delete',
      danger: true,
    });
    if (!ok) return;
    status.textContent = 'deleting ' + relPath + '...';
    try {
      const { res, data } = await wsfPost('/rc/workspace/file/delete', {
        path: relPath,
      });
      if (!res.ok) {
        status.textContent =
          'not deleted: ' + wsFilesErrorText(res.status, data);
        return;
      }
      const view = $('ws-files-view');
      if (view) view.remove();
      wsfSetNote('deleted ' + relPath);
      setStatus('deleted ' + relPath);
      void loadWorkspaceFiles(false);
    } catch (err) {
      status.textContent = 'not deleted: ' + err.message;
    }
  }

  // New folder: ask for a name, create it in the folder the listing
  // shows, and reload the listing so it appears. The daemon refuses a
  // taken name (409) rather than reusing it, and says so.
  async function wsfNewFolder(dir) {
    const name = await wsfAsk({
      title: 'New folder',
      path: wsfFullPath(dir) + '/',
      sub: 'An empty folder inside this one.',
      input: {
        label: 'Folder name',
        placeholder: 'docs',
        check: (v) =>
          !v
            ? 'Type a name for the folder.'
            : v.includes('/')
              ? 'A name, not a path: open the folder first.'
              : v === '.' || v === '..'
                ? 'That is not a folder name.'
                : '',
      },
      go: 'Create',
    });
    if (name === null) return;
    const rel = wsFilesJoin(dir, name);
    wsfSetNote('creating ' + rel + '...');
    try {
      const { res, data } = await wsfPost('/rc/workspace/directory/create', {
        path: rel,
      });
      if (!res.ok) {
        wsfSetNote(
          data.code === 'file_already_exists'
            ? rel + ' already exists: open it from the list instead'
            : 'not created: ' + wsFilesErrorText(res.status, data),
        );
        return;
      }
      wsfSetNote('created folder ' + rel);
      void loadWorkspaceFiles(false);
    } catch (err) {
      wsfSetNote('not created: ' + err.message);
    }
  }

  // What deleting a folder will take, counted from the listing. The
  // daemon's delete is recursive and nothing at the route says how much
  // that is (stat gives no tree size), so the page walks the folder with
  // the same list route the browser uses, a level at a time, and stats
  // each file for its size. It stops at WSF_WALK_MAX_ENTRIES entries or
  // WSF_WALK_MAX_DEPTH levels and says which, so a count that stopped is
  // never shown as the whole. The listing leaves out what the project's
  // ignore rules hide (node_modules and the like); the delete does not,
  // and the sheet says so rather than implying the count is everything.
  const WSF_WALK_MAX_ENTRIES = 500;
  const WSF_WALK_MAX_DEPTH = 3;
  const WSF_WALK_STAT_PARALLEL = 6;

  async function wsfWalkFolder(root, signal, onProgress) {
    const r = {
      files: 0,
      folders: 0,
      bytes: 0,
      sizeUnknown: 0,
      stopped: '',
      failed: '',
      done: false,
    };
    const queue = [{ path: root, depth: 1 }];
    const total = () => r.files + r.folders;
    try {
      while (queue.length) {
        if (total() >= WSF_WALK_MAX_ENTRIES) {
          r.stopped = 'entries';
          break;
        }
        const { path, depth } = queue.shift();
        const res = await fetch(
          wsTargetQuery('/rc/workspace/list?path=' + encodeURIComponent(path)),
          { headers: wsfAuth(), signal },
        );
        if (!res.ok) {
          const e = await res.json().catch(() => ({}));
          r.failed = wsFilesErrorText(res.status, e);
          break;
        }
        const data = await res.json();
        if (data.truncated && !r.stopped) r.stopped = 'truncated';
        const toStat = [];
        const entries = Array.isArray(data.entries) ? data.entries : [];
        for (const entry of entries) {
          if (!entry || typeof entry.name !== 'string') continue;
          if (total() >= WSF_WALK_MAX_ENTRIES) {
            r.stopped = 'entries';
            break;
          }
          const child = wsFilesJoin(path, entry.name);
          if (entry.kind === 'directory') {
            r.folders++;
            if (depth < WSF_WALK_MAX_DEPTH) {
              queue.push({ path: child, depth: depth + 1 });
            } else if (!r.stopped) {
              r.stopped = 'depth';
            }
          } else {
            r.files++;
            // A link or a special file is counted but not sized: stat
            // would follow a link to something the delete does not touch.
            if (entry.kind === 'file') toStat.push(child);
            else r.sizeUnknown++;
          }
        }
        let next = 0;
        const worker = async () => {
          while (next < toStat.length) {
            const rel = toStat[next++];
            try {
              const sr = await fetch(
                wsTargetQuery('/rc/workspace/stat?path=' + encodeURIComponent(rel)),
                { headers: wsfAuth(), signal },
              );
              const sd = await sr.json().catch(() => ({}));
              if (sr.ok && typeof sd.sizeBytes === 'number') r.bytes += sd.sizeBytes;
              else r.sizeUnknown++;
            } catch (err) {
              if (signal && signal.aborted) throw err;
              r.sizeUnknown++;
            }
          }
        };
        await Promise.all(
          Array.from(
            { length: Math.min(WSF_WALK_STAT_PARALLEL, toStat.length) },
            worker,
          ),
        );
        onProgress(r);
        if (r.stopped === 'entries') break;
      }
    } catch (err) {
      if (signal && signal.aborted) return null;
      r.failed = 'could not read the folder: ' + err.message;
    }
    r.done = true;
    return r;
  }

  function wsfPlural(n, one, many) {
    return n + ' ' + (n === 1 ? one : many);
  }

  // The sheet's words for a count, finished or still running.
  function wsfWalkText(r) {
    const ignoredNote =
      "Files hidden by the project's ignore rules (such as node_modules) are not counted here, and they are deleted too.";
    const trash = 'It is removed from the host, not moved to a trash.';
    if (r.failed) {
      return (
        'Could not count what is inside (' +
        r.failed +
        '), so there is nothing to confirm against. Close this and try again.'
      );
    }
    if (!r.done) {
      const some = r.files + r.folders;
      return some
        ? 'Counting what is inside... ' +
            wsfPlural(r.files, 'file', 'files') +
            ' and ' +
            wsfPlural(r.folders, 'folder', 'folders') +
            ' so far.'
        : 'Counting what is inside...';
    }
    if (!r.stopped && r.files + r.folders === 0) {
      return 'This folder is empty. ' + trash + '\n' + ignoredNote;
    }
    const parts = [];
    const more = r.stopped ? 'More than ' : '';
    parts.push(more + wsfPlural(r.files, 'file', 'files'));
    parts.push(wsfPlural(r.folders, 'folder', 'folders'));
    let line = parts.join(' and ');
    const size = formatBytes(r.bytes) + ' (' + r.bytes + ' bytes)';
    line += r.stopped
      ? ', and more than ' + size + ' in the files counted.'
      : ', ' + size + ' in total.';
    if (r.stopped === 'entries') {
      line +=
        ' Counting stopped at ' +
        WSF_WALK_MAX_ENTRIES +
        ' entries; everything else inside goes too.';
    } else if (r.stopped === 'depth') {
      line +=
        ' Counting stopped ' +
        WSF_WALK_MAX_DEPTH +
        ' levels down; everything deeper goes too.';
    } else if (r.stopped === 'truncated') {
      line +=
        ' The daemon cut a listing short; everything it left out goes too.';
    }
    if (r.sizeUnknown) {
      line +=
        ' The size of ' +
        wsfPlural(r.sizeUnknown, 'item', 'items') +
        ' could not be read.';
    }
    return line + ' ' + trash + '\n' + ignoredNote;
  }

  // Delete a folder: a sheet that names the full path and, once the walk
  // has finished or stopped, what it counted. Delete stays disabled until
  // then, and stays disabled if the count itself failed. Cancel, Escape
  // and the scrim all end the walk. After the delete the browser returns
  // to the parent folder.
  async function wsfDeleteFolder(relPath) {
    const ac = new AbortController();
    let walked = null;
    const ok = await wsfAsk({
      title: 'Delete this folder and everything in it?',
      path: wsfFullPath(relPath),
      sub: wsfWalkText({ files: 0, folders: 0, done: false }),
      go: 'Delete',
      danger: true,
      goDisabled: true,
      onOpen: (api) => {
        void wsfWalkFolder(relPath, ac.signal, (r) => {
          if (api.isOpen()) api.setSub(wsfWalkText(r));
        }).then((r) => {
          if (!r || !api.isOpen()) return;
          walked = r;
          api.setSub(wsfWalkText(r));
          api.setGo(!r.failed);
        });
      },
    });
    ac.abort();
    if (!ok || !walked || walked.failed) return;
    wsfSetNote('deleting ' + relPath + '...');
    try {
      const { res, data } = await wsfPost('/rc/workspace/directory/delete', {
        path: relPath,
      });
      if (!res.ok) {
        wsfSetNote('not deleted: ' + wsFilesErrorText(res.status, data));
        return;
      }
      const view = $('ws-files-view');
      if (view) view.remove();
      ctx.wsFilesPath = wsFilesParent(relPath);
      wsfSetNote('deleted folder ' + relPath);
      setStatus('deleted folder ' + relPath);
      void loadWorkspaceFiles(false);
    } catch (err) {
      wsfSetNote('not deleted: ' + err.message);
    }
  }

  return {
    daemonHasFeature,
    loadWorkspaceFiles,
    wsFilesErrorText,
    wsfAsk,
    wsfFileButton,
    wsmDrawEdits,
    wsmGate,
    wsmReloadText,
  };
  });
})();
