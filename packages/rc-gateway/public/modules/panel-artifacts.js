/* Stored session files (#125), Artifacts sheet (#127), Recap (#124), BTW (#133), and Worktree reset (#134). */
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

  register('artifacts', function (ctx) {
  const {
    $,
    WORKSPACE_THUMB_MIMES,
    clearAssistantFiles,
    convCall,
    daemonHasFeature,
    describeFailure,
    downloadAssistantSpecBytes,
    downloadWorkspaceFileBytes,
    failureDetailLine,
    formatBytes,
    h1Text,
    inferWorkspaceMime,
    loadWorkspaceThumb,
    noteAssistantFilesFromRow,
    openHtmlPreview,
    orgEl,
    pairHtmlArtifactInMap,
    rcDetail,
    registerAssistantFile,
    relativeTime,
    renderSessionMeta,
    scrollTranscript,
    sessionAsstFiles,
    setStatus,
    srcInput,
    startWatch,
    strOr,
    syncSessionMetaForSession,
    toWorkspaceRelPath,
    token,
    transcriptModel,
  } = ctx;

  // #125: what the session's store holds. Read from the daemon rather than
  // from anything on screen, because the pending strip above is only what
  // this page staged. Each entry is the store's own reference, so the name
  // to show is `attachmentId`: the reference has no `name` field
  // (packages/acp-bridge/src/sessionAttachments.ts:840-846).
  let storedNote = '';
  let storedArmed = null;
  // The opened file's object URL. Held so it can be revoked: a blob URL
  // the page drops without revoking keeps the whole file alive for the
  // document's lifetime, and these are up to 8 MiB each.
  let storedPreviewUrl = '';
  let storedPreviewMime = '';
  let storedPreviewNote = '';
  let storedPreviewName = '';

  function assistantStoredList() {
    const uploadedIds = new Set(
      ctx.storedFiles.map((e) => e && e.attachmentId).filter(Boolean),
    );
    const out = [];
    sessionAsstFiles.forEach((entry) => {
      if (!entry || !entry.key) return;
      if (entry.attachmentId && uploadedIds.has(entry.attachmentId)) return;
      out.push(entry);
    });
    return out;
  }

  function renderStored() {
    const box = $('stored');
    const list = $('stored-list');
    if (!box || !list) return;
    const asstList = assistantStoredList();
    const total = ctx.storedFiles.length + asstList.length;
    // #184: Files (n) under the +, counting both uploaded attachments and
    // files sent/produced by the assistant in this conversation.
    $('stored-count').textContent = total ? ' (' + total + ')' : '';
    list.textContent = '';
    for (const entry of ctx.storedFiles) {
      const row = document.createElement('span');
      row.style.display = 'block';
      row.style.marginTop = '4px';
      const label = document.createElement('span');
      label.textContent =
        entry.attachmentId +
        ' (' +
        formatBytes(Number(entry.size) || 0) +
        ', ' +
        entry.type +
        ')';
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.style.marginLeft = '6px';
      if (storedArmed === entry.attachmentId) {
        remove.textContent = 'Confirm remove';
        remove.onclick = () => removeStored(entry);
      } else {
        remove.textContent = 'Remove';
        remove.onclick = () => {
          storedArmed = entry.attachmentId;
          renderStored();
        };
      }
      const open = document.createElement('button');
      open.type = 'button';
      open.style.marginLeft = '6px';
      open.textContent = 'Open';
      open.onclick = () => void openStored(entry);
      row.appendChild(label);
      row.appendChild(open);
      row.appendChild(remove);
      list.appendChild(row);
    }
    for (const entry of asstList) {
      const row = document.createElement('span');
      row.className = 'stored-asst-row';
      row.style.display = 'block';
      row.style.marginTop = '4px';
      const label = document.createElement('span');
      const detailBits = [];
      if (entry.size > 0) detailBits.push(formatBytes(entry.size));
      detailBits.push(
        'assistant' +
          (entry.kind && entry.kind !== 'file' ? ' \u00b7 ' + entry.kind : ''),
      );
      label.textContent =
        (entry.name || entry.workspacePath || 'file') +
        ' (' +
        detailBits.join(', ') +
        ')';
      row.appendChild(label);
      const open = document.createElement('button');
      open.type = 'button';
      open.style.marginLeft = '6px';
      open.textContent = 'Open';
      open.onclick = () => void openStoredAssistant(entry);
      row.appendChild(open);
      const dl = document.createElement('button');
      dl.type = 'button';
      dl.style.marginLeft = '6px';
      dl.textContent = 'Download';
      dl.onclick = () => void downloadStoredAssistant(entry);
      row.appendChild(dl);
      if (entry.artifactId && artifactsWritable()) {
        const armKey = 'art:' + entry.artifactId;
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.style.marginLeft = '6px';
        if (storedArmed === armKey) {
          remove.textContent = 'Confirm remove';
          remove.onclick = () => void removeStoredArtifact(entry);
        } else {
          remove.textContent = 'Remove';
          remove.onclick = () => {
            storedArmed = armKey;
            renderStored();
          };
        }
        row.appendChild(remove);
      }
      list.appendChild(row);
    }
    const effectiveNote =
      storedNote === 'nothing stored yet' && asstList.length > 0
        ? ''
        : storedNote;
    $('stored-note').textContent = effectiveNote;
  }

  function dropStoredPreview() {
    if (storedPreviewUrl) {
      URL.revokeObjectURL(storedPreviewUrl);
      storedPreviewUrl = '';
    }
    storedPreviewMime = '';
    storedPreviewNote = '';
    storedPreviewName = '';
  }

  function renderStoredPreview() {
    const box = $('stored-preview');
    if (!box) return;
    box.textContent = '';
    if (!storedPreviewUrl && !storedPreviewNote) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    if (storedPreviewNote) {
      const waiting = document.createElement('span');
      waiting.textContent = storedPreviewNote;
      box.appendChild(waiting);
      return;
    }
    // Only an image is drawn. Anything else gets a link rather than being
    // put in the document: the bytes are a file someone uploaded, and
    // injecting them would run whatever they turn out to be. The mime the
    // READ answers with decides, not the list's, because the route note
    // says that field is the daemon's own account of what it stored.
    if (storedPreviewMime.indexOf('image/') === 0) {
      const img = document.createElement('img');
      img.src = storedPreviewUrl;
      img.alt = storedPreviewName;
      // Bounded against the box, not the viewport: the box already scrolls,
      // and an image sized to its own pixels is how a bounded panel stops
      // being one.
      img.style.maxWidth = '100%';
      img.style.maxHeight = '110px';
      img.style.display = 'block';
      img.style.marginTop = '4px';
      box.appendChild(img);
      return;
    }
    const link = document.createElement('a');
    link.href = storedPreviewUrl;
    link.download = storedPreviewName;
    link.textContent = 'Save ' + storedPreviewName;
    link.style.display = 'inline-block';
    link.style.marginTop = '4px';
    box.appendChild(link);
  }

  async function openStored(entry) {
    // Snapshot before the first await, for the reason the list above
    // gives: a switch during the fetch must not paint a file from the
    // conversation that was left.
    const id = ctx.watchedSessionId;
    if (!id) return;
    dropStoredPreview();
    storedPreviewNote = 'opening…';
    renderStoredPreview();
    let res;
    try {
      res = await fetch(
        '/session/' +
          encodeURIComponent(id) +
          '/attachments/' +
          encodeURIComponent(entry.attachmentId),
        { headers: { Authorization: 'Bearer ' + token() } },
      );
    } catch (e) {
      if (ctx.watchedSessionId !== id) return;
      storedPreviewNote = describeFailure(null, null, {
        did: 'opening a stored file',
        err: e,
      });
      renderStoredPreview();
      return;
    }
    const body = await res.json().catch(() => null);
    if (ctx.watchedSessionId !== id) return;
    if (!res.ok || !body || typeof body.data !== 'string') {
      storedPreviewNote = describeFailure(res, body, 'opening a stored file');
      renderStoredPreview();
      return;
    }
    let bytes;
    try {
      bytes = Uint8Array.from(atob(body.data), (c) => c.charCodeAt(0));
    } catch {
      // The daemon answers base64, so this is the store's data being
      // unreadable rather than anything the caller can fix.
      storedPreviewNote = 'the stored bytes did not decode';
      renderStoredPreview();
      return;
    }
    const mime =
      typeof body.mimeType === 'string' && body.mimeType.length > 0
        ? body.mimeType
        : 'application/octet-stream';
    // #173: the blob lives on the gateway's origin, so a type a tab will
    // run (html, svg, xml) would run an uploaded file with this page's
    // storage. Only a raster image keeps its type; everything else is
    // served as bytes, as the Artifacts Open (artOpen) does.
    const blobType = /^image\/(png|jpeg|gif|webp|bmp|avif)$/i.test(mime)
      ? mime.toLowerCase()
      : 'application/octet-stream';
    const url = URL.createObjectURL(new Blob([bytes], { type: blobType }));
    if (storedPreviewUrl) URL.revokeObjectURL(storedPreviewUrl);
    storedPreviewUrl = url;
    storedPreviewMime = blobType;
    storedPreviewName = entry.attachmentId;
    storedPreviewNote = '';
    renderStoredPreview();
  }

  async function openStoredAssistant(entry) {
    const id = ctx.watchedSessionId;
    if (!id || !entry) return;
    if (entry.attachmentId) {
      return openStored({ attachmentId: entry.attachmentId });
    }
    dropStoredPreview();
    storedPreviewNote = 'opening…';
    renderStoredPreview();
    if (entry.workspacePath) {
      const ext = entry.workspacePath.split('.').pop().toLowerCase();
      const rasterMime = WORKSPACE_THUMB_MIMES[ext] || '';
      if (rasterMime) {
        const thumb = await loadWorkspaceThumb(entry.workspacePath);
        if (ctx.watchedSessionId !== id) return;
        if (!thumb || !thumb.url) {
          storedPreviewNote = 'could not preview ' + (entry.name || entry.workspacePath);
          renderStoredPreview();
          return;
        }
        const res = await fetch(thumb.url).catch(() => null);
        const blob = res ? await res.blob().catch(() => null) : null;
        if (ctx.watchedSessionId !== id || !blob) return;
        storedPreviewUrl = URL.createObjectURL(blob);
        storedPreviewMime = rasterMime;
        storedPreviewName = entry.name || entry.workspacePath;
        storedPreviewNote = '';
        renderStoredPreview();
        return;
      }
      const r = await downloadWorkspaceFileBytes(
        entry.workspacePath,
        entry.name,
      );
      if (ctx.watchedSessionId !== id) return;
      storedPreviewNote = r.ok
        ? 'Downloaded ' + r.name
        : 'Open failed: ' + r.error;
      renderStoredPreview();
      return;
    }
    if (typeof entry.data === 'string' && entry.data) {
      try {
        const bytes = Uint8Array.from(atob(entry.data), (c) =>
          c.charCodeAt(0),
        );
        const mime = /^image\/(png|jpeg|gif|webp|bmp|avif)$/i.test(
          entry.mimeType || '',
        )
          ? entry.mimeType.toLowerCase()
          : 'application/octet-stream';
        storedPreviewUrl = URL.createObjectURL(
          new Blob([bytes], { type: mime }),
        );
        storedPreviewMime = mime;
        storedPreviewName = entry.name || 'file';
        storedPreviewNote = '';
        renderStoredPreview();
        return;
      } catch {
        storedPreviewNote = 'the file bytes did not decode';
        renderStoredPreview();
        return;
      }
    }
    const r = await downloadAssistantSpecBytes(entry);
    if (ctx.watchedSessionId !== id) return;
    storedPreviewNote = r.ok
      ? 'Downloaded ' + r.name
      : 'Open failed: ' + r.error;
    renderStoredPreview();
  }

  async function downloadStoredAssistant(entry) {
    const id = ctx.watchedSessionId;
    if (!id || !entry) return;
    storedPreviewNote = 'downloading ' + (entry.name || 'file') + '…';
    renderStoredPreview();
    const r = await downloadAssistantSpecBytes(entry);
    if (ctx.watchedSessionId !== id) return;
    storedPreviewNote = r.ok
      ? 'Downloaded ' +
        r.name +
        (r.sizeBytes > 0 ? ' (' + formatBytes(r.sizeBytes) + ')' : '')
      : 'Download failed: ' + r.error;
    renderStoredPreview();
  }

  async function removeStoredArtifact(entry) {
    storedArmed = null;
    const id = ctx.watchedSessionId;
    if (!id || !entry || !entry.artifactId) return;
    const r = await convCall(
      '/session/' +
        encodeURIComponent(id) +
        '/artifacts/' +
        encodeURIComponent(entry.artifactId),
      { method: 'DELETE' },
    );
    if (ctx.watchedSessionId !== id) return;
    if (!r.ok) {
      storedNote = artRefusalText(r);
      renderStored();
      return;
    }
    sessionAsstFiles.delete(entry.key);
    transcriptModel.removeAssistantFile(entry.key);
    storedNote = '';
    renderStored();
  }

  function artifactToFileSpec(a) {
    if (!a || typeof a !== 'object') return null;
    if (artHasWorkspaceFile(a)) {
      const rel = toWorkspaceRelPath(a.workspacePath) || strOr(a.workspacePath, '');
      if (!rel) return null;
      return {
        key: 'ws:' + rel,
        artifactId: strOr(a.id, ''),
        toolCallId: strOr(a.toolCallId, ''),
        name: artTitle(a),
        workspacePath: rel,
        mimeType: inferWorkspaceMime(rel, strOr(a.mimeType, '')),
        size:
          typeof a.sizeBytes === 'number' && a.sizeBytes >= 0
            ? a.sizeBytes
            : 0,
        kind: strOr(a.kind, 'file'),
      };
    }
    if (artIsSnapshot(a)) {
      const aid = strOr(a.id, '');
      if (!aid) return null;
      return {
        key: 'art:' + aid,
        artifactId: aid,
        snapshotId: aid,
        toolCallId: strOr(a.toolCallId, ''),
        name: artTitle(a),
        mimeType: 'text/html',
        size:
          typeof a.sizeBytes === 'number' && a.sizeBytes >= 0
            ? a.sizeBytes
            : 0,
        kind: 'html',
      };
    }
    return null;
  }

  async function loadStored() {
    // Snapshot the conversation, because every write below happens after an
    // await. syncStoredForSession clears and refetches on a switch but cannot
    // cancel this request, so without the guard two loads race and the later
    // arrival wins: A's names painted under B. Same guard the frame handler
    // applies to a late frame.
    const id = ctx.watchedSessionId;
    if (!id) {
      storedNote = 'watch a session first';
      ctx.storedFiles = [];
      renderStored();
      return;
    }
    const artPromise = artifactsOn()
      ? convCall('/session/' + encodeURIComponent(id) + '/artifacts').catch(
          () => null,
        )
      : Promise.resolve(null);
    let res;
    try {
      res = await fetch(
        '/session/' + encodeURIComponent(id) + '/attachments',
        { headers: { Authorization: 'Bearer ' + token() } },
      );
    } catch (e) {
      if (ctx.watchedSessionId !== id) return;
      storedNote = describeFailure(null, null, {
        did: 'listing the stored files',
        err: e,
      });
      ctx.storedFiles = [];
      renderStored();
      return;
    }
    const [body, artRes] = await Promise.all([
      res.json().catch(() => null),
      artPromise,
    ]);
    if (ctx.watchedSessionId !== id) return;
    if (artRes && artRes.ok && Array.isArray(artRes.body.artifacts)) {
      for (const a of artRes.body.artifacts) {
        if (!a || (a.source !== 'tool' && a.source !== 'hook')) continue;
        const rawSpec = artifactToFileSpec(a);
        if (rawSpec) {
          const spec = pairHtmlArtifactInMap(
            rawSpec,
            sessionAsstFiles,
            transcriptModel,
          );
          registerAssistantFile(spec, false);
        }
      }
    }
    if (!res.ok || !body || !Array.isArray(body.attachments)) {
      storedNote = describeFailure(res, body, 'listing the stored files');
      ctx.storedFiles = [];
      renderStored();
      return;
    }
    ctx.storedFiles = body.attachments;
    storedNote =
      ctx.storedFiles.length === 0 && assistantStoredList().length === 0
        ? 'nothing stored yet'
        : '';
    storedArmed = null;
    dropStoredPreview();
    renderStoredPreview();
    renderStored();
  }

  // The panel names a conversation, so it goes with it, on the same ordering
  // the queue strip and the paging control use: touched after watchedSessionId
  // changes, or the rows get drawn against the session being left. Refetched
  // only when the reader is already looking at it, because the list is the
  // daemon's answer and nobody else asked for it.
  function syncStoredForSession(switching, keepWarm) {
    ctx.storedFiles = [];
    if (!keepWarm) {
      clearAssistantFiles();
      if (!switching) {
        for (const item of transcriptModel.items) {
          noteAssistantFilesFromRow(item);
        }
      }
    }
    storedNote = '';
    storedArmed = null;
    // Revoked rather than cleared, and before the switch is drawn: the
    // open file belongs to the conversation being left.
    dropStoredPreview();
    renderStoredPreview();
    const box = $('stored');
    if (box && !box.hidden) void loadStored();
    else renderStored();
  }

  async function removeStored(entry) {
    storedArmed = null;
    // The delete is aimed at the conversation the row was drawn against, and
    // the note below is about that row, so both are guarded by the same
    // snapshot rather than read live after the await.
    const id = ctx.watchedSessionId;
    let res;
    try {
      res = await fetch(
        '/session/' +
          encodeURIComponent(id) +
          '/attachments/' +
          encodeURIComponent(entry.attachmentId),
        { method: 'DELETE', headers: { Authorization: 'Bearer ' + token() } },
      );
    } catch (e) {
      if (ctx.watchedSessionId !== id) return;
      storedNote = describeFailure(null, null, {
        did: 'removing a stored file',
        err: e,
      });
      renderStored();
      return;
    }
    const body = await res.json().catch(() => null);
    if (ctx.watchedSessionId !== id) return;
    if (!res.ok || !body) {
      storedNote = describeFailure(res, body, 'removing a stored file');
      renderStored();
      return;
    }
    // `removed: false` is the daemon answering that the id matched nothing,
    // not a refusal, so the row goes either way and the note says which.
    ctx.storedFiles = ctx.storedFiles.filter((e) => e !== entry);
    storedNote =
      body.removed === false ? entry.attachmentId + ' was already gone' : '';
    renderStored();
  }

  $('stored-toggle').onclick = async () => {
    const box = $('stored');
    if (!box) return;
    const opening = box.hidden;
    box.hidden = !opening;
    $('stored-toggle').setAttribute('aria-expanded', opening ? 'true' : 'false');
    if (opening) await loadStored();
  };

  // -- Session artifacts (#127) ----------------------------------------
  // What the session PRODUCED, in a sheet of its own opened by the
  // Artifacts pill beside Files (the user's option 2 on #127), rather
  // than rows in the Files box. Tapping a row shows where the artifact is
  // and what can be done with it. A row never draws one: the only body
  // this family serves is a saved webpage, HTML that came off the open
  // web, and this origin holds the operator's token and sets no
  // Content-Security-Policy. Open hands it to the browser as a download.
  const artSheet = {
    open: false,
    opener: null,
    sid: null,
    rows: null, // null while the first read is out
    listNote: '',
    sel: null, // the row whose actions are showing
    busy: false,
    note: '',
    tone: '',
    gen: 0, // bumped on open and close: an answer for an older sheet is dropped
    reads: 0, // only the newest list read paints
    refresh: null, // the artifact_changed re-read, coalesced
  };
  // One object URL at a time, revoked before the next Open. These are
  // saved webpages, up to the daemon's own size, and a URL per press is a
  // leak the page cannot see.
  let artifactSaveUrl = '';

  // The gates. The pill needs the read pair, which the gateway reports
  // as `sessionArtifacts`, so a page served to an older gateway shows no
  // control. Open needs the content read's own scope, WRITE, which a
  // reader lacks. Add and Remove need the mutation pair (#128) and WRITE.
  // A share link holds no WRITE and its guest page has no sheet.
  function artifactsOn() {
    const rc = ctx.caps && ctx.caps.remoteControl;
    return !!(rc && rc.sessionArtifacts === true);
  }
  function artifactsCanOpen() {
    const rc = ctx.caps && ctx.caps.remoteControl;
    return !!(rc && rc.writeScope === true);
  }
  function artifactsWritable() {
    const rc = ctx.caps && ctx.caps.remoteControl;
    return !!(
      rc &&
      rc.sessionArtifactWrites === true &&
      rc.writeScope === true
    );
  }
  function syncArtifactsControl() {
    const on = artifactsOn();
    for (const id of ['artifacts-toggle', 'more-artifacts-open']) {
      const b = $(id);
      if (b && b.hidden !== !on) b.hidden = !on;
    }
  }
  // The pill is behind the +, so it is settled as the tools open.
  new MutationObserver(() => {
    if (!$('h1-tools').hidden) syncArtifactsControl();
  }).observe($('h1-tools'), { attributes: true, attributeFilter: ['hidden'] });

  // A saved webpage: the artifact tool's snapshot, the one thing the
  // content read serves. The daemon's own test (getWebPreviewSnapshotId)
  // starts from kind html in published storage, a storage only that tool
  // may write, so nothing else is offered Open.
  function artIsSnapshot(a) {
    return a.kind === 'html' && a.storage === 'published';
  }
  function artHasWorkspaceFile(a) {
    return !!(
      a &&
      !artIsSnapshot(a) &&
      strOr(a.workspacePath, '') &&
      a.status !== 'missing'
    );
  }
  function artifactsCanDownloadFile() {
    return daemonHasFeature('workspace_file_read');
  }
  const ART_KINDS = {
    html: 'web page',
    link: 'link',
    file: 'file',
    image: 'image',
    video: 'video',
    audio: 'audio',
    pdf: 'PDF',
    notebook: 'notebook',
    document: 'document',
    other: 'other',
  };
  // The kind union is open (KnownDaemonSessionArtifactKind plus
  // OpenStringUnion), so a kind this page has never heard of keeps the
  // daemon's own word rather than being dropped or relabeled.
  function artKind(a) {
    if (artIsSnapshot(a)) return 'saved webpage';
    const k = strOr(a.kind, 'artifact');
    return Object.prototype.hasOwnProperty.call(ART_KINDS, k) ? ART_KINDS[k] : k;
  }
  // Who recorded it, from the daemon's `source`. A client is any app
  // attached to the daemon, this gateway among them: the list does not
  // say which (the client id stays on the daemon).
  function artWho(a) {
    if (a.source === 'tool') return 'by the model';
    if (a.source === 'hook') {
      const ev = strOr(a.hookEventName, '');
      return ev ? 'by a ' + ev + ' hook' : 'by a hook';
    }
    if (a.source === 'client') return 'added by an app';
    return '';
  }
  function artTitle(a) {
    const t = strOr(a.title, '');
    if (t) return t;
    const p = strOr(a.workspacePath, '');
    if (p) return p.replace(/\/+$/, '').split('/').pop() || p;
    return String(a.id || '(untitled)');
  }
  // Where it is, in words: a link openable in a new tab (another origin,
  // no opener), a path in the folder, or the daemon's own copy.
  function artWhere(a) {
    if (artIsSnapshot(a)) return { text: 'A copy of the page as it was saved, kept by the daemon.' };
    const p = strOr(a.workspacePath, '');
    if (p) return { text: p };
    const u = strOr(a.url, '');
    if (u) {
      try {
        const parsed = new URL(u);
        if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
          return { text: u, href: parsed.href };
        }
      } catch {
        /* drawn as text */
      }
      return { text: u };
    }
    return { text: '' };
  }

  function renderArtSheet() {
    if (!artSheet.open) return;
    const canOpen = artifactsCanOpen();
    const canDownload = artifactsCanDownloadFile();
    const writable = artifactsWritable();
    const list = $('art-list');
    // A re-render replaces the rows; the control that had focus gets it
    // back, so a tap on a row does not drop a keyboard reader at the top.
    const had = document.activeElement;
    const keep =
      had && list.contains(had) && had.dataset && had.dataset.id
        ? { id: had.dataset.id, cls: had.classList[had.classList.length - 1] }
        : null;
    list.textContent = '';
    for (const a of artSheet.rows || []) {
      if (!a || typeof a.id !== 'string') continue;
      const title = artTitle(a);
      const shown = artSheet.sel === a.id;
      const li = orgEl('li', 'art-row');
      li.dataset.id = a.id;
      const head = orgEl('button', 'art-hd');
      head.type = 'button';
      head.dataset.id = a.id;
      head.setAttribute('aria-expanded', String(shown));
      head.appendChild(orgEl('span', 'art-t', title));
      const line = orgEl('span', 'art-l');
      line.appendChild(orgEl('span', 'art-k', artKind(a)));
      const bits = [];
      if (typeof a.sizeBytes === 'number' && Number.isFinite(a.sizeBytes) && a.sizeBytes >= 0) {
        bits.push(formatBytes(a.sizeBytes));
      }
      const when = typeof a.createdAt === 'string' ? relativeTime(a.createdAt) : '';
      if (when) bits.push(when);
      const who = artWho(a);
      if (who) bits.push(who);
      // A missing or changed one says so; available is the quiet case.
      const st = strOr(a.status, '');
      if (st && st !== 'available') bits.push(st);
      if (bits.length) line.appendChild(document.createTextNode(bits.join(' · ')));
      head.appendChild(line);
      li.appendChild(head);
      if (shown) {
        const d = orgEl('div', 'art-d');
        const w = artWhere(a);
        if (w.href) {
          const p = orgEl('p', 'art-w');
          const link = orgEl('a', null, w.text);
          link.href = w.href;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          p.appendChild(link);
          d.appendChild(p);
        } else if (w.text) {
          d.appendChild(orgEl('p', 'art-w', w.text));
        }
        const desc = strOr(a.description, '');
        if (desc) d.appendChild(orgEl('p', 'art-desc', desc));
        const acts = orgEl('div', 'art-acts');
        const isHtmlArt =
          artIsSnapshot(a) ||
          (artHasWorkspaceFile(a) &&
            /\.html?$/i.test(strOr(a.workspacePath, '')));
        const canPreviewHtml =
          isHtmlArt && (artIsSnapshot(a) ? canOpen : canDownload);
        if (canPreviewHtml) {
          const pv = orgEl('button', 'cv-btn art-preview', 'Preview');
          pv.type = 'button';
          pv.dataset.id = a.id;
          pv.disabled = artSheet.busy;
          pv.setAttribute('aria-label', 'Preview ' + title);
          acts.appendChild(pv);
        }
        if (artIsSnapshot(a) && canOpen) {
          const open = orgEl('button', 'cv-btn art-open', 'Open');
          open.type = 'button';
          open.dataset.id = a.id;
          open.disabled = artSheet.busy;
          open.setAttribute('aria-label', 'Open ' + title + ' as a download');
          acts.appendChild(open);
        }
        if (artHasWorkspaceFile(a) && canDownload) {
          const dl = orgEl('button', 'cv-btn art-dl', 'Download');
          dl.type = 'button';
          dl.dataset.id = a.id;
          dl.disabled = artSheet.busy;
          dl.setAttribute('aria-label', 'Download ' + title);
          acts.appendChild(dl);
        }
        // Every row, for a token that can write: whether this client may
        // remove it is the daemon's call (a tool or hook artifact, yes;
        // another client's, no), and the list does not carry the owner.
        if (writable) {
          const rm = orgEl('button', 'cv-btn art-rm', 'Remove');
          rm.type = 'button';
          rm.dataset.id = a.id;
          rm.disabled = artSheet.busy;
          rm.setAttribute('aria-label', 'Remove ' + title);
          acts.appendChild(rm);
        }
        if (acts.childNodes.length) d.appendChild(acts);
        if (artIsSnapshot(a) && !canOpen) {
          d.appendChild(orgEl('p', 'art-why', 'Opening a saved webpage needs a token that can write.'));
        }
        li.appendChild(d);
      }
      list.appendChild(li);
    }
    if (keep) {
      const back = list.querySelector(
        'button.' + keep.cls + '[data-id="' + CSS.escape(keep.id) + '"]',
      );
      if (back) back.focus({ preventScroll: true });
    }
    h1Text(
      $('art-list-note'),
      artSheet.rows === null
        ? artSheet.listNote || 'Reading the artifacts...'
        : artSheet.listNote || (artSheet.rows.length ? '' : 'Nothing produced yet.'),
    );
    $('art-add').hidden = !writable;
    $('art-add-btn').disabled = artSheet.busy;
    const note = $('art-note');
    h1Text(note, artSheet.note);
    if (artSheet.tone) note.dataset.tone = artSheet.tone;
    else delete note.dataset.tone;
  }
  async function artRead() {
    const gen = artSheet.gen;
    const seq = (artSheet.reads += 1);
    const sid = artSheet.sid;
    const r = await convCall('/session/' + encodeURIComponent(sid) + '/artifacts');
    if (gen !== artSheet.gen || seq !== artSheet.reads || !artSheet.open) return;
    if (r.ok && Array.isArray(r.body.artifacts)) {
      artSheet.rows = r.body.artifacts;
      artSheet.listNote = '';
      if (artSheet.sel && !artSheet.rows.some((a) => a && a.id === artSheet.sel)) {
        artSheet.sel = null;
      }
    } else if (!r.ok) {
      artSheet.listNote =
        r.code === 'session_not_loaded'
          ? r.error || 'Open this conversation before reading its artifacts.'
          : r.code === 'session_not_found'
            ? 'The daemon does not have this conversation open.'
            : 'The artifacts could not be read: ' + rcDetail(r);
    }
    renderArtSheet();
  }
  function openArtSheet() {
    if (!artifactsOn() || !ctx.watchedSessionId) return;
    artSheet.gen += 1;
    if (!artSheet.open) {
      artSheet.opener = document.activeElement;
      artSheet.open = true;
      $('art-sheet').hidden = false;
      $('artifacts-toggle').setAttribute('aria-expanded', 'true');
    }
    artSheet.sid = ctx.watchedSessionId;
    artSheet.rows = null;
    artSheet.listNote = '';
    artSheet.sel = null;
    artSheet.busy = false;
    artSheet.note = '';
    artSheet.tone = '';
    $('art-where').value = '';
    $('art-name').value = '';
    renderArtSheet();
    void artRead();
    $('art-close').focus({ preventScroll: true });
  }
  function closeArtSheet(refocus) {
    if (!artSheet.open) return;
    artSheet.open = false;
    artSheet.gen += 1;
    clearTimeout(artSheet.refresh);
    artSheet.refresh = null;
    $('art-sheet').hidden = true;
    $('artifacts-toggle').setAttribute('aria-expanded', 'false');
    const back = artSheet.opener;
    artSheet.opener = null;
    if (refocus && back && back.isConnected) back.focus({ preventScroll: true });
  }
  // The sheet names the conversation it was opened in, so a switch shuts it.
  function syncArtifactsForSession() {
    if (artSheet.open && artSheet.sid !== ctx.watchedSessionId) closeArtSheet(false);
    if (typeof syncSessionMetaForSession === 'function') {
      syncSessionMetaForSession();
    }
  }
  // The daemon announces each change on the conversation's stream
  // (`artifact_changed`, DaemonArtifactChangedData). An open sheet
  // re-reads its list for it, once per burst: a turn that saves several
  // pages sends several, and a replay sends them all again.
  function noteArtifactChanged(data, sentAt) {
    const sid = data && typeof data.sessionId === 'string' ? data.sessionId : null;
    if (sid && ctx.watchedSessionId && sid !== ctx.watchedSessionId) return;
    const change = data && data.change && typeof data.change === 'object' ? data.change : null;
    if (change && ctx.watchedSessionId && (!sid || sid === ctx.watchedSessionId)) {
      if (change.action === 'removed') {
        const goneSpec = change.artifact ? artifactToFileSpec(change.artifact) : null;
        const goneId = strOr(change.artifactId, '');
        if (goneSpec) {
          sessionAsstFiles.delete(goneSpec.key);
          transcriptModel.removeAssistantFile(goneSpec.key);
        }
        if (goneId) {
          sessionAsstFiles.forEach((v, k) => {
            if (v && v.artifactId === goneId) sessionAsstFiles.delete(k);
          });
          transcriptModel.removeAssistantFile('art:' + goneId);
          transcriptModel.removeAssistantFile(goneId);
        }
        renderStored();
      } else if (
        (change.action === 'created' || change.action === 'updated') &&
        change.artifact &&
        (change.artifact.source === 'tool' || change.artifact.source === 'hook')
      ) {
        const rawSpec = artifactToFileSpec(change.artifact);
        if (rawSpec) {
          const spec = pairHtmlArtifactInMap(
            rawSpec,
            sessionAsstFiles,
            transcriptModel,
          );
          registerAssistantFile(spec, true);
          transcriptModel.upsertAssistantFile(spec, sentAt);
          scrollTranscript();
        }
      }
    }
    if (!artSheet.open) return;
    if (sid && sid !== artSheet.sid) return;
    clearTimeout(artSheet.refresh);
    artSheet.refresh = setTimeout(() => {
      artSheet.refresh = null;
      if (artSheet.open) void artRead();
    }, 250);
  }

  // The file the download is saved as. The daemon's Content-Disposition
  // names it (saved-webpage.html); its extension is kept and the title,
  // folded to a safe name, takes the stem, so two saved pages do not both
  // arrive as saved-webpage.html. The title is the producer's text and is
  // not trusted as a path: separators and control characters are folded.
  function artFileName(a, disposition) {
    const m = /filename="([^"]*)"/i.exec(disposition || '');
    const given = m ? m[1].replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_') : '';
    const dot = given.lastIndexOf('.');
    const ext = dot > 0 ? given.slice(dot).replace(/[^.\w-]/g, '') : '';
    const stem = artTitle(a)
      .replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_')
      .replace(/^[.\s]+/, '')
      .slice(0, 80)
      .trim();
    if (!stem) return given || 'artifact' + ext;
    return ext && stem.toLowerCase().endsWith(ext.toLowerCase()) ? stem : stem + ext;
  }
  function artOpenRefusal(status, e) {
    // The daemon's own pair for a snapshot that is gone or has changed,
    // relayed by the gateway: its words, as it sent them.
    if (e && e.error === 'artifact_snapshot_unavailable') {
      return typeof e.message === 'string' && e.message
        ? e.message
        : 'Saved webpage version is missing or has changed.';
    }
    if (e && e.code === 'artifact_snapshot_unsupported') return 'This daemon cannot read saved webpages.';
    if (e && e.code === 'session_not_loaded') return e.error || 'Open this conversation before reading its artifacts.';
    if (status === 403) return 'Opening a saved webpage needs a token that can write.';
    // #211: status, code and message, not whichever of them came first.
    return 'Not opened: ' + failureDetailLine({ status }, e);
  }
  // Open. The text never enters this document and is never navigated to
  // as HTML: a blob: URL takes this page's origin, so an HTML blob opened
  // in a tab would run its scripts beside the token. The bytes go into a
  // blob typed as a byte stream and are handed to the browser as a
  // download (the `download` attribute, the disposition the daemon set),
  // so even a stray navigation to the object URL downloads rather than
  // renders. The saved file opens later from the downloads, outside
  // this origin.
  async function artOpen(id) {
    const a = (artSheet.rows || []).find((x) => x && x.id === id);
    if (!a || artSheet.busy) return;
    const title = artTitle(a);
    const gen = artSheet.gen;
    const sid = artSheet.sid;
    artSheet.busy = true;
    artSheet.note = 'Opening ' + title + '...';
    artSheet.tone = '';
    renderArtSheet();
    let res;
    let bytes;
    try {
      res = await fetch(
        '/session/' + encodeURIComponent(sid) + '/artifacts/' + encodeURIComponent(id) + '/content',
        { headers: { Authorization: 'Bearer ' + token() } },
      );
      bytes = res.ok ? await res.arrayBuffer() : null;
    } catch (e) {
      if (gen !== artSheet.gen || !artSheet.open) return;
      artSheet.busy = false;
      artSheet.note = describeFailure(null, null, {
        did: 'opening ' + title,
        err: e,
      });
      artSheet.tone = 'err';
      renderArtSheet();
      return;
    }
    if (gen !== artSheet.gen || !artSheet.open) return;
    artSheet.busy = false;
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      if (gen !== artSheet.gen || !artSheet.open) return;
      artSheet.note = artOpenRefusal(res.status, e);
      artSheet.tone = 'err';
      renderArtSheet();
      return;
    }
    const name = artFileName(a, res.headers.get('Content-Disposition'));
    if (artifactSaveUrl) URL.revokeObjectURL(artifactSaveUrl);
    artifactSaveUrl = URL.createObjectURL(
      new Blob([bytes], { type: 'application/octet-stream' }),
    );
    const link = document.createElement('a');
    link.href = artifactSaveUrl;
    link.download = name;
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    link.remove();
    artSheet.note = 'Downloaded ' + name + '. It opens from your downloads, outside this page.';
    artSheet.tone = '';
    renderArtSheet();
  }
  async function artDownload(id) {
    const a = (artSheet.rows || []).find((x) => x && x.id === id);
    if (!a || artSheet.busy) return;
    const relPath = strOr(a.workspacePath, '');
    if (!relPath) return;
    const title = artTitle(a);
    const gen = artSheet.gen;
    artSheet.busy = true;
    artSheet.note = 'Downloading ' + title + '...';
    artSheet.tone = '';
    renderArtSheet();
    const r = await downloadWorkspaceFileBytes(relPath, title);
    if (gen !== artSheet.gen || !artSheet.open) return;
    artSheet.busy = false;
    if (!r.ok) {
      artSheet.note = 'Not downloaded: ' + r.error;
      artSheet.tone = 'err';
      renderArtSheet();
      return;
    }
    artSheet.note =
      'Downloaded ' +
      r.name +
      (r.sizeBytes > 0 ? ' (' + formatBytes(r.sizeBytes) + ')' : '') +
      '. It opens from your downloads, outside this page.';
    artSheet.tone = '';
    renderArtSheet();
  }
  function artRefusalText(r) {
    // The daemon refuses a change to a client artifact another client
    // owns. What a tool or a hook recorded is not refused, so this is
    // never the model's artifact.
    if (r.code === 'session_artifact_forbidden') {
      return 'Added by another app attached to this conversation; only that app can remove or change it.';
    }
    if (r.code === 'client_not_bound' || r.code === 'session_not_loaded') return r.error || r.code;
    if (r.code === 'invalid_artifact' || r.code === 'VALIDATION_FAILED') {
      return r.error || 'The daemon refused that artifact.';
    }
    if (r.code === 'artifact_mutations_unsupported') return 'This daemon cannot change artifacts.';
    if (r.code === 'session_not_found') return 'The daemon does not have this conversation open.';
    if (r.status === 403) return 'Changing artifacts needs a token that can write.';
    return 'Not changed: ' + rcDetail(r);
  }
  // A 200 can still be no change: the daemon keeps a live artifact whose
  // removal it could not persist, and says so in `warnings`.
  function artWarning(body) {
    const w = body && Array.isArray(body.warnings) ? body.warnings : [];
    return typeof w[0] === 'string' && w[0] ? w[0] : '';
  }
  // Asked first, by name. The verdict is the daemon's change list, so a
  // row already gone says so rather than claiming a removal.
  async function artRemove(id) {
    const a = (artSheet.rows || []).find((x) => x && x.id === id);
    if (!a || artSheet.busy) return;
    const title = artTitle(a);
    if (
      !window.confirm(
        'Remove ' + title + " from this conversation's artifacts? " +
          (artIsSnapshot(a)
            ? 'Its saved copy is deleted with it.'
            : 'The file or page itself is not touched.'),
      )
    ) {
      return;
    }
    const gen = artSheet.gen;
    artSheet.busy = true;
    artSheet.note = 'Removing ' + title + '...';
    artSheet.tone = '';
    renderArtSheet();
    const r = await convCall(
      '/session/' + encodeURIComponent(artSheet.sid) + '/artifacts/' + encodeURIComponent(id),
      { method: 'DELETE' },
    );
    if (gen !== artSheet.gen || !artSheet.open) return;
    artSheet.busy = false;
    if (r.ok) {
      const changes = Array.isArray(r.body.changes) ? r.body.changes : [];
      const gone = changes.some((c) => c && c.action === 'removed' && c.artifactId === id);
      const warn = artWarning(r.body);
      artSheet.note = gone
        ? 'Removed ' + title + '.'
        : warn
          ? title + ' was kept: ' + warn
          : title + ' was not in the list any more.';
      artSheet.tone = gone || !warn ? '' : 'err';
      artSheet.sel = null;
      await artRead();
      return;
    }
    artSheet.note = artRefusalText(r);
    artSheet.tone = 'err';
    renderArtSheet();
  }
  // Add records a reference, as the daemon's POST takes one: a link
  // (http or https) or a path in the conversation's folder, read the way
  // the Sources add reads it (srcInput). It saves no copy of anything,
  // so what it adds is never offered Open; a saved webpage is the
  // artifact tool's alone to make.
  async function artAdd() {
    const where = ($('art-where').value || '').trim();
    if (artSheet.busy) return;
    if (!where) {
      artSheet.note = 'Type a link, or a path in this folder.';
      artSheet.tone = 'err';
      renderArtSheet();
      return;
    }
    const s = srcInput(where, ($('art-name').value || '').trim());
    const body =
      s.locator.type === 'url'
        ? { title: s.title, url: s.locator.url }
        : { title: s.title, workspacePath: s.locator.workspacePath };
    const gen = artSheet.gen;
    artSheet.busy = true;
    artSheet.note = 'Adding ' + s.title + '...';
    artSheet.tone = '';
    renderArtSheet();
    const r = await convCall('/session/' + encodeURIComponent(artSheet.sid) + '/artifacts', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    if (gen !== artSheet.gen || !artSheet.open) return;
    artSheet.busy = false;
    if (r.ok) {
      const changes = Array.isArray(r.body.changes) ? r.body.changes : [];
      const ch = changes.find((c) => c && c.artifact) || changes[0];
      const t = ch && ch.artifact ? artTitle(ch.artifact) : s.title;
      const warn = artWarning(r.body);
      artSheet.note = !ch
        ? warn
          ? s.title + ' was not added: ' + warn
          : s.title + ' was not added.'
        : ch.action === 'updated'
          ? 'Updated ' + t + '.'
          : 'Added ' + t + '.';
      artSheet.tone = ch ? '' : 'err';
      if (ch) {
        $('art-where').value = '';
        $('art-name').value = '';
      }
      await artRead();
      return;
    }
    artSheet.note = artRefusalText(r);
    artSheet.tone = 'err';
    renderArtSheet();
  }

  $('artifacts-toggle').addEventListener('click', () => openArtSheet());
  $('art-close').addEventListener('click', () => closeArtSheet(true));
  $('art-add-btn').addEventListener('click', () => void artAdd());
  for (const id of ['art-where', 'art-name']) {
    $(id).addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      void artAdd();
    });
  }
  $('art-sheet').addEventListener('click', (e) => {
    if (e.target === $('art-sheet')) return closeArtSheet(true);
    const b = e.target.closest('button[data-id]');
    if (!b || b.disabled) return;
    const id = b.dataset.id;
    if (b.classList.contains('art-hd')) {
      artSheet.sel = artSheet.sel === id ? null : id;
      renderArtSheet();
    } else if (b.classList.contains('art-preview')) {
      const a = (artSheet.rows || []).find((x) => x && x.id === id);
      const spec = a ? artifactToFileSpec(a) : null;
      if (spec) void openHtmlPreview(spec);
    } else if (b.classList.contains('art-open')) {
      void artOpen(id);
    } else if (b.classList.contains('art-dl')) {
      void artDownload(id);
    } else if (b.classList.contains('art-rm')) {
      void artRemove(id);
    }
  });
  $('art-sheet').addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    closeArtSheet(true);
  });

  // -- Session recap (#124) ------------------------------------------
  // The daemon's one-sentence 'where did I leave off', asked on press.
  // Kept out of the transcript on purpose: the rows are what was said,
  // and this is a model's opinion about them, so drawing it among them
  // would put text nobody sent inside the history.
  let recapText = '';
  let recapNote = '';

  function renderRecap() {
    const box = $('recap');
    if (!box) return;
    box.textContent = recapText || recapNote;
    // A sentence and a refusal are different facts. The reader tells them
    // apart from the rule down the left without reading the box out.
    box.style.borderLeftColor = recapText ? '#88c0d0' : '#b48b87';
  }

  async function loadRecap() {
    // Snapshot the conversation: every write below happens after an
    // await, and a switch cannot cancel this request. Without the guard
    // two asks race and the later arrival wins, painting A's summary
    // under B. Same guard the stored loader applies.
    const id = ctx.watchedSessionId;
    if (!id) {
      recapText = '';
      recapNote = 'watch a session first';
      renderRecap();
      return;
    }
    recapText = '';
    recapNote = 'asking…'; // a model call takes seconds; say so
    renderRecap();
    let res;
    try {
      res = await fetch(
        '/session/' + encodeURIComponent(id) + '/recap',
        {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + token() },
          body: '{}',
        },
      );
    } catch (e) {
      if (ctx.watchedSessionId !== id) return;
      recapNote = describeFailure(null, null, {
        did: 'asking for the recap',
        err: e,
      });
      renderRecap();
      return;
    }
    const body = await res.json().catch(() => null);
    if (ctx.watchedSessionId !== id) return;
    if (!res.ok) {
      const code = (body && body.code) || String(res.status);
      // The gateway reports an old daemon as recap_unsupported rather
      // than as a missing conversation; the page passes that honesty on
      // instead of implying the reader has a conversation to go find.
      recapNote =
        code === 'recap_unsupported'
          ? 'this daemon cannot summarise yet'
          : describeFailure(res, body, 'asking for the recap');
      renderRecap();
      return;
    }
    const said =
      body && typeof body.recap === 'string' ? body.recap.trim() : '';
    // `recap: null` is the daemon answering that it has nothing to say,
    // which is not a failure. A conversation of one turn has not done
    // anything worth summarising yet.
    recapText = said;
    recapNote = said ? '' : 'nothing to say about this one yet';
    renderRecap();
  }

  function syncRecapForSession() {
    // The summary names a conversation, so it goes with it: a switch
    // either re-asks (the reader is looking at an open box) or clears,
    // never leaves the previous session's sentence standing here.
    const box = $('recap');
    if (box && !box.hidden) {
      void loadRecap();
    } else {
      recapText = '';
      recapNote = '';
      renderRecap();
    }
  }

  function renderRecapGate() {
    // The route is the daemon's, so only the daemon's own feature list
    // can say whether asking would work. A button that can only fail is
    // worse than no button at all.
    const btn = $('recap-toggle');
    if (btn) btn.hidden = !daemonHasFeature('session_recap');
  }

  $('recap-toggle').onclick = async () => {
    const box = $('recap');
    if (!box) return;
    const opening = box.hidden;
    box.hidden = !opening;
    $('recap-toggle').setAttribute('aria-expanded', opening ? 'true' : 'false');
    // #190: the recap opens in the list's header row, which a reader who
    // opened it from the ⋯ menu may have scrolled far past.
    if (opening && ctx.transcriptView) ctx.transcriptView.revealHeader();
    if (opening) await loadRecap();
    else renderRecap();
  };

  // -- Session side question (#133) ----------------------------------
  // The daemon answers a question about the conversation WITHOUT taking a
  // turn in it, so this control is deliberately not the composer: a reader
  // who wants an answer about a session must not have to inject a prompt
  // into it and change what happened.
  let btwText = '';
  let btwNote = '';

  function renderBtw() {
    const box = $('btw');
    if (!box) return;
    box.textContent = btwText || btwNote;
    // The box is on screen exactly while it has something to say. Recap's
    // toggle owns its box's visibility; here the panel is the toggle and
    // this box carries the answer, so it follows the content -- which is
    // also what lets a conversation switch take the height back.
    box.hidden = !(btwText || btwNote);
    // An answer and a refusal are different facts, told apart by the rule
    // down the left without reading the box out.
    box.style.borderLeftColor = btwText ? '#88c0d0' : '#b48b87';
  }

  async function askBtw() {
    const field = $('btw-question');
    const question = field ? field.value.trim() : '';
    if (!question) {
      btwText = '';
      btwNote = 'type a question first';
      renderBtw();
      return;
    }
    // Snapshot the conversation: every write below happens after an await,
    // and a switch cannot cancel this request. Without the guard two asks
    // race and the later arrival wins, painting A's answer under B.
    const id = ctx.watchedSessionId;
    if (!id) {
      btwText = '';
      btwNote = 'watch a session first';
      renderBtw();
      return;
    }
    btwText = '';
    btwNote = 'asking…'; // a model call takes seconds; say so
    renderBtw();
    const ask = $('btw-ask');
    if (ask) ask.disabled = true; // the page's own busy signal
    let res;
    try {
      res = await fetch('/session/' + encodeURIComponent(id) + '/btw', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ question }),
      });
    } catch (e) {
      if (ctx.watchedSessionId === id) {
        btwNote = describeFailure(null, null, {
          did: 'asking the side question',
          err: e,
        });
        renderBtw();
      }
      if (ask) ask.disabled = false;
      return;
    }
    const body = await res.json().catch(() => null);
    if (ask) ask.disabled = false;
    if (ctx.watchedSessionId !== id) return;
    if (!res.ok) {
      const code = (body && body.code) || String(res.status);
      btwNote =
        code === 'btw_unsupported'
          ? 'this daemon cannot answer side questions yet'
          : code === 'session_not_loaded'
            ? 'open this conversation before asking it'
            : code === 'rate_limited'
              ? 'too many questions just now'
              : describeFailure(res, body, 'asking the side question');
      renderBtw();
      return;
    }
    const said =
      body && typeof body.answer === 'string' ? body.answer.trim() : '';
    // `answer: null` is the daemon answering that it has nothing to say,
    // which is not a failure and gets its own sentence rather than an
    // empty bubble.
    btwText = said;
    btwNote = said ? '' : 'no answer for this one right now';
    renderBtw();
  }

  function syncBtwForSession() {
    // The answer names a conversation, so it goes with it. Unlike recap
    // this one never re-asks on a switch: the question was the operator's
    // own words and costs a model call, so silently spending another one
    // on a swipe would be wrong. It clears, and they ask again if they
    // want it.
    btwText = '';
    btwNote = '';
    renderBtw();
  }

  function renderBtwGate() {
    const btn = $('btw-toggle');
    if (btn) btn.hidden = !daemonHasFeature('session_btw');
  }

  $('btw-toggle').onclick = () => {
    const panel = $('btw-panel');
    if (!panel) return;
    const opening = panel.hidden;
    panel.hidden = !opening;
    $('btw-toggle').setAttribute('aria-expanded', opening ? 'true' : 'false');
    if (opening) {
      // #190: the panel opens in the list's header row; the view brings
      // it into view, so the focus must not scroll the list as well.
      if (ctx.transcriptView) ctx.transcriptView.revealHeader();
      const field = $('btw-question');
      // On a phone the keyboard is half the task.
      if (field) field.focus({ preventScroll: true });
    }
  };

  $('btw-ask').onclick = () => void askBtw();
  $('btw-question').addEventListener('keydown', (e) => {
    // On a phone the field is where the typing happens, and the return key
    // there means "ask this", not "make a newline" -- the field is a
    // single-line input, so there is nothing else for it to do.
    if (e.key === 'Enter') {
      e.preventDefault();
      void askBtw();
    }
  });

  // -- Worktree checkout handover (#134) -----------------------------
  // The daemon moves this conversation's git checkout onto a FRESH session
  // and records the pair as superseded, so the conversation on screen stops
  // being the one that owns the work. Two presses rather than a dialog, for
  // the reason #125 gives for the stored-file row: the verifier dismisses
  // every dialog unconditionally (its page.on('dialog') handler in
  // scripts/verify-transcript-virtualization.mts), so a confirm() gate could
  // never be driven here, and a control nobody can drive is a control nobody
  // can show works. Press one says what the move costs and sends nothing;
  // press two sends it.
  let wtResetNote = '';
  let wtResetNoteFor = null;

  function renderWtResetButton() {
    const btn = $('wt-reset');
    if (!btn) return;
    // The label carries the state, because a button that means "are you
    // really sure" while still reading "Hand over the checkout" is the same
    // size and the same colour, and the difference is the whole point.
    btn.textContent = ctx.wtResetArmed
      ? 'Confirm the handover'
      : 'Hand over the checkout';
  }

  function renderWtResetNote() {
    const box = $('wt-reset-note');
    if (!box) return;
    // The note is a fact about ONE conversation, so it is on screen only
    // while that conversation is the one being watched. Left over a switch it
    // would tell someone their checkout moved here when it moved to somewhere
    // they have already walked away from.
    const show = !!wtResetNote && ctx.watchedSessionId === wtResetNoteFor;
    box.textContent = show ? wtResetNote : '';
    box.hidden = !show;
  }

  function armWtReset() {
    if (!ctx.watchedSessionId) {
      setStatus('watch a session first');
      return;
    }
    ctx.wtResetArmed = true;
    wtResetNoteFor = ctx.watchedSessionId;
    wtResetNote =
      'A new conversation takes the git checkout and becomes the one that ' +
      'owns the work. This conversation stays where it is and records that ' +
      'it was superseded, and the screen follows the new one. This cannot be ' +
      'undone from here. Press again to go ahead, or leave it and nothing ' +
      'has happened.';
    renderWtResetButton();
    renderWtResetNote();
  }

  function disarmWtReset() {
    ctx.wtResetArmed = false;
    renderWtResetButton();
  }

  async function handOverCheckout() {
    const id = ctx.watchedSessionId;
    if (!id) {
      disarmWtReset();
      return setStatus('watch a session first');
    }
    const btn = $('wt-reset');
    if (btn) btn.disabled = true; // the page's own busy signal
    setStatus('handing the checkout over\u2026');
    let res;
    try {
      res = await fetch(
        '/session/' + encodeURIComponent(id) + '/worktree-reset',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + token(),
          },
          body: JSON.stringify({}),
        },
      );
    } catch (e) {
      // The press that got here was a real decision, so a failed trip to the
      // gateway disarms: making them read the warning again is cheaper than
      // a second accidental send.
      disarmWtReset();
      if (btn) btn.disabled = false;
      return setStatus(
        describeFailure(null, null, { did: 'the worktree reset', err: e }),
      );
    }
    const body = await res.json().catch(() => null);
    if (btn) btn.disabled = false;
    disarmWtReset();
    // The reader may have walked away during the await, and this request
    // cannot be recalled. The handover still happened, so say that; what must
    // NOT happen is redrawing a screen they are no longer looking at, or
    // moving a watch they have since re-pointed somewhere else.
    if (ctx.watchedSessionId !== id) {
      wtResetNote = '';
      wtResetNoteFor = null;
      renderWtResetNote();
      return setStatus(
        'checkout handed over while you were looking elsewhere',
      );
    }
    if (!res.ok) {
      // Each 409 means something different and only one of them clears by
      // trying again, so the daemon's own sentence is relayed rather than a
      // generic refusal, which would invite a retry loop on the kind that
      // returns the same answer forever.
      const code = (body && body.code) || String(res.status);
      wtResetNote = '';
      wtResetNoteFor = null;
      renderWtResetNote();
      return setStatus((body && body.error) || 'refused (' + code + ')');
    }
    const next =
      body && typeof body.sessionId === 'string' ? body.sessionId : '';
    if (!next || next === id) {
      // An idempotent resume of a transfer that had already committed: the
      // checkout is already where it was going and this conversation still
      // owns it, so there is nothing to switch and nothing to pretend
      // changed.
      wtResetNote = '';
      wtResetNoteFor = null;
      renderWtResetNote();
      return setStatus('the checkout was already handed over');
    }
    // The move happened, so the conversation on screen is now the
    // replacement. It is a NEW session with no history of its own, which is
    // the same shape as a fresh create: no cursor, so the daemon replays
    // nothing and startWatch clears the transcript itself.
    ctx.lastSeenEventId = null;
    wtResetNote =
      'The checkout moved to a new conversation, and this is it. Before the ' +
      'handover this was conversation ' +
      id.slice(0, 8) +
      ', which now only records that it was superseded.';
    if (body && body.registrationReleased === false) {
      // Named rather than hidden. The move really happened, so the success
      // stands; what it will not do is pretend a leftover registration is not
      // sitting on the replacement, because that leftover is exactly what
      // keeps the daemon from ever reaping it.
      wtResetNote +=
        ' One registration could not be released, so run the handover again ' +
        'once this conversation is idle and it will be cleaned up.';
    }
    wtResetNoteFor = next;
    // Set before the switch, and startWatch's own sync pass only re-decides
    // visibility from watchedSessionId, which is about to equal this id.
    renderWtResetNote();
    void startWatch(next);
    setStatus('checkout handed over to ' + next.slice(0, 8));
  }

  function renderWtResetGate() {
    const btn = $('wt-reset');
    if (!btn) return;
    const supported = daemonHasFeature('session_worktree_reset_v1');
    btn.hidden = !supported;
    // A gate that closes mid-session (a daemon restart that dropped the
    // capability) must not leave an armed button behind, because its next
    // press would still fire.
    if (!supported) disarmWtReset();
    renderSessionMeta();
  }

  return {
    armWtReset,
    artFileName,
    artOpenRefusal,
    artifactToFileSpec,
    artifactsCanOpen,
    closeArtSheet,
    disarmWtReset,
    handOverCheckout,
    noteArtifactChanged,
    openArtSheet,
    renderBtwGate,
    renderRecapGate,
    renderStored,
    renderWtResetGate,
    renderWtResetNote,
    syncArtifactsControl,
    syncArtifactsForSession,
    syncBtwForSession,
    syncRecapForSession,
    syncStoredForSession,
    artSheet,
  };
  });
})();
