/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it, expect, vi } from 'vitest';
import type { AgentRecord } from '../agents/agentRegistry.js';
import {
  collectSubagentsSummary,
  createSubagentsSummaryRoute,
  normalizeGatewayAgentStatus,
  normalizeTaskAgentStatus,
  type SubagentsSummaryDeps,
} from './subagentsSummary.js';

function makeAgentRecord(over: Partial<AgentRecord>): AgentRecord {
  return {
    agentId: 'ag-1',
    sessionId: 'sess-gw-1',
    parentSessionId: 'parent-1',
    agentType: 'research',
    task: 'Audit API routes',
    status: 'running',
    spawnedByTokenId: 'tok-owner',
    spawnedAt: '2026-12-20T16:00:00.000Z',
    finishedAt: null,
    ...over,
  };
}

describe('subagentsSummary (#315)', () => {
  it('normalizes in-process task statuses and gateway AgentRegistry statuses', () => {
    expect(normalizeTaskAgentStatus('running')).toBe('active');
    expect(normalizeTaskAgentStatus('paused')).toBe('paused');
    expect(normalizeTaskAgentStatus('completed')).toBe('completed');
    expect(normalizeTaskAgentStatus('failed')).toBe('failed');
    expect(normalizeTaskAgentStatus('abandoned')).toBe('cancelled');
    expect(normalizeTaskAgentStatus('cancelled')).toBe('cancelled');

    expect(normalizeGatewayAgentStatus('running')).toBe('active');
    expect(normalizeGatewayAgentStatus('blocked')).toBe('paused');
    expect(normalizeGatewayAgentStatus('completed')).toBe('completed');
    expect(normalizeGatewayAgentStatus('failed')).toBe('failed');
    expect(normalizeGatewayAgentStatus('orphaned')).toBe('failed');
    expect(normalizeGatewayAgentStatus('cancelled')).toBe('cancelled');
  });

  it('aggregates in-process subagents, live sub-session threads, Antigravity subagents, and gateway agents without double-counting', async () => {
    const liveByWs: Record<string, unknown> = {
      '/work/a': {
        sessions: [
          {
            sessionId: 'parent-a',
            displayName: 'Feature A',
            hasActivePrompt: true,
            activeWorkState: 'active',
            updatedAt: '2026-12-20T16:10:00.000Z',
          },
          {
            sessionId: 'thread-active',
            displayName: 'Subthread Active',
            parentSessionId: 'parent-a',
            hasActivePrompt: true,
            activeWorkState: 'active',
            updatedAt: '2026-12-20T16:11:00.000Z',
          },
          {
            sessionId: 'thread-paused',
            displayName: 'Subthread Waiting',
            parentSessionId: 'parent-a',
            hasActivePrompt: true,
            isWaitingForPermission: true,
            updatedAt: '2026-12-20T16:11:30.000Z',
          },
          {
            sessionId: 'sess-gw-1',
            displayName: 'Gateway Agent Live',
            parentSessionId: 'parent-a',
            hasActivePrompt: true,
            isWaitingForUserQuestion: true,
            updatedAt: '2026-12-20T16:12:00.000Z',
          },
          {
            sessionId: 'agy-parent-1',
            displayName: 'AGY Parent',
            engine: 'antigravity',
            hasActivePrompt: false,
            activeWorkState: 'idle',
            updatedAt: '2026-12-20T16:05:00.000Z',
          },
        ],
      },
      '/work/b': {
        sessions: [
          {
            sessionId: 'parent-b',
            displayName: 'Feature B',
            hasActivePrompt: false,
            activeWorkState: 'idle',
            updatedAt: '2026-12-20T16:00:00.000Z',
          },
          {
            sessionId: 'thread-done',
            displayName: 'Subthread Done',
            parentSessionId: 'parent-b',
            hasActivePrompt: false,
            activeWorkState: 'idle',
            updatedAt: '2026-12-20T15:55:00.000Z',
          },
        ],
      },
    };

    const rosterBySession: Record<string, unknown> = {
      'parent-a': {
        v: 1,
        sessionId: 'parent-a',
        now: 1797865200000,
        tasks: [
          {
            id: 'in-run',
            toolUseId: 'tu-1',
            kind: 'agent',
            status: 'running',
            subagentType: 'Explore',
            model: 'qwen3-coder',
            description: 'Scan routes',
            startTime: 1797865100000,
          },
          {
            id: 'in-fail',
            toolUseId: 'tu-2',
            kind: 'agent',
            status: 'failed',
            subagentType: 'Builder',
            description: 'Compile crate',
            endTime: 1797865050000,
          },
          {
            id: 'shell-1',
            kind: 'shell',
            status: 'running',
            description: 'Not an agent',
          },
        ],
      },
      'parent-b': {
        v: 1,
        sessionId: 'parent-b',
        now: 1797865200000,
        tasks: [
          {
            id: 'in-paused',
            toolUseId: 'tu-3',
            kind: 'agent',
            status: 'paused',
            subagentType: 'Reviewer',
            description: 'Check diff',
          },
          {
            id: 'in-done',
            toolUseId: 'tu-4',
            kind: 'agent',
            status: 'completed',
            subagentType: 'Tester',
            description: 'Run tests',
          },
        ],
      },
    };

    const deps: SubagentsSummaryDeps = {
      daemon: {
        peekAllPooledWorkspaces: () => ['/work/a', '/work/b'],
        peekSessionLiveState: vi.fn(async (cwd?: string) =>
          cwd ? liveByWs[cwd] : undefined,
        ),
        getSessionLiveState: vi.fn(async () => {
          throw new Error('should not spawn daemons');
        }),
        sessionAgents: vi.fn(
          async (sid: string) => rosterBySession[sid] as never,
        ),
      },
      agentRegistry: {
        list: () => [
          // Same sessionId as live-state sess-gw-1 -> deduped, and live
          // isWaitingForUserQuestion upgrades running -> paused.
          makeAgentRecord({
            agentId: 'ag-gw-live',
            sessionId: 'sess-gw-1',
            parentSessionId: 'parent-a',
            status: 'running',
          }),
          // Finished failed gateway agent no longer in live-state.
          makeAgentRecord({
            agentId: 'ag-gw-fail',
            sessionId: 'sess-gw-2',
            parentSessionId: 'parent-b',
            status: 'failed',
            finishedAt: '2026-12-20T16:08:00.000Z',
          }),
        ],
      },
      listAntigravitySubagents: (parentIds) => {
        expect(parentIds).toEqual(['agy-parent-1']);
        return [
          {
            sessionId: 'agy-sub-done',
            title: 'AGY Research',
            stepCount: 4,
            updatedAt: '2026-12-20T16:04:00.000Z',
            cwd: '/work/a',
            workspaceCwds: ['/work/a'],
            status: 'CASCADE_RUN_STATUS_IDLE',
            spawnedBy: 'agy-parent-1',
          },
        ];
      },
      hasPendingAntigravityQuestion: () => false,
      now: () => 1797865200000,
    };

    const summary = await collectSubagentsSummary(deps);
    // Expected items (9 unique, zero double-count of sess-gw-1, shell ignored):
    // active (2): thread-active, in-run
    // paused (3): thread-paused, sess-gw-1 (gateway+live waiting), in-paused
    // failed (2): in-fail, ag-gw-fail
    // completed (3): thread-done, in-done, agy-sub-done
    expect(summary.total).toBe(10);
    expect(summary.counts).toEqual({
      active: 2,
      paused: 3,
      completed: 3,
      failed: 2,
      cancelled: 0,
    });
    // Ordering: active -> paused -> failed -> completed
    expect(summary.items.slice(0, 2).every((i) => i.status === 'active')).toBe(
      true,
    );
    expect(summary.items.slice(2, 5).every((i) => i.status === 'paused')).toBe(
      true,
    );
    expect(summary.items.slice(5, 7).every((i) => i.status === 'failed')).toBe(
      true,
    );
    expect(
      summary.items.slice(7, 10).every((i) => i.status === 'completed'),
    ).toBe(true);
    expect(summary.items.find((i) => i.id === 'in-run')).toMatchObject({
      source: 'in-process',
      model: 'qwen3-coder',
      parentTitle: 'Feature A',
      cwd: '/work/a',
      agentKey: 'tu-1',
    });
    expect(deps.daemon.getSessionLiveState).not.toHaveBeenCalled();
  });

  it('serves cached summary within TTL and bypasses cache on ?fresh=1', async () => {
    let clock = 10_000;
    const peekMock = vi.fn(async () => ({
      sessions: [
        {
          sessionId: 'parent-1',
          displayName: 'Main',
          hasActivePrompt: true,
        },
        {
          sessionId: 'sub-1',
          displayName: 'Worker',
          parentSessionId: 'parent-1',
          hasActivePrompt: true,
        },
      ],
    }));
    const app = express();
    app.get(
      '/rc/subagents/summary',
      createSubagentsSummaryRoute({
        daemon: {
          peekAllPooledWorkspaces: () => ['/w'],
          peekSessionLiveState: peekMock,
          getSessionLiveState: vi.fn(),
          sessionAgents: vi.fn(
            async () =>
              ({
                v: 1,
                sessionId: 'parent-1',
                now: clock,
                tasks: [],
              }) as never,
          ),
        },
        cacheTtlMs: 2000,
        now: () => clock,
      }),
    );

    const server = createServer(app);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const port = (server.address() as AddressInfo).port;
    try {
      const r1 = await fetch(`http://127.0.0.1:${port}/rc/subagents/summary`);
      expect(r1.status).toBe(200);
      expect(await r1.json()).toMatchObject({
        total: 1,
        counts: { active: 1, paused: 0, completed: 0, failed: 0, cancelled: 0 },
      });
      expect(peekMock).toHaveBeenCalledTimes(1);

      // Within TTL: served from cache without hitting daemon again.
      clock += 500;
      const r2 = await fetch(`http://127.0.0.1:${port}/rc/subagents/summary`);
      expect(r2.status).toBe(200);
      expect(peekMock).toHaveBeenCalledTimes(1);

      // ?fresh=1 bypasses cache immediately.
      const r3 = await fetch(
        `http://127.0.0.1:${port}/rc/subagents/summary?fresh=1`,
      );
      expect(r3.status).toBe(200);
      expect(peekMock).toHaveBeenCalledTimes(2);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('retains Antigravity live state and subagents when peekSessionLiveState isolates a Qwen error (#318)', async () => {
    const summary = await collectSubagentsSummary({
      daemon: {
        peekAllPooledWorkspaces: () => ['/work/a'],
        peekSessionLiveState: vi.fn(async () => ({
          sessions: [
            {
              sessionId: 'agy-parent-live',
              cwd: '/work/a',
              displayName: 'AGY Parent',
              engine: 'antigravity',
              hasActivePrompt: true,
            },
          ],
          pooled: true,
        })),
        getSessionLiveState: vi.fn(),
        sessionAgents: vi.fn(),
      },
      listAntigravitySubagents: (parentIds) => {
        expect(parentIds).toEqual(['agy-parent-live']);
        return [
          {
            sessionId: 'agy-sub-1',
            title: 'Research worker',
            preview: 'Checking parity',
            stepCount: 3,
            updatedAt: '2026-12-20T16:04:00.000Z',
            cwd: '/work/a',
            workspaceCwds: ['/work/a'],
            status: 'CASCADE_RUN_STATUS_RUNNING',
            spawnedBy: 'agy-parent-live',
          },
        ];
      },
      hasPendingAntigravityQuestion: () => false,
      now: () => 1797865200000,
    });
    expect(summary.total).toBe(1);
    expect(summary.counts.active).toBe(1);
    expect(summary.items[0]).toMatchObject({
      id: 'agy-sub-1',
      parentSessionId: 'agy-parent-live',
      engine: 'antigravity',
      status: 'active',
    });
  });
});
