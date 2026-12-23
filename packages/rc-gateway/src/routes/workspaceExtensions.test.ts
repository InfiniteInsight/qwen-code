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
import { DaemonHttpError } from '@qwen-code/sdk';
import type {
  ExtensionCatalog,
  ExtensionOperationStatus,
  WorkspaceExtensionProjection,
} from '@qwen-code/sdk/daemon';
import type { SessionDaemon } from '../daemonPool.js';
import { createGatewayApp } from '../server.js';
import { TokenStore } from '../tokenStore.js';
import { PairingService } from '../pairing.js';
import type { AuditEntry } from '../auditLog.js';

const sampleProjection: WorkspaceExtensionProjection = {
  v: 1,
  workspaceId: 'ws-1',
  workspaceCwd: '/proj/a',
  trusted: true,
  desiredGeneration: 2,
  appliedGeneration: 2,
  desiredManifestRevision: 'rev-2',
  appliedManifestRevision: 'rev-2',
  extensions: [
    {
      extensionId: 'ext-demo',
      name: 'demo-ext',
      version: '1.2.3',
      defaultActivation: 'enabled',
      workspaceActivation: null,
      effectiveActivation: 'enabled',
      activationSource: 'default',
    },
  ],
};

const sampleCatalog: ExtensionCatalog = {
  v: 1,
  generation: 2,
  extensions: [
    {
      id: 'ext-demo',
      name: 'demo-ext',
      version: '1.2.3',
      installType: 'git',
      defaultActivation: 'enabled',
      workspaceOverrideCount: 0,
    },
  ],
};

const sampleOp: ExtensionOperationStatus = {
  v: 1,
  operationId: 'op-123',
  operation: 'install',
  status: 'succeeded',
  createdAt: 1_766_000_000_000,
  updatedAt: 1_766_000_001_000,
  result: { status: 'installed', name: 'demo-ext', version: '1.2.3' },
};

const servers: Server[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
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

async function startGateway(daemonOverrides: Partial<SessionDaemon> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'rc-ws-ext-'));
  tempDirs.push(dir);
  const store = await TokenStore.open(join(dir, 'tokens.json'));
  const owner = await store.issue(['owner'], 'owner');
  const writer = await store.issue(['write', 'session:read'], 'writer');
  const reader = await store.issue(['session:read'], 'reader');
  const pairing = new PairingService();
  const auditRows: AuditEntry[] = [];

  const daemon = {
    capabilities: vi.fn(async () => ({ v: 1, features: [] })),
    health: vi.fn(async () => ({ status: 'ok' })),
    extensionCatalog: vi.fn(async () => sampleCatalog),
    workspaceExtensionsProjection: vi.fn(async () => sampleProjection),
    extensionOperation: vi.fn(async () => sampleOp),
    installExtensionForWorkspace: vi.fn(async () => ({
      accepted: true as const,
      operationId: 'op-install',
    })),
    checkUserExtensionUpdates: vi.fn(async () => ({
      accepted: true as const,
      operationId: 'op-check',
    })),
    updateUserExtension: vi.fn(async () => ({
      accepted: true as const,
      operationId: 'op-update',
    })),
    uninstallUserExtension: vi.fn(async () => ({
      accepted: true as const,
      operationId: 'op-uninstall',
    })),
    setExtensionDefaultActivation: vi.fn(async () => ({
      accepted: true as const,
      operationId: 'op-def',
    })),
    setWorkspaceExtensionActivation: vi.fn(async () => ({
      accepted: true as const,
      operationId: 'op-ws-set',
    })),
    clearWorkspaceExtensionActivation: vi.fn(async () => ({
      accepted: true as const,
      operationId: 'op-ws-clear',
    })),
    refreshExtensionRuntime: vi.fn(async () => ({
      accepted: true as const,
      operationId: 'op-refresh',
    })),
    ...daemonOverrides,
  } as unknown as SessionDaemon;

  const gw = createGatewayApp({
    daemon,
    store,
    pairing,
    auditPath: join(dir, 'audit.log'),
  });
  const origRecord = gw.audit.record.bind(gw.audit);
  gw.audit.record = async (entry) => {
    auditRows.push(entry);
    return origRecord(entry);
  };

  const server = await new Promise<Server>((resolve) => {
    const s = gw.app.listen(0, '127.0.0.1', () => resolve(s));
  });
  servers.push(server);
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    ownerToken: owner.token,
    writerToken: writer.token,
    readerToken: reader.token,
    daemon,
    auditRows,
  };
}

describe('Workspace extensions routes (#325)', () => {
  it('allows WRITE on GET list, rejects READ on GET, and enforces OWNER on mutations & operations', async () => {
    const gw = await startGateway();

    const rWriterGet = await fetch(`${gw.base}/rc/workspace/extensions`, {
      headers: { Authorization: `Bearer ${gw.writerToken}` },
    });
    expect(rWriterGet.status).toBe(200);
    const body = await rWriterGet.json();
    expect(body.extensions[0]).toMatchObject({
      extensionId: 'ext-demo',
      installType: 'git',
    });

    const rReaderGet = await fetch(`${gw.base}/rc/workspace/extensions`, {
      headers: { Authorization: `Bearer ${gw.readerToken}` },
    });
    expect(rReaderGet.status).toBe(403);

    const ownerOnly: Array<[string, string, unknown?]> = [
      ['GET', '/rc/workspace/extensions/operations/op-123'],
      [
        'POST',
        '/rc/workspace/extensions/install',
        { source: 'https://github.com/org/ext' },
      ],
      ['POST', '/rc/workspace/extensions/check-updates', {}],
      ['POST', '/rc/workspace/extensions/ext-demo/update', {}],
      ['DELETE', '/rc/workspace/extensions/ext-demo'],
      [
        'PUT',
        '/rc/workspace/extensions/ext-demo/activation',
        { scope: 'user', state: 'disabled' },
      ],
      ['POST', '/rc/workspace/extensions/refresh', {}],
    ];
    for (const [method, path, payload] of ownerOnly) {
      const res = await fetch(`${gw.base}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${gw.writerToken}`,
          ...(payload !== undefined
            ? { 'Content-Type': 'application/json' }
            : {}),
        },
        ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
      });
      expect(res.status, `${method} ${path}`).toBe(403);
    }
  });

  it('falls back to extensionCatalog when workspace projection returns 404', async () => {
    const gw = await startGateway({
      workspaceExtensionsProjection: vi.fn(async () => {
        throw new DaemonHttpError(
          404,
          { error: 'Not found' },
          'GET /workspaces/:ws/extensions',
        );
      }),
    });

    const res = await fetch(`${gw.base}/rc/workspace/extensions`, {
      headers: { Authorization: `Bearer ${gw.ownerToken}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.extensions).toEqual([
      expect.objectContaining({
        extensionId: 'ext-demo',
        defaultActivation: 'enabled',
        workspaceActivation: null,
        effectiveActivation: 'enabled',
      }),
    ]);
  });

  it('supports install, operation poll, check-updates, update, uninstall, activation (user/workspace/inherit), and refresh with audit rows', async () => {
    const gw = await startGateway();
    const auth = {
      Authorization: `Bearer ${gw.ownerToken}`,
      'Content-Type': 'application/json',
    };

    const rInstall = await fetch(`${gw.base}/rc/workspace/extensions/install`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        source: 'https://github.com/org/demo-ext',
        activation: 'workspace',
        workspace: '/proj/a',
        ref: 'v1.0.0',
        autoUpdate: true,
        allowPreRelease: false,
      }),
    });
    expect(rInstall.status).toBe(202);
    expect(await rInstall.json()).toEqual({
      accepted: true,
      operationId: 'op-install',
    });
    expect(gw.daemon.installExtensionForWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'https://github.com/org/demo-ext',
        consent: true,
        activation: { scope: 'workspace' },
        ref: 'v1.0.0',
        autoUpdate: true,
        allowPreRelease: false,
      }),
      { workspaceCwd: '/proj/a' },
    );

    const rOp = await fetch(
      `${gw.base}/rc/workspace/extensions/operations/op-123`,
      { headers: { Authorization: `Bearer ${gw.ownerToken}` } },
    );
    expect(rOp.status).toBe(200);
    expect(await rOp.json()).toEqual(sampleOp);

    const rCheck = await fetch(
      `${gw.base}/rc/workspace/extensions/check-updates`,
      { method: 'POST', headers: auth, body: '{}' },
    );
    expect(rCheck.status).toBe(202);

    const rUpd = await fetch(
      `${gw.base}/rc/workspace/extensions/ext-demo/update`,
      { method: 'POST', headers: auth, body: '{}' },
    );
    expect(rUpd.status).toBe(202);

    // User default activation
    const rActUser = await fetch(
      `${gw.base}/rc/workspace/extensions/ext-demo/activation`,
      {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({ scope: 'user', state: 'disabled' }),
      },
    );
    expect(rActUser.status).toBe(202);
    expect(gw.daemon.setExtensionDefaultActivation).toHaveBeenCalledWith(
      'ext-demo',
      'disabled',
    );

    // Workspace activation override
    const rActWs = await fetch(
      `${gw.base}/rc/workspace/extensions/ext-demo/activation`,
      {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({
          scope: 'workspace',
          workspace: '/proj/a',
          state: 'enabled',
        }),
      },
    );
    expect(rActWs.status).toBe(202);
    expect(gw.daemon.setWorkspaceExtensionActivation).toHaveBeenCalledWith(
      'ext-demo',
      'enabled',
      { workspaceCwd: '/proj/a' },
    );

    // Workspace inherit -> clearWorkspaceExtensionActivation
    const rActInherit = await fetch(
      `${gw.base}/rc/workspace/extensions/ext-demo/activation`,
      {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({
          scope: 'workspace',
          workspace: '/proj/a',
          state: 'inherit',
        }),
      },
    );
    expect(rActInherit.status).toBe(202);
    expect(gw.daemon.clearWorkspaceExtensionActivation).toHaveBeenCalledWith(
      'ext-demo',
      { workspaceCwd: '/proj/a' },
    );

    // Reject inherit on user scope
    const rBadInherit = await fetch(
      `${gw.base}/rc/workspace/extensions/ext-demo/activation`,
      {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({ scope: 'user', state: 'inherit' }),
      },
    );
    expect(rBadInherit.status).toBe(400);

    // Refresh
    const rRefresh = await fetch(`${gw.base}/rc/workspace/extensions/refresh`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ workspace: '/proj/a', sessionIds: ['s1'] }),
    });
    expect(rRefresh.status).toBe(202);
    expect(gw.daemon.refreshExtensionRuntime).toHaveBeenCalledWith({
      sessionIds: ['s1'],
      workspaceCwd: '/proj/a',
    });

    // Uninstall
    const rDel = await fetch(`${gw.base}/rc/workspace/extensions/ext-demo`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${gw.ownerToken}` },
    });
    expect(rDel.status).toBe(202);

    expect(gw.auditRows.map((a) => a.action)).toEqual([
      'extension_installed',
      'extension_updates_checked',
      'extension_updated',
      'extension_activation_set',
      'extension_activation_set',
      'extension_activation_set',
      'extension_runtime_refreshed',
      'extension_uninstalled',
    ]);
  });
});
