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
import { UnknownSessionError, type SessionDaemon } from '../daemonPool.js';
import type { AuditRecorder } from '../auditLog.js';
import {
  createSessionBundleExportRoute,
  createSessionBundleImportRoute,
} from './sessionPortability.js';

const SID = '11111111-1111-1111-1111-111111111111';
// Minimal valid PK local file header magic bytes.
const FAKE_ZIP = Uint8Array.from([
  0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00,
]);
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
): Promise<string> {
  const app = express();
  app.use((req, _res, next) => {
    (req as { rcClient?: unknown }).rcClient = { id: 'tok_owner' };
    next();
  });
  app.get('/session/:id/bundle', createSessionBundleExportRoute(daemon, audit));
  app.post(
    '/rc/sessions/import',
    express.raw({
      type: ['application/zip', 'application/octet-stream'],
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
        detail: { bytes: FAKE_ZIP.byteLength, status: 'succeeded' },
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
