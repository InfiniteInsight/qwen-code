/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startStubDaemon, type StubDaemon } from '../testing/stubDaemon.js';
import { DaemonClient } from '@qwen-code/sdk';
import { DaemonPool } from '../daemonPool.js';
import { createGatewayApp } from '../server.js';
import { TokenStore } from '../tokenStore.js';
import { PairingService } from '../pairing.js';
import { AuditLog } from '../auditLog.js';

let server: Server | undefined;
let runtimeBase: string;
let auditPath: string;
let stub: StubDaemon | undefined;

beforeEach(async () => {
  runtimeBase = await mkdtemp(join(tmpdir(), 'rc-ws-settings-'));
  auditPath = join(runtimeBase, 'audit.log');
});

afterEach(async () => {
  if (server) await new Promise<void>((r) => server!.close(() => r()));
  server = undefined;
  if (stub) await stub.close();
  stub = undefined;
  await rm(runtimeBase, { recursive: true, force: true });
});

async function setup(stubOpts: Parameters<typeof startStubDaemon>[0] = {}) {
  stub = await startStubDaemon(stubOpts);
  const daemon = new DaemonClient({ baseUrl: stub.baseUrl });
  const store = await TokenStore.open(join(runtimeBase, 'tokens.json'));
  const { token: writeToken } = await store.issue(['write'], 'w');
  const { token: ownerToken } = await store.issue(['owner'], 'o');

  const gw = createGatewayApp({
    daemon,
    store,
    pairing: new PairingService(),
    auditPath,
  });

  server = await new Promise((resolve) => {
    const s = gw.app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    stub,
    writeToken,
    ownerToken,
  };
}

function authed(token: string) {
  return { Authorization: `Bearer ${token}` };
}

describe('GET /rc/workspace/settings', () => {
  it('write token reads the settings → 200 passthrough with disabledTools', async () => {
    const ctx = await setup({
      workspaceSettingsResult: {
        v: 1,
        warnings: [],
        settings: [],
        disabledTools: ['WebFetch'],
      },
    });
    const res = await fetch(`${ctx.baseUrl}/rc/workspace/settings`, {
      headers: authed(ctx.writeToken),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      v: 1,
      disabledTools: ['WebFetch'],
    });
  });

  it('owner token can read (owner ⊃ write)', async () => {
    const ctx = await setup();
    const res = await fetch(`${ctx.baseUrl}/rc/workspace/settings`, {
      headers: authed(ctx.ownerToken),
    });
    expect(res.status).toBe(200);
  });

  it('daemon 404 → 502 settings_unsupported', async () => {
    const ctx = await setup({ workspaceSettingsStatus: 404 });
    const res = await fetch(`${ctx.baseUrl}/rc/workspace/settings`, {
      headers: authed(ctx.writeToken),
    });
    expect(res.status).toBe(502);
    expect((await res.json()).code).toBe('settings_unsupported');
  });

  it('daemon transport failure → 502 daemon_unavailable', async () => {
    const ctx = await setup();
    await ctx.stub.crash();
    const res = await fetch(`${ctx.baseUrl}/rc/workspace/settings`, {
      headers: authed(ctx.writeToken),
    });
    expect(res.status).toBe(502);
    expect((await res.json()).code).toBe('daemon_unavailable');
  });
});

describe('workspace target (rc-workspace-scoping, #28)', () => {
  it('GET rejects a repeated (array) workspace query param with 400 invalid_workspace', async () => {
    // 404 stub status proves the daemon was never reached: a daemon call
    // would surface as 502 settings_unsupported, not the parse 400.
    const ctx = await setup({ workspaceSettingsStatus: 404 });
    const res = await fetch(
      `${ctx.baseUrl}/rc/workspace/settings?workspace=a&workspace=b`,
      { headers: authed(ctx.writeToken) },
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe('invalid_workspace');
    expect(body.error).toBe('Invalid workspace target');
  });

  it('GET accepts a valid non-default workspace target', async () => {
    const ctx = await setup();
    const res = await fetch(
      `${ctx.baseUrl}/rc/workspace/settings?workspace=${encodeURIComponent('/proj/a')}`,
      { headers: authed(ctx.writeToken) },
    );
    expect(res.status).toBe(200);
  });

  it('GET with an empty workspace string still targets the default', async () => {
    const ctx = await setup();
    const res = await fetch(`${ctx.baseUrl}/rc/workspace/settings?workspace=`, {
      headers: authed(ctx.writeToken),
    });
    expect(res.status).toBe(200);
  });
});

describe('workspace target - pool at cap (rc-workspace-scoping, #28)', () => {
  /**
   * A real DaemonPool wired in as the gateway's `daemon` dep: cap of 1
   * with one busy entry (a live session → not evictable), so a NEW
   * workspace target cannot be spawned - the routes must map
   * WorkspacePoolFullError to 503 `workspace_pool_full`, not 502.
   */
  async function setupPoolAtCap(): Promise<{
    baseUrl: string;
    writeToken: string;
  }> {
    const pool = new DaemonPool({
      defaultDaemon: {
        async capabilities() {
          return { workspaceCwd: '/home/evan' };
        },
        async workspaceSettings() {
          return { v: 1, warnings: [], settings: [], disabledTools: [] };
        },
      } as unknown as DaemonClient,
      defaultWorkspaceCwd: '/home/evan',
      maxDaemons: 1,
      idleReapMs: 999_999_999,
      spawn: async (cwd) => ({
        client: {
          async createOrAttachSession() {
            return {
              sessionId: `${cwd}-s`,
              workspaceCwd: cwd,
              attached: false,
            };
          },
        } as unknown as DaemonClient,
        stop: async () => {},
        workspaceCwd: cwd,
      }),
    });
    // Occupy the single pool slot with a busy entry (a live session).
    await pool.createOrAttachSession({ workspaceCwd: '/proj/a' });

    const store = await TokenStore.open(join(runtimeBase, 'tokens.json'));
    const { token: writeToken } = await store.issue(['write'], 'w');
    const gw = createGatewayApp({
      daemon: pool,
      store,
      pairing: new PairingService(),
      auditPath,
    });
    server = await new Promise((resolve) => {
      const s = gw.app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address() as AddressInfo;
    return { baseUrl: `http://127.0.0.1:${port}`, writeToken };
  }

  it('GET ?workspace=<new cwd> at pool cap → 503 workspace_pool_full (default target unaffected)', async () => {
    const ctx = await setupPoolAtCap();
    const res = await fetch(
      `${ctx.baseUrl}/rc/workspace/settings?workspace=${encodeURIComponent('/proj/b')}`,
      { headers: authed(ctx.writeToken) },
    );
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.code).toBe('workspace_pool_full');
    expect(body.error).toContain('/proj/a (busy: 1 session');
    expect(body.slots).toMatchObject([
      { workspaceCwd: '/proj/a', idle: false, state: 'busy' },
    ]);
    expect(body.next).toContain('idleReapMs');
    // The default workspace is not pooled - it stays reachable at cap.
    const ok = await fetch(`${ctx.baseUrl}/rc/workspace/settings`, {
      headers: authed(ctx.writeToken),
    });
    expect(ok.status).toBe(200);
  });

  it('daemon 401 and request-wall 403 -> 502 daemon_auth_failed / daemon_request_denied (#473)', async () => {
    const authCtx = await setup({
      workspaceSettingsStatus: 401,
    });
    const r401 = await fetch(`${authCtx.baseUrl}/rc/workspace/settings`, {
      headers: authed(authCtx.writeToken),
    });
    expect(r401.status).toBe(502);
    expect((await r401.json()).code).toBe('daemon_auth_failed');
    await new Promise<void>((r) => server!.close(() => r()));
    server = undefined;

    const store = await TokenStore.open(join(runtimeBase, 'tokens-wall.json'));
    const { token: writeToken } = await store.issue(['write'], 'w');
    const walledDaemon = {
      workspaceSettings: async () => {
        throw Object.assign(new Error('Invalid Host header'), {
          status: 403,
          body: { error: 'Invalid Host header' },
        });
      },
    } as unknown as DaemonClient;
    const gw = createGatewayApp({
      daemon: walledDaemon,
      store,
      pairing: new PairingService(),
      auditPath,
    });
    server = await new Promise((resolve) => {
      const s = gw.app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address() as AddressInfo;
    const r403 = await fetch(`http://127.0.0.1:${port}/rc/workspace/settings`, {
      headers: authed(writeToken),
    });
    expect(r403.status).toBe(502);
    expect((await r403.json()).code).toBe('daemon_request_denied');
  });
});

describe('POST and DELETE /rc/workspace/settings (#330)', () => {
  it('refuses write token with 403 insufficient_scope without calling daemon', async () => {
    const ctx = await setup();
    const postRes = await fetch(`${ctx.baseUrl}/rc/workspace/settings`, {
      method: 'POST',
      headers: {
        ...authed(ctx.writeToken),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        scope: 'workspace',
        key: 'general.vimMode',
        value: true,
      }),
    });
    expect(postRes.status).toBe(403);
    expect(ctx.stub.lastSetSettingBody).toBeUndefined();

    const delRes = await fetch(
      `${ctx.baseUrl}/rc/workspace/settings?scope=workspace&key=general.vimMode`,
      {
        method: 'DELETE',
        headers: authed(ctx.writeToken),
      },
    );
    expect(delRes.status).toBe(403);
    expect(ctx.stub.lastUnsetSettingQuery).toBeUndefined();
  });

  it('OWNER POST updates a setting and writes workspace_setting_updated audit row without raw value', async () => {
    const ctx = await setup({
      setWorkspaceSettingResult: {
        key: 'general.vimMode',
        scope: 'workspace',
        value: true,
        requiresRestart: true,
      },
    });
    const res = await fetch(`${ctx.baseUrl}/rc/workspace/settings`, {
      method: 'POST',
      headers: {
        ...authed(ctx.ownerToken),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        scope: 'workspace',
        key: 'general.vimMode',
        value: true,
        workspace: '/proj/alpha',
      }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      key: 'general.vimMode',
      scope: 'workspace',
      value: true,
      requiresRestart: true,
    });
    expect(ctx.stub.lastSetSettingBody).toEqual({
      scope: 'workspace',
      key: 'general.vimMode',
      value: true,
    });

    const log = new AuditLog(auditPath);
    const rows = await log.query({ action: 'workspace_setting_updated' });
    expect(rows).toHaveLength(1);
    expect(rows[0].detail).toEqual({
      scope: 'workspace',
      key: 'general.vimMode',
      requiresRestart: true,
      workspace: '/proj/alpha',
    });
    expect('value' in (rows[0].detail ?? {})).toBe(false);
  });

  it('OWNER POST validates scope, key, value, and workspace', async () => {
    const ctx = await setup();
    const post = (body: unknown) =>
      fetch(`${ctx.baseUrl}/rc/workspace/settings`, {
        method: 'POST',
        headers: {
          ...authed(ctx.ownerToken),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });

    const badScope = await post({ scope: 'system', key: 'a', value: 1 });
    expect(badScope.status).toBe(400);
    expect((await badScope.json()).code).toBe('invalid_scope');

    const badKey = await post({ scope: 'user', key: '  ', value: 1 });
    expect(badKey.status).toBe(400);
    expect((await badKey.json()).code).toBe('invalid_key');

    const ctrlKey = await post({ scope: 'user', key: 'a\x00b', value: 1 });
    expect(ctrlKey.status).toBe(400);
    expect((await ctrlKey.json()).code).toBe('invalid_key');

    const missingVal = await post({ scope: 'user', key: 'general.vimMode' });
    expect(missingVal.status).toBe(400);
    expect((await missingVal.json()).code).toBe('invalid_value');

    const badWs = await post({
      scope: 'user',
      key: 'general.vimMode',
      value: true,
      workspace: 123,
    });
    expect(badWs.status).toBe(400);
    expect((await badWs.json()).code).toBe('invalid_workspace');
  });

  it('preserves daemon 400 and 403 policy rejection codes on POST', async () => {
    for (const [status, code, error] of [
      [403, 'workspace_restricted_setting', 'Setting is user-only'],
      [403, 'workspace_tighten_only_setting', 'Workspace cannot relax setting'],
      [403, 'untrusted_workspace', 'Workspace is not trusted'],
      [400, 'disallowed_key', 'Key cannot be edited remotely'],
      [400, 'unknown_key', 'Unknown setting key'],
      [400, 'invalid_value', 'Expected boolean'],
    ] as const) {
      const ctx = await setup({
        setWorkspaceSettingStatus: status,
        setWorkspaceSettingBody: { code, error },
      });
      const res = await fetch(`${ctx.baseUrl}/rc/workspace/settings`, {
        method: 'POST',
        headers: {
          ...authed(ctx.ownerToken),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          scope: 'workspace',
          key: 'security.test',
          value: false,
        }),
      });
      expect(res.status).toBe(status);
      expect(await res.json()).toEqual({ code, error });
      await new Promise<void>((r) => server!.close(() => r()));
      server = undefined;
      await stub!.close();
      stub = undefined;
    }
  });

  it('OWNER DELETE unsets a setting via JSON body or query params and audits workspace_setting_unset', async () => {
    const ctx = await setup({
      unsetWorkspaceSettingResult: {
        key: 'general.vimMode',
        scope: 'user',
        unset: true,
        requiresRestart: false,
      },
    });
    const bodyRes = await fetch(`${ctx.baseUrl}/rc/workspace/settings`, {
      method: 'DELETE',
      headers: {
        ...authed(ctx.ownerToken),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ scope: 'user', key: 'general.vimMode' }),
    });
    expect(bodyRes.status).toBe(200);
    expect(await bodyRes.json()).toEqual({
      key: 'general.vimMode',
      scope: 'user',
      unset: true,
      requiresRestart: false,
    });
    expect(ctx.stub.lastUnsetSettingQuery).toEqual({
      scope: 'user',
      key: 'general.vimMode',
    });

    const queryRes = await fetch(
      `${ctx.baseUrl}/rc/workspace/settings?scope=workspace&key=ui.theme`,
      {
        method: 'DELETE',
        headers: authed(ctx.ownerToken),
      },
    );
    expect(queryRes.status).toBe(200);
    expect(ctx.stub.lastUnsetSettingQuery).toEqual({
      scope: 'workspace',
      key: 'ui.theme',
    });

    const log = new AuditLog(auditPath);
    const rows = await log.query({ action: 'workspace_setting_unset' });
    expect(rows).toHaveLength(2);
    expect(rows[0].detail).toEqual({
      scope: 'workspace',
      key: 'ui.theme',
      requiresRestart: false,
    });
  });

  it('DELETE maps daemon 404 to 502 settings_unsupported and preserves 403', async () => {
    const ctx404 = await setup({ unsetWorkspaceSettingStatus: 404 });
    const r404 = await fetch(
      `${ctx404.baseUrl}/rc/workspace/settings?scope=user&key=ui.theme`,
      { method: 'DELETE', headers: authed(ctx404.ownerToken) },
    );
    expect(r404.status).toBe(502);
    expect((await r404.json()).code).toBe('settings_unsupported');
    await new Promise<void>((r) => server!.close(() => r()));
    server = undefined;
    await stub!.close();
    stub = undefined;

    const ctx403 = await setup({
      unsetWorkspaceSettingStatus: 403,
      unsetWorkspaceSettingBody: {
        code: 'untrusted_workspace',
        error: 'Workspace is not trusted',
      },
    });
    const r403 = await fetch(
      `${ctx403.baseUrl}/rc/workspace/settings?scope=workspace&key=ui.theme`,
      { method: 'DELETE', headers: authed(ctx403.ownerToken) },
    );
    expect(r403.status).toBe(403);
    expect((await r403.json()).code).toBe('untrusted_workspace');
  });
});
