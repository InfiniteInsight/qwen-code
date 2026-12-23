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
import { DaemonHttpError } from '@qwen-code/sdk';
import type { DaemonWorkspaceSkillsStatus } from '@qwen-code/sdk/daemon';
import type { SessionDaemon } from '../daemonPool.js';
import { createGatewayApp } from '../server.js';
import { TokenStore } from '../tokenStore.js';
import { PairingService } from '../pairing.js';
import type { AuditEntry } from '../auditLog.js';
import {
  createSkillArchiveBody,
  createWorkspaceSkillsManageRoutes,
} from './workspaceSkills.js';

const sampleSkills: DaemonWorkspaceSkillsStatus = {
  v: 1,
  workspaceCwd: '/proj/a',
  initialized: true,
  skills: [
    {
      kind: 'skill',
      status: 'ok',
      name: 'demo-skill',
      description: 'Demo skill description',
      level: 'project',
      modelInvocable: true,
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
  const dir = await mkdtemp(join(tmpdir(), 'rc-ws-skills-'));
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
    workspaceSkills: vi.fn(async () => sampleSkills),
    workspaceConfigSkills: vi.fn(async () => sampleSkills),
    setWorkspaceSkillEnabled: vi.fn(async (name: string, enabled: boolean) => ({
      skillName: name,
      enabled,
      changed: true,
      activation: 'applied' as const,
      sessionsRefreshed: 1,
      sessionsFailed: 0,
    })),
    setUserSkillsActivation: vi.fn(async () => ({
      scope: 'user' as const,
      state: 'disabled' as const,
      mode: 'hard' as const,
      propagation: 'queued' as const,
      results: [{ skillName: 'demo-skill', changed: true }],
    })),
    installSkillConfig: vi.fn(async (req) => ({
      skillName: req.name,
      scope: req.scope,
      installedPath: '/skills/' + req.name,
    })),
    installSkillConfigArchive: vi.fn(async (scope, req) => ({
      skillName: req.name,
      scope,
      attemptId: req.attemptId ?? 'att-1',
      archiveSha256: 'deadbeef',
    })),
    deleteSkillConfig: vi.fn(async (name, scope) => ({
      skillName: name,
      scope,
      deleted: true,
    })),
    refreshWorkspaceSkills: vi.fn(async () => ({
      sessionsRefreshed: 1,
      sessionsFailed: 0,
      configsRefreshed: 1,
      configsFailed: 0,
      reason: 'all' as const,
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

describe('Workspace skills management routes (#325)', () => {
  it('allows WRITE on GET /config, rejects READ, and enforces OWNER on all mutations', async () => {
    const gw = await startGateway();

    const rWriter = await fetch(`${gw.base}/rc/workspace/skills/config`, {
      headers: { Authorization: `Bearer ${gw.writerToken}` },
    });
    expect(rWriter.status).toBe(200);
    expect(await rWriter.json()).toEqual(sampleSkills);

    const rReader = await fetch(`${gw.base}/rc/workspace/skills/config`, {
      headers: { Authorization: `Bearer ${gw.readerToken}` },
    });
    expect(rReader.status).toBe(403);

    // Existing GET /rc/workspace/skills remains intact
    const rLegacy = await fetch(`${gw.base}/rc/workspace/skills`, {
      headers: { Authorization: `Bearer ${gw.writerToken}` },
    });
    expect(rLegacy.status).toBe(200);

    const ownerOnly: Array<[string, string, unknown?, string?]> = [
      ['POST', '/rc/workspace/skills/demo-skill/enable', { enabled: false }],
      [
        'PUT',
        '/rc/workspace/skills/activation',
        { skillNames: ['demo-skill'], state: 'disabled' },
      ],
      [
        'POST',
        '/rc/workspace/skills/install',
        {
          name: 'new-skill',
          scope: 'workspace',
          source: { type: 'github', url: 'https://github.com/org/repo' },
        },
      ],
      [
        'POST',
        '/rc/workspace/skills/install-archive?name=zip-skill&scope=workspace',
        new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
        'application/octet-stream',
      ],
      ['DELETE', '/rc/workspace/skills/demo-skill?scope=workspace'],
      ['POST', '/rc/workspace/skills/refresh', {}],
    ];

    for (const [method, path, payload, ctype] of ownerOnly) {
      const res = await fetch(`${gw.base}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${gw.writerToken}`,
          ...(payload !== undefined
            ? { 'Content-Type': ctype ?? 'application/json' }
            : {}),
        },
        ...(payload !== undefined
          ? {
              body:
                payload instanceof Uint8Array
                  ? payload
                  : JSON.stringify(payload),
            }
          : {}),
      });
      expect(res.status, `${method} ${path}`).toBe(403);
    }
  });

  it('handles toggle, user activation, github/zip install, archive upload, delete, and refresh with audit logging', async () => {
    const gw = await startGateway();
    const auth = {
      Authorization: `Bearer ${gw.ownerToken}`,
      'Content-Type': 'application/json',
    };

    const rEnable = await fetch(
      `${gw.base}/rc/workspace/skills/demo-skill/enable`,
      {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ workspace: '/proj/a', enabled: false }),
      },
    );
    expect(rEnable.status).toBe(200);
    expect(gw.daemon.setWorkspaceSkillEnabled).toHaveBeenCalledWith(
      'demo-skill',
      false,
      { workspaceCwd: '/proj/a' },
    );

    const rAct = await fetch(`${gw.base}/rc/workspace/skills/activation`, {
      method: 'PUT',
      headers: auth,
      body: JSON.stringify({
        skillNames: ['demo-skill'],
        state: 'disabled',
        mode: 'hard',
      }),
    });
    expect(rAct.status).toBe(200);
    expect(gw.daemon.setUserSkillsActivation).toHaveBeenCalledWith(
      ['demo-skill'],
      { state: 'disabled', mode: 'hard' },
    );

    const rInstallGh = await fetch(`${gw.base}/rc/workspace/skills/install`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        workspace: '/proj/a',
        name: 'gh-skill',
        scope: 'workspace',
        source: { type: 'github', url: 'https://github.com/org/skills' },
      }),
    });
    expect(rInstallGh.status).toBe(200);
    expect(gw.daemon.installSkillConfig).toHaveBeenCalledWith(
      {
        name: 'gh-skill',
        scope: 'workspace',
        source: { type: 'github', url: 'https://github.com/org/skills' },
      },
      expect.objectContaining({ workspaceCwd: '/proj/a' }),
    );

    const rInstallZip = await fetch(`${gw.base}/rc/workspace/skills/install`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        name: 'global-zip',
        scope: 'global',
        source: { type: 'zip', contentBase64: 'UEsDBA==' },
      }),
    });
    expect(rInstallZip.status).toBe(200);
    expect(gw.daemon.installSkillConfig).toHaveBeenLastCalledWith(
      {
        name: 'global-zip',
        scope: 'global',
        source: { type: 'zip', contentBase64: 'UEsDBA==' },
      },
      expect.objectContaining({ workspaceCwd: undefined }),
    );

    const archiveBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4]);
    const rArchive = await fetch(
      `${gw.base}/rc/workspace/skills/install-archive?name=up-skill&scope=workspace&workspace=/proj/a&attemptId=att-99`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${gw.ownerToken}`,
          'Content-Type': 'application/octet-stream',
        },
        body: archiveBytes,
      },
    );
    expect(rArchive.status).toBe(200);
    expect(await rArchive.json()).toMatchObject({
      skillName: 'up-skill',
      scope: 'workspace',
      attemptId: 'att-99',
    });
    expect(gw.daemon.installSkillConfigArchive).toHaveBeenCalledWith(
      'workspace',
      expect.objectContaining({
        name: 'up-skill',
        attemptId: 'att-99',
      }),
      { workspaceCwd: '/proj/a' },
    );

    const rDelete = await fetch(
      `${gw.base}/rc/workspace/skills/gh-skill?scope=workspace&workspace=/proj/a`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${gw.ownerToken}` },
      },
    );
    expect(rDelete.status).toBe(200);
    expect(gw.daemon.deleteSkillConfig).toHaveBeenCalledWith(
      'gh-skill',
      'workspace',
      { workspaceCwd: '/proj/a' },
    );

    const rRefresh = await fetch(`${gw.base}/rc/workspace/skills/refresh`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ workspace: '/proj/a', sessionIds: ['s-1'] }),
    });
    expect(rRefresh.status).toBe(200);
    expect(gw.daemon.refreshWorkspaceSkills).toHaveBeenCalledWith(
      { sessionIds: ['s-1'] },
      undefined,
      '/proj/a',
    );

    expect(gw.auditRows.map((a) => a.action)).toEqual([
      'workspace_skill_toggled',
      'user_skills_activation_set',
      'workspace_skill_installed',
      'workspace_skill_installed',
      'workspace_skill_installed',
      'workspace_skill_deleted',
      'workspace_skills_refreshed',
    ]);
    // Audit rows must never carry base64 content
    for (const row of gw.auditRows) {
      expect(JSON.stringify(row)).not.toContain('UEsDBA==');
    }
  });

  it('enforces archive size cap with 413 archive_too_large and rejects invalid payloads', async () => {
    const app = express();
    app.use((req, _res, next) => {
      req.rcClient = { id: 'tok-owner', scopes: ['owner'] };
      next();
    });
    const routes = createWorkspaceSkillsManageRoutes({
      installSkillConfigArchive: vi.fn(),
    });
    app.post(
      '/rc/workspace/skills/install-archive',
      ...createSkillArchiveBody(16),
      routes.installArchive,
    );
    const server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    servers.push(server);
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    const rTooBig = await fetch(
      `${base}/rc/workspace/skills/install-archive?name=big&scope=global`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(32),
      },
    );
    expect(rTooBig.status).toBe(413);
    expect(await rTooBig.json()).toMatchObject({ code: 'archive_too_large' });

    const rEmpty = await fetch(
      `${base}/rc/workspace/skills/install-archive?name=empty&scope=global`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(0),
      },
    );
    expect(rEmpty.status).toBe(400);
    expect(await rEmpty.json()).toMatchObject({ code: 'empty_archive' });
  });

  it('passes through daemon 403/409 errors on skill mutations', async () => {
    const gw = await startGateway({
      setWorkspaceSkillEnabled: vi.fn(async () => {
        throw new DaemonHttpError(
          403,
          { error: 'Skill locked by system', code: 'skill_locked' },
          'POST /workspace/skills/:name/enable',
        );
      }),
      installSkillConfig: vi.fn(async () => {
        throw new DaemonHttpError(
          409,
          { error: 'Skill already exists', code: 'skill_exists' },
          'POST /workspace/config/skills/install',
        );
      }),
    });
    const auth = {
      Authorization: `Bearer ${gw.ownerToken}`,
      'Content-Type': 'application/json',
    };

    const r403 = await fetch(
      `${gw.base}/rc/workspace/skills/demo-skill/enable`,
      {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ enabled: false }),
      },
    );
    expect(r403.status).toBe(403);
    expect(await r403.json()).toMatchObject({ code: 'skill_locked' });

    const r409 = await fetch(`${gw.base}/rc/workspace/skills/install`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        name: 'demo-skill',
        scope: 'workspace',
        source: { type: 'github', url: 'https://github.com/org/skills' },
      }),
    });
    expect(r409.status).toBe(409);
    expect(await r409.json()).toMatchObject({ code: 'skill_exists' });
  });
});
