/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, afterEach } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DaemonCapabilityMissingError } from '@qwen-code/sdk/daemon';
import {
  UnknownSessionError,
  exportSessionBundleOnPrimary,
  importSessionBundleOnPrimary,
  type PrimaryWorkspaceDeleteClient,
  type SessionDaemon,
} from '../daemonPool.js';
import type { AuditRecorder } from '../auditLog.js';
import { requireScope } from '../auth.js';
import { OWNER } from '../scopes.js';
import { gateJsonBody } from './sessionAttachments.js';
import {
  createSessionBundleExportRoute,
  createSessionBundleImportRoute,
  createSessionBundlePreviewRoute,
} from './sessionPortability.js';

const SID = '11111111-1111-1111-1111-111111111111';
// Minimal valid PK local file header magic bytes.
const FAKE_ZIP = Uint8Array.from([
  0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00,
]);

/** Build a minimal stored ZIP archive whose first entry is manifest.json. */
function makePortableBundleZip(manifest: Record<string, unknown>): Uint8Array {
  const nameBytes = new TextEncoder().encode('manifest.json');
  const dataBytes = new TextEncoder().encode(JSON.stringify(manifest));
  const out = new Uint8Array(30 + nameBytes.length + dataBytes.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x04034b50, true); // Local file header signature
  view.setUint16(4, 20, true); // Version needed
  view.setUint16(6, 0x0800, true); // UTF-8 flag
  view.setUint16(8, 0, true); // Stored (method 0)
  view.setUint32(18, dataBytes.length, true); // Compressed size
  view.setUint32(22, dataBytes.length, true); // Uncompressed size
  view.setUint16(26, nameBytes.length, true); // Filename length
  view.setUint16(28, 0, true); // Extra field length
  out.set(nameBytes, 30);
  out.set(dataBytes, 30 + nameBytes.length);
  return out;
}

let server: Server | undefined;

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
});

function recorder() {
  const entries: Array<Record<string, unknown>> = [];
  const audit = {
    record: async (e: Record<string, unknown>) => {
      entries.push(e);
    },
  } as unknown as AuditRecorder;
  return { audit, entries };
}

async function mount(
  daemon: Pick<SessionDaemon, 'exportSessionBundle' | 'importSessionBundle'>,
  audit?: AuditRecorder,
  clientScopes: string[] = ['owner'],
): Promise<string> {
  const app = express();
  app.use(gateJsonBody(express.json()));
  app.use((req, _res, next) => {
    (req as { rcClient?: unknown }).rcClient = {
      id: 'tok_owner',
      scopes: clientScopes,
    };
    next();
  });
  app.get('/session/:id/bundle', createSessionBundleExportRoute(daemon, audit));
  app.post(
    '/rc/sessions/import/preview',
    requireScope(OWNER, audit),
    express.raw({
      type: [
        'application/zip',
        'application/octet-stream',
        'application/x-zip-compressed',
      ],
      limit: '50mb',
    }),
    createSessionBundlePreviewRoute(),
  );
  app.post(
    '/rc/sessions/import',
    requireScope(OWNER, audit),
    express.raw({
      type: [
        'application/zip',
        'application/octet-stream',
        'application/x-zip-compressed',
      ],
      limit: '50mb',
    }),
    createSessionBundleImportRoute(daemon, audit),
  );
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

describe('GET /session/:id/bundle & POST /rc/sessions/import', () => {
  it('exports raw ZIP bytes with safe headers and audits byte count', async () => {
    const { audit, entries } = recorder();
    let seenOpts: unknown;
    const daemon: Pick<
      SessionDaemon,
      'exportSessionBundle' | 'importSessionBundle'
    > = {
      exportSessionBundle: async (_sid, opts) => {
        seenOpts = opts;
        return {
          bytes: FAKE_ZIP,
          filename: '../evil/my "chat" bundle.zip',
          contentType: 'application/zip',
        };
      },
    };
    const base = await mount(daemon, audit);
    const res = await fetch(`${base}/session/${SID}/bundle?includeArtifacts=1`);

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/zip');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    const disp = res.headers.get('content-disposition') ?? '';
    expect(disp).toMatch(/^attachment; filename="[A-Za-z0-9._-]+\.zip"$/);
    expect(disp).not.toContain('..');

    const bodyBytes = new Uint8Array(await res.arrayBuffer());
    expect(bodyBytes).toEqual(FAKE_ZIP);
    expect(seenOpts).toMatchObject({ includeArtifacts: true });

    expect(entries).toMatchObject([
      {
        action: 'session_bundle_exported',
        actorTokenId: 'tok_owner',
        target: SID,
        detail: { bytes: FAKE_ZIP.byteLength, includeArtifacts: true },
      },
    ]);
  });

  it('rejects invalid sessionId with 404 and maps UnknownSessionError to 409', async () => {
    const daemon: Pick<
      SessionDaemon,
      'exportSessionBundle' | 'importSessionBundle'
    > = {
      exportSessionBundle: async () => {
        throw new UnknownSessionError(SID);
      },
    };
    const base = await mount(daemon);

    expect((await fetch(`${base}/session/bad!!id/bundle`)).status).toBe(404);
    const res = await fetch(`${base}/session/${SID}/bundle`);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'session_not_loaded' });
  });

  it('maps missing bundle capability to 502 bundle_unsupported', async () => {
    const daemon: Pick<
      SessionDaemon,
      'exportSessionBundle' | 'importSessionBundle'
    > = {
      exportSessionBundle: async () => {
        throw new DaemonCapabilityMissingError(
          'workspace_session_bundle_export_v1',
          'unsupported',
        );
      },
    };
    const base = await mount(daemon);
    const res = await fetch(`${base}/session/${SID}/bundle`);
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ code: 'bundle_unsupported' });
  });

  it('imports a valid ZIP payload, auto-generates Idempotency-Key when omitted, and audits the import', async () => {
    const { audit, entries } = recorder();
    let receivedBytes: Uint8Array | undefined;
    let receivedOpts: Record<string, unknown> | undefined;
    const daemon: Pick<
      SessionDaemon,
      'exportSessionBundle' | 'importSessionBundle'
    > = {
      importSessionBundle: async (zipBytes, opts) => {
        receivedBytes = zipBytes;
        receivedOpts = opts as Record<string, unknown>;
        return {
          operationId: opts?.idempotencyKey ?? 'op-1',
          status: 'succeeded',
          workspaceId: 'ws-1',
          workspaceCwd: '/proj/app',
          sessionId: 'imported-sess-1',
        };
      },
    };
    const base = await mount(daemon, audit);
    const res = await fetch(`${base}/rc/sessions/import?workspace=/proj/app`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/zip',
        'X-Filename': 'exported.zip',
      },
      body: FAKE_ZIP,
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      status: 'succeeded',
      sessionId: 'imported-sess-1',
      workspaceCwd: '/proj/app',
    });
    expect(new Uint8Array(receivedBytes!)).toEqual(FAKE_ZIP);
    expect(receivedOpts?.workspaceCwd).toBe('/proj/app');
    expect(receivedOpts?.filename).toBe('exported.zip');
    expect(typeof receivedOpts?.idempotencyKey).toBe('string');
    expect((receivedOpts?.idempotencyKey as string).length).toBeGreaterThan(0);

    expect(entries).toMatchObject([
      {
        action: 'session_bundle_imported',
        actorTokenId: 'tok_owner',
        target: 'imported-sess-1',
        detail: {
          bytes: FAKE_ZIP.byteLength,
          status: 'succeeded',
          includeArtifacts: false,
        },
      },
    ]);
  });

  it('emits X-Bundle-Artifact-* headers and Access-Control-Expose-Headers when export returns a summary (#334)', async () => {
    const daemon: Pick<
      SessionDaemon,
      'exportSessionBundle' | 'importSessionBundle'
    > = {
      exportSessionBundle: async (_sid, opts) => ({
        bytes: FAKE_ZIP,
        filename: 'with-files.zip',
        contentType: 'application/zip',
        summary: {
          title: 'Files session',
          sourceSessionId: SID,
          artifactMode: opts?.includeArtifacts ? 'partial' : 'excluded',
          artifacts: [
            {
              artifactId: 'a1',
              title: 'Report',
              status: 'included',
              relativePath: 'docs/report.md',
            },
            {
              artifactId: 'a2',
              title: 'Secret',
              status: 'denied',
            },
            {
              artifactId: 'a3',
              title: 'Chart',
              status: 'included',
              relativePath: 'charts/out.png',
            },
          ],
        },
      }),
    };
    const base = await mount(daemon);
    const res = await fetch(`${base}/session/${SID}/bundle?includeArtifacts=1`);

    expect(res.status).toBe(200);
    expect(res.headers.get('x-bundle-artifact-mode')).toBe('partial');
    expect(res.headers.get('x-bundle-artifacts-included')).toBe('2');
    expect(res.headers.get('x-bundle-artifacts-total')).toBe('3');
    const exposed = res.headers.get('access-control-expose-headers') ?? '';
    expect(exposed).toContain('X-Bundle-Artifact-Mode');
    expect(exposed).toContain('X-Bundle-Artifacts-Included');
    expect(exposed).toContain('X-Bundle-Artifacts-Total');
  });

  it('forwards includeArtifacts and idPolicy on import, returns artifacts[], and audits includeArtifacts (#334)', async () => {
    const { audit, entries } = recorder();
    let seenOpts: Record<string, unknown> | undefined;
    const daemon: Pick<
      SessionDaemon,
      'exportSessionBundle' | 'importSessionBundle'
    > = {
      importSessionBundle: async (_bytes, opts) => {
        seenOpts = opts as Record<string, unknown>;
        return {
          operationId: opts?.idempotencyKey ?? 'op-2',
          status: 'succeeded',
          workspaceCwd: '/proj/app',
          sessionId: 'imported-files-1',
          artifacts: [
            {
              artifactId: 'a1',
              title: 'Report',
              status: 'restored',
              relativePath: 'docs/report.md',
            },
            {
              artifactId: 'a2',
              title: 'Large',
              status: 'omitted',
              reason: 'too_large',
            },
          ],
        };
      },
    };
    const base = await mount(daemon, audit);
    const res = await fetch(
      `${base}/rc/sessions/import?includeArtifacts=1&idPolicy=preserve`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/zip' },
        body: FAKE_ZIP,
      },
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      status: 'succeeded',
      sessionId: 'imported-files-1',
      artifacts: [
        { artifactId: 'a1', status: 'restored', relativePath: 'docs/report.md' },
        { artifactId: 'a2', status: 'omitted', reason: 'too_large' },
      ],
    });
    expect(seenOpts).toMatchObject({
      includeArtifacts: true,
      idPolicy: 'preserve',
    });
    expect(entries).toMatchObject([
      {
        action: 'session_bundle_imported',
        target: 'imported-files-1',
        detail: {
          bytes: FAKE_ZIP.byteLength,
          status: 'succeeded',
          includeArtifacts: true,
        },
      },
    ]);

    // Also supports X-Include-Artifacts header and rejects invalid idPolicy.
    const hdrRes = await fetch(`${base}/rc/sessions/import`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/zip',
        'X-Include-Artifacts': 'true',
      },
      body: FAKE_ZIP,
    });
    expect(hdrRes.status).toBe(200);
    expect(seenOpts).toMatchObject({
      includeArtifacts: true,
      idPolicy: 'regenerate',
    });

    const badPolicy = await fetch(`${base}/rc/sessions/import?idPolicy=bogus`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/zip' },
      body: FAKE_ZIP,
    });
    expect(badPolicy.status).toBe(400);
    expect(await badPolicy.json()).toMatchObject({ code: 'invalid_id_policy' });
  });

  it('POST /rc/sessions/import/preview parses valid portable ZIP manifest and rejects invalid bundles (#334)', async () => {
    const validZip = makePortableBundleZip({
      format: 'qwen-session',
      version: 1,
      sourceSessionId: SID,
      title: 'Portable Demo',
      artifactMode: 'complete',
      artifacts: [
        {
          artifactId: 'art-1',
          title: 'Notes',
          status: 'included',
          file: { relativePath: 'notes/todo.md' },
        },
      ],
    });
    const base = await mount({});

    const okRes = await fetch(`${base}/rc/sessions/import/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/zip' },
      body: validZip,
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      title: 'Portable Demo',
      sourceSessionId: SID,
      artifactMode: 'complete',
      artifacts: [
        {
          artifactId: 'art-1',
          title: 'Notes',
          status: 'included',
          relativePath: 'notes/todo.md',
        },
      ],
    });

    const badZip = await fetch(`${base}/rc/sessions/import/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/zip' },
      body: FAKE_ZIP,
    });
    expect(badZip.status).toBe(400);
    expect(await badZip.json()).toMatchObject({ code: 'invalid_bundle' });

    const notZip = await fetch(`${base}/rc/sessions/import/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: Buffer.from('not-a-zip'),
    });
    expect(notZip.status).toBe(400);
    expect(await notZip.json()).toMatchObject({ code: 'invalid_bundle' });
  });

  it('enforces OWNER scope on POST /rc/sessions/import/preview (#334)', async () => {
    const validZip = makePortableBundleZip({
      format: 'qwen-session',
      version: 1,
      sourceSessionId: SID,
      title: 'Owner Only',
      artifactMode: 'excluded',
      artifacts: [],
    });
    const base = await mount({}, undefined, ['write']);
    const res = await fetch(`${base}/rc/sessions/import/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/zip' },
      body: validZip,
    });
    expect(res.status).toBe(403);
  });

  it('forwards includeArtifacts and idPolicy in daemonPool primary helpers and returns summary/artifacts (#334)', async () => {
    let exportCall: unknown;
    let importCall: unknown;
    const summary = {
      title: 'Primary Helper Test',
      sourceSessionId: SID,
      artifactMode: 'complete' as const,
      artifacts: [
        {
          artifactId: 'a1',
          title: 'Spec',
          status: 'included' as const,
          relativePath: 'spec.md',
        },
      ],
    };
    const fakeClient = {
      capabilities: async () => ({
        workspaces: [
          {
            id: 'ws-primary',
            cwd: '/repo',
            primary: true,
            workspaceGeneration: 'gen-1',
          },
        ],
      }),
      workspaceById: () => ({
        exportSessionBundle: async (_sid: string, opts: unknown) => {
          exportCall = opts;
          return {
            filename: 'bundle.zip',
            summary,
            body: new ReadableStream<Uint8Array>({
              start(ctrl) {
                ctrl.enqueue(FAKE_ZIP);
                ctrl.close();
              },
            }),
          };
        },
        importSessions: async (_items: unknown, opts: unknown) => {
          importCall = opts;
          return [
            {
              operationId: 'op-1',
              status: 'succeeded',
              sessionId: 'new-sid',
              artifacts: [
                {
                  artifactId: 'a1',
                  title: 'Spec',
                  status: 'restored',
                  relativePath: 'spec.md',
                },
              ],
            },
          ];
        },
      }),
      workspaceByCwd: () => ({}),
    } as unknown as PrimaryWorkspaceDeleteClient;

    const exported = await exportSessionBundleOnPrimary(fakeClient, SID, {
      includeArtifacts: true,
    });
    expect(exportCall).toMatchObject({
      workspaceGeneration: 'gen-1',
      includeArtifacts: true,
    });
    expect(exported.summary).toEqual(summary);
    expect(exported.bytes).toEqual(FAKE_ZIP);

    const imported = await importSessionBundleOnPrimary(fakeClient, FAKE_ZIP, {
      includeArtifacts: true,
      idPolicy: 'preserve',
      idempotencyKey: 'op-1',
    });
    expect(importCall).toMatchObject({
      workspaceGeneration: 'gen-1',
      includeArtifacts: true,
      idPolicy: 'preserve',
    });
    expect(imported.artifacts).toEqual([
      {
        artifactId: 'a1',
        title: 'Spec',
        status: 'restored',
        relativePath: 'spec.md',
      },
    ]);
  });

  it('rejects empty or non-ZIP payloads with 400 invalid_bundle_zip and invalid Idempotency-Key with 400', async () => {
    const daemon: Pick<
      SessionDaemon,
      'exportSessionBundle' | 'importSessionBundle'
    > = {
      importSessionBundle: async () => ({ status: 'succeeded' }),
    };
    const base = await mount(daemon);

    const notZip = await fetch(`${base}/rc/sessions/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/zip' },
      body: Buffer.from('not a zip file'),
    });
    expect(notZip.status).toBe(400);
    expect(await notZip.json()).toMatchObject({ code: 'invalid_bundle_zip' });

    const empty = await fetch(`${base}/rc/sessions/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: Buffer.alloc(0),
    });
    expect(empty.status).toBe(400);
    expect(await empty.json()).toMatchObject({ code: 'invalid_bundle_zip' });

    const badIdem = await fetch(`${base}/rc/sessions/import`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/zip',
        'Idempotency-Key': 'bad key with spaces!',
      },
      body: FAKE_ZIP,
    });
    expect(badIdem.status).toBe(400);
    expect(await badIdem.json()).toMatchObject({
      code: 'invalid_idempotency_key',
    });
  });
});
