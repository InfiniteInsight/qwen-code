/* Sandboxed HTML artifact preview dialog (#321). */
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

  register("html-preview", function (ctx) {
  const {
    $,
    artOpenRefusal,
    describeFailure,
    doDownloadAssistantFile,
    safeDownloadLeaf,
    strOr,
    token,
    wsFilesErrorText,
    wsTargetQuery,
  } = ctx;

  // -- Sandboxed HTML artifact preview dialog (#321) ---------------------
  // Strictly isolated: #html-preview-frame uses sandbox="allow-scripts"
  // with NO allow-same-origin, so untrusted HTML can never read the
  // gateway bearer token or origin storage.
  const htmlPreviewState = {
    gen: 0,
    spec: null,
    htmlText: '',
    mode: 'preview',
  };
  function setHtmlPreviewMode(mode) {
    htmlPreviewState.mode = mode === 'source' ? 'source' : 'preview';
    const isSource = htmlPreviewState.mode === 'source';
    $('html-preview-frame').hidden = isSource;
    $('html-preview-source').hidden = !isSource;
    $('html-preview-mode').textContent = isSource ? 'Preview' : 'Source';
  }
  function setHtmlPreviewNote(msg, tone) {
    const note = $('html-preview-note');
    note.textContent = msg || '';
    note.hidden = !msg;
    if (tone) note.dataset.tone = tone;
    else delete note.dataset.tone;
  }
  function closeHtmlPreview() {
    htmlPreviewState.gen += 1;
    htmlPreviewState.spec = null;
    htmlPreviewState.htmlText = '';
    $('html-preview-frame').srcdoc = '';
    $('html-preview-source').textContent = '';
    const dlg = $('html-preview-dialog');
    if (dlg && dlg.open) dlg.close();
  }
  async function fetchHtmlSpecText(spec, sid) {
    if (!spec) return { ok: false, error: 'Nothing to preview.' };
    if (spec.snapshotId) {
      if (!sid) return { ok: false, error: 'Open a conversation first.' };
      const res = await fetch(
        '/session/' +
          encodeURIComponent(sid) +
          '/artifacts/' +
          encodeURIComponent(spec.snapshotId) +
          '/content',
        { headers: { Authorization: 'Bearer ' + token() } },
      );
      if (!res.ok) {
        const e = await res.json().catch(() => ({}));
        return { ok: false, error: artOpenRefusal(res.status, e) };
      }
      return { ok: true, text: await res.text() };
    }
    if (spec.workspacePath) {
      const res = await fetch(
        wsTargetQuery(
          '/rc/workspace/file?path=' + encodeURIComponent(spec.workspacePath),
        ),
        { headers: { Authorization: 'Bearer ' + token() } },
      );
      if (res.ok) {
        const data = await res.json().catch(() => null);
        if (data && typeof data.content === 'string') {
          return { ok: true, text: data.content };
        }
      }
      // Fallback to bytes endpoint if file exceeded text preview or returned 422.
      const bRes = await fetch(
        wsTargetQuery(
          '/rc/workspace/file/bytes?path=' +
            encodeURIComponent(spec.workspacePath),
        ),
        { headers: { Authorization: 'Bearer ' + token() } },
      );
      if (!bRes.ok) {
        const e = await bRes.json().catch(() => ({}));
        return { ok: false, error: wsFilesErrorText(bRes.status, e) };
      }
      const bData = await bRes.json().catch(() => null);
      const b64 =
        bData && typeof bData.contentBase64 === 'string'
          ? bData.contentBase64
          : '';
      const raw = atob(b64);
      const bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
      return { ok: true, text: new TextDecoder('utf-8').decode(bytes) };
    }
    if (typeof spec.textData === 'string') {
      return { ok: true, text: spec.textData };
    }
    return { ok: false, error: 'HTML preview is not available for this file.' };
  }
  async function openHtmlPreview(spec) {
    if (!spec || !token()) return;
    const dlg = $('html-preview-dialog');
    if (!dlg) return;
    const gen = ++htmlPreviewState.gen;
    const sid = ctx.watchedSessionId;
    htmlPreviewState.spec = spec;
    htmlPreviewState.htmlText = '';
    const title =
      strOr(spec.name, '') ||
      safeDownloadLeaf(spec.workspacePath || 'preview.html');
    $('html-preview-title').textContent = title;
    const meta = $('html-preview-meta');
    const metaText = spec.workspacePath || (spec.snapshotId ? 'Saved snapshot' : '');
    meta.textContent = metaText;
    meta.hidden = !metaText;
    $('html-preview-frame').srcdoc = '';
    $('html-preview-source').textContent = '';
    setHtmlPreviewMode('preview');
    setHtmlPreviewNote('Loading preview...', '');
    if (!dlg.open) {
      if (typeof dlg.showModal === 'function') dlg.showModal();
      else dlg.setAttribute('open', '');
    }
    try {
      const r = await fetchHtmlSpecText(spec, sid);
      if (gen !== htmlPreviewState.gen) return;
      if (!r.ok) {
        setHtmlPreviewNote(r.error || 'Preview failed.', 'err');
        return;
      }
      htmlPreviewState.htmlText = r.text;
      $('html-preview-frame').srcdoc = r.text;
      $('html-preview-source').textContent = r.text;
      setHtmlPreviewNote('', '');
    } catch (e) {
      if (gen !== htmlPreviewState.gen) return;
      setHtmlPreviewNote(
        describeFailure(null, null, { did: 'loading preview', err: e }),
        'err',
      );
    }
  }
  $('html-preview-mode').addEventListener('click', () => {
    setHtmlPreviewMode(
      htmlPreviewState.mode === 'source' ? 'preview' : 'source',
    );
  });
  $('html-preview-dl').addEventListener('click', () => {
    if (htmlPreviewState.spec) {
      void doDownloadAssistantFile(htmlPreviewState.spec, null);
    }
  });
  $('html-preview-close').addEventListener('click', () => closeHtmlPreview());
  $('html-preview-dialog').addEventListener('click', (e) => {
    if (e.target === $('html-preview-dialog')) closeHtmlPreview();
  });
  $('html-preview-dialog').addEventListener('cancel', () => {
    closeHtmlPreview();
  });

  return {
    openHtmlPreview,
    closeHtmlPreview,
    setHtmlPreviewMode,
    setHtmlPreviewNote,
    htmlPreviewState,
  };
  });
})();
