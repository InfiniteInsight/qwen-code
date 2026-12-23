/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import http, { type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { DaemonClient } from '@qwen-code/sdk';
import { startStubDaemon, type StubDaemon } from './testing/stubDaemon.js';
import { TokenStore } from './tokenStore.js';
import { PairingService } from './pairing.js';
import { VapidStore } from './webpush/vapid.js';
import { PushStore } from './pushStore.js';
import { PushEndpointPolicy } from './webpush/endpointPolicy.js';
import { SnoozeStore } from './routing/snooze.js';
import { createGatewayApp } from './server.js';
import {
  contentTypeForPath,
  matchesIfNoneMatch,
  parseAcceptEncoding,
  resolveSafeStaticPath,
} from './staticAssets.js';

const here = dirname(fileURLToPath(import.meta.url));
const publicDir = join(here, '..', 'public');

interface RawHttpResult {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

function rawRequest(
  port: number,
  path: string,
  opts: { method?: string; headers?: Record<string, string> } = {},
): Promise<RawHttpResult> {
  return new Promise((resolveReq, rejectReq) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: opts.method ?? 'GET',
        headers: opts.headers ?? {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolveReq({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
        res.on('error', rejectReq);
      },
    );
    req.on('error', rejectReq);
    req.end();
  });
}

describe('staticAssets pure helpers (#326)', () => {
  it('negotiates Accept-Encoding with RFC 9110 quality values', () => {
    expect(parseAcceptEncoding(undefined)).toBe('identity');
    expect(parseAcceptEncoding('')).toBe('identity');
    expect(parseAcceptEncoding('identity')).toBe('identity');
    expect(parseAcceptEncoding('deflate')).toBe('identity');
    expect(parseAcceptEncoding('br, gzip')).toBe('br');
    expect(parseAcceptEncoding('gzip, br')).toBe('br');
    expect(parseAcceptEncoding('BR, GZip')).toBe('br');
    expect(parseAcceptEncoding('gzip')).toBe('gzip');
    expect(parseAcceptEncoding('x-gzip')).toBe('gzip');
    expect(parseAcceptEncoding('br;q=0, gzip;q=1')).toBe('gzip');
    expect(parseAcceptEncoding('br;q=0.5, gzip;q=0.8')).toBe('gzip');
    expect(parseAcceptEncoding('br;q=0.9, gzip;q=0.8')).toBe('br');
    expect(parseAcceptEncoding('br;q=0, gzip;q=0')).toBe('identity');
    expect(parseAcceptEncoding('*')).toBe('br');
    expect(parseAcceptEncoding('br;q=0, *')).toBe('gzip');
    expect(parseAcceptEncoding('*;q=0')).toBe('identity');
  });

  it('evaluates weak and strong If-None-Match headers', () => {
    expect(matchesIfNoneMatch(undefined, 'W/"abc-br"')).toBe(false);
    expect(matchesIfNoneMatch('*', 'W/"abc-br"')).toBe(true);
    expect(matchesIfNoneMatch('W/"abc-br"', 'W/"abc-br"')).toBe(true);
    expect(matchesIfNoneMatch('"abc-br"', 'W/"abc-br"')).toBe(true);
    expect(matchesIfNoneMatch('W/"other", W/"abc-br"', 'W/"abc-br"')).toBe(
      true,
    );
    expect(matchesIfNoneMatch('W/"abc-gzip"', 'W/"abc-br"')).toBe(false);
    expect(matchesIfNoneMatch('W/"abc"', 'W/"abc-br"')).toBe(false);
  });

  it('rejects path traversal, dotfiles, null bytes, and malformed encodings', () => {
    const ok = resolveSafeStaticPath(publicDir, '/styles/app.css');
    expect(ok.ok).toBe(true);

    expect(resolveSafeStaticPath(publicDir, '/styles/../../package.json')).toEqual({
      ok: false,
      status: 404,
    });
    expect(resolveSafeStaticPath(publicDir, '/modules/%2e%2e/server.ts')).toEqual({
      ok: false,
      status: 404,
    });
    expect(resolveSafeStaticPath(publicDir, '/.env')).toEqual({
      ok: false,
      status: 404,
    });
    expect(resolveSafeStaticPath(publicDir, '/%E0%A4%A')).toEqual({
      ok: false,
      status: 400,
    });
    expect(resolveSafeStaticPath(publicDir, '/index.html%00.png')).toEqual({
      ok: false,
      status: 400,
    });
  });

  it('classifies compressible text vs non-compressible binary MIME types', () => {
    expect(contentTypeForPath('app.css')).toEqual({
      mime: 'text/css; charset=utf-8',
      compressible: true,
    });
    expect(contentTypeForPath('panel-git.js')).toEqual({
      mime: 'text/javascript; charset=utf-8',
      compressible: true,
    });
    expect(contentTypeForPath('apple-touch-icon.png')).toEqual({
      mime: 'image/png',
      compressible: false,
    });
    expect(contentTypeForPath('icon.svg')).toEqual({
      mime: 'image/svg+xml',
      compressible: true,
    });
  });
});

describe('gateway /ui static asset compression & modular assets (#326)', () => {
  let gateway: Server | undefined;
  let stub: StubDaemon | undefined;
  const tempDirs: string[] = [];

  afterEach(async () => {
    if (gateway) await new Promise<void>((r) => gateway!.close(() => r()));
    if (stub) await stub.close();
    gateway = undefined;
    stub = undefined;
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  async function bootGateway(): Promise<{ port: number }> {
    stub = await startStubDaemon();
    const daemon = new DaemonClient({ baseUrl: stub.baseUrl });
    const dir = mkdtempSync(join(tmpdir(), 'rc-static-'));
    tempDirs.push(dir);
    const store = await TokenStore.open(join(dir, 'tokens.json'));
    const pairing = new PairingService();
    const vapid = await VapidStore.open(join(dir, 'vapid.json'));
    const pushStore = await PushStore.open(join(dir, 'push.json'));
    const snooze = await SnoozeStore.open(join(dir, 'snooze.state'));
    const { app } = createGatewayApp({
      daemon,
      store,
      pairing,
      auditPath: join(dir, 'audit.log'),
      vapid,
      pushStore,
      pushEndpointPolicy: new PushEndpointPolicy({ allowLocalhost: true }),
      snooze,
      commandsUserDir: join(dir, 'user-commands'),
    });
    gateway = await new Promise<Server>((resolveSrv) => {
      const s = app.listen(0, '127.0.0.1', () => resolveSrv(s));
    });
    const addr = gateway.address() as AddressInfo;
    return { port: addr.port };
  }

  it('serves Brotli on Accept-Encoding: br, gzip with >60% reduction on index.html and app.css', async () => {
    const { port } = await bootGateway();

    for (const [urlPath, diskRel, expectedMime] of [
      ['/ui/index.html', 'index.html', 'text/html; charset=utf-8'],
      ['/ui/styles/app.css', join('styles', 'app.css'), 'text/css; charset=utf-8'],
    ] as const) {
      const diskBytes = readFileSync(join(publicDir, diskRel));
      const res = await rawRequest(port, urlPath, {
        headers: { 'Accept-Encoding': 'br, gzip' },
      });
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toBe(expectedMime);
      expect(res.headers['content-encoding']).toBe('br');
      expect(res.headers['vary']).toBe('Accept-Encoding');
      expect(res.headers['etag']).toMatch(/^W\/"[0-9a-f]{16}-br"$/);
      expect(Number(res.headers['content-length'])).toBe(res.body.length);

      const inflated = brotliDecompressSync(res.body);
      expect(inflated.equals(diskBytes)).toBe(true);

      const reduction = 1 - res.body.length / diskBytes.length;
      expect(reduction).toBeGreaterThan(0.6);
    }
  });

  it('serves Gzip on Accept-Encoding: gzip and Accept-Encoding: br;q=0, gzip;q=1', async () => {
    const { port } = await bootGateway();
    const diskBytes = readFileSync(join(publicDir, 'styles', 'panels.css'));

    for (const ae of ['gzip', 'br;q=0, gzip;q=1', 'br;q=0.3, gzip;q=0.9']) {
      const res = await rawRequest(port, '/ui/styles/panels.css', {
        headers: { 'Accept-Encoding': ae },
      });
      expect(res.status).toBe(200);
      expect(res.headers['content-encoding']).toBe('gzip');
      expect(res.headers['vary']).toBe('Accept-Encoding');
      expect(res.headers['etag']).toMatch(/^W\/"[0-9a-f]{16}-gzip"$/);
      expect(gunzipSync(res.body).equals(diskBytes)).toBe(true);
    }
  });

  it('serves exact raw bytes with Vary: Accept-Encoding when Accept-Encoding is absent or identity', async () => {
    const { port } = await bootGateway();
    const diskBytes = readFileSync(join(publicDir, 'styles', 'app.css'));

    for (const headers of [
      {} as Record<string, string>,
      { 'Accept-Encoding': 'identity' },
    ]) {
      const res = await rawRequest(port, '/ui/styles/app.css', { headers });
      expect(res.status).toBe(200);
      expect(res.headers['content-encoding']).toBeUndefined();
      expect(res.headers['vary']).toBe('Accept-Encoding');
      expect(res.headers['etag']).toMatch(/^W\/"[0-9a-f]{16}"$/);
      expect(res.body.equals(diskBytes)).toBe(true);
    }
  });

  it('supports ETag / If-None-Match 304 and distinguishes ETags across encodings', async () => {
    const { port } = await bootGateway();

    const brRes = await rawRequest(port, '/ui/styles/app.css', {
      headers: { 'Accept-Encoding': 'br, gzip' },
    });
    const brEtag = String(brRes.headers['etag']);

    // Matching ETag for same encoding -> 304 Not Modified
    const notMod = await rawRequest(port, '/ui/styles/app.css', {
      headers: {
        'Accept-Encoding': 'br, gzip',
        'If-None-Match': brEtag,
      },
    });
    expect(notMod.status).toBe(304);
    expect(notMod.body.length).toBe(0);
    expect(notMod.headers['etag']).toBe(brEtag);
    expect(notMod.headers['vary']).toBe('Accept-Encoding');
    expect(notMod.headers['cache-control']).toBeTruthy();

    // Sending brotli ETag while asking for gzip -> 200 with gzip ETag
    const diffEnc = await rawRequest(port, '/ui/styles/app.css', {
      headers: {
        'Accept-Encoding': 'gzip',
        'If-None-Match': brEtag,
      },
    });
    expect(diffEnc.status).toBe(200);
    expect(diffEnc.headers['content-encoding']).toBe('gzip');
    expect(diffEnc.headers['etag']).not.toBe(brEtag);

    // Non-matching ETag -> 200
    const stale = await rawRequest(port, '/ui/styles/app.css', {
      headers: {
        'Accept-Encoding': 'br',
        'If-None-Match': 'W/"0000000000000000-br"',
      },
    });
    expect(stale.status).toBe(200);
  });

  it('supports HEAD requests with exact Content-Length and empty body', async () => {
    const { port } = await bootGateway();
    const getRes = await rawRequest(port, '/ui/styles/app.css', {
      headers: { 'Accept-Encoding': 'br' },
    });
    const headRes = await rawRequest(port, '/ui/styles/app.css', {
      method: 'HEAD',
      headers: { 'Accept-Encoding': 'br' },
    });
    expect(headRes.status).toBe(200);
    expect(headRes.body.length).toBe(0);
    expect(headRes.headers['content-type']).toBe('text/css; charset=utf-8');
    expect(headRes.headers['content-encoding']).toBe('br');
    expect(headRes.headers['content-length']).toBe(
      String(getRes.body.length),
    );
    expect(headRes.headers['etag']).toBe(getRes.headers['etag']);
  });

  it('serves all extracted CSS and JS modules without auth with exact MIME types', async () => {
    const { port } = await bootGateway();
    const expectedAssets: Array<[string, string]> = [
      ['/ui/styles/app.css', 'text/css; charset=utf-8'],
      ['/ui/styles/panels.css', 'text/css; charset=utf-8'],
      ['/ui/modules/core-shell-nav.js', 'text/javascript; charset=utf-8'],
      ['/ui/modules/core-auth-boot.js', 'text/javascript; charset=utf-8'],
      ['/ui/modules/core-transcript.js', 'text/javascript; charset=utf-8'],
      ['/ui/modules/core-status-controls.js', 'text/javascript; charset=utf-8'],
      ['/ui/modules/core-composer.js', 'text/javascript; charset=utf-8'],
      ['/ui/modules/core-sessions.js', 'text/javascript; charset=utf-8'],
      ['/ui/modules/core-stream.js', 'text/javascript; charset=utf-8'],
      ['/ui/modules/html-preview.js', 'text/javascript; charset=utf-8'],
      ['/ui/modules/panel-bookmarks.js', 'text/javascript; charset=utf-8'],
      ['/ui/modules/panel-diag-storage.js', 'text/javascript; charset=utf-8'],
      ['/ui/modules/panel-scheduled.js', 'text/javascript; charset=utf-8'],
      ['/ui/modules/panel-prs.js', 'text/javascript; charset=utf-8'],
      ['/ui/modules/panel-config.js', 'text/javascript; charset=utf-8'],
      ['/ui/modules/panel-git.js', 'text/javascript; charset=utf-8'],
      ['/ui/modules/panel-usage.js', 'text/javascript; charset=utf-8'],
      ['/ui/modules/panel-settings-perms.js', 'text/javascript; charset=utf-8'],
      ['/ui/modules/panel-terminal.js', 'text/javascript; charset=utf-8'],
      ['/ui/modules/panel-host-tabs.js', 'text/javascript; charset=utf-8'],
      ['/ui/modules/panel-github.js', 'text/javascript; charset=utf-8'],
      ['/ui/modules/panel-permissions.js', 'text/javascript; charset=utf-8'],
      ['/ui/modules/panel-workspace-files.js', 'text/javascript; charset=utf-8'],
      ['/ui/modules/panel-agents.js', 'text/javascript; charset=utf-8'],
      ['/ui/modules/panel-organize-sheets.js', 'text/javascript; charset=utf-8'],
      ['/ui/modules/panel-artifacts.js', 'text/javascript; charset=utf-8'],
      ['/ui/modules/panel-daemons.js', 'text/javascript; charset=utf-8'],
      ['/ui/modules/panel-access-search.js', 'text/javascript; charset=utf-8'],
      ['/ui/modules/panel-runs-diag.js', 'text/javascript; charset=utf-8'],
    ];

    for (const [assetPath, mime] of expectedAssets) {
      const res = await rawRequest(port, assetPath, {
        headers: { 'Accept-Encoding': 'br, gzip' },
      });
      expect(res.status, `GET ${assetPath}`).toBe(200);
      expect(res.headers['content-type']).toBe(mime);
      expect(res.headers['content-encoding']).toBe('br');
      expect(res.headers['vary']).toBe('Accept-Encoding');
    }
  });

  it('rejects path traversal and dotfiles under /ui/*', async () => {
    const { port } = await bootGateway();
    for (const badPath of [
      '/ui/styles/../../package.json',
      '/ui/modules/%2e%2e/server.ts',
      '/ui/..%2fpackage.json',
      '/ui/.env',
      '/ui/styles/.hidden',
    ]) {
      const res = await rawRequest(port, badPath);
      expect([400, 404], `path ${badPath}`).toContain(res.status);
    }
  });

  it('serves binary PNG and small (<1024 B) assets uncompressed', async () => {
    const { port } = await bootGateway();

    const pngDisk = readFileSync(join(publicDir, 'apple-touch-icon.png'));
    const pngRes = await rawRequest(port, '/ui/apple-touch-icon.png', {
      headers: { 'Accept-Encoding': 'br, gzip' },
    });
    expect(pngRes.status).toBe(200);
    expect(pngRes.headers['content-type']).toBe('image/png');
    expect(pngRes.headers['content-encoding']).toBeUndefined();
    expect(pngRes.body.equals(pngDisk)).toBe(true);

    // icon.svg is 626 bytes (< 1024 B threshold), so served uncompressed
    const svgDisk = readFileSync(join(publicDir, 'icon.svg'));
    expect(svgDisk.length).toBeLessThan(1024);
    const svgRes = await rawRequest(port, '/ui/icon.svg', {
      headers: { 'Accept-Encoding': 'br, gzip' },
    });
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers['content-type']).toBe('image/svg+xml');
    expect(svgRes.headers['content-encoding']).toBeUndefined();
    expect(svgRes.headers['vary']).toBe('Accept-Encoding');
    expect(svgRes.body.equals(svgDisk)).toBe(true);
  });

  it('redirects /ui without trailing slash to /ui/ so relative assets resolve', async () => {
    const { port } = await bootGateway();
    const res = await rawRequest(port, '/ui');
    expect(res.status).toBe(301);
    expect(res.headers['location']).toBe('/ui/');
  });
});

describe('modular public/modules/*.js registration & live context bridge (#326, #331, #335)', () => {
  it('registers all 27 modules and wires live getters cleanly against index.html DOM', () => {
    const html = readFileSync(join(publicDir, 'index.html'), 'utf8');
    const dom = new JSDOM(html, { url: 'http://127.0.0.1:4123/ui/' });
    const win = dom.window;
    const doc = win.document;

    // Verify stylesheet links and module script tags in index.html
    expect(html).toContain('<link rel="stylesheet" href="/ui/styles/app.css" />');
    expect(html).toContain(
      '<link rel="stylesheet" href="/ui/styles/panels.css" />',
    );

    const registered: Record<string, (ctx: Record<string, unknown>) => Record<string, unknown>> =
      Object.create(null);

    const moduleFiles = [
      ['core-shell-nav', 'core-shell-nav.js'],
      ['core-auth-boot', 'core-auth-boot.js'],
      ['core-transcript', 'core-transcript.js'],
      ['core-status-controls', 'core-status-controls.js'],
      ['core-composer', 'core-composer.js'],
      ['core-sessions', 'core-sessions.js'],
      ['core-stream', 'core-stream.js'],
      ['html-preview', 'html-preview.js'],
      ['bookmarks', 'panel-bookmarks.js'],
      ['diag-storage', 'panel-diag-storage.js'],
      ['scheduled', 'panel-scheduled.js'],
      ['prs', 'panel-prs.js'],
      ['config', 'panel-config.js'],
      ['git', 'panel-git.js'],
      ['usage', 'panel-usage.js'],
      ['settings-perms', 'panel-settings-perms.js'],
      ['terminal', 'panel-terminal.js'],
      ['host-tabs', 'panel-host-tabs.js'],
      ['github', 'panel-github.js'],
      ['permissions', 'panel-permissions.js'],
      ['workspace-files', 'panel-workspace-files.js'],
      ['agents', 'panel-agents.js'],
      ['organize-sheets', 'panel-organize-sheets.js'],
      ['artifacts', 'panel-artifacts.js'],
      ['daemons', 'panel-daemons.js'],
      ['access-search', 'panel-access-search.js'],
      ['runs-diag', 'panel-runs-diag.js'],
    ] as const;

    const sandbox: Record<string, unknown> = {
      window: {
        __rcModules: registered,
        __rcRegisterModule: (
          name: string,
          factory: (ctx: Record<string, unknown>) => Record<string, unknown>,
        ) => {
          registered[name] = factory;
        },
        confirm: () => true,
        fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
        addEventListener: () => {},
        removeEventListener: () => {},
        location: win.location,
        history: win.history,
      },
      document: doc,
      navigator: win.navigator,
      localStorage: win.localStorage,
      sessionStorage: win.sessionStorage,
      location: win.location,
      history: win.history,
      MutationObserver: win.MutationObserver,
      URLSearchParams,
      TextDecoder,
      Uint8Array,
      Date,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    };

    for (const [name, filename] of moduleFiles) {
      expect(html).toContain(`/ui/modules/${filename}`);
      const code = readFileSync(join(publicDir, 'modules', filename), 'utf8');
      vm.runInNewContext(code, sandbox, { filename });
      expect(typeof registered[name]).toBe('function');
    }

    // Live mutable state backing getters
    let caps: Record<string, unknown> | null = null;
    let watchedSessionId: string | null = null;
    let lastSeen: Record<string, unknown> = {};
    let storedFiles: unknown[] = [];
    let wtResetArmed = false;
    const ctx = {
      $: (id: string) => doc.getElementById(id),
      token: () => 'tok',
      panelAuthHeaders: () => ({ Authorization: 'Bearer tok' }),
      activePanelWorkspaceCwd: () => '/repo',
      describeFailure: () => 'err',
      failureDetailLine: () => 'err',
      failureError: () => new Error('err'),
      failureOf: () => 'err',
      networkFailureLine: () => 'err',
      peerErrorLabel: () => 'err',
      rcCall: async () => ({ ok: true, status: 200, body: {} }),
      rcDetail: () => 'err',
      renderRows: () => {},
      renderFooter: () => {},
      renderList: () => {},
      renderLiveStrip: () => {},
      renderMoreValues: () => {},
      renderSessionMeta: () => {},
      renderStatusLine: () => {},
      fetchContextUsage: () => {},
      setStatus: () => {},
      setListOpen: () => {},
      setMoreOpen: () => {},
      closeH1Menu: () => {},
      jumpToTurn: () => {},
      verbSessionId: () => '',
      artOpenRefusal: () => 'err',
      doDownloadAssistantFile: async () => {},
      downloadAssistantSpecBytes: async () => new Uint8Array(),
      downloadWorkspaceFileBytes: async () => new Uint8Array(),
      safeDownloadLeaf: (p: string) => p,
      strOr: (v: unknown, fb: string) =>
        typeof v === 'string' && v.trim() ? v : fb,
      wsFilesErrorText: () => 'err',
      wsTargetQuery: (p: string) => p,
      wsTargetBody: () => ({}),
      wsSectionStatusEl: () => null,
      wsLastData: {},
      wsfAsk: async () => null,
      wsfFileButton: () => doc.createElement('button'),
      wsmDrawEdits: () => {},
      wsmGate: () => false,
      daemonHasFeature: () => false,
      loadWorkspaceFiles: async () => {},
      loadWorkspaceThumb: async () => '',
      openHtmlPreview: async () => {},
      orgEl: (tag: string) => doc.createElement(tag),
      srcInput: () => doc.createElement('input'),
      convCall: async () => ({ ok: true, status: 200, body: {} }),
      copyText: async () => true,
      clean: () => {},
      convoTitle: () => '',
      fmtK: (n: number) => String(n),
      formatBytes: (n: number) => String(n),
      h1Clock: () => '0s',
      h1Text: () => {},
      inferWorkspaceMime: () => 'application/octet-stream',
      isolatedFolder: () => false,
      isPlainObject: (v: unknown) =>
        typeof v === 'object' && v !== null && !Array.isArray(v),
      isThread: () => false,
      joinPath: (a: string, b: string) => `${a}/${b}`,
      listShown: () => false,
      manifestDaemons: () => [],
      aggTimeoutMs: () => 5000,
      daemonPill: () => doc.createElement('span'),
      relTime: () => '0s',
      moreFacts: {},
      noteAssistantFilesFromRow: () => {},
      noteConversationSwitch: () => {},
      openConversationById: async () => {},
      openListSearch: () => {},
      openOnDaemonUrl: () => '',
      paintRowMarks: () => {},
      pairHtmlArtifactInMap: () => {},
      persistWatch: () => {},
      readRoster: async () => {},
      redrawWithCatalog: () => {},
      refreshCatalog: async () => {},
      registerAssistantFile: () => {},
      relativeTime: () => '1m ago',
      requestHostTerminal: async () => {},
      resumeConversation: async () => {},
      rowElapsed: () => '0s',
      saveDraft: () => {},
      scrollTranscript: () => {},
      sessionCatalogOn: () => false,
      showSessionTitle: () => {},
      startConversationIn: async () => {},
      startWatch: async () => {},
      syncSessionMetaForSession: () => {},
      toWorkspaceRelPath: (p: string) => p,
      turnRunning: () => false,
      uiRead: () => null,
      uiWrite: () => {},
      askChoice: async () => null,
      attachmentLimit: () => 1024,
      clearAssistantFiles: () => {},
      groupSwatch: () => '',
      GROUP_SWATCHES: {},
      TOKEN_ID_KEY: 'qwen-rc-token-id',
      WORKSPACE_THUMB_MIMES: {},
      catalogState: { rows: new Map() },
      folderRows: new Map(),
      sessionAsstFiles: new Map(),
      warmSessions: new Map(),
      transcriptModel: { subscribe: () => () => {}, items: [] },
      compactContextState: {
        busy: false,
        note: '',
        isError: false,
        sessionId: null,
        supported: null,
      },
      get caps() {
        return caps;
      },
      set caps(v: Record<string, unknown> | null) {
        caps = v;
      },
      get watchedSessionId() {
        return watchedSessionId;
      },
      get watchedSessionCwd() {
        return '/repo';
      },
      get watchedSessionTitle() {
        return '';
      },
      set watchedSessionTitle(_v: string) {},
      get curDirPath() {
        return '/repo';
      },
      get pastConvos() {
        return [];
      },
      get pastConvosCwd() {
        return '/repo';
      },
      get stampZone() {
        return 'UTC';
      },
      get ctxInfo() {
        return null;
      },
      get openPanelKey() {
        return null;
      },
      get wsKnownWorkspaces() {
        return [];
      },
      set wsKnownWorkspaces(_v: unknown[]) {},
      get wsTargetCwd() {
        return null;
      },
      set wsTargetCwd(_v: string | null) {},
      get wsTargetAuto() {
        return false;
      },
      set wsTargetAuto(_v: boolean) {},
      get wsFilesPath() {
        return '.';
      },
      set wsFilesPath(_v: string) {},
      get permRules() {
        return null;
      },
      set permRules(_v: unknown) {},
      get permScope() {
        return 'workspace';
      },
      set permScope(_v: string) {},
      get lastSeenEventId() {
        return null;
      },
      set lastSeenEventId(_v: unknown) {},
      get transcriptView() {
        return null;
      },
      get lastSeen() {
        return lastSeen;
      },
      set lastSeen(v: Record<string, unknown>) {
        lastSeen = v;
      },
      get storedFiles() {
        return storedFiles;
      },
      set storedFiles(v: unknown[]) {
        storedFiles = v;
      },
      get wtResetArmed() {
        return wtResetArmed;
      },
      set wtResetArmed(v: boolean) {
        wtResetArmed = v;
      },
      get liveSeqNext() {
        return 0;
      },
      set liveSeqNext(_v: number) {},
      get roster() {
        return { sessionId: null, tasks: [] };
      },
      get runsSubject() {
        return null;
      },
      set runsSubject(_v: unknown) {},
    };

    const diagApi = registered['diag-storage']!(ctx);
    const schedApi = registered['scheduled']!(ctx);
    const prsApi = registered['prs']!(ctx);
    const cfgApi = registered['config']!(ctx);
    const gitApi = registered['git']!(ctx);
    const usageApi = registered['usage']!(ctx);
    const spApi = registered['settings-perms']!(ctx);
    const termApi = registered['terminal']!(ctx);
    const hostTabsApi = registered['host-tabs']!(ctx);
    const githubApi = registered['github']!(ctx);
    const permsApi = registered['permissions']!(ctx);
    const wsFilesApi = registered['workspace-files']!(ctx);
    const agentsApi = registered['agents']!(ctx);
    const orgApi = registered['organize-sheets']!(ctx);
    const artApi = registered['artifacts']!(ctx);
    const daemonsApi = registered['daemons']!(ctx);
    const accessApi = registered['access-search']!(ctx);
    const runsApi = registered['runs-diag']!(ctx);
    registered['html-preview']!(ctx);
    registered['bookmarks']!(ctx);

    // Sanity check Phase 2 exports exist
    expect(typeof hostTabsApi['hostTabsOn']).toBe('function');
    expect(typeof githubApi['githubOn']).toBe('function');
    expect(typeof permsApi['permRulesGate']).toBe('function');
    expect(typeof wsFilesApi['daemonHasFeature']).toBe('function');
    expect(typeof agentsApi['agentsOn']).toBe('function');
    expect(typeof orgApi['convCall']).toBe('function');
    expect(typeof artApi['artifactsCanOpen']).toBe('function');
    expect(typeof daemonsApi['loadDaemonManifest']).toBe('function');
    expect(typeof accessApi['loadCommandSources']).toBe('function');
    expect(typeof runsApi['applyRenamedTitle']).toBe('function');

    // Before capabilities arrive, all feature gates return false
    expect((diagApi['canUseDaemonStorageCleanup'] as () => boolean)()).toBe(false);
    expect((schedApi['scheduledTasksOn'] as () => boolean)()).toBe(false);
    expect((prsApi['prTriageOn'] as () => boolean)()).toBe(false);
    expect((cfgApi['configPanelOn'] as () => boolean)()).toBe(false);
    expect((gitApi['workspaceGitOn'] as () => boolean)()).toBe(false);
    expect((gitApi['canCompactContext'] as () => boolean)()).toBe(false);
    expect((usageApi['usageDashboardOn'] as () => boolean)()).toBe(false);
    expect((spApi['settingsPanelOn'] as () => boolean)()).toBe(false);
    expect((termApi['webTerminalOn'] as () => boolean)()).toBe(false);
    expect((hostTabsApi['hostTabsOn'] as () => boolean)()).toBe(false);
    expect((githubApi['githubOn'] as () => boolean)()).toBe(false);
    expect((permsApi['permRulesGate'] as () => boolean)()).toBe(false);
    expect((agentsApi['agentsOn'] as () => boolean)()).toBe(false);

    // Once capabilities & session update, live getters reflect immediately
    caps = {
      remoteControl: {
        ownerScope: true,
        writeScope: true,
        hostTabs: true,
        githubClone: true,
        daemon: { available: true, features: ['workspace_file_read'] },
        workspaceControl: { permissions: true },
        daemonStorageCleanup: true,
        scheduledTasks: true,
        prTriage: true,
        workspaceModels: true,
        workspaceGit: true,
        sessionTranscriptCompact: true,
        usageDashboard: true,
        workspaceMcpControl: true,
        workspaceSettingsWrite: true,
        webTerminal: true,
      },
    };
    watchedSessionId = 'sess-live-1';

    expect((diagApi['canUseDaemonStorageCleanup'] as () => boolean)()).toBe(true);
    expect((schedApi['scheduledTasksOn'] as () => boolean)()).toBe(true);
    expect((prsApi['prTriageOn'] as () => boolean)()).toBe(true);
    expect((cfgApi['configPanelOn'] as () => boolean)()).toBe(true);
    expect((gitApi['workspaceGitOn'] as () => boolean)()).toBe(true);
    expect((gitApi['canCompactContext'] as () => boolean)()).toBe(true);
    expect((usageApi['usageDashboardOn'] as () => boolean)()).toBe(true);
    expect((spApi['settingsPanelOn'] as () => boolean)()).toBe(true);
    expect((termApi['webTerminalOn'] as () => boolean)()).toBe(true);
    expect((hostTabsApi['hostTabsOn'] as () => boolean)()).toBe(true);
    expect((githubApi['githubOn'] as () => boolean)()).toBe(true);
    expect((permsApi['permRulesGate'] as () => boolean)()).toBe(true);
    expect((wsFilesApi['daemonHasFeature'] as (f: string) => boolean)('workspace_file_read')).toBe(true);

    // Phase 3 (#335): verify all 7 core modules register and expose their core APIs
    expect(Object.keys(registered)).toHaveLength(27);
    const coreCtx = new Proxy(
      {
        ...ctx,
        PANE_QUERY: {
          matches: false,
          addEventListener: () => {},
          removeEventListener: () => {},
        },
        isNativeShell: () => false,
        bridge: {},
        TOKEN_KEY: 'qwen-rc-token',
        WATCHED_KEY: 'qwen-rc-watched',
        WINDOW_KEY: 'qwen-rc-window',
        UI_PREFIX: 'qwen-rc-ui:',
        uiSessionRead: () => null,
        uiSessionWrite: () => {},
        endedOnPurpose: new Set(),
        cards: new Map(),
        selfEchoes: [],
        runningToolIds: new Set(),
        logLines: [],
        appendCapped: () => {},
        log: () => {},
        tpsState: {},
        liveStripOrder: [],
        sessionErrors: new Map(),
        daemonSessionDead: new Set(),
        prewarmedIds: new Set(),
        rosterCounts: new Map(),
        warmHistory: [],
        PLACE_NAME: 'place',
        WAKE_STALE_STREAM_MS: 28000,
        WORKSPACES_KEY: 'qwen-rc-workspaces',
        MAX_RECENT: 5,
      } as Record<string, unknown>,
      {
        get(target, prop) {
          if (prop in target) return target[prop as string];
          return () => {};
        },
        set(target, prop, value) {
          target[prop as string] = value;
          return true;
        },
      },
    );
    const shellNavApi = registered['core-shell-nav']!(coreCtx);
    const authBootApi = registered['core-auth-boot']!(coreCtx);
    const transcriptApi = registered['core-transcript']!(coreCtx);
    const statusCtrlApi = registered['core-status-controls']!(coreCtx);
    const composerApi = registered['core-composer']!(coreCtx);
    const sessionsApi = registered['core-sessions']!(coreCtx);
    const streamApi = registered['core-stream']!(coreCtx);
    expect(typeof shellNavApi['setMoreOpen']).toBe('function');
    expect(typeof shellNavApi['endSession']).toBe('function');
    expect(typeof authBootApi['runAuthGate']).toBe('function');
    expect(typeof transcriptApi['renderFrame']).toBe('function');
    expect(typeof transcriptApi['describeFailure']).toBe('function');
    expect(typeof statusCtrlApi['renderFooter']).toBe('function');
    expect(typeof statusCtrlApi['syncBundleExportControls']).toBe('function');
    expect(typeof composerApi['drainOutbox']).toBe('function');
    expect(typeof composerApi['renderPendingAttachments']).toBe('function');
    expect(typeof sessionsApi['renderList']).toBe('function');
    expect(typeof sessionsApi['renderLiveStrip']).toBe('function');
    expect(typeof streamApi['startWatch']).toBe('function');
    expect(typeof streamApi['resumeConversation']).toBe('function');
  });
});
