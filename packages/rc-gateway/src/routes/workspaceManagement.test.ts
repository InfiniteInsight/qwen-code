/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  DaemonWorkspaceCapability,
  DaemonWorkspaceRemovalResult,
} from '@qwen-code/sdk/daemon';
import { createGatewayApp } from '../server.js';
import { TokenStore } from '../tokenStore.js';
import { PairingService } from '../pairing.js';
import type { SessionDaemon } from '../daemonPool.js';

async function setupGateway(daemonOverrides: Partial<SessionDaemon>) {
  const dir = await mkdtemp(join(tmpdir(), 'rc-ws-mgmt-'));
  const auditPath = join(dir, 'audit.log');
  const store = await TokenStore.open(join(dir, 'tokens.json'));
  const { token: readToken } = await store.issue(['session:read'], 'r');
  const { token: writeToken } = await store.issue(['write'], 'w');
  const { token: ownerToken } = await store.issue(['owner'], 'o');

  const gw = createGatewayApp({
    daemon: daemonOverrides as SessionDaemon,
    store,
    pairing: new PairingService(),
    auditPath,
  });
  const server = await new Promise<ReturnType<typeof gw.app.listen>>((r) => {
    const s = gw.app.listen(0, '127.0.0.1', () => r(s));
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function auditRows(): Promise<Array<Record<string, unknown>>> {
    const dateKey = new Date().toISOString().slice(0, 10);
    try {
      const raw = await readFile(join(dir, `audit-${dateKey}.log`), 'utf8');
      return raw
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>);
    } catch {
      return [];
    }
  }

  return {
    baseUrl,
    readToken,
    writeToken,
    ownerToken,
    auditRows,
    close: async () => {
      await new Promise<void>((r) => server.close(() => r()));
      await rm(dir, { recursive: true, force: true });
    },
  };
}

function authed(token: string) {
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
}

describe('Workspace registration & lifecycle management routes (#333)', () => {
  it('supports suggestions, add local/scratch, update meta, remove, and order with auditing', async () => {
    const workspacePathSuggestions = vi.fn(async (prefix: string) => ({
      kind: 'workspace-path-suggestions',
      dir: '/home/user',
      sep: '/',
      suggestions: [{ name: 'proj', path: `${prefix}proj` }],
      truncated: false,
    }));
    const addWorkspace = vi.fn(async (cwd: string) => ({
      id: 'ws-2',
      cwd,
      displayName: 'Project Two',
      primary: false,
      trusted: true,
      persisted: true,
    }));
    const addScratchWorkspace = vi.fn(async () => ({
      id: 'ws-scratch',
      cwd: '/tmp/qwen-scratch-1',
      primary: false,
      trusted: false,
      persisted: false as const,
    }));
    const updateWorkspace = vi.fn(
      async (
        _selector: string,
        update: { displayName: string | null },
      ): Promise<DaemonWorkspaceCapability> => ({
        id: 'ws-2',
        cwd: '/home/user/proj',
        ...(update.displayName ? { displayName: update.displayName } : {}),
        primary: false,
        trusted: true,
      }),
    );
    const removeWorkspace = vi.fn(
      async (
        cwd: string,
        opts?: { force?: boolean },
      ): Promise<DaemonWorkspaceRemovalResult> => ({
        removed: true,
        workspaceId: 'ws-2',
        workspaceCwd: cwd,
        forced: !!opts?.force,
        persistedRegistrationRemoved: true,
        activity: {
          sessions: 0,
          activePrompts: 0,
          pendingSessionStarts: 0,
          acpConnections: 0,
          memoryTasks: 0,
          channelWorkers: 0,
        },
      }),
    );
    const getWorkspaceOrder = vi.fn(async () => ({
      cwds: ['/home/user/main', '/home/user/proj'],
    }));
    const setWorkspaceOrder = vi.fn(async (cwds: readonly string[]) => ({
      cwds: [...cwds],
    }));

    const ctx = await setupGateway({
      workspacePathSuggestions,
      addWorkspace,
      addScratchWorkspace,
      updateWorkspace,
      removeWorkspace,
      getWorkspaceOrder,
      setWorkspaceOrder,
    });

    try {
      const sug = await fetch(
        `${ctx.baseUrl}/rc/workspaces/suggestions?prefix=${encodeURIComponent('/home/user/')}`,
        { headers: authed(ctx.ownerToken) },
      );
      expect(sug.status).toBe(200);
      await expect(sug.json()).resolves.toMatchObject({
        suggestions: [{ name: 'proj', path: '/home/user/proj' }],
      });
      expect(workspacePathSuggestions).toHaveBeenCalledWith('/home/user/');

      const added = await fetch(`${ctx.baseUrl}/rc/workspaces`, {
        method: 'POST',
        headers: authed(ctx.ownerToken),
        body: JSON.stringify({
          cwd: '/home/user/proj',
          persist: true,
          displayName: 'Project Two',
        }),
      });
      expect(added.status).toBe(201);
      await expect(added.json()).resolves.toMatchObject({
        id: 'ws-2',
        cwd: '/home/user/proj',
      });
      expect(addWorkspace).toHaveBeenCalledWith('/home/user/proj', {
        persist: true,
        displayName: 'Project Two',
      });

      const scratch = await fetch(`${ctx.baseUrl}/rc/workspaces`, {
        method: 'POST',
        headers: authed(ctx.ownerToken),
        body: JSON.stringify({ kind: 'scratch' }),
      });
      expect(scratch.status).toBe(201);
      await expect(scratch.json()).resolves.toMatchObject({
        id: 'ws-scratch',
        persisted: false,
      });

      const renamed = await fetch(`${ctx.baseUrl}/rc/workspaces/meta`, {
        method: 'PATCH',
        headers: authed(ctx.ownerToken),
        body: JSON.stringify({
          workspace: '/home/user/proj',
          displayName: 'Renamed',
        }),
      });
      expect(renamed.status).toBe(200);
      expect(updateWorkspace).toHaveBeenCalledWith('/home/user/proj', {
        displayName: 'Renamed',
      });

      const cleared = await fetch(`${ctx.baseUrl}/rc/workspaces/meta`, {
        method: 'PATCH',
        headers: authed(ctx.ownerToken),
        body: JSON.stringify({
          workspace: '/home/user/proj',
          displayName: null,
        }),
      });
      expect(cleared.status).toBe(200);
      expect(updateWorkspace).toHaveBeenCalledWith('/home/user/proj', {
        displayName: null,
      });

      const orderGet = await fetch(`${ctx.baseUrl}/rc/workspaces/order`, {
        headers: authed(ctx.writeToken),
      });
      expect(orderGet.status).toBe(200);
      await expect(orderGet.json()).resolves.toEqual({
        cwds: ['/home/user/main', '/home/user/proj'],
      });

      const orderPost = await fetch(`${ctx.baseUrl}/rc/workspaces/order`, {
        method: 'POST',
        headers: authed(ctx.ownerToken),
        body: JSON.stringify({ cwds: ['/home/user/proj', '/home/user/main'] }),
      });
      expect(orderPost.status).toBe(200);
      await expect(orderPost.json()).resolves.toEqual({
        cwds: ['/home/user/proj', '/home/user/main'],
      });

      const removed = await fetch(`${ctx.baseUrl}/rc/workspaces`, {
        method: 'DELETE',
        headers: authed(ctx.ownerToken),
        body: JSON.stringify({ workspace: '/home/user/proj', force: true }),
      });
      expect(removed.status).toBe(200);
      await expect(removed.json()).resolves.toMatchObject({
        removed: true,
        forced: true,
      });
      expect(removeWorkspace).toHaveBeenCalledWith('/home/user/proj', {
        force: true,
      });

      const rows = await ctx.auditRows();
      expect(rows.map((r) => r['action'])).toEqual([
        'workspace_added',
        'workspace_added',
        'workspace_updated',
        'workspace_updated',
        'workspace_order_updated',
        'workspace_removed',
      ]);
    } finally {
      await ctx.close();
    }
  });

  it('preserves 409 workspace_busy with activity and primary_workspace_removal_forbidden', async () => {
    const removeWorkspace = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('Workspace busy'), {
          status: 409,
          body: {
            error: 'Workspace has active sessions',
            code: 'workspace_busy',
            activity: {
              sessions: 2,
              activePrompts: 1,
              pendingSessionStarts: 0,
              acpConnections: 1,
              memoryTasks: 0,
              channelWorkers: 0,
            },
          },
        }),
      )
      .mockRejectedValueOnce(
        Object.assign(new Error('Primary forbidden'), {
          status: 409,
          body: {
            error: 'Cannot remove primary workspace',
            code: 'primary_workspace_removal_forbidden',
          },
        }),
      );

    const ctx = await setupGateway({ removeWorkspace });
    try {
      const busy = await fetch(`${ctx.baseUrl}/rc/workspaces`, {
        method: 'DELETE',
        headers: authed(ctx.ownerToken),
        body: JSON.stringify({ workspace: '/repo/busy' }),
      });
      expect(busy.status).toBe(409);
      await expect(busy.json()).resolves.toEqual({
        error: 'Workspace has active sessions',
        code: 'workspace_busy',
        activity: {
          sessions: 2,
          activePrompts: 1,
          pendingSessionStarts: 0,
          acpConnections: 1,
          memoryTasks: 0,
          channelWorkers: 0,
        },
      });

      const primary = await fetch(`${ctx.baseUrl}/rc/workspaces`, {
        method: 'DELETE',
        headers: authed(ctx.ownerToken),
        body: JSON.stringify({ workspace: '/repo/primary' }),
      });
      expect(primary.status).toBe(409);
      await expect(primary.json()).resolves.toEqual({
        error: 'Cannot remove primary workspace',
        code: 'primary_workspace_removal_forbidden',
      });
    } finally {
      await ctx.close();
    }
  });

  it('enforces OWNER/WRITE scope gates, validates inputs, and refuses remote-daemon proxy routes', async () => {
    const ctx = await setupGateway({
      getWorkspaceOrder: vi.fn(async () => ({ cwds: [] })),
    });
    try {
      // WRITE rejected on OWNER-only routes (including path suggestions)
      expect(
        (
          await fetch(`${ctx.baseUrl}/rc/workspaces/suggestions?prefix=/home`, {
            headers: authed(ctx.writeToken),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await fetch(`${ctx.baseUrl}/rc/workspaces`, {
            method: 'POST',
            headers: authed(ctx.writeToken),
            body: JSON.stringify({ cwd: '/tmp/a' }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await fetch(`${ctx.baseUrl}/rc/workspaces/meta`, {
            method: 'PATCH',
            headers: authed(ctx.writeToken),
            body: JSON.stringify({ workspace: '/tmp/a', displayName: 'A' }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await fetch(`${ctx.baseUrl}/rc/workspaces`, {
            method: 'DELETE',
            headers: authed(ctx.writeToken),
            body: JSON.stringify({ workspace: '/tmp/a' }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await fetch(`${ctx.baseUrl}/rc/workspaces/order`, {
            method: 'POST',
            headers: authed(ctx.writeToken),
            body: JSON.stringify({ cwds: [] }),
          })
        ).status,
      ).toBe(403);

      // session:read rejected on order GET (WRITE floor)
      expect(
        (
          await fetch(`${ctx.baseUrl}/rc/workspaces/order`, {
            headers: authed(ctx.readToken),
          })
        ).status,
      ).toBe(403);

      // Validation errors (400) for OWNER
      expect(
        (
          await fetch(`${ctx.baseUrl}/rc/workspaces/suggestions`, {
            headers: authed(ctx.ownerToken),
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await fetch(`${ctx.baseUrl}/rc/workspaces`, {
            method: 'POST',
            headers: authed(ctx.ownerToken),
            body: JSON.stringify({ cwd: '   ' }),
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await fetch(`${ctx.baseUrl}/rc/workspaces/meta`, {
            method: 'PATCH',
            headers: authed(ctx.ownerToken),
            body: JSON.stringify({ workspace: '/tmp/a' }),
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await fetch(`${ctx.baseUrl}/rc/workspaces/order`, {
            method: 'POST',
            headers: authed(ctx.ownerToken),
            body: JSON.stringify({ cwds: 'not-array' }),
          })
        ).status,
      ).toBe(400);

      // Remote-daemon SSRF proxy routes MUST NOT be exposed
      expect(
        (
          await fetch(`${ctx.baseUrl}/rc/remote-workspaces`, {
            method: 'POST',
            headers: authed(ctx.ownerToken),
            body: JSON.stringify({}),
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await fetch(`${ctx.baseUrl}/rc/remote-workspace-path-suggestions`, {
            headers: authed(ctx.ownerToken),
          })
        ).status,
      ).toBe(404);
    } finally {
      await ctx.close();
    }
  });
});
