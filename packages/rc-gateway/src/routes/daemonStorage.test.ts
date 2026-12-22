/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import express from 'express';
import {
  DaemonHttpError,
  type DaemonCleanupRunResponse,
  type DaemonCleanupStatusResponse,
  type DaemonStorageInventory,
} from '@qwen-code/sdk';
import type { AuditEntry, AuditRecorder } from '../auditLog.js';
import type { SessionDaemon } from '../daemonPool.js';
import { createGatewayApp } from '../server.js';
import { TokenStore } from '../tokenStore.js';
import { PairingService } from '../pairing.js';
import {
  createDaemonCleanupRunRoute,
  createDaemonCleanupStatusRoute,
  createDaemonStorageInventoryRoute,
} from './daemonStorage.js';
import { resetDaemonAuthAuditThrottle } from './daemonAuth.js';

const sampleInventory: DaemonStorageInventory = {
  generatedAt: '2026-12-22T00:00:00.000Z',
  truncated: false,
  qwenHome: '/home/user/.qwen',
  topLevelDirs: [
    {
      name: 'projects',
      path: '/home/user/.qwen/projects',
      exists: true,
      bytes: 10_485_760,
      files: 12,
    },
  ],
  worktrees: [
    {
      workspaceCwd: '/home/user/repo',
      path: '/home/user/repo/.qwen/worktrees/old',
      bytes: 5_242_880,
      reclaimableBytes: 4_194_304,
      inUse: false,
      inUseReasons: [],
    },
  ],
  largeTranscripts: [],
  backups: [],
  reclaimableSummary: {
    totalWorktreeBytes: 5_242_880,
    reclaimableWorktreeBytes: 4_194_304,
    inUseWorktreeBytes: 0,
    worktreeCount: 1,
    inUseWorktreeCount: 0,
    topLevelDirsBytes: 10_485_760,
    largeTranscriptsBytes: 0,
    backupBytes: 0,
  },
};

const sampleCleanupStatus: DaemonCleanupStatusResponse = {
  categories: ['tool-results', 'updates', 'agent-worktrees'],
  cleanupStatus: {
    enabled: true,
    running: false,
    intervalMs: 86_400_000,
    lastRun: {
      reason: 'manual',
      startedAt: '2026-12-21T23:00:00.000Z',
      finishedAt: '2026-12-21T23:00:02.000Z',
      durationMs: 2000,
      totalRemoved: 4,
      totalReclaimedBytes: 2_097_152,
      totalErrors: 0,
    },
  },
};

const sampleCleanupRun: DaemonCleanupRunResponse = {
  cleanup: {
    dryRun: true,
    reason: 'manual',
    startedAt: '2026-12-22T00:00:00.000Z',
    finishedAt: '2026-12-22T00:00:01.000Z',
    durationMs: 1000,
    totalRemoved: 3,
    totalReclaimedBytes: 1_048_576,
    totalErrors: 0,
    categories: [
      {
        category: 'tool-results',
        removed: 2,
        reclaimedBytes: 524_288,
        errors: 0,
      },
      {
        category: 'updates',
        removed: 1,
        reclaimedBytes: 524_288,
        errors: 0,
      },
    ],
  },
  cleanupStatus: sampleCleanupStatus.cleanupStatus,
};

const servers: Server[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  resetDaemonAuthAuditThrottle();
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.close(() => resolve());
        }),
    ),
  );
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function mountStandalone(
  daemon: Pick<
    SessionDaemon,
    'getDaemonStorageInventory' | 'getDaemonCleanupStatus' | 'runDaemonCleanup'
  >,
  audit?: AuditRecorder,
) {
  const app = express();
  app.use((req, _res, next) => {
    req.rcClient = { id: 'tok-owner', scopes: ['owner'] };
    next();
  });
  app.get(
    '/rc/daemon/storage/inventory',
    createDaemonStorageInventoryRoute(daemon),
  );
  app.get('/rc/daemon/cleanup', createDaemonCleanupStatusRoute(daemon));
  app.post(
    '/rc/daemon/cleanup',
    express.json(),
    createDaemonCleanupRunRoute(daemon, audit),
  );
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  servers.push(server);
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

describe('GET /rc/daemon/storage/inventory', () => {
  it('validates topN and maxDurationMs bounds and rejects unknown params', async () => {
    const getDaemonStorageInventory = vi.fn(async () => sampleInventory);
    const base = await mountStandalone({ getDaemonStorageInventory });

    for (const badQuery of [
      '?topN=0',
      '?topN=101',
      '?topN=abc',
      '?maxDurationMs=0',
      '?maxDurationMs=60001',
      '?unknown=1',
    ]) {
      const res = await fetch(`${base}/rc/daemon/storage/inventory${badQuery}`);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        code: 'invalid_storage_inventory_query',
      });
    }
    expect(getDaemonStorageInventory).not.toHaveBeenCalled();

    const ok = await fetch(
      `${base}/rc/daemon/storage/inventory?topN=15&maxDurationMs=5000`,
    );
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe('no-store');
    expect(await ok.json()).toEqual(sampleInventory);
    expect(getDaemonStorageInventory).toHaveBeenCalledWith(
      expect.objectContaining({
        topN: 15,
        maxDurationMs: 5000,
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it('maps 404/unsupported to 502 and passes 403 through', async () => {
    const baseMissing = await mountStandalone({});
    const rMissing = await fetch(`${baseMissing}/rc/daemon/storage/inventory`);
    expect(rMissing.status).toBe(502);
    expect(await rMissing.json()).toMatchObject({
      code: 'storage_inventory_unsupported',
    });

    const base403 = await mountStandalone({
      getDaemonStorageInventory: async () => {
        throw new DaemonHttpError(
          403,
          {
            error: 'Primary daemon required',
            code: 'storage_inventory_connection_unsupported',
          },
          'GET /daemon/storage/inventory',
        );
      },
    });
    const r403 = await fetch(`${base403}/rc/daemon/storage/inventory`);
    expect(r403.status).toBe(403);
    expect(await r403.json()).toMatchObject({
      code: 'storage_inventory_connection_unsupported',
    });
  });
});

describe('GET /rc/daemon/cleanup and POST /rc/daemon/cleanup', () => {
  it('relays GET /rc/daemon/cleanup status', async () => {
    const getDaemonCleanupStatus = vi.fn(async () => sampleCleanupStatus);
    const base = await mountStandalone({ getDaemonCleanupStatus });

    const res = await fetch(`${base}/rc/daemon/cleanup`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual(sampleCleanupStatus);
    expect(getDaemonCleanupStatus).toHaveBeenCalledWith(
      expect.any(AbortSignal),
    );
  });

  it('validates POST /rc/daemon/cleanup body and rejects unknown keys or invalid categories', async () => {
    const runDaemonCleanup = vi.fn(async () => sampleCleanupRun);
    const base = await mountStandalone({ runDaemonCleanup });

    const badPayloads: unknown[] = [
      { extraKey: true },
      { dryRun: 'yes' },
      { categories: 'updates' },
      { categories: [] },
      { categories: ['tool-results', 'not-a-category'] },
    ];
    for (const payload of badPayloads) {
      const res = await fetch(`${base}/rc/daemon/cleanup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        code: 'invalid_cleanup_request',
      });
    }
    expect(runDaemonCleanup).not.toHaveBeenCalled();
  });

  it('relays POST /rc/daemon/cleanup and records a daemon_cleanup audit entry', async () => {
    const recorded: AuditEntry[] = [];
    const audit: AuditRecorder = {
      record: async (entry) => {
        recorded.push(entry);
      },
    };
    const runDaemonCleanup = vi.fn(async () => sampleCleanupRun);
    const base = await mountStandalone({ runDaemonCleanup }, audit);

    const res = await fetch(`${base}/rc/daemon/cleanup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        dryRun: true,
        categories: ['tool-results', 'updates'],
      }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(sampleCleanupRun);
    expect(runDaemonCleanup).toHaveBeenCalledWith(
      { dryRun: true, categories: ['tool-results', 'updates'] },
      expect.any(AbortSignal),
    );
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      action: 'daemon_cleanup',
      actorTokenId: 'tok-owner',
      detail: {
        dryRun: true,
        categories: ['tool-results', 'updates'],
        totalRemoved: 3,
        totalReclaimedBytes: 1_048_576,
      },
    });
  });

  it('maps daemon 409 cleanup_in_progress cleanly to 409', async () => {
    const base = await mountStandalone({
      runDaemonCleanup: async () => {
        throw new DaemonHttpError(
          409,
          {
            error: 'Daemon cleanup is already running',
            code: 'cleanup_in_progress',
          },
          'POST /daemon/cleanup',
        );
      },
    });
    const res = await fetch(`${base}/rc/daemon/cleanup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dryRun: false }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'Daemon cleanup is already running',
      code: 'cleanup_in_progress',
    });
  });

  it('enforces OWNER scope across all 3 storage/cleanup routes on createGatewayApp', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rc-daemon-storage-'));
    tempDirs.push(dir);
    const store = await TokenStore.open(join(dir, 'tokens.json'));
    const { token: owner } = await store.issue(['owner'], 'owner');
    const { token: writer } = await store.issue(
      ['write', 'session:read'],
      'writer',
    );
    const fakeDaemon = {
      capabilities: async () => ({}),
      health: async () => ({ status: 'ok' }),
      getDaemonStorageInventory: vi.fn(async () => sampleInventory),
      getDaemonCleanupStatus: vi.fn(async () => sampleCleanupStatus),
      runDaemonCleanup: vi.fn(async () => sampleCleanupRun),
    } as unknown as SessionDaemon;

    const gw = createGatewayApp({
      daemon: fakeDaemon,
      store,
      pairing: new PairingService(),
      auditPath: join(dir, 'audit.log'),
    });
    const server = await new Promise<Server>((resolve) => {
      const s = gw.app.listen(0, '127.0.0.1', () => resolve(s));
    });
    servers.push(server);
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    // Writer is rejected on all 3 routes
    expect(
      (
        await fetch(`${base}/rc/daemon/storage/inventory`, {
          headers: { authorization: `Bearer ${writer}` },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${base}/rc/daemon/cleanup`, {
          headers: { authorization: `Bearer ${writer}` },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${base}/rc/daemon/cleanup`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${writer}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ dryRun: true }),
        })
      ).status,
    ).toBe(403);

    // Owner succeeds on all 3 routes
    expect(
      (
        await fetch(`${base}/rc/daemon/storage/inventory`, {
          headers: { authorization: `Bearer ${owner}` },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${base}/rc/daemon/cleanup`, {
          headers: { authorization: `Bearer ${owner}` },
        })
      ).status,
    ).toBe(200);
    const postRes = await fetch(`${base}/rc/daemon/cleanup`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${owner}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ dryRun: true, categories: ['updates'] }),
    });
    expect(postRes.status).toBe(200);
    expect(await postRes.json()).toEqual(sampleCleanupRun);
  });
});
