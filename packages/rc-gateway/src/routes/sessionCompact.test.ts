/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { DaemonSessionCompactResult } from '@qwen-code/sdk/daemon';
import type { AuditEntry, AuditRecorder } from '../auditLog.js';
import { requireScope } from '../auth.js';
import { WRITE } from '../scopes.js';
import {
  createSessionCompactRoute,
  type SessionCompactDaemon,
} from './sessionCompact.js';

const SESSION_ID = '11111111-2222-4333-8444-555555555555';

const sampleCompactResult: DaemonSessionCompactResult = {
  v: 1,
  sessionId: SESSION_ID,
  status: 'compacted',
  beforeBytes: 32_000,
  afterBytes: 12_000,
  savedBytes: 20_000,
  removedRecords: {
    attributionSnapshots: 3,
    redundantReanchors: 5,
  },
  rewiredParentUuids: 2,
  migratedAttributionSidecar: true,
};

async function mount(
  daemon: SessionCompactDaemon,
  scopes: string[] = ['write'],
) {
  const auditRows: AuditEntry[] = [];
  const audit: AuditRecorder = {
    record: async (entry) => {
      auditRows.push(entry);
    },
  };
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as { rcClient?: unknown }).rcClient = {
      id: 'tok-writer',
      scopes,
    };
    next();
  });
  app.post(
    '/session/:id/compact',
    requireScope(WRITE, audit),
    createSessionCompactRoute(daemon, audit),
  );
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const port = (server.address() as AddressInfo).port;
  return {
    base: `http://127.0.0.1:${port}`,
    auditRows,
    close: () => new Promise((r) => server.close(r)),
  };
}

describe('POST /session/:id/compact (#324)', () => {
  it('supports dryRun and live compaction with audit logging', async () => {
    const compactSessionTranscript = vi.fn(
      async (_id: string, opts?: { dryRun?: boolean }) => ({
        ...sampleCompactResult,
        status: opts?.dryRun ? ('dry_run' as const) : ('compacted' as const),
      }),
    );
    const { base, auditRows, close } = await mount({
      compactSessionTranscript,
    });
    try {
      const dryRes = await fetch(`${base}/session/11111111-2222-4333-8444-555555555555/compact`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dryRun: true, workspace: '/repo/a' }),
      });
      expect(dryRes.status).toBe(200);
      await expect(dryRes.json()).resolves.toMatchObject({
        status: 'dry_run',
        savedBytes: 20_000,
      });
      expect(compactSessionTranscript).toHaveBeenCalledWith('11111111-2222-4333-8444-555555555555', {
        dryRun: true,
        workspace: '/repo/a',
        cwd: '/repo/a',
      });

      const liveRes = await fetch(`${base}/session/11111111-2222-4333-8444-555555555555/compact`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dryRun: false }),
      });
      expect(liveRes.status).toBe(200);
      await expect(liveRes.json()).resolves.toEqual(sampleCompactResult);

      expect(auditRows.map((a) => a.action)).toEqual([
        'session_transcript_compacted',
        'session_transcript_compacted',
      ]);
      expect(auditRows[0]?.target).toBe('11111111-2222-4333-8444-555555555555');
      expect(auditRows[0]?.detail).toMatchObject({
        dryRun: true,
        status: 'dry_run',
        savedBytes: 20_000,
      });
      expect(auditRows[1]?.detail).toMatchObject({
        dryRun: false,
        status: 'compacted',
      });
    } finally {
      await close();
    }
  });

  it('enforces WRITE scope and validates inputs', async () => {
    const compactSessionTranscript = vi.fn(async () => sampleCompactResult);
    const reader = await mount({ compactSessionTranscript }, ['session:read']);
    const writer = await mount({ compactSessionTranscript }, ['write']);
    try {
      const denied = await fetch(`${reader.base}/session/11111111-2222-4333-8444-555555555555/compact`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(denied.status).toBe(403);

      const badDry = await fetch(`${writer.base}/session/11111111-2222-4333-8444-555555555555/compact`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dryRun: 'yes' }),
      });
      expect(badDry.status).toBe(400);
      expect((await badDry.json()).code).toBe('invalid_dry_run');

      const badId = await fetch(`${writer.base}/session/..%2Fescape/compact`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(badId.status).toBe(404);
      expect(compactSessionTranscript).not.toHaveBeenCalled();
    } finally {
      await reader.close();
      await writer.close();
    }
  });

  it('preserves 409 session_busy and 422 transcript_compact_unsafe, and maps bare 404 to 502', async () => {
    const busy = await mount({
      compactSessionTranscript: vi.fn(async () => {
        throw Object.assign(new Error('409'), {
          status: 409,
          body: {
            error: 'Session 11111111-2222-4333-8444-555555555555 is live',
            code: 'session_busy',
            sessionId: '11111111-2222-4333-8444-555555555555',
          },
        });
      }),
    });
    const unsafe = await mount({
      compactSessionTranscript: vi.fn(async () => {
        throw Object.assign(new Error('422'), {
          status: 422,
          body: {
            error: 'Cannot compact losslessly',
            code: 'transcript_compact_unsafe',
            sessionId: '11111111-2222-4333-8444-555555555555',
          },
        });
      }),
    });
    const oldDaemon = await mount({
      compactSessionTranscript: vi.fn(async () => {
        throw Object.assign(new Error('404'), {
          status: 404,
          body: { error: 'Not Found' },
        });
      }),
    });

    try {
      const rBusy = await fetch(`${busy.base}/session/11111111-2222-4333-8444-555555555555/compact`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(rBusy.status).toBe(409);
      await expect(rBusy.json()).resolves.toMatchObject({
        code: 'session_busy',
      });

      const rUnsafe = await fetch(`${unsafe.base}/session/11111111-2222-4333-8444-555555555555/compact`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(rUnsafe.status).toBe(422);
      await expect(rUnsafe.json()).resolves.toMatchObject({
        code: 'transcript_compact_unsafe',
      });

      const rOld = await fetch(`${oldDaemon.base}/session/11111111-2222-4333-8444-555555555555/compact`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(rOld.status).toBe(502);
      await expect(rOld.json()).resolves.toMatchObject({
        code: 'session_compact_unsupported',
      });
    } finally {
      await busy.close();
      await unsafe.close();
      await oldDaemon.close();
    }
  });
});
