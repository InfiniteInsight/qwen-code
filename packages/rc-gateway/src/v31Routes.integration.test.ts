/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Real-daemon integration smoke test for v0.31.0 rc-gateway routes (#323).
 *
 * Exercises the full production HTTP stack over loopback sockets with zero
 * hand-crafted daemon mocks:
 *   HTTP fetch -> real createGatewayApp (OWNER token) -> real DaemonPool
 *   -> real SDK DaemonClient -> real qwen serve (createServeApp).
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getCronFilePath } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import { DaemonClient } from '@qwen-code/sdk';
import { createServeApp, getServeAppLifecycle } from '@qwen-code/serve/index.js';
import { createWorkspaceFileSystemFactory } from '@qwen-code/serve/fs/index.js';
import { DaemonPool } from './daemonPool.js';
import { createGatewayApp } from './server.js';
import { TokenStore } from './tokenStore.js';
import { PairingService } from './pairing.js';
import { OWNER, SESSION_READ, WRITE } from './scopes.js';

const DAEMON_TOKEN = 'v31-integration-daemon-secret';
const DEFAULT_ATTACHMENT_CAP_BYTES = 32 * 1024 * 1024;

describe('v0.31.0 rc-gateway routes against a real qwen serve daemon', () => {
  let workspaceDir: string;
  let gatewayRuntimeDir: string;
  let daemonServer: http.Server | undefined;
  let daemonLifecycle: ReturnType<typeof getServeAppLifecycle> | undefined;
  let gatewayServer: http.Server | undefined;
  let gatewayUrl: string;
  let ownerToken: string;
  let writeOnlyToken: string;

  beforeAll(async () => {
    const rawWorkspace = await mkdtemp(join(tmpdir(), 'rc-v31-ws-'));
    workspaceDir = await realpath(rawWorkspace);
    gatewayRuntimeDir = await mkdtemp(join(tmpdir(), 'rc-v31-gw-'));

    let daemonPort = 0;
    const serveApp = createServeApp(
      {
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
        token: DAEMON_TOKEN,
        requireAuth: true,
        workspace: workspaceDir,
        maxRegisteredWorkspaces: 1,
        eventRingMaxBytes: 8 * 1024 * 1024,
      },
      () => daemonPort,
      {
        boundWorkspace: workspaceDir,
        primaryWorkspaceTrusted: true,
        fsFactory: createWorkspaceFileSystemFactory({
          boundWorkspaces: [workspaceDir],
          trusted: true,
          emit: () => {},
        }),
        resolveConfiguredProviderHealthTargets: () => [],
      },
    );

    daemonServer = http.createServer(serveApp);
    daemonLifecycle = getServeAppLifecycle(serveApp);
    daemonLifecycle?.bindServer(daemonServer);
    await new Promise<void>((resolve) =>
      daemonServer!.listen(0, '127.0.0.1', () => resolve()),
    );
    daemonPort = (daemonServer.address() as AddressInfo).port;
    const daemonUrl = `http://127.0.0.1:${daemonPort}`;

    const daemonClient = new DaemonClient({
      baseUrl: daemonUrl,
      token: DAEMON_TOKEN,
    });
    const daemonPool = new DaemonPool({
      defaultDaemon: daemonClient,
      defaultWorkspaceCwd: workspaceDir,
      idleReapMs: 999_999_999,
    });

    const store = await TokenStore.open(join(gatewayRuntimeDir, 'tokens.json'));
    const ownerIssued = await store.issue([OWNER], 'v31-owner');
    ownerToken = ownerIssued.token;
    const writeIssued = await store.issue([SESSION_READ, WRITE], 'v31-writer');
    writeOnlyToken = writeIssued.token;
    const pairing = new PairingService();

    const gw = createGatewayApp({
      daemon: daemonPool,
      store,
      pairing,
      auditPath: join(gatewayRuntimeDir, 'audit.log'),
      hostName: 'test-host',
      homeDir: gatewayRuntimeDir,
    });

    gatewayServer = http.createServer(gw.app);
    await new Promise<void>((resolve) =>
      gatewayServer!.listen(0, '127.0.0.1', () => resolve()),
    );
    const gwPort = (gatewayServer.address() as AddressInfo).port;
    gatewayUrl = `http://127.0.0.1:${gwPort}`;
  });

  afterAll(async () => {
    if (gatewayServer) {
      await new Promise<void>((resolve) => {
        gatewayServer!.closeAllConnections();
        gatewayServer!.close(() => resolve());
      });
    }
    if (daemonLifecycle) {
      await daemonLifecycle.close({ timeoutMs: 2_000 });
    } else if (daemonServer) {
      await new Promise<void>((resolve) => {
        daemonServer!.closeAllConnections();
        daemonServer!.close(() => resolve());
      });
    }
    if (workspaceDir) {
      const cronDir = dirname(getCronFilePath(workspaceDir));
      await rm(cronDir, { recursive: true, force: true }).catch(() => {});
      await rm(workspaceDir, { recursive: true, force: true }).catch(() => {});
    }
    if (gatewayRuntimeDir) {
      await rm(gatewayRuntimeDir, { recursive: true, force: true }).catch(
        () => {},
      );
    }
  });

  async function req(
    path: string,
    init: { method?: string; body?: unknown; token?: string } = {},
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const token = init.token ?? ownerToken;
    const res = await fetch(`${gatewayUrl}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init.body !== undefined
          ? { 'Content-Type': 'application/json' }
          : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
    const text = await res.text();
    const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    return { status: res.status, body };
  }

  it('GET /rc/capabilities advertises v0.31.0 flags and real daemon limits', async () => {
    const res = await req('/rc/capabilities');
    expect(res.status).toBe(200);
    const rc = res.body['remoteControl'] as Record<string, unknown>;
    expect(rc).toBeDefined();
    expect(rc['daemonModelHealth']).toBe(true);
    expect(rc['daemonStorageCleanup']).toBe(true);
    expect(rc['scheduledTasks']).toBe(true);
    expect(rc['prTriage']).toBe(true);
    expect(rc['searchStream']).toBe(true);
    expect(rc['turnBookmarks']).toBe(true);
    expect(rc['sessionBundlePortability']).toBe(true);

    const daemon = rc['daemon'] as Record<string, unknown>;
    expect(daemon['available']).toBe(true);
    const limits = daemon['limits'] as Record<string, unknown>;
    expect(limits['maxSessionAttachmentItemBytes']).toBe(
      DEFAULT_ATTACHMENT_CAP_BYTES,
    );
  });

  it('GET /rc/daemon/model-health relays real daemon model health envelope', async () => {
    const res = await req('/rc/daemon/model-health');
    expect(res.status).toBe(200);
    expect(res.body['v']).toBe(1);
    expect(Array.isArray(res.body['routes'])).toBe(true);

    const refreshed = await req('/rc/daemon/model-health?refresh=1');
    expect(refreshed.status).toBe(200);
    expect(refreshed.body['v']).toBe(1);
    expect(Array.isArray(refreshed.body['routes'])).toBe(true);
  });

  it('GET /rc/daemon/storage/inventory relays real daemon storage inventory', async () => {
    const res = await req(
      '/rc/daemon/storage/inventory?topN=5&maxDurationMs=500',
    );
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body['topLevelDirs'])).toBe(true);
    expect(typeof res.body['reclaimableSummary']).toBe('object');
    expect(res.body['reclaimableSummary']).not.toBeNull();
  });

  it('GET and POST /rc/daemon/cleanup relay status and dry-run cleanup pass', async () => {
    const statusRes = await req('/rc/daemon/cleanup');
    expect(statusRes.status).toBe(200);
    expect(Array.isArray(statusRes.body['categories'])).toBe(true);
    expect(statusRes.body['categories']).toContain('tool-results');
    expect(typeof statusRes.body['cleanupStatus']).toBe('object');
    expect(statusRes.body['cleanupStatus']).not.toBeNull();

    const dryRunRes = await req('/rc/daemon/cleanup', {
      method: 'POST',
      body: { dryRun: true },
    });
    expect(dryRunRes.status).toBe(200);
    const cleanup = dryRunRes.body['cleanup'] as Record<string, unknown>;
    expect(cleanup).toBeDefined();
    expect(cleanup['dryRun']).toBe(true);
    expect(typeof dryRunRes.body['cleanupStatus']).toBe('object');
  });

  it('completes full scheduled-tasks CRUD round-trip (GET, POST, PATCH, DELETE)', async () => {
    const initial = await req('/rc/scheduled-tasks');
    expect(initial.status).toBe(200);
    expect(Array.isArray(initial.body['tasks'])).toBe(true);
    expect(initial.body['tasks']).toEqual([]);

    const created = await req('/rc/scheduled-tasks', {
      method: 'POST',
      body: {
        name: 'Smoke task',
        cron: '*/15 * * * *',
        prompt: 'Check workspace health',
        recurring: true,
        enabled: true,
      },
    });
    expect(created.status).toBe(201);
    const taskId = created.body['id'] as string;
    expect(typeof taskId).toBe('string');
    expect(taskId.length).toBeGreaterThan(0);
    expect(created.body['name']).toBe('Smoke task');
    expect(created.body['cron']).toBe('*/15 * * * *');
    expect(created.body['prompt']).toBe('Check workspace health');
    expect(created.body['enabled']).toBe(true);

    const listedAfterCreate = await req('/rc/scheduled-tasks');
    expect(listedAfterCreate.status).toBe(200);
    const tasksAfterCreate = listedAfterCreate.body['tasks'] as Array<
      Record<string, unknown>
    >;
    expect(tasksAfterCreate.some((t) => t['id'] === taskId)).toBe(true);

    const patched = await req(`/rc/scheduled-tasks/${encodeURIComponent(taskId)}`, {
      method: 'PATCH',
      body: {
        name: 'Updated smoke task',
        cron: '0 * * * *',
        enabled: false,
      },
    });
    expect(patched.status).toBe(200);
    expect(patched.body['id']).toBe(taskId);
    expect(patched.body['name']).toBe('Updated smoke task');
    expect(patched.body['cron']).toBe('0 * * * *');
    expect(patched.body['enabled']).toBe(false);

    const deleted = await req(
      `/rc/scheduled-tasks/${encodeURIComponent(taskId)}`,
      { method: 'DELETE' },
    );
    expect(deleted.status).toBe(200);
    expect(deleted.body['deleted']).toBe(true);
    expect(deleted.body['id']).toBe(taskId);

    const listedAfterDelete = await req('/rc/scheduled-tasks');
    expect(listedAfterDelete.status).toBe(200);
    const tasksAfterDelete = listedAfterDelete.body['tasks'] as Array<
      Record<string, unknown>
    >;
    expect(tasksAfterDelete.some((t) => t['id'] === taskId)).toBe(false);
  });

  it('rejects non-OWNER tokens on OWNER-only v0.31.0 daemon and scheduled-task routes', async () => {
    const modelHealth = await req('/rc/daemon/model-health', {
      token: writeOnlyToken,
    });
    expect(modelHealth.status).toBe(403);

    const storage = await req('/rc/daemon/storage/inventory', {
      token: writeOnlyToken,
    });
    expect(storage.status).toBe(403);

    const cleanup = await req('/rc/daemon/cleanup', {
      token: writeOnlyToken,
    });
    expect(cleanup.status).toBe(403);

    const tasks = await req('/rc/scheduled-tasks', {
      token: writeOnlyToken,
    });
    expect(tasks.status).toBe(403);
  });
});
