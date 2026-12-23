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
  DaemonModelConfiguration,
  DaemonModelPreferences,
} from '@qwen-code/sdk/daemon';
import type { SessionDaemon } from '../daemonPool.js';
import { createGatewayApp } from '../server.js';
import { TokenStore } from '../tokenStore.js';
import { PairingService } from '../pairing.js';
import type { AuditEntry } from '../auditLog.js';

const VALID_KEY = 'a'.repeat(64);
const sampleModel: DaemonModelConfiguration = {
  key: VALID_KEY,
  authType: 'openai',
  modelId: 'qwen3-coder',
  name: 'Qwen3 Coder',
  baseUrl: 'http://127.0.0.1:8080/v1',
  envKey: 'OPENAI_API_KEY',
  wireApi: 'chat-completions',
  contextWindowSize: 131072,
  purpose: 'chat',
};

const samplePrefs: DaemonModelPreferences = {
  workspaceWritable: true,
  models: [
    {
      key: VALID_KEY,
      modelId: 'qwen3-coder',
      authType: 'openai',
      name: 'Qwen3 Coder',
      isCurrent: true,
      contextLimit: 131072,
      reasoning: {
        canEnable: true,
        canDisable: true,
        efforts: ['low', 'medium', 'high'],
        effortEnablesThinking: true,
      },
      locked: [],
      values: {
        user: {},
        workspace: { contextWindow: 65536 },
        userEffective: {},
        effective: { contextWindow: 65536 },
        inherited: { user: {}, workspace: {} },
      },
      sources: {
        enabled: 'model',
        effort: 'model',
        contextWindow: 'workspace',
      },
      inheritedSources: {
        user: { enabled: 'model', effort: 'model', contextWindow: 'model' },
        workspace: {
          enabled: 'model',
          effort: 'model',
          contextWindow: 'model',
        },
      },
    },
  ],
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
  const dir = await mkdtemp(join(tmpdir(), 'rc-ws-models-'));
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
    modelConfigurations: vi.fn(async () => ({ models: [sampleModel] })),
    updateModelConfiguration: vi.fn(async () => ({
      updated: true as const,
      key: VALID_KEY,
      requiresRestart: false,
    })),
    testModelConnection: vi.fn(async () => ({
      ok: true,
      code: 'ok' as const,
      httpStatus: 200,
      latencyMs: 42,
      endpoint: 'http://127.0.0.1:8080/v1',
      envKey: 'OPENAI_API_KEY',
      message: 'Connected',
    })),
    deleteModel: vi.fn(async () => ({
      removed: true,
      clearedActiveModel: false,
    })),
    reloadModelProviders: vi.fn(async () => ({ status: 'applied' as const })),
    modelPreferences: vi.fn(async () => samplePrefs),
    updateModelPreferences: vi.fn(async () => samplePrefs),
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

describe('Workspace models & preferences routes (#325)', () => {
  it('enforces OWNER scope on all model config and preferences endpoints', async () => {
    const gw = await startGateway();
    const cases: Array<[string, string, unknown?]> = [
      ['GET', '/rc/workspace/models'],
      ['PATCH', '/rc/workspace/models', { key: VALID_KEY, name: 'X' }],
      ['POST', '/rc/workspace/models/test', { key: VALID_KEY }],
      [
        'DELETE',
        '/rc/workspace/models',
        { authType: 'openai', modelId: 'qwen3-coder' },
      ],
      ['POST', '/rc/workspace/models/reload', {}],
      ['GET', '/rc/workspace/model-preferences'],
      [
        'PATCH',
        '/rc/workspace/model-preferences',
        { scope: 'user', changes: [{ key: VALID_KEY, contextWindow: 8192 }] },
      ],
    ];

    for (const [method, path, body] of cases) {
      for (const tok of [gw.writerToken, gw.readerToken]) {
        const res = await fetch(`${gw.base}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${tok}`,
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        expect(res.status, `${method} ${path}`).toBe(403);
      }
    }
  });

  it('lists, updates, tests, reloads, and deletes models with audit logging', async () => {
    const gw = await startGateway();
    const auth = {
      Authorization: `Bearer ${gw.ownerToken}`,
      'Content-Type': 'application/json',
    };

    const rList = await fetch(
      `${gw.base}/rc/workspace/models?workspace=/proj/a&scene=video`,
      { headers: { Authorization: `Bearer ${gw.ownerToken}` } },
    );
    expect(rList.status).toBe(200);
    expect(await rList.json()).toEqual({ models: [sampleModel] });
    expect(gw.daemon.modelConfigurations).toHaveBeenCalledWith(
      'video',
      '/proj/a',
    );

    const rPatch = await fetch(`${gw.base}/rc/workspace/models`, {
      method: 'PATCH',
      headers: auth,
      body: JSON.stringify({
        workspace: '/proj/a',
        key: VALID_KEY,
        name: 'Updated Name',
        baseUrl: 'http://127.0.0.1:9090/v1',
        envKey: 'CUSTOM_KEY',
        wireApi: 'responses',
        purpose: 'fast',
        contextWindowSize: 65536,
      }),
    });
    expect(rPatch.status).toBe(200);
    expect(gw.daemon.updateModelConfiguration).toHaveBeenCalledWith(
      VALID_KEY,
      {
        name: 'Updated Name',
        baseUrl: 'http://127.0.0.1:9090/v1',
        envKey: 'CUSTOM_KEY',
        wireApi: 'responses',
        purpose: 'fast',
        contextWindowSize: 65536,
      },
      { workspaceCwd: '/proj/a' },
    );

    const rTest = await fetch(`${gw.base}/rc/workspace/models/test`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ workspace: '/proj/a', key: VALID_KEY }),
    });
    expect(rTest.status).toBe(200);
    expect(await rTest.json()).toMatchObject({ ok: true, latencyMs: 42 });

    const rReload = await fetch(`${gw.base}/rc/workspace/models/reload`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ workspace: '/proj/a', refreshModels: true }),
    });
    expect(rReload.status).toBe(200);
    expect(gw.daemon.reloadModelProviders).toHaveBeenCalledWith({
      refreshModels: true,
      workspaceCwd: '/proj/a',
    });

    const rDel = await fetch(`${gw.base}/rc/workspace/models`, {
      method: 'DELETE',
      headers: auth,
      body: JSON.stringify({
        workspace: '/proj/a',
        authType: 'openai',
        modelId: 'qwen3-coder',
        key: VALID_KEY,
      }),
    });
    expect(rDel.status).toBe(200);
    expect(gw.daemon.deleteModel).toHaveBeenCalledWith(
      { authType: 'openai', modelId: 'qwen3-coder', key: VALID_KEY },
      { workspaceCwd: '/proj/a' },
    );

    expect(gw.auditRows.map((a) => a.action)).toEqual([
      'workspace_model_updated',
      'workspace_models_reloaded',
      'workspace_model_deleted',
    ]);
  });

  it('validates 64-char hex keys, empty patches, and invalid fields', async () => {
    const gw = await startGateway();
    const auth = {
      Authorization: `Bearer ${gw.ownerToken}`,
      'Content-Type': 'application/json',
    };

    const rBadKey = await fetch(`${gw.base}/rc/workspace/models`, {
      method: 'PATCH',
      headers: auth,
      body: JSON.stringify({ key: 'not-hex', name: 'X' }),
    });
    expect(rBadKey.status).toBe(400);
    expect(await rBadKey.json()).toMatchObject({ code: 'invalid_model_key' });

    const rShortKey = await fetch(`${gw.base}/rc/workspace/models/test`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ key: 'a'.repeat(63) }),
    });
    expect(rShortKey.status).toBe(400);
    expect(await rShortKey.json()).toMatchObject({ code: 'invalid_model_key' });

    const rEmptyPatch = await fetch(`${gw.base}/rc/workspace/models`, {
      method: 'PATCH',
      headers: auth,
      body: JSON.stringify({ key: VALID_KEY }),
    });
    expect(rEmptyPatch.status).toBe(400);
    expect(await rEmptyPatch.json()).toMatchObject({
      code: 'empty_model_patch',
    });

    const rBadScene = await fetch(`${gw.base}/rc/workspace/models?scene=bad`, {
      headers: { Authorization: `Bearer ${gw.ownerToken}` },
    });
    expect(rBadScene.status).toBe(400);
    expect(await rBadScene.json()).toMatchObject({ code: 'invalid_scene' });
  });

  it('reads and updates model preferences, preserving 403/404/409 from daemon', async () => {
    const gw = await startGateway();
    const auth = {
      Authorization: `Bearer ${gw.ownerToken}`,
      'Content-Type': 'application/json',
    };

    const rGet = await fetch(
      `${gw.base}/rc/workspace/model-preferences?workspace=/proj/a`,
      { headers: { Authorization: `Bearer ${gw.ownerToken}` } },
    );
    expect(rGet.status).toBe(200);
    expect(await rGet.json()).toEqual(samplePrefs);

    const rPatch = await fetch(`${gw.base}/rc/workspace/model-preferences`, {
      method: 'PATCH',
      headers: auth,
      body: JSON.stringify({
        workspace: '/proj/a',
        scope: 'workspace',
        changes: [
          {
            key: VALID_KEY,
            contextWindow: 32768,
            reasoning: { enabled: true, effort: 'high' },
          },
        ],
      }),
    });
    expect(rPatch.status).toBe(200);
    expect(gw.daemon.updateModelPreferences).toHaveBeenCalledWith(
      {
        scope: 'workspace',
        changes: [
          {
            key: VALID_KEY,
            contextWindow: 32768,
            reasoning: { enabled: true, effort: 'high' },
          },
        ],
      },
      '/proj/a',
    );
    expect(gw.auditRows).toContainEqual(
      expect.objectContaining({
        action: 'workspace_model_preferences_updated',
        detail: expect.objectContaining({ scope: 'workspace', count: 1 }),
      }),
    );

    const rBadScope = await fetch(`${gw.base}/rc/workspace/model-preferences`, {
      method: 'PATCH',
      headers: auth,
      body: JSON.stringify({
        scope: 'system',
        changes: [{ key: VALID_KEY, contextWindow: 8192 }],
      }),
    });
    expect(rBadScope.status).toBe(400);
    expect(await rBadScope.json()).toMatchObject({ code: 'invalid_scope' });

    const rEmptyChanges = await fetch(
      `${gw.base}/rc/workspace/model-preferences`,
      {
        method: 'PATCH',
        headers: auth,
        body: JSON.stringify({ scope: 'user', changes: [] }),
      },
    );
    expect(rEmptyChanges.status).toBe(400);
    expect(await rEmptyChanges.json()).toMatchObject({
      code: 'invalid_changes',
    });
  });

  it('passes through daemon 403, 404 model_preferences_unavailable, and 409 errors', async () => {
    const gw = await startGateway({
      modelPreferences: vi.fn(async () => {
        throw new DaemonHttpError(
          404,
          { error: 'Unavailable', code: 'model_preferences_unavailable' },
          'GET /workspace/model-preferences',
        );
      }),
      updateModelPreferences: vi.fn(async () => {
        throw new DaemonHttpError(
          409,
          { error: 'Locked by system policy', code: 'preference_locked' },
          'PATCH /workspace/model-preferences',
        );
      }),
      updateModelConfiguration: vi.fn(async () => {
        throw new DaemonHttpError(
          403,
          { error: 'Workspace untrusted', code: 'workspace_untrusted' },
          'PATCH /workspace/models',
        );
      }),
    });
    const auth = {
      Authorization: `Bearer ${gw.ownerToken}`,
      'Content-Type': 'application/json',
    };

    const r404 = await fetch(`${gw.base}/rc/workspace/model-preferences`, {
      headers: { Authorization: `Bearer ${gw.ownerToken}` },
    });
    expect(r404.status).toBe(404);
    expect(await r404.json()).toMatchObject({
      code: 'model_preferences_unavailable',
    });

    const r409 = await fetch(`${gw.base}/rc/workspace/model-preferences`, {
      method: 'PATCH',
      headers: auth,
      body: JSON.stringify({
        scope: 'workspace',
        changes: [{ key: VALID_KEY, contextWindow: 16384 }],
      }),
    });
    expect(r409.status).toBe(409);
    expect(await r409.json()).toMatchObject({ code: 'preference_locked' });

    const r403 = await fetch(`${gw.base}/rc/workspace/models`, {
      method: 'PATCH',
      headers: auth,
      body: JSON.stringify({ key: VALID_KEY, name: 'Blocked' }),
    });
    expect(r403.status).toBe(403);
    expect(await r403.json()).toMatchObject({ code: 'workspace_untrusted' });
  });
});
