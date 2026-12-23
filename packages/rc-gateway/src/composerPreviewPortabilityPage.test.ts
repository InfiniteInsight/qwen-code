/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(here, '..', 'public', 'index.html'), 'utf8');
const appCss = readFileSync(
  join(here, '..', 'public', 'styles', 'app.css'),
  'utf8',
);
const accessSearchJs = readFileSync(
  join(here, '..', 'public', 'modules', 'panel-access-search.js'),
  'utf8',
);
const coreComposerJs = readFileSync(
  join(here, '..', 'public', 'modules', 'core-composer.js'),
  'utf8',
);
const coreStatusControlsJs = readFileSync(
  join(here, '..', 'public', 'modules', 'core-status-controls.js'),
  'utf8',
);

function sliceBetween(source: string, startMarker: string, endMarker: string) {
  const start = source.indexOf(startMarker);
  if (start === -1) {
    throw new Error(`Missing start marker: ${startMarker}`);
  }
  const end = source.indexOf(endMarker, start);
  if (end === -1) {
    throw new Error(`Missing end marker: ${endMarker}`);
  }
  return source.slice(start, end);
}

function loadAccessSearchModule(
  doc: Document,
  ctxOverrides: Record<string, unknown>,
  fetchImpl: (...args: unknown[]) => Promise<unknown>,
) {
  const registered: Record<
    string,
    (ctx: Record<string, unknown>) => Record<string, unknown>
  > = Object.create(null);

  const sandbox: Record<string, unknown> = {
    window: {
      __rcModules: registered,
      __rcRegisterModule: (
        name: string,
        factory: (ctx: Record<string, unknown>) => Record<string, unknown>,
      ) => {
        registered[name] = factory;
      },
      addEventListener: () => {},
      confirm: () => true,
      loadPastConversations: vi.fn(),
    },
    document: doc,
    localStorage: { getItem: () => null, setItem: () => {} },
    fetch: fetchImpl,
    AbortController,
    URLSearchParams,
    TextDecoder,
    Uint8Array,
    crypto: globalThis.crypto,
    setTimeout,
    clearTimeout,
  };

  vm.runInNewContext(accessSearchJs, sandbox, {
    filename: 'panel-access-search.js',
  });
  const factory = registered['access-search'];
  expect(typeof factory).toBe('function');

  const baseCtx: Record<string, unknown> = {
    $: (id: string) => doc.getElementById(id),
    TOKEN_ID_KEY: 'qwen-rc-token-id',
    aggTimeoutMs: () => 5000,
    daemonPill: (name: string) => {
      const span = doc.createElement('span');
      span.textContent = name;
      return span;
    },
    describeFailure: (
      _res: unknown,
      body: { error?: string } | null,
      action: string,
    ) => body?.error ?? `Failed ${action}`,
    failureDetailLine: () => '',
    failureOf: (e: unknown, action: string) =>
      `${action}: ${e instanceof Error ? e.message : String(e)}`,
    manifestDaemons: () => [],
    moreFacts: {},
    noteConversationSwitch: () => {},
    openConversationById: () => {},
    openListSearch: () => {},
    peerErrorLabel: () => '',
    relTime: () => '',
    setStatus: vi.fn(),
    token: () => 'tok-owner',
    daemonHasFeature: () => false,
    caps: { remoteControl: { ownerScope: true } },
  };
  Object.defineProperties(
    baseCtx,
    Object.getOwnPropertyDescriptors(ctxOverrides),
  );
  return factory!(baseCtx);
}

describe('Composer draft image previews & session ZIP file portability UI (#334)', () => {
  it('validates JS syntax, composer preview DOM placement, CSS height/fit bounds, and portability controls', () => {
    const scriptMatches = [
      ...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi),
    ];
    expect(scriptMatches.length).toBeGreaterThan(0);
    for (const match of scriptMatches) {
      const code = match[1] ?? '';
      if (!code.trim()) continue;
      expect(() => new vm.Script(code)).not.toThrow();
    }
    expect(() => new vm.Script(accessSearchJs)).not.toThrow();

    const dom = new JSDOM(html);
    const doc = dom.window.document;

    // #pending-img-preview sits directly above #pending inside #composer.
    const composer = doc.getElementById('composer');
    const preview = doc.getElementById('pending-img-preview');
    const pending = doc.getElementById('pending');
    expect(composer).not.toBeNull();
    expect(preview).not.toBeNull();
    expect(pending).not.toBeNull();
    expect(preview!.parentElement).toBe(composer);
    expect(preview!.nextElementSibling).toBe(pending);
    expect(preview!.hidden).toBe(true);
    expect(doc.getElementById('pending-img-preview-img')).not.toBeNull();
    expect(doc.getElementById('pending-img-preview-caption')).not.toBeNull();
    expect(doc.getElementById('pending-img-preview-close')).not.toBeNull();

    // CSS enforces bounded preview height and object-fit: contain.
    expect(appCss).toContain('max-height: min(34dvh, 260px)');
    expect(appCss).toContain('object-fit: contain');

    // Export & import file-selection elements exist.
    expect(doc.getElementById('more-export-include-files')).not.toBeNull();
    expect(doc.getElementById('more-export-files-note')).not.toBeNull();
    expect(doc.getElementById('session-import-preview')).not.toBeNull();
    expect(doc.getElementById('session-import-preview-title')).not.toBeNull();
    expect(doc.getElementById('session-import-preview-files')).not.toBeNull();
    expect(doc.getElementById('session-import-include-files')).not.toBeNull();
    expect(doc.getElementById('session-import-confirm')).not.toBeNull();
    expect(doc.getElementById('session-import-cancel')).not.toBeNull();
  });

  it('stages draft image thumbnails, previews/switches/closes with focus return, prevents mousedown focus steal, handles clipboard paste, and revokes every ObjectURL without leaks', async () => {
    const dom = new JSDOM(html);
    const doc = dom.window.document;

    // Extract the actual pending attachments + preview + upload + paste block from core-composer.js.
    const pendingScript = sliceBetween(
      coreComposerJs,
      'const pendingAttachmentsBySession = new Map();',
      "$('send').onclick = async () => {",
    );

    let urlSeq = 0;
    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    const winListeners = new Map<string, Array<(e?: unknown) => void>>();

    const fetchMock = vi.fn(async (url: string, init?: { method?: string }) => {
      if (url.includes('/attachments?name=')) {
        const name = decodeURIComponent(url.split('name=')[1] ?? 'file');
        return {
          ok: true,
          status: 201,
          json: async () => ({
            attachment: {
              type: 'image',
              attachmentId: 'att-' + name,
              mimeType: 'image/png',
              size: 1024,
            },
          }),
        };
      }
      if (url.endsWith('/attachment-uploads') && init?.method === 'POST') {
        return {
          ok: true,
          status: 201,
          json: async () => ({
            uploadId: 'up-1',
            chunkSize: 512 * 1024,
            chunkCount: 1,
          }),
        };
      }
      if (url.includes('/chunks/')) {
        return { ok: true, status: 200, json: async () => ({ landed: 1 }) };
      }
      if (url.endsWith('/complete')) {
        return {
          ok: true,
          status: 201,
          json: async () => ({
            attachment: {
              type: 'image',
              attachmentId: 'att-resumable',
              mimeType: 'image/png',
              size: 600 * 1024,
            },
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    });

    const sandbox: Record<string, unknown> = {
      $: (id: string) => doc.getElementById(id),
      document: doc,
      window: {
        addEventListener: (type: string, fn: (e?: unknown) => void) => {
          const arr = winListeners.get(type) ?? [];
          arr.push(fn);
          winListeners.set(type, arr);
        },
      },
      URL: {
        createObjectURL: () => {
          const u = `blob:mock-${++urlSeq}`;
          createdUrls.push(u);
          return u;
        },
        revokeObjectURL: (u: string) => {
          revokedUrls.push(u);
        },
      },
      File: dom.window.File,
      Blob: dom.window.Blob,
      fetch: fetchMock,
      setTimeout,
      clearTimeout,
      queueMicrotask,
      watchedSessionId: 'sess-A',
      switchGen: 1,
      caps: {
        remoteControl: {
          maxAttachmentBytes: 10 * 1024 * 1024,
          resumableAttachmentUploads: true,
        },
      },
      token: () => 'tok-owner',
      setStatus: vi.fn(),
      pendingNote: '',
      formatBytes: (n: number) => `${n} B`,
    };
    sandbox['ctx'] = new Proxy(sandbox, {
      get(target, prop) {
        return target[prop as string];
      },
      set(target, prop, value) {
        target[prop as string] = value;
        return true;
      },
    });

    vm.runInNewContext(
      `${pendingScript}
       globalThis.__test = {
         pendingAttachmentsBySession,
         pendingFor,
         renderPendingAttachments,
         uploadAttachment,
         finishedUpload,
         closePendingImagePreview,
         revokePendingPreview,
         clearPendingAttachmentsForSession,
         revokeAllPendingPreviews,
         setWatched: (id) => { watchedSessionId = id; switchGen += 1; },
       };`,
      sandbox,
      { filename: 'index-pending.js' },
    );

    const api = sandbox.__test as {
      pendingFor: (sid: string) => Array<Record<string, unknown>>;
      renderPendingAttachments: () => void;
      uploadAttachment: (file: File) => Promise<void>;
      clearPendingAttachmentsForSession: (sid: string) => void;
      revokePendingPreview: (entry: Record<string, unknown>) => void;
      setWatched: (id: string | null) => void;
    };

    const promptEl = doc.getElementById('prompt') as HTMLTextAreaElement;
    const focusSpy = vi.spyOn(promptEl, 'focus');

    // 1. Upload two image files (one with XSS payload filename, one large resumable image).
    const img1 = new dom.window.File(['pngdata'], '<img src=x onerror=alert(1)>.png', {
      type: 'image/png',
    });
    const bigBytes = new Uint8Array(600 * 1024);
    const img2 = new dom.window.File([bigBytes], 'second-photo.png', {
      type: 'image/png',
    });
    await api.uploadAttachment(img1);
    await api.uploadAttachment(img2);

    const entries = api.pendingFor('sess-A');
    expect(entries).toHaveLength(2);
    // Resumable upload completed -> entry.up deleted, previewUrl & mimeType kept!
    expect(entries[1]!.up).toBeUndefined();
    expect(entries[1]!.previewUrl).toBe('blob:mock-2');
    expect(entries[1]!.mimeType).toBe('image/png');

    const thumbBtns = Array.from(
      doc.querySelectorAll('#pending-list .pending-thumb-btn'),
    ) as HTMLButtonElement[];
    expect(thumbBtns).toHaveLength(2);
    expect(thumbBtns[0]!.getAttribute('aria-controls')).toBe('pending-img-preview');
    expect(thumbBtns[0]!.getAttribute('aria-expanded')).toBe('false');
    expect(thumbBtns[0]!.getAttribute('aria-label')).toContain(
      '<img src=x onerror=alert(1)>.png',
    );

    // mousedown prevents default so focus / mobile keyboard / IME is not broken.
    const mdEvent = new dom.window.MouseEvent('mousedown', { cancelable: true });
    thumbBtns[0]!.dispatchEvent(mdEvent);
    expect(mdEvent.defaultPrevented).toBe(true);

    // Click thumb 1 -> opens inline preview safely (no XSS HTML injection).
    thumbBtns[0]!.click();
    const previewBox = doc.getElementById('pending-img-preview') as HTMLElement;
    const previewImg = doc.getElementById('pending-img-preview-img') as HTMLImageElement;
    const previewCap = doc.getElementById('pending-img-preview-caption') as HTMLElement;
    expect(previewBox.hidden).toBe(false);
    expect(previewImg.src).toBe('blob:mock-1');
    expect(previewCap.textContent).toBe('<img src=x onerror=alert(1)>.png');
    expect(previewCap.querySelector('img')).toBeNull();
    expect(thumbBtns[0]!.getAttribute('aria-expanded')).toBe('true');
    expect(thumbBtns[1]!.getAttribute('aria-expanded')).toBe('false');

    // Click thumb 2 -> switches preview.
    thumbBtns[1]!.click();
    expect(previewBox.hidden).toBe(false);
    expect(previewImg.src).toBe('blob:mock-2');
    expect(previewCap.textContent).toBe('second-photo.png');
    expect(thumbBtns[0]!.getAttribute('aria-expanded')).toBe('false');
    expect(thumbBtns[1]!.getAttribute('aria-expanded')).toBe('true');

    // Close button closes preview and restores focus to #prompt.
    (doc.getElementById('pending-img-preview-close') as HTMLButtonElement).click();
    expect(previewBox.hidden).toBe(true);
    expect(focusSpy).toHaveBeenCalledTimes(1);

    // Open again, then switch watchedSessionId -> auto-dismisses preview.
    thumbBtns[0]!.click();
    expect(previewBox.hidden).toBe(false);
    api.setWatched('sess-B');
    api.renderPendingAttachments();
    expect(previewBox.hidden).toBe(true);

    // Switch back to sess-A, open preview on entry 0, then click Drop -> revokes URL & hides preview.
    api.setWatched('sess-A');
    api.renderPendingAttachments();
    const refreshedThumbs = Array.from(
      doc.querySelectorAll('#pending-list .pending-thumb-btn'),
    ) as HTMLButtonElement[];
    refreshedThumbs[0]!.click();
    expect(previewBox.hidden).toBe(false);

    const dropBtns = Array.from(
      doc.querySelectorAll('#pending-list button'),
    ).filter((b) => b.textContent === 'Drop') as HTMLButtonElement[];
    dropBtns[0]!.click();
    expect(previewBox.hidden).toBe(true);
    expect(revokedUrls).toContain('blob:mock-1');

    // 2. Clipboard paste: plain text paste is NOT prevented and does NOT upload.
    const uploadCallsBefore = fetchMock.mock.calls.length;
    const textPaste = new dom.window.Event('paste', { cancelable: true }) as Event & {
      clipboardData?: unknown;
    };
    textPaste.clipboardData = {
      files: [],
      items: [{ kind: 'string', type: 'text/plain' }],
    };
    promptEl.dispatchEvent(textPaste);
    expect(textPaste.defaultPrevented).toBe(false);
    expect(fetchMock.mock.calls.length).toBe(uploadCallsBefore);

    // Image paste via clipboardData.items IS prevented and stages a thumbnail!
    const pastedImg = new dom.window.File(['shot'], 'clipboard.png', {
      type: 'image/png',
    });
    const imgPaste = new dom.window.Event('paste', { cancelable: true }) as Event & {
      clipboardData?: unknown;
    };
    imgPaste.clipboardData = {
      files: [],
      items: [
        {
          kind: 'file',
          type: 'image/png',
          getAsFile: () => pastedImg,
        },
      ],
    };
    promptEl.dispatchEvent(imgPaste);
    expect(imgPaste.defaultPrevented).toBe(true);
    await new Promise((r) => setTimeout(r, 15));
    expect(api.pendingFor('sess-A')).toHaveLength(2);
    expect(createdUrls).toContain('blob:mock-3');

    // 3. beforeunload / pagehide revokes ALL remaining ObjectURLs so zero leak!
    const beforeUnloadHandlers = winListeners.get('beforeunload') ?? [];
    const pageHideHandlers = winListeners.get('pagehide') ?? [];
    expect(beforeUnloadHandlers.length).toBeGreaterThan(0);
    expect(pageHideHandlers.length).toBeGreaterThan(0);
    for (const fn of beforeUnloadHandlers) fn();
    for (const fn of pageHideHandlers) fn();

    expect(new Set(revokedUrls)).toEqual(new Set(createdUrls));
  });

  it('controls #more-export-include-files from daemon capability and displays X-Bundle-Artifact-* summary', async () => {
    const dom = new JSDOM(html);
    const doc = dom.window.document;

    const exportScript = sliceBetween(
      coreStatusControlsJs,
      '// #321/#334: resumable session ZIP bundle download',
      '// ---- Conversation GUID copy & per-conversation daemon controls',
    );

    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (url: string) => {
      requestedUrls.push(url);
      return {
        ok: true,
        status: 200,
        headers: new Headers({
          'Content-Disposition': 'attachment; filename="chat.zip"',
          'X-Bundle-Artifact-Mode': 'partial',
          'X-Bundle-Artifacts-Included': '2',
          'X-Bundle-Artifacts-Total': '3',
        }),
        blob: async () => new dom.window.Blob(['PK\x03\x04']),
      };
    });

    const sandbox: Record<string, unknown> = {
      $: (id: string) => doc.getElementById(id),
      document: doc,
      URL: {
        createObjectURL: () => 'blob:dl-1',
        revokeObjectURL: () => {},
      },
      fetch: fetchMock,
      setTimeout,
      watchedSessionId: 'sess-export-1',
      token: () => 'tok-owner',
      formatBytes: (n: number) => `${n} B`,
      caps: { remoteControl: { sessionBundleExportFiles: false } },
      daemonHasFeature: (name: string) =>
        (sandbox.__features as string[]).includes(name),
      __features: [] as string[],
    };
    sandbox['ctx'] = new Proxy(sandbox, {
      get(target, prop) {
        return target[prop as string];
      },
      set(target, prop, value) {
        target[prop as string] = value;
        return true;
      },
    });

    vm.runInNewContext(
      `${exportScript}
       globalThis.__exp = { syncBundleExportControls, exportSessionBundle };`,
      sandbox,
      { filename: 'index-export.js' },
    );

    const exp = sandbox.__exp as {
      syncBundleExportControls: () => void;
      exportSessionBundle: () => Promise<void>;
    };

    const cb = doc.getElementById('more-export-include-files') as HTMLInputElement;
    const filesNote = doc.getElementById('more-export-files-note') as HTMLElement;
    const exportNote = doc.getElementById('bundle-export-note') as HTMLElement;

    // Without daemon capability: disabled + explanatory note.
    exp.syncBundleExportControls();
    expect(cb.disabled).toBe(true);
    expect(cb.checked).toBe(false);
    expect(filesNote.hidden).toBe(false);
    expect(filesNote.textContent).toContain('does not support');

    // With daemon capability: enabled, sends ?includeArtifacts=1, displays header summary.
    sandbox.__features = ['workspace_session_bundle_export_files_v1'];
    exp.syncBundleExportControls();
    expect(cb.disabled).toBe(false);
    expect(filesNote.hidden).toBe(true);

    cb.checked = true;
    await exp.exportSessionBundle();

    expect(requestedUrls).toEqual(['/session/sess-export-1/bundle?includeArtifacts=1']);
    expect(exportNote.hidden).toBe(false);
    expect(exportNote.textContent).toContain('Downloaded chat.zip');
    expect(exportNote.textContent).toContain('Files: partial (2/3 included)');
  });

  it('previews ZIP before import with XSS-safe rendering, gates #session-import-include-files, and displays restored/omitted artifact summary', async () => {
    const dom = new JSDOM(html);
    const doc = dom.window.document;

    let daemonFeatures: string[] = [];
    const calls: Array<{ url: string; method: string }> = [];

    const fetchMock = vi.fn(async (url: string, init?: { method?: string }) => {
      calls.push({ url, method: init?.method ?? 'GET' });
      if (url === '/rc/sessions/import/preview') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            title: '<script>alert(1)</script> My Portable Chat',
            sourceSessionId: 'src-sess-9',
            artifactMode: 'complete',
            artifacts: [
              {
                artifactId: 'a1',
                title: 'Doc',
                status: 'included',
                relativePath: 'docs/<img src=x onerror=alert(1)>.md',
              },
            ],
          }),
        };
      }
      if (url.startsWith('/rc/sessions/import')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            operationId: 'op-1',
            status: 'succeeded',
            sessionId: 'restored-sess-42',
            workspaceCwd: '/repo/demo',
            artifacts: [
              {
                artifactId: 'a1',
                title: 'Doc',
                status: 'restored',
                relativePath: 'docs/report.md',
              },
              {
                artifactId: 'a2',
                title: 'Skipped',
                status: 'omitted',
                reason: 'denied',
              },
            ],
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ sessions: [] }) };
    });

    loadAccessSearchModule(
      doc,
      {
        daemonHasFeature: (name: string) => daemonFeatures.includes(name),
        caps: { remoteControl: { ownerScope: true } },
      },
      fetchMock,
    );

    const fileInput = doc.getElementById('session-import-file') as HTMLInputElement;
    const previewBox = doc.getElementById('session-import-preview') as HTMLElement;
    const titleEl = doc.getElementById('session-import-preview-title') as HTMLElement;
    const filesEl = doc.getElementById('session-import-preview-files') as HTMLElement;
    const includeCb = doc.getElementById('session-import-include-files') as HTMLInputElement;
    const confirmBtn = doc.getElementById('session-import-confirm') as HTMLButtonElement;
    const statusEl = doc.getElementById('session-import-status') as HTMLElement;

    const fakeZipFile = {
      name: 'bundle.zip',
      arrayBuffer: async () => new Uint8Array([0x50, 0x4b, 0x03, 0x04]).buffer,
    };

    // 1. Daemon lacks workspace_session_import_files_v1 -> checkbox disabled & unchecked.
    Object.defineProperty(fileInput, 'files', {
      configurable: true,
      value: [fakeZipFile],
    });
    fileInput.dispatchEvent(new dom.window.Event('change'));
    await new Promise((r) => setTimeout(r, 15));

    expect(calls[0]).toEqual({ url: '/rc/sessions/import/preview', method: 'POST' });
    expect(previewBox.hidden).toBe(false);
    // XSS-safe: rendered as textContent with zero injected script/img nodes.
    expect(titleEl.textContent).toBe('<script>alert(1)</script> My Portable Chat');
    expect(titleEl.querySelector('script')).toBeNull();
    expect(filesEl.querySelector('img')).toBeNull();
    expect(filesEl.textContent).toContain('docs/<img src=x onerror=alert(1)>.md [included]');
    expect(includeCb.checked).toBe(false);
    expect(includeCb.disabled).toBe(true);

    // 2. Daemon supports workspace_session_import_files_v1 -> checkbox enabled, unchecked by default.
    daemonFeatures = ['workspace_session_import_files_v1'];
    fileInput.dispatchEvent(new dom.window.Event('change'));
    await new Promise((r) => setTimeout(r, 15));

    expect(includeCb.checked).toBe(false);
    expect(includeCb.disabled).toBe(false);

    // Check restore files and confirm import -> sends ?includeArtifacts=1 and displays artifact summary.
    includeCb.checked = true;
    confirmBtn.click();
    await new Promise((r) => setTimeout(r, 15));

    expect(calls.some((c) => c.url === '/rc/sessions/import?includeArtifacts=1')).toBe(
      true,
    );
    expect(previewBox.hidden).toBe(true);
    expect(statusEl.hidden).toBe(false);
    expect(statusEl.textContent).toContain('Imported session restored-sess-42');
    expect(statusEl.textContent).toContain('Files: 1 restored, 1 omitted (2 total).');
  });
});
