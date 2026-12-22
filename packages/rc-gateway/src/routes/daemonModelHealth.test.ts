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
  type DaemonModelHealthResponse,
} from '@qwen-code/sdk';
import type { SessionDaemon } from '../daemonPool.js';
import { createGatewayApp } from '../server.js';
import { TokenStore } from '../tokenStore.js';
import { PairingService } from '../pairing.js';
import { createDaemonModelHealthRoute } from './daemonModelHealth.js';
import { resetDaemonAuthAuditThrottle } from './daemonAuth.js';

const sampleHealth: DaemonModelHealthResponse = {
  v: 1,
  generatedAt: 1_766_000_000_000,
  windowMs: 300_000,
  activeSessionWindowMs: 60_000,
  routes: [
    {
      routeKey: 'openai:qwen3-coder',
      authType: 'openai',
      modelId: 'qwen3-coder',
      activeSessions: 1,
      source: 'provider',
      status: 'healthy',
      outputTokensPerSec: 84.5,
      ttftP50Ms: 210,
      errorRate: 0,
      updatedAt: 1_766_000_000_000,
    },
  ],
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
  daemon: Pick<SessionDaemon, 'daemonModelHealth'>,
) {
  const app = express();
  app.use((req, _res, next) => {
    req.rcClient = { id: 'tok-owner', scopes: ['owner'] };
    next();
  });
  app.get('/rc/daemon/model-health', createDaemonModelHealthRoute(daemon));
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  servers.push(server);
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

describe('GET /rc/daemon/model-health', () => {
  it('relays the daemon response and honors ?refresh=1 and ?refresh=true', async () => {
    const daemonModelHealth = vi.fn(async () => sampleHealth);
    const base = await mountStandalone({ daemonModelHealth });

    const r1 = await fetch(`${base}/rc/daemon/model-health`);
    expect(r1.status).toBe(200);
    expect(r1.headers.get('cache-control')).toBe('no-store');
    expect(await r1.json()).toEqual(sampleHealth);
    expect(daemonModelHealth).toHaveBeenLastCalledWith(
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(daemonModelHealth.mock.calls[0]?.[0]).not.toHaveProperty('refresh');

    const r2 = await fetch(`${base}/rc/daemon/model-health?refresh=1`);
    expect(r2.status).toBe(200);
    expect(daemonModelHealth).toHaveBeenLastCalledWith(
      expect.objectContaining({ refresh: true }),
    );

    const r3 = await fetch(`${base}/rc/daemon/model-health?refresh=true`);
    expect(r3.status).toBe(200);
    expect(daemonModelHealth).toHaveBeenLastCalledWith(
      expect.objectContaining({ refresh: true }),
    );
  });

  it('returns 502 model_health_unsupported when daemon lacks the method or answers 404', async () => {
    const baseMissing = await mountStandalone({});
    const rMissing = await fetch(`${baseMissing}/rc/daemon/model-health`);
    expect(rMissing.status).toBe(502);
    expect(await rMissing.json()).toMatchObject({
      code: 'model_health_unsupported',
    });

    const base404 = await mountStandalone({
      daemonModelHealth: async () => {
        throw new DaemonHttpError(
          404,
          { error: 'Not found' },
          'GET /daemon/model-health',
        );
      },
    });
    const r404 = await fetch(`${base404}/rc/daemon/model-health`);
    expect(r404.status).toBe(502);
    expect(await r404.json()).toMatchObject({
      code: 'model_health_unsupported',
    });
  });

  it('passes daemon 403 through and maps request-wall 403 or 401 to 502 auth error', async () => {
    const base403 = await mountStandalone({
      daemonModelHealth: async () => {
        throw new DaemonHttpError(
          403,
          {
            error: 'Requires primary daemon connection',
            code: 'model_health_connection_unsupported',
          },
          'GET /daemon/model-health',
        );
      },
    });
    const r403 = await fetch(`${base403}/rc/daemon/model-health`);
    expect(r403.status).toBe(403);
    expect(await r403.json()).toEqual({
      error: 'Requires primary daemon connection',
      code: 'model_health_connection_unsupported',
    });

    const base401 = await mountStandalone({
      daemonModelHealth: async () => {
        throw new DaemonHttpError(
          401,
          { error: 'Unauthorized' },
          'GET /daemon/model-health',
        );
      },
    });
    const r401 = await fetch(`${base401}/rc/daemon/model-health`);
    expect(r401.status).toBe(502);
    expect(await r401.json()).toMatchObject({
      code: 'daemon_auth_failed',
    });
  });

  it('returns 502 daemon_unavailable on transport failures', async () => {
    const base = await mountStandalone({
      daemonModelHealth: async () => {
        throw new TypeError('fetch failed');
      },
    });
    const res = await fetch(`${base}/rc/daemon/model-health`);
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({
      code: 'daemon_unavailable',
    });
  });

  it('enforces OWNER scope when mounted on createGatewayApp', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rc-model-health-'));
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
      daemonModelHealth: vi.fn(async () => sampleHealth),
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
    const url = `http://127.0.0.1:${port}/rc/daemon/model-health`;

    const rWriter = await fetch(url, {
      headers: { authorization: `Bearer ${writer}` },
    });
    expect(rWriter.status).toBe(403);

    const rOwner = await fetch(url, {
      headers: { authorization: `Bearer ${owner}` },
    });
    expect(rOwner.status).toBe(200);
    expect(await rOwner.json()).toEqual(sampleHealth);
  });
});
