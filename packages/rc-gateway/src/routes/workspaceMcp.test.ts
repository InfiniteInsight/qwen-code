/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Server } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startStubDaemon, type StubDaemon } from '../testing/stubDaemon.js';
import { DaemonClient } from '@qwen-code/sdk';
import { DaemonPool } from '../daemonPool.js';
import { createGatewayApp } from '../server.js';
import { TokenStore } from '../tokenStore.js';
import { PairingService } from '../pairing.js';

let server: Server | undefined;
let runtimeBase: string;
let auditPath: string;
let stub: StubDaemon | undefined;

beforeEach(async () => {
  runtimeBase = await mkdtemp(join(tmpdir(), 'rc-ws-mcp-'));
  auditPath = join(runtimeBase, 'audit.log');
});

afterEach(async () => {
  if (server) await new Promise<void>((r) => server!.close(() => r()));
  server = undefined;
  if (stub) await stub.close();
  stub = undefined;
  await rm(runtimeBase, { recursive: true, force: true });
});

interface Ctx {
  baseUrl: string;
  stub: StubDaemon;
  writeToken: string;
  ownerToken: string;
  store: TokenStore;
}

async function setup(
  stubOpts: Parameters<typeof startStubDaemon>[0] = {},
): Promise<Ctx> {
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
    store,
  };
}

function authed(token: string) {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
  };
}

async function auditRows(): Promise<Array<Record<string, unknown>>> {
  const dateKey = new Date().toISOString().slice(0, 10);
  let text: string;
  try {
    text = await readFile(join(runtimeBase, `audit-${dateKey}.log`), 'utf8');
  } catch (err) {
    // No record was ever written → the file does not exist yet.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function postMcp(baseUrl: string, token: string, body: unknown) {
  return fetch(`${baseUrl}/rc/workspace/mcp/servers`, {
    method: 'POST',
    headers: authed(token),
    body: JSON.stringify(body),
  });
}

describe('GET /rc/workspace/mcp', () => {
  it('write token reads the MCP status → 200 passthrough', async () => {
    const ctx = await setup({
      workspaceMcpResult: {
        v: 1,
        workspaceCwd: '/stub/workspace',
        initialized: true,
        servers: [{ name: 'memory', status: 'connected' }],
        clientCount: 1,
      },
    });
    const res = await fetch(`${ctx.baseUrl}/rc/workspace/mcp`, {
      headers: authed(ctx.writeToken),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      servers: [{ name: 'memory', status: 'connected' }],
    });
  });

  it('daemon 404 → 502 mcp_unsupported', async () => {
    const ctx = await setup({ workspaceMcpStatus: 404 });
    const res = await fetch(`${ctx.baseUrl}/rc/workspace/mcp`, {
      headers: authed(ctx.writeToken),
    });
    expect(res.status).toBe(502);
    expect((await res.json()).code).toBe('mcp_unsupported');
  });

  it('daemon transport failure → 502 daemon_unavailable', async () => {
    const ctx = await setup();
    await ctx.stub.crash();
    const res = await fetch(`${ctx.baseUrl}/rc/workspace/mcp`, {
      headers: authed(ctx.writeToken),
    });
    expect(res.status).toBe(502);
    expect((await res.json()).code).toBe('daemon_unavailable');
  });
});

describe('POST /rc/workspace/mcp/reload', () => {
  it('write token → 403 scope_required, daemon not called', async () => {
    const ctx = await setup();
    const res = await fetch(`${ctx.baseUrl}/rc/workspace/mcp/reload`, {
      method: 'POST',
      headers: authed(ctx.writeToken),
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('scope_required');
    expect(ctx.stub.lastMcpReloadBody).toBeUndefined();
  });

  it('owner token → 200, audit row with no detail', async () => {
    const ctx = await setup();
    const res = await fetch(`${ctx.baseUrl}/rc/workspace/mcp/reload`, {
      method: 'POST',
      headers: authed(ctx.ownerToken),
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ accepted: true });

    const rows = (await auditRows()).filter(
      (r) => r.action === 'workspace_mcp_reloaded',
    );
    expect(rows.length).toBe(1);
    expect(rows[0].detail).toBeUndefined();
  });

  it('daemon 404 → 502 mcp_unsupported (no audit row)', async () => {
    const ctx = await setup({ mcpReloadStatus: 404 });
    const res = await fetch(`${ctx.baseUrl}/rc/workspace/mcp/reload`, {
      method: 'POST',
      headers: authed(ctx.ownerToken),
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(502);
    expect((await res.json()).code).toBe('mcp_unsupported');
    const rows = (await auditRows()).filter(
      (r) => r.action === 'workspace_mcp_reloaded',
    );
    expect(rows).toHaveLength(0);
  });
});

describe('POST /rc/workspace/mcp/servers', () => {
  it('write token → 403 scope_required, daemon not called', async () => {
    const ctx = await setup();
    const res = await postMcp(ctx.baseUrl, ctx.writeToken, {
      operation: 'set',
      name: 'memory',
      config: { command: 'npx', args: ['-y', 'memory-mcp'] },
    });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('scope_required');
    expect(ctx.stub.lastSetSettingBody).toBeUndefined();
  });

  it('owner token sets a server → 200, config forwarded, audit carries NAME ONLY', async () => {
    const ctx = await setup();
    const config = {
      command: 'npx',
      args: ['-y', 'memory-mcp'],
      env: { MEMORY_API_TOKEN: 'super-secret-token' },
    };
    const res = await postMcp(ctx.baseUrl, ctx.ownerToken, {
      operation: 'set',
      name: 'memory',
      config,
    });
    expect(res.status).toBe(200);

    // The daemon received the full config plus the mutation metadata.
    expect(ctx.stub.lastSetSettingBody).toEqual({
      scope: 'workspace',
      key: 'mcpServers',
      value: config,
      mcpServerMutation: { operation: 'set', name: 'memory' },
    });

    const rows = (await auditRows()).filter(
      (r) => r.action === 'workspace_mcp_server_set',
    );
    expect(rows.length).toBe(1);
    expect(rows[0].detail).toEqual({ name: 'memory' });
    // Credential material must never reach the audit log.
    const raw = JSON.stringify(rows[0]);
    expect(raw).not.toContain('super-secret-token');
    expect(raw).not.toContain('memory-mcp');
  });

  it('owner token removes a server → 200, value is {} (non-null), audit name only', async () => {
    const ctx = await setup();
    const res = await postMcp(ctx.baseUrl, ctx.ownerToken, {
      operation: 'remove',
      name: 'memory',
      config: { command: 'should-be-ignored' },
    });
    expect(res.status).toBe(200);
    expect(ctx.stub.lastSetSettingBody).toEqual({
      scope: 'workspace',
      key: 'mcpServers',
      value: {},
      mcpServerMutation: { operation: 'remove', name: 'memory' },
    });
    const rows = (await auditRows()).filter(
      (r) => r.action === 'workspace_mcp_server_removed',
    );
    expect(rows.length).toBe(1);
    expect(rows[0].detail).toEqual({ name: 'memory' });
  });

  it('unknown operation → 400 invalid_operation (no daemon call)', async () => {
    const ctx = await setup();
    const res = await postMcp(ctx.baseUrl, ctx.ownerToken, {
      operation: 'restart',
      name: 'memory',
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe('invalid_operation');
    expect(body.allowed).toEqual(['set', 'remove']);
    expect(ctx.stub.lastSetSettingBody).toBeUndefined();
  });

  it('blank / non-string name → 400 invalid_server_name (no daemon call)', async () => {
    const ctx = await setup();
    for (const name of ['', '   ', 42]) {
      const res = await postMcp(ctx.baseUrl, ctx.ownerToken, {
        operation: 'remove',
        name,
      });
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe('invalid_server_name');
    }
    expect(ctx.stub.lastSetSettingBody).toBeUndefined();
  });

  it('set with non-object config → 400 invalid_config (no daemon call)', async () => {
    const ctx = await setup();
    for (const config of [null, 'stdio', ['array']]) {
      const res = await postMcp(ctx.baseUrl, ctx.ownerToken, {
        operation: 'set',
        name: 'memory',
        config,
      });
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe('invalid_config');
    }
    expect(ctx.stub.lastSetSettingBody).toBeUndefined();
  });

  it('remove with a non-object config is accepted (config is ignored)', async () => {
    const ctx = await setup();
    const res = await postMcp(ctx.baseUrl, ctx.ownerToken, {
      operation: 'remove',
      name: 'memory',
      config: 'whatever',
    });
    expect(res.status).toBe(200);
  });

  it('daemon 400 passes through unchanged', async () => {
    const ctx = await setup({
      setWorkspaceSettingStatus: 400,
      setWorkspaceSettingBody: {
        code: 'mcp_config_invalid',
        error: 'Server config failed schema validation',
      },
    });
    const res = await postMcp(ctx.baseUrl, ctx.ownerToken, {
      operation: 'set',
      name: 'memory',
      config: { command: 'npx' },
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe('mcp_config_invalid');
    expect(body.error).toBe('Server config failed schema validation');
  });

  it('daemon 404 → 502 mcp_unsupported (no audit row)', async () => {
    const ctx = await setup({ setWorkspaceSettingStatus: 404 });
    const res = await postMcp(ctx.baseUrl, ctx.ownerToken, {
      operation: 'set',
      name: 'memory',
      config: { command: 'npx' },
    });
    expect(res.status).toBe(502);
    expect((await res.json()).code).toBe('mcp_unsupported');
    const rows = (await auditRows()).filter(
      (r) =>
        r.action === 'workspace_mcp_server_set' ||
        r.action === 'workspace_mcp_server_removed',
    );
    expect(rows).toHaveLength(0);
  });

  it('daemon transport failure → 502 daemon_unavailable (no audit row)', async () => {
    const ctx = await setup();
    const crashedPort = Number(new URL(ctx.stub.baseUrl).port);
    await ctx.stub.crash();

    // Port stays reserved until close() so parallel test workers cannot steal it (#262).
    const stealCode = await new Promise<string>((resolve) => {
      const probe = createNetServer();
      probe.once('error', (err: NodeJS.ErrnoException) =>
        resolve(err.code ?? 'ERR'),
      );
      probe.listen(crashedPort, '127.0.0.1', () => {
        probe.close(() => resolve('BOUND'));
      });
    });
    expect(stealCode).toBe('EADDRINUSE');

    const res = await postMcp(ctx.baseUrl, ctx.ownerToken, {
      operation: 'set',
      name: 'memory',
      config: { command: 'npx' },
    });
    expect(res.status).toBe(502);
    expect((await res.json()).code).toBe('daemon_unavailable');
    const rows = (await auditRows()).filter(
      (r) =>
        r.action === 'workspace_mcp_server_set' ||
        r.action === 'workspace_mcp_server_removed',
    );
    expect(rows).toHaveLength(0);
  });
});

describe('POST /rc/workspace/mcp/servers - optimistic concurrency', () => {
  // Server shape with the full persisted fields the mcpVersion hash reads,
  // plus transient fields that MUST be excluded from the hash.
  const baseMcp = {
    v: 1,
    workspaceCwd: '/stub/workspace',
    initialized: true,
    servers: [
      {
        name: 'memory',
        mcpStatus: 'connected',
        transport: 'stdio',
        configOrigin: 'workspace_settings',
        disabled: false,
        disabledReason: undefined,
        config: { command: 'npx', args: ['-y', 'memory-mcp'] },
        hasOAuthTokens: false,
        requiresAuth: false,
        approvalState: 'approved',
        authenticationState: 'authenticated',
        authenticationError: undefined,
        resourceCount: 5,
      },
    ],
    clientCount: 1,
  };

  it('GET includes a version hash', async () => {
    const ctx = await setup({ workspaceMcpResult: baseMcp });
    const res = await fetch(`${ctx.baseUrl}/rc/workspace/mcp`, {
      headers: authed(ctx.writeToken),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(typeof body.version).toBe('string');
    expect(body.version.length).toBeGreaterThan(0);
  });

  it('POST with stale baseVersion → 409 stale_base, daemon not called', async () => {
    const ctx = await setup({ workspaceMcpResult: baseMcp });
    const res = await postMcp(ctx.baseUrl, ctx.ownerToken, {
      operation: 'set',
      name: 'memory',
      config: { command: 'uvx', args: ['memory-mcp'] },
      baseVersion: 'stale-hash',
    });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe('stale_base');
    expect(typeof body.currentVersion).toBe('string');
    // The daemon's setWorkspaceSetting was never called - the stale base
    // caused the request to be rejected before the mutation.
    expect(ctx.stub.lastSetSettingBody).toBeUndefined();
  });

  it('POST with correct baseVersion → 200, server mutated', async () => {
    const ctx = await setup({ workspaceMcpResult: baseMcp });
    // First GET to obtain the current version hash.
    const getRes = await fetch(`${ctx.baseUrl}/rc/workspace/mcp`, {
      headers: authed(ctx.writeToken),
    });
    const { version } = (await getRes.json()) as { version: string };
    expect(version.length).toBeGreaterThan(0);

    // POST with the fresh baseVersion - should succeed.
    const config = { command: 'uvx', args: ['memory-mcp'] };
    const res = await postMcp(ctx.baseUrl, ctx.ownerToken, {
      operation: 'set',
      name: 'memory',
      config,
      baseVersion: version,
    });
    expect(res.status).toBe(200);
    expect(ctx.stub.lastSetSettingBody).toMatchObject({
      scope: 'workspace',
      key: 'mcpServers',
      value: config,
      mcpServerMutation: { operation: 'set', name: 'memory' },
    });
  });

  it('POST with non-string baseVersion → 400 invalid_base_version', async () => {
    const ctx = await setup({ workspaceMcpResult: baseMcp });
    for (const baseVersion of [42, true, null, [], {}]) {
      const res = await postMcp(ctx.baseUrl, ctx.ownerToken, {
        operation: 'set',
        name: 'memory',
        config: { command: 'npx' },
        baseVersion,
      });
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe('invalid_base_version');
    }
    expect(ctx.stub.lastSetSettingBody).toBeUndefined();
  });

  it('version is stable across transient fields (mcpStatus, clientCount)', async () => {
    // The stub serves `opts.workspaceMcpResult` by reference, so mutating
    // the object between requests simulates a daemon state change.
    const mcp = JSON.parse(JSON.stringify(baseMcp));
    const ctx = await setup({ workspaceMcpResult: mcp });

    const v1 = await fetch(`${ctx.baseUrl}/rc/workspace/mcp`, {
      headers: authed(ctx.writeToken),
    }).then((r) => r.json() as Promise<{ version: string }>);

    // Flipping transient connection/runtime fields must NOT change the hash.
    mcp.servers[0].mcpStatus = 'reconnecting';
    mcp.servers[0].hasOAuthTokens = true;
    mcp.clientCount = 99;

    const v2 = await fetch(`${ctx.baseUrl}/rc/workspace/mcp`, {
      headers: authed(ctx.writeToken),
    }).then((r) => r.json() as Promise<{ version: string }>);

    expect(v2.version).toBe(v1.version);
  });

  it('version changes when a persisted server field changes', async () => {
    const mcp = JSON.parse(JSON.stringify(baseMcp));
    const ctx = await setup({ workspaceMcpResult: mcp });

    const v1 = await fetch(`${ctx.baseUrl}/rc/workspace/mcp`, {
      headers: authed(ctx.writeToken),
    }).then((r) => r.json() as Promise<{ version: string }>);

    // Toggling `disabled` is a persisted field covered by the hash.
    mcp.servers[0].disabled = true;

    const v2 = await fetch(`${ctx.baseUrl}/rc/workspace/mcp`, {
      headers: authed(ctx.writeToken),
    }).then((r) => r.json() as Promise<{ version: string }>);

    expect(v2.version).not.toBe(v1.version);
  });
});

describe('workspace target (rc-workspace-scoping, #28)', () => {
  it('GET rejects a repeated (array) workspace query param with 400 invalid_workspace', async () => {
    // 404 stub status proves the daemon was never reached: a daemon call
    // would surface as 502 mcp_unsupported, not the parse 400.
    const ctx = await setup({ workspaceMcpStatus: 404 });
    const res = await fetch(
      `${ctx.baseUrl}/rc/workspace/mcp?workspace=a&workspace=b`,
      { headers: authed(ctx.writeToken) },
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe('invalid_workspace');
    expect(body.error).toBe('Invalid workspace target');
  });

  it('GET accepts a valid non-default workspace target', async () => {
    const ctx = await setup({
      workspaceMcpResult: {
        v: 1,
        workspaceCwd: '/proj/a',
        initialized: true,
        servers: [],
        clientCount: 0,
      },
    });
    const res = await fetch(
      `${ctx.baseUrl}/rc/workspace/mcp?workspace=${encodeURIComponent('/proj/a')}`,
      { headers: authed(ctx.writeToken) },
    );
    expect(res.status).toBe(200);
    expect((await res.json()).workspaceCwd).toBe('/proj/a');
  });

  it('GET with an empty workspace string still targets the default', async () => {
    const ctx = await setup();
    const res = await fetch(`${ctx.baseUrl}/rc/workspace/mcp?workspace=`, {
      headers: authed(ctx.writeToken),
    });
    expect(res.status).toBe(200);
  });

  it('reload POST rejects a non-string workspace with 400 invalid_workspace (no daemon call)', async () => {
    const ctx = await setup();
    for (const workspace of [42, true, null, ['x'], { cwd: '/x' }]) {
      const res = await fetch(`${ctx.baseUrl}/rc/workspace/mcp/reload`, {
        method: 'POST',
        headers: authed(ctx.ownerToken),
        body: JSON.stringify({ workspace }),
      });
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe('invalid_workspace');
    }
    expect(ctx.stub.lastMcpReloadBody).toBeUndefined();
  });

  it('reload POST for a non-default target audits detail.workspace', async () => {
    const ctx = await setup();
    const res = await fetch(`${ctx.baseUrl}/rc/workspace/mcp/reload`, {
      method: 'POST',
      headers: authed(ctx.ownerToken),
      body: JSON.stringify({ workspace: '/proj/a' }),
    });
    expect(res.status).toBe(200);
    const rows = (await auditRows()).filter(
      (r) => r.action === 'workspace_mcp_reloaded',
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].detail).toEqual({ workspace: '/proj/a' });
  });

  it('servers POST for a non-default target audits name + workspace', async () => {
    const ctx = await setup();
    const res = await postMcp(ctx.baseUrl, ctx.ownerToken, {
      operation: 'set',
      name: 'memory',
      config: { command: 'npx', args: ['-y', 'memory-mcp'] },
      workspace: '/proj/a',
    });
    expect(res.status).toBe(200);
    const rows = (await auditRows()).filter(
      (r) => r.action === 'workspace_mcp_server_set',
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].detail).toEqual({ name: 'memory', workspace: '/proj/a' });
  });

  it('servers POST rejects a non-string workspace with 400 invalid_workspace (no daemon call)', async () => {
    const ctx = await setup();
    const res = await postMcp(ctx.baseUrl, ctx.ownerToken, {
      operation: 'set',
      name: 'memory',
      config: { command: 'npx' },
      workspace: 42,
    });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('invalid_workspace');
    expect(ctx.stub.lastSetSettingBody).toBeUndefined();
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
    ownerToken: string;
  }> {
    const pool = new DaemonPool({
      defaultDaemon: {
        async capabilities() {
          return { workspaceCwd: '/home/evan' };
        },
        async workspaceMcp() {
          return {
            v: 1,
            workspaceCwd: '/home/evan',
            initialized: true,
            servers: [],
            clientCount: 0,
          };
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
    const { token: ownerToken } = await store.issue(['owner'], 'o');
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
    return {
      baseUrl: `http://127.0.0.1:${port}`,
      writeToken,
      ownerToken,
    };
  }

  it('GET ?workspace=<new cwd> at pool cap → 503 workspace_pool_full (default target unaffected)', async () => {
    const ctx = await setupPoolAtCap();
    const res = await fetch(
      `${ctx.baseUrl}/rc/workspace/mcp?workspace=${encodeURIComponent('/proj/b')}`,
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
    const ok = await fetch(`${ctx.baseUrl}/rc/workspace/mcp`, {
      headers: authed(ctx.writeToken),
    });
    expect(ok.status).toBe(200);
  });

  it('reload POST for a new workspace at pool cap → 503 workspace_pool_full', async () => {
    const ctx = await setupPoolAtCap();
    const res = await fetch(`${ctx.baseUrl}/rc/workspace/mcp/reload`, {
      method: 'POST',
      headers: authed(ctx.ownerToken),
      body: JSON.stringify({ workspace: '/proj/b' }),
    });
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe('workspace_pool_full');
  });

  it('daemon 401 and request-wall 403 -> 502 daemon_auth_failed / daemon_request_denied and audited (#473)', async () => {
    const authCtx = await setup({
      workspaceMcpStatus: 401,
    });
    const r401 = await fetch(`${authCtx.baseUrl}/rc/workspace/mcp`, {
      headers: authed(authCtx.writeToken),
    });
    expect(r401.status).toBe(502);
    expect((await r401.json()).code).toBe('daemon_auth_failed');
    const rows401 = await auditRows();
    expect(rows401).toContainEqual(
      expect.objectContaining({
        action: 'daemon_auth_failed',
        detail: { route: 'workspace_mcp' },
      }),
    );
    await new Promise<void>((r) => server!.close(() => r()));
    server = undefined;

    const store = await TokenStore.open(join(runtimeBase, 'tokens-wall.json'));
    const { token: writeToken } = await store.issue(['write'], 'w');
    const walledDaemon = {
      workspaceMcp: async () => {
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
    const r403 = await fetch(`http://127.0.0.1:${port}/rc/workspace/mcp`, {
      headers: authed(writeToken),
    });
    expect(r403.status).toBe(502);
    expect((await r403.json()).code).toBe('daemon_request_denied');
  });
});

describe('GET /rc/workspaces (rc-workspace-scoping, #28)', () => {
  it('lists the default cwd (capabilities) plus the pool-held workspaces', async () => {
    // A plain DaemonClient has no workspaces() member → reads as [].
    const ctx = await setup();
    const res = await fetch(`${ctx.baseUrl}/rc/workspaces`, {
      headers: authed(ctx.writeToken),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      default: '/stub/workspace',
      workspaces: [],
    });
  });

  it('session:read token → 403 scope_required (WRITE floor)', async () => {
    const ctx = await setup();
    const { token: readToken } = await ctx.store.issue(['session:read'], 'r');
    const res = await fetch(`${ctx.baseUrl}/rc/workspaces`, {
      headers: authed(readToken),
    });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('scope_required');
  });

  it('daemon down -> 502 daemon_unavailable', async () => {
    const ctx = await setup();
    await ctx.stub.crash();
    const res = await fetch(`${ctx.baseUrl}/rc/workspaces`, {
      headers: authed(ctx.writeToken),
    });
    expect(res.status).toBe(502);
    expect((await res.json()).code).toBe('daemon_unavailable');
  });
});

describe('MCP lifecycle control & inspection (#329)', () => {
  it('POST /rc/workspace/mcp/reload forwards forceReconnectAll and forceReconnectWhich and rejects conflicts', async () => {
    const ctx = await setup();

    const rAll = await fetch(`${ctx.baseUrl}/rc/workspace/mcp/reload`, {
      method: 'POST',
      headers: authed(ctx.ownerToken),
      body: JSON.stringify({ forceReconnectAll: true }),
    });
    expect(rAll.status).toBe(200);
    expect(ctx.stub.lastMcpReloadBody).toEqual({ forceReconnectAll: true });

    const rWhich = await fetch(`${ctx.baseUrl}/rc/workspace/mcp/reload`, {
      method: 'POST',
      headers: authed(ctx.ownerToken),
      body: JSON.stringify({ forceReconnectWhich: ['docs', 'memory'] }),
    });
    expect(rWhich.status).toBe(200);
    expect(ctx.stub.lastMcpReloadBody).toEqual({
      forceReconnectWhich: ['docs', 'memory'],
    });

    const rConflict = await fetch(`${ctx.baseUrl}/rc/workspace/mcp/reload`, {
      method: 'POST',
      headers: authed(ctx.ownerToken),
      body: JSON.stringify({
        forceReconnectAll: true,
        forceReconnectWhich: ['docs'],
      }),
    });
    expect(rConflict.status).toBe(400);
    expect((await rConflict.json()).code).toBe(
      'conflicting_force_reconnect_options',
    );

    const rBadWhich = await fetch(`${ctx.baseUrl}/rc/workspace/mcp/reload`, {
      method: 'POST',
      headers: authed(ctx.ownerToken),
      body: JSON.stringify({ forceReconnectWhich: ['docs', 42] }),
    });
    expect(rBadWhich.status).toBe(400);
    expect((await rBadWhich.json()).code).toBe('invalid_force_reconnect_which');
  });

  it('GET /rc/workspace/mcp/:server/tools and /resources allow WRITE, validate name length, and map 404 to 502', async () => {
    const ctx = await setup({
      mcpToolsResult: {
        v: 1,
        workspaceCwd: '/stub/workspace',
        serverName: 'memory',
        initialized: true,
        acpChannelLive: true,
        tools: [{ name: 'mem_get', description: 'Read key', isValid: true }],
      },
      mcpResourcesResult: {
        v: 1,
        workspaceCwd: '/stub/workspace',
        serverName: 'memory',
        initialized: true,
        acpChannelLive: true,
        resources: [{ uri: 'mem://notes', name: 'Notes', mimeType: 'text/plain' }],
      },
    });
    const { token: readToken } = await ctx.store.issue(['session:read'], 'r');

    // session:read denied (WRITE floor)
    const rDenied = await fetch(`${ctx.baseUrl}/rc/workspace/mcp/memory/tools`, {
      headers: authed(readToken),
    });
    expect(rDenied.status).toBe(403);

    // WRITE allowed for tools & resources
    const rTools = await fetch(`${ctx.baseUrl}/rc/workspace/mcp/memory/tools`, {
      headers: authed(ctx.writeToken),
    });
    expect(rTools.status).toBe(200);
    expect((await rTools.json()).tools).toHaveLength(1);
    expect(ctx.stub.lastMcpToolsServer).toBe('memory');

    const rRes = await fetch(`${ctx.baseUrl}/rc/workspace/mcp/memory/resources`, {
      headers: authed(ctx.writeToken),
    });
    expect(rRes.status).toBe(200);
    expect((await rRes.json()).resources).toHaveLength(1);
    expect(ctx.stub.lastMcpResourcesServer).toBe('memory');

    // Overlong server name (> 256 chars) -> 400 invalid_server_name
    const overlong = 'a'.repeat(257);
    const rLong = await fetch(
      `${ctx.baseUrl}/rc/workspace/mcp/${overlong}/tools`,
      { headers: authed(ctx.writeToken) },
    );
    expect(rLong.status).toBe(400);
    expect((await rLong.json()).code).toBe('invalid_server_name');

    // Blank server name -> 400 invalid_server_name
    const rBlank = await fetch(
      `${ctx.baseUrl}/rc/workspace/mcp/%20%20/resources`,
      { headers: authed(ctx.writeToken) },
    );
    expect(rBlank.status).toBe(400);
    expect((await rBlank.json()).code).toBe('invalid_server_name');
  });

  it('maps 404 on tools and resources to 502 mcp_tools_unsupported / mcp_resources_unsupported', async () => {
    const ctx = await setup({ mcpToolsStatus: 404, mcpResourcesStatus: 404 });
    const rTools = await fetch(`${ctx.baseUrl}/rc/workspace/mcp/docs/tools`, {
      headers: authed(ctx.writeToken),
    });
    expect(rTools.status).toBe(502);
    expect((await rTools.json()).code).toBe('mcp_tools_unsupported');

    const rRes = await fetch(`${ctx.baseUrl}/rc/workspace/mcp/docs/resources`, {
      headers: authed(ctx.writeToken),
    });
    expect(rRes.status).toBe(502);
    expect((await rRes.json()).code).toBe('mcp_resources_unsupported');
  });

  it('POST /rc/workspace/mcp/initialize is OWNER-only and audited', async () => {
    const ctx = await setup({ mcpInitializeResult: { accepted: true } });
    const rWrite = await fetch(`${ctx.baseUrl}/rc/workspace/mcp/initialize`, {
      method: 'POST',
      headers: authed(ctx.writeToken),
      body: '{}',
    });
    expect(rWrite.status).toBe(403);
    expect(ctx.stub.mcpInitializeCalls).toBe(0);

    const rOwner = await fetch(`${ctx.baseUrl}/rc/workspace/mcp/initialize`, {
      method: 'POST',
      headers: authed(ctx.ownerToken),
      body: '{}',
    });
    expect(rOwner.status).toBe(200);
    expect(await rOwner.json()).toEqual({ accepted: true });
    expect(ctx.stub.mcpInitializeCalls).toBe(1);

    const rows = (await auditRows()).filter(
      (r) => r.action === 'workspace_mcp_initialized',
    );
    expect(rows).toHaveLength(1);
  });

  it('POST /rc/workspace/mcp/:server/restart validates entryIndex, requires OWNER, and audits', async () => {
    const ctx = await setup();

    const rWrite = await fetch(
      `${ctx.baseUrl}/rc/workspace/mcp/docs/restart`,
      {
        method: 'POST',
        headers: authed(ctx.writeToken),
        body: '{}',
      },
    );
    expect(rWrite.status).toBe(403);

    const rBadEntry = await fetch(
      `${ctx.baseUrl}/rc/workspace/mcp/docs/restart`,
      {
        method: 'POST',
        headers: authed(ctx.ownerToken),
        body: JSON.stringify({ entryIndex: -1 }),
      },
    );
    expect(rBadEntry.status).toBe(400);
    expect((await rBadEntry.json()).code).toBe('invalid_entry_index');

    const rOk = await fetch(`${ctx.baseUrl}/rc/workspace/mcp/docs/restart`, {
      method: 'POST',
      headers: authed(ctx.ownerToken),
      body: JSON.stringify({ entryIndex: '*' }),
    });
    expect(rOk.status).toBe(200);
    expect(await rOk.json()).toMatchObject({
      serverName: 'docs',
      restarted: true,
    });
    expect(ctx.stub.lastMcpRestart).toEqual({ server: 'docs', entryIndex: '*' });

    const rows = (await auditRows()).filter(
      (r) => r.action === 'workspace_mcp_server_restarted',
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].detail).toEqual({ name: 'docs', entryIndex: '*' });
  });

  it('POST /rc/workspace/mcp/:server/action prefers durable enable/disable, falls back on 404, and preserves 409 mcp_excluded_by_pattern', async () => {
    // 1. Durable workspace toggle
    const ctx1 = await setup();
    const rDisable = await fetch(
      `${ctx1.baseUrl}/rc/workspace/mcp/docs/action`,
      {
        method: 'POST',
        headers: authed(ctx1.ownerToken),
        body: JSON.stringify({ action: 'disable', scope: 'workspace' }),
      },
    );
    expect(rDisable.status).toBe(200);
    expect(ctx1.stub.lastMcpConfigToggle).toMatchObject({
      scope: 'workspace',
      server: 'docs',
      action: 'disable',
    });

    // 2. Durable user toggle
    const rUserEnable = await fetch(
      `${ctx1.baseUrl}/rc/workspace/mcp/docs/action`,
      {
        method: 'POST',
        headers: authed(ctx1.ownerToken),
        body: JSON.stringify({ action: 'enable', scope: 'user' }),
      },
    );
    expect(rUserEnable.status).toBe(200);
    expect(ctx1.stub.lastMcpConfigToggle).toMatchObject({
      scope: 'user',
      server: 'docs',
      action: 'enable',
    });

    // 3. Approve / authenticate / clear-auth relay authUrl/pending/messages without auditing authUrl
    const ctxAuth = await setup({
      mcpManageResult: {
        serverName: 'oauth-srv',
        action: 'authenticate',
        ok: true,
        pending: true,
        authUrl: 'https://auth.example.com/start?secret=tok123',
        messages: ['Complete OAuth in your browser'],
      },
    });
    const rAuth = await fetch(
      `${ctxAuth.baseUrl}/rc/workspace/mcp/oauth-srv/action`,
      {
        method: 'POST',
        headers: authed(ctxAuth.ownerToken),
        body: JSON.stringify({ action: 'authenticate' }),
      },
    );
    expect(rAuth.status).toBe(200);
    expect(await rAuth.json()).toMatchObject({
      serverName: 'oauth-srv',
      action: 'authenticate',
      pending: true,
      authUrl: 'https://auth.example.com/start?secret=tok123',
      messages: ['Complete OAuth in your browser'],
    });
    const actionRows = (await auditRows()).filter(
      (r) => r.action === 'workspace_mcp_server_action',
    );
    expect(actionRows.some((r) => (r.detail as Record<string, unknown>)?.name === 'oauth-srv')).toBe(true);
    expect(JSON.stringify(actionRows)).not.toContain('secret=tok123');

    // 4. Fallback to manageMcpServer when durable config route returns bare 404
    const ctxFallback = await setup({ mcpConfigToggleStatus: 404 });
    const rFb = await fetch(
      `${ctxFallback.baseUrl}/rc/workspace/mcp/legacy/action`,
      {
        method: 'POST',
        headers: authed(ctxFallback.ownerToken),
        body: JSON.stringify({ action: 'enable' }),
      },
    );
    expect(rFb.status).toBe(200);
    expect(ctxFallback.stub.lastMcpManage).toEqual({
      server: 'legacy',
      action: 'enable',
    });

    // 5. Preserve 409 mcp_excluded_by_pattern with patterns
    const ctxExcl = await setup({
      mcpConfigToggleStatus: 409,
      mcpConfigToggleErrorBody: {
        code: 'mcp_excluded_by_pattern',
        error: 'Server is excluded by policy pattern',
        patterns: ['blocked-*'],
      },
    });
    const rExcl = await fetch(
      `${ctxExcl.baseUrl}/rc/workspace/mcp/blocked-db/action`,
      {
        method: 'POST',
        headers: authed(ctxExcl.ownerToken),
        body: JSON.stringify({ action: 'enable' }),
      },
    );
    expect(rExcl.status).toBe(409);
    expect(await rExcl.json()).toEqual({
      error: 'Server is excluded by policy pattern',
      code: 'mcp_excluded_by_pattern',
      patterns: ['blocked-*'],
    });

    // 6. Reject invalid action / scope / non-OWNER
    const rWrite = await fetch(
      `${ctxExcl.baseUrl}/rc/workspace/mcp/docs/action`,
      {
        method: 'POST',
        headers: authed(ctxExcl.writeToken),
        body: JSON.stringify({ action: 'enable' }),
      },
    );
    expect(rWrite.status).toBe(403);

    const rBadAction = await fetch(
      `${ctxExcl.baseUrl}/rc/workspace/mcp/docs/action`,
      {
        method: 'POST',
        headers: authed(ctxExcl.ownerToken),
        body: JSON.stringify({ action: 'nuke' }),
      },
    );
    expect(rBadAction.status).toBe(400);
    expect((await rBadAction.json()).code).toBe('invalid_mcp_action');
  });
});
