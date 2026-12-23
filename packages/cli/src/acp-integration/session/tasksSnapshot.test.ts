/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type {
  AgentTask,
  Config,
  MonitorTask,
  WorkflowSnapshot,
  WorkflowTask,
} from '@qwen-code/qwen-code-core';
import { snapshotArgsUnavailable } from '@qwen-code/qwen-code-core/agents/workflow-snapshot.js';
import {
  buildSessionAgentsStatus,
  buildSessionTasksStatus,
  MAX_TASK_TEXT_PREVIEW_CHARS,
} from './tasksSnapshot.js';
import type { ServeSessionAgentTaskStatus } from '@qwen-code/acp-bridge/status';

function agentTask(overrides: Partial<AgentTask> = {}): AgentTask {
  return {
    kind: 'agent',
    id: 'agent-1',
    agentId: 'agent-1',
    description: 'test agent',
    status: 'running',
    startTime: 1_000,
    outputFile: '/tmp/agent-1.jsonl',
    subagentType: 'general-purpose',
    isBackgrounded: false,
    pendingMessages: [],
    ...overrides,
  } as AgentTask;
}

function configWith(
  agents: AgentTask[],
  workflows: WorkflowTask[] = [],
  projectDir = '/tmp',
): Config {
  return {
    storage: { getProjectDir: () => projectDir },
    getBackgroundTaskRegistry: () => ({ getAll: () => agents }),
    getBackgroundShellRegistry: () => ({ getAll: () => [] }),
    getMonitorRegistry: () => ({ getAll: () => [] }),
    getWorkflowRunRegistry: () => ({ list: () => workflows }),
  } as unknown as Config;
}

describe('buildSessionAgentsStatus', () => {
  it('merges persisted agents with live registry entries by id', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-status-'));
    const sessionDir = path.join(projectDir, 'subagents', 'session-1');
    fs.mkdirSync(sessionDir, { recursive: true });
    const writeMeta = (id: string, value: Record<string, unknown>) =>
      fs.writeFileSync(
        path.join(sessionDir, `agent-${id}.meta.json`),
        JSON.stringify({
          agentId: id,
          agentType: 'general-purpose',
          description: `stored ${id}`,
          parentSessionId: 'session-1',
          parentAgentId: null,
          createdAt: '2026-08-26T00:00:00.000Z',
          status: 'completed',
          isBackgrounded: true,
          lastUpdatedAt: '2026-08-26T00:00:01.000Z',
          ...value,
        }),
      );
    try {
      writeMeta('stored', {});
      writeMeta('live', { status: 'failed' });
      writeMeta('background-running', { status: 'running' });
      writeMeta('foreground-running', {
        status: 'running',
        isBackgrounded: false,
      });
      writeMeta('missing-status', { status: undefined });
      writeMeta('wrong-parent', { parentSessionId: 'session-2' });
      const snapshot = await buildSessionAgentsStatus(
        'session-1',
        configWith(
          [
            agentTask({
              id: 'live',
              agentId: 'live',
              description: 'live entry',
            }),
          ],
          [],
          projectDir,
        ),
        Date.parse('2026-08-26T00:00:02.000Z'),
      );

      expect(snapshot.tasks.map((task) => task.id).sort()).toEqual([
        'background-running',
        'live',
        'stored',
      ]);
      expect(
        snapshot.tasks.find((task) => task.id === 'background-running'),
      ).toMatchObject({ status: 'paused', isBackgrounded: true });
      expect(snapshot.tasks.find((task) => task.id === 'stored')).toMatchObject(
        {
          status: 'completed',
          outputFile: path.join(sessionDir, 'agent-stored.jsonl'),
        },
      );
      expect(snapshot.tasks.find((task) => task.id === 'live')).toMatchObject({
        status: 'running',
        description: 'live entry',
      });
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('retains only the newest terminal sidecars', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-status-'));
    const sessionDir = path.join(projectDir, 'subagents', 'session-1');
    fs.mkdirSync(sessionDir, { recursive: true });
    try {
      for (let index = 0; index < 33; index += 1) {
        fs.writeFileSync(
          path.join(sessionDir, `agent-agent-${index}.meta.json`),
          JSON.stringify({
            agentId: `agent-${index}`,
            agentType: 'general-purpose',
            description: `stored ${index}`,
            parentSessionId: 'session-1',
            parentAgentId: null,
            createdAt: '2026-08-26T00:00:00.000Z',
            status: 'completed',
            isBackgrounded: true,
            lastUpdatedAt: new Date(
              Date.parse('2026-08-26T00:00:00.000Z') + index,
            ).toISOString(),
          }),
        );
      }

      const snapshot = await buildSessionAgentsStatus(
        'session-1',
        configWith([], [], projectDir),
      );

      expect(snapshot.tasks).toHaveLength(32);
      expect(snapshot.tasks.some((task) => task.id === 'agent-0')).toBe(false);
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('refreshes a cached sidecar after an in-place status update', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-status-'));
    const sessionDir = path.join(projectDir, 'subagents', 'session-1');
    const metaPath = path.join(sessionDir, 'agent-stored.meta.json');
    const meta = {
      agentId: 'stored',
      agentType: 'general-purpose',
      description: 'stored agent',
      parentSessionId: 'session-1',
      parentAgentId: null,
      createdAt: '2026-08-26T00:00:00.000Z',
      status: 'running' as const,
      isBackgrounded: true,
    };
    try {
      fs.mkdirSync(sessionDir, { recursive: true });
      fs.writeFileSync(metaPath, JSON.stringify(meta));
      const first = await buildSessionAgentsStatus(
        'session-1',
        configWith([], [], projectDir),
      );
      expect(first.tasks[0]?.status).toBe('paused');

      const directoryMtimeNs = fs.statSync(sessionDir, {
        bigint: true,
      }).mtimeNs;
      fs.writeFileSync(
        metaPath,
        JSON.stringify({
          ...meta,
          status: 'completed',
          lastUpdatedAt: '2026-08-26T00:00:01.000Z',
        }),
      );
      expect(fs.statSync(sessionDir, { bigint: true }).mtimeNs).toBe(
        directoryMtimeNs,
      );
      const second = await buildSessionAgentsStatus(
        'session-1',
        configWith([], [], projectDir),
      );
      expect(second.tasks[0]?.status).toBe('completed');
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  // #259: an abandoned agent leaves the roster, so the attached TUI and the
  // phone's Agents sheet drop it too, while its sidecar stays on disk.
  it('leaves an abandoned sidecar out, including after an in-place abandon', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-status-'));
    const sessionDir = path.join(projectDir, 'subagents', 'session-1');
    const metaFor = (id: string) => ({
      agentId: id,
      agentType: 'general-purpose',
      description: `stored ${id}`,
      parentSessionId: 'session-1',
      parentAgentId: null,
      createdAt: '2026-08-26T00:00:00.000Z',
      status: 'running' as const,
      isBackgrounded: true,
    });
    const metaPath = (id: string) =>
      path.join(sessionDir, `agent-${id}.meta.json`);
    try {
      fs.mkdirSync(sessionDir, { recursive: true });
      fs.writeFileSync(
        metaPath('abandoned'),
        JSON.stringify({
          ...metaFor('abandoned'),
          status: 'cancelled',
          abandonedAt: '2026-08-26T00:00:01.000Z',
        }),
      );
      fs.writeFileSync(metaPath('paused'), JSON.stringify(metaFor('paused')));

      const first = await buildSessionAgentsStatus(
        'session-1',
        configWith([], [], projectDir),
      );
      expect(first.tasks.map((task) => task.id)).toEqual(['paused']);

      // Abandon the paused one in place; the cached roster must not keep it.
      fs.writeFileSync(
        metaPath('paused'),
        JSON.stringify({
          ...metaFor('paused'),
          status: 'cancelled',
          lastUpdatedAt: '2026-08-26T00:00:02.000Z',
          abandonedAt: '2026-08-26T00:00:02.000Z',
        }),
      );
      const second = await buildSessionAgentsStatus(
        'session-1',
        configWith([], [], projectDir),
      );
      expect(second.tasks).toEqual([]);
      expect(fs.existsSync(metaPath('paused'))).toBe(true);
      expect(fs.existsSync(metaPath('abandoned'))).toBe(true);
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('does not cache a transient sidecar read failure', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-status-'));
    const sessionDir = path.join(projectDir, 'subagents', 'session-1');
    const metaPath = path.join(sessionDir, 'agent-stored.meta.json');
    try {
      fs.mkdirSync(sessionDir, { recursive: true });
      fs.writeFileSync(
        metaPath,
        JSON.stringify({
          agentId: 'stored',
          agentType: 'general-purpose',
          description: 'stored agent',
          parentSessionId: 'session-1',
          parentAgentId: null,
          createdAt: '2026-08-26T00:00:00.000Z',
          status: 'completed',
          isBackgrounded: true,
        }),
      );
      vi.spyOn(fs.promises, 'readFile').mockRejectedValueOnce(
        Object.assign(new Error('too many open files'), { code: 'EMFILE' }),
      );

      const first = await buildSessionAgentsStatus(
        'session-1',
        configWith([], [], projectDir),
      );
      vi.restoreAllMocks();
      const second = await buildSessionAgentsStatus(
        'session-1',
        configWith([], [], projectDir),
      );

      expect(first.tasks).toEqual([]);
      expect(second.tasks.map((task) => task.id)).toEqual(['stored']);
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('does not cache an invalid sidecar', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-status-'));
    const sessionDir = path.join(projectDir, 'subagents', 'session-1');
    const repairedMetaPath = path.join(sessionDir, 'agent-repaired.meta.json');
    const meta = (agentId: string) => ({
      agentId,
      agentType: 'general-purpose',
      description: `${agentId} agent`,
      parentSessionId: 'session-1',
      parentAgentId: null,
      createdAt: '2026-08-26T00:00:00.000Z',
      status: 'completed',
      isBackgrounded: true,
    });
    try {
      fs.mkdirSync(sessionDir, { recursive: true });
      fs.writeFileSync(
        path.join(sessionDir, 'agent-stored.meta.json'),
        JSON.stringify(meta('stored')),
      );
      fs.writeFileSync(repairedMetaPath, '{');

      const first = await buildSessionAgentsStatus(
        'session-1',
        configWith([], [], projectDir),
      );
      const directoryMtimeNs = fs.statSync(sessionDir, {
        bigint: true,
      }).mtimeNs;
      fs.writeFileSync(repairedMetaPath, JSON.stringify(meta('repaired')));
      expect(fs.statSync(sessionDir, { bigint: true }).mtimeNs).toBe(
        directoryMtimeNs,
      );
      const second = await buildSessionAgentsStatus(
        'session-1',
        configWith([], [], projectDir),
      );

      expect(first.tasks.map((task) => task.id)).toEqual(['stored']);
      expect(second.tasks.map((task) => task.id).sort()).toEqual([
        'repaired',
        'stored',
      ]);
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('does not share cached sidecars between colliding session directories', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-status-'));
    const sessionDir = path.join(projectDir, 'subagents', 'feat_x');
    try {
      fs.mkdirSync(sessionDir, { recursive: true });
      fs.writeFileSync(
        path.join(sessionDir, 'agent-stored.meta.json'),
        JSON.stringify({
          agentId: 'stored',
          agentType: 'general-purpose',
          description: 'stored agent',
          parentSessionId: 'feat.x',
          parentAgentId: null,
          createdAt: '2026-08-26T00:00:00.000Z',
          status: 'completed',
          isBackgrounded: true,
        }),
      );

      expect(
        (
          await buildSessionAgentsStatus(
            'feat.x',
            configWith([], [], projectDir),
          )
        ).tasks,
      ).toHaveLength(1);
      expect(
        (
          await buildSessionAgentsStatus(
            'feat_x',
            configWith([], [], projectDir),
          )
        ).tasks,
      ).toEqual([]);
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('freezes a persisted paused agent duration at its last update', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-status-'));
    const sessionDir = path.join(projectDir, 'subagents', 'session-1');
    try {
      fs.mkdirSync(sessionDir, { recursive: true });
      fs.writeFileSync(
        path.join(sessionDir, 'agent-paused.meta.json'),
        JSON.stringify({
          agentId: 'paused',
          agentType: 'general-purpose',
          description: 'paused agent',
          parentSessionId: 'session-1',
          parentAgentId: null,
          createdAt: '2026-08-26T00:00:00.000Z',
          lastUpdatedAt: '2026-08-26T00:00:01.000Z',
          status: 'running',
          isBackgrounded: true,
        }),
      );

      const first = await buildSessionAgentsStatus(
        'session-1',
        configWith([], [], projectDir),
        Date.parse('2026-08-26T00:00:02.000Z'),
      );
      const cached = await buildSessionAgentsStatus(
        'session-1',
        configWith([], [], projectDir),
        Date.parse('2026-08-26T00:01:00.000Z'),
      );

      expect(first.tasks[0]).toMatchObject({
        status: 'paused',
        runtimeMs: 1_000,
      });
      expect(cached.tasks[0]).toMatchObject({
        status: 'paused',
        runtimeMs: 1_000,
      });
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('retains only the newest paused sidecars', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-status-'));
    const sessionDir = path.join(projectDir, 'subagents', 'session-1');
    try {
      fs.mkdirSync(sessionDir, { recursive: true });
      for (let index = 0; index < 33; index += 1) {
        fs.writeFileSync(
          path.join(sessionDir, `agent-paused-${index}.meta.json`),
          JSON.stringify({
            agentId: `paused-${index}`,
            agentType: 'general-purpose',
            description: `paused ${index}`,
            parentSessionId: 'session-1',
            parentAgentId: null,
            createdAt: '2026-08-26T00:00:00.000Z',
            lastUpdatedAt: new Date(
              Date.parse('2026-08-26T00:00:00.000Z') + index,
            ).toISOString(),
            status: 'paused',
            isBackgrounded: true,
          }),
        );
      }

      const snapshot = await buildSessionAgentsStatus(
        'session-1',
        configWith([], [], projectDir),
      );

      expect(snapshot.tasks).toHaveLength(32);
      expect(snapshot.tasks.some((task) => task.id === 'paused-0')).toBe(false);
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('reads model, stats and recent activities of finished agents from their sidecars', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-status-'));
    const sessionDir = path.join(projectDir, 'subagents', 'session-1');
    fs.mkdirSync(sessionDir, { recursive: true });
    const writeMeta = (id: string, value: Record<string, unknown>) =>
      fs.writeFileSync(
        path.join(sessionDir, `agent-${id}.meta.json`),
        JSON.stringify({
          agentId: id,
          agentType: 'general-purpose',
          description: `stored ${id}`,
          parentSessionId: 'session-1',
          parentAgentId: null,
          createdAt: '2026-08-26T00:00:00.000Z',
          status: 'completed',
          isBackgrounded: true,
          lastUpdatedAt: '2026-08-26T00:00:01.000Z',
          ...value,
        }),
      );
    try {
      const activities = Array.from({ length: 12 }, (_, i) => ({
        name: 'Read',
        description: `file-${i}`,
        at: 1_000 + i,
      }));
      writeMeta('done', {
        model: 'qwen3-coder-plus',
        stats: {
          totalTokens: 4321,
          outputTokens: 321,
          toolUses: 7,
          durationMs: 9000,
        },
        recentActivities: activities,
      });
      writeMeta('paused-one', { status: 'running', model: 'qwen3-max' });
      writeMeta('legacy', {});
      writeMeta('bad-stats', {
        stats: { totalTokens: 'lots' },
        recentActivities: [{ name: 1 }],
      });
      writeMeta('live', { model: 'stale-disk-model' });

      const snapshot = await buildSessionAgentsStatus(
        'session-1',
        configWith(
          [
            agentTask({
              id: 'live',
              agentId: 'live',
              model: 'qwen3-live',
              stats: {
                totalTokens: 10,
                outputTokens: 2,
                toolUses: 1,
                durationMs: 5,
              },
            }),
          ],
          [],
          projectDir,
        ),
        Date.parse('2026-08-26T00:00:02.000Z'),
      );
      const byId = (id: string) => snapshot.tasks.find((t) => t.id === id);

      expect(byId('done')).toMatchObject({
        status: 'completed',
        model: 'qwen3-coder-plus',
        stats: { totalTokens: 4321, toolUses: 7, durationMs: 9000 },
      });
      // Capped at the last ten, same as the persisted record.
      expect(byId('done')?.recentActivities).toHaveLength(10);
      expect(byId('done')?.recentActivities?.[9]).toEqual(activities[11]);
      expect(byId('paused-one')).toMatchObject({
        status: 'paused',
        model: 'qwen3-max',
      });
      expect(byId('legacy')).not.toHaveProperty('model');
      expect(byId('legacy')).not.toHaveProperty('stats');
      expect(byId('legacy')).not.toHaveProperty('recentActivities');
      expect(byId('bad-stats')).not.toHaveProperty('stats');
      expect(byId('bad-stats')).not.toHaveProperty('recentActivities');
      // A live row is not overwritten by its disk record.
      expect(byId('live')).toMatchObject({
        model: 'qwen3-live',
        stats: { totalTokens: 10 },
      });
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });
});

function workflowSnapshot(
  overrides: Partial<WorkflowSnapshot> = {},
): WorkflowSnapshot {
  return {
    runId: 'wf_saved',
    meta: { name: 'review-and-fix', description: 'Review and fix' },
    status: 'failed',
    script: 'return 1;',
    phases: ['Inspect'],
    phaseVisits: [
      {
        id: 'phase-1',
        index: 0,
        title: 'Inspect',
        startedAt: 500,
        endedAt: 900,
      },
    ],
    dispatches: [],
    agentsDispatched: 2,
    agentsCompleted: 1,
    agentsRespawned: 1,
    tokensSpent: 900,
    tokenBudgetTotal: 4_000,
    perPhaseTokens: [],
    recentLogs: [],
    events: [
      {
        id: 'event-1',
        type: 'workflow-failed',
        at: 1_000,
        error: 'Review failed',
      },
    ],
    startTime: 500,
    endTime: 1_000,
    ...overrides,
  };
}

function serializedMonitor(
  monitor: MonitorTask,
): Extract<
  ReturnType<typeof buildSessionTasksStatus>['tasks'][number],
  { kind: 'monitor' }
> {
  const config = {
    getBackgroundTaskRegistry: () => ({ getAll: () => [] }),
    getBackgroundShellRegistry: () => ({ getAll: () => [] }),
    getMonitorRegistry: () => ({ getAll: () => [monitor] }),
    getWorkflowRunRegistry: () => ({ list: () => [] }),
  } as unknown as Config;
  return buildSessionTasksStatus('session-1', config, 2_000).tasks.find(
    (task) => task.kind === 'monitor',
  ) as Extract<
    ReturnType<typeof buildSessionTasksStatus>['tasks'][number],
    { kind: 'monitor' }
  >;
}

function serializedAgents(agents: AgentTask[]): ServeSessionAgentTaskStatus[] {
  const snapshot = buildSessionTasksStatus(
    'session-1',
    configWith(agents),
    2_000,
  );
  return snapshot.tasks.filter(
    (t): t is ServeSessionAgentTaskStatus => t.kind === 'agent',
  );
}

describe('buildSessionTasksStatus agent lineage', () => {
  it('carries parentAgentId, parentName and depth for a nested agent', () => {
    const [parent, child] = serializedAgents([
      agentTask({ id: 'parent-1', agentId: 'parent-1' }),
      agentTask({
        id: 'child-1',
        agentId: 'child-1',
        parentAgentId: 'parent-1',
        parentName: 'general-purpose',
        depth: 1,
        startTime: 1_500,
      }),
    ]);
    expect(parent.parentAgentId).toBeUndefined();
    expect(child.parentAgentId).toBe('parent-1');
    expect(child.parentName).toBe('general-purpose');
    expect(child.depth).toBe(1);
  });

  it('normalizes a null parentAgentId (top-level launch) to absent', () => {
    const [task] = serializedAgents([agentTask({ parentAgentId: null })]);
    expect('parentAgentId' in task).toBe(false);
  });

  it('omits all lineage keys for legacy entries without them', () => {
    const [task] = serializedAgents([agentTask()]);
    expect('parentAgentId' in task).toBe(false);
    expect('parentName' in task).toBe(false);
    expect('depth' in task).toBe(false);
  });

  it('serializes depth 0 explicitly rather than dropping it', () => {
    const [task] = serializedAgents([
      agentTask({ parentAgentId: null, depth: 0 }),
    ]);
    expect(task.depth).toBe(0);
  });

  it('exposes the parent tool call that launched an agent', () => {
    const [task] = serializedAgents([agentTask({ toolUseId: 'call-1' })]);
    expect(task.toolUseId).toBe('call-1');
  });
});

describe('buildSessionTasksStatus monitor correlation', () => {
  it('exposes the tool call that launched a monitor', () => {
    const task = serializedMonitor({
      kind: 'monitor',
      id: 'mon_0123456789abcdef',
      description: 'watch logs',
      status: 'running',
      startTime: 1_000,
      command: 'tail -f app.log',
      eventCount: 0,
      lastEventTime: 1_000,
      droppedLines: 0,
      toolUseId: 'monitor-call-1',
    } as MonitorTask);

    expect(task.toolUseId).toBe('monitor-call-1');
    expect('recentEvents' in task).toBe(false);
  });

  it('names the source of an MCP event subscription and omits it otherwise', () => {
    const base = {
      kind: 'monitor',
      id: 'mon_0123456789abcdef',
      description: 'new issues',
      status: 'running',
      startTime: 1_000,
      command: 'MCP events: tracker / issue.created',
      eventCount: 0,
      lastEventTime: 1_000,
      droppedLines: 0,
    } as MonitorTask;
    const source = {
      type: 'mcp_events' as const,
      server: 'tracker',
      event: 'issue.created',
    };

    expect(serializedMonitor({ ...base, source }).source).toEqual(source);
    expect('source' in serializedMonitor(base)).toBe(false);
  });

  it('forwards monitor maxEvents, idleTimeoutMs, cwd, and copies non-empty recentEvents', () => {
    const sourceEvents = [
      { at: 1_100, line: 'build started' },
      { at: 1_500, line: 'build passed' },
    ];
    const task = serializedMonitor({
      kind: 'monitor',
      id: 'mon_meta',
      monitorId: 'mon_meta',
      description: 'watch CI',
      status: 'running',
      startTime: 1_000,
      abortController: new AbortController(),
      outputFile: '/tmp/mon-meta.log',
      outputOffset: 0,
      notified: false,
      command: 'gh run watch',
      cwd: '/repo/project',
      eventCount: 2,
      lastEventTime: 1_500,
      maxEvents: 100,
      idleTimeoutMs: 300_000,
      droppedLines: 0,
      recentEvents: sourceEvents,
    });

    expect(task.cwd).toBe('/repo/project');
    expect(task.maxEvents).toBe(100);
    expect(task.idleTimeoutMs).toBe(300_000);
    expect(task.recentEvents).toEqual(sourceEvents);
    sourceEvents.push({ at: 1_900, line: 'mutated' });
    expect(task.recentEvents).toHaveLength(2);

    const empty = serializedMonitor({
      kind: 'monitor',
      id: 'mon_empty',
      monitorId: 'mon_empty',
      description: 'quiet monitor',
      status: 'running',
      startTime: 1_000,
      abortController: new AbortController(),
      outputFile: '/tmp/mon-empty.log',
      outputOffset: 0,
      notified: false,
      command: 'tail -f empty.log',
      eventCount: 0,
      lastEventTime: 0,
      maxEvents: 50,
      idleTimeoutMs: 60_000,
      droppedLines: 0,
      recentEvents: [],
    });
    expect('recentEvents' in empty).toBe(false);
  });
});

describe('buildSessionTasksStatus workflow graph', () => {
  it('includes video jobs without requiring workflow support', () => {
    const config = configWith([]);
    const tasks = [
      { taskId: 'vid_1', sessionId: 'session-1', phase: 'running' },
    ];
    Object.assign(config, {
      getVideoTaskManager: () => ({ list: () => tasks }),
    });
    expect(
      buildSessionTasksStatus('session-1', config, 2_000).videoTasks,
    ).toEqual(tasks);
  });

  it('preserves the owner of project history viewed from another chat', () => {
    const source = { ...workflowSnapshot(), parentSessionId: 'original-chat' };
    const result = buildSessionTasksStatus(
      'viewing-chat',
      configWith([]),
      2_000,
      [source],
      { includeWorkflows: true },
    );
    expect(result.tasks[0]).toMatchObject({ parentSessionId: 'original-chat' });
    const legacy = buildSessionTasksStatus(
      'viewing-chat',
      configWith([]),
      2_000,
      [workflowSnapshot()],
      { includeWorkflows: true },
    );
    expect(legacy.tasks[0]).not.toHaveProperty('parentSessionId');
  });

  it('preserves independent correlation records in historical task snapshots', () => {
    const source = workflowSnapshot({
      toolUseId: 'exact-tool-call',
      sourceRef: { id: 'flow', revision: 'rev-1' },
      workflowCalls: [
        {
          id: 'call-1',
          stepId: 'outer',
          workflowName: 'ext:check',
          status: 'completed',
          startedAt: 500,
          endedAt: 900,
        },
      ],
      workflowCallsTruncated: true,
      dispatches: [
        {
          id: 'dispatch-1',
          phaseVisitId: null,
          label: 'check',
          prompt: 'check',
          status: 'cached',
          stepId: 'inner',
          workflowCallId: 'call-1',
          dependsOn: [],
          queuedAt: 600,
        },
      ],
    });
    const snapshot = buildSessionTasksStatus(
      'session-1',
      configWith([]),
      2_000,
      [source],
      { includeWorkflows: true },
    );
    const entry = snapshot.tasks.find((task) => task.kind === 'workflow');
    expect(entry).toMatchObject({
      id: source.runId,
      toolUseId: 'exact-tool-call',
      sourceRef: { id: 'flow', revision: 'rev-1' },
      workflowCalls: [{ id: 'call-1', stepId: 'outer', status: 'completed' }],
      workflowCallsTruncated: true,
      dispatches: [
        { stepId: 'inner', workflowCallId: 'call-1', status: 'cached' },
      ],
    });
    expect(entry?.sourceRef).not.toBe(source.sourceRef);
    expect(entry?.workflowCalls?.[0]).not.toBe(source.workflowCalls?.[0]);
    expect(entry?.dispatches[0]).not.toBe(source.dispatches?.[0]);
  });

  it('carries the declared phases of live and saved runs, title and detail only', () => {
    const meta = {
      name: 'review-and-fix',
      description: 'Review and fix',
      phases: [
        {
          title: 'Review',
          detail: 'One reviewer per dimension',
          model: 'fast',
        },
        { title: 'Fix' },
      ],
    };
    const live = {
      kind: 'workflow',
      id: 'wf_live',
      runId: 'wf_live',
      description: 'review-and-fix',
      meta,
      status: 'running',
      startTime: 1_000,
      isBackgrounded: true,
      currentPhase: null,
      phases: [],
      phaseVisits: [],
      dispatches: [],
      agentsDispatched: 0,
      agentsCompleted: 0,
      tokensSpent: 0,
      tokenBudgetTotal: null,
      recentLogs: [],
      events: [],
      pendingApprovals: [],
    } as unknown as WorkflowTask;
    const expected = [
      { title: 'Review', detail: 'One reviewer per dimension' },
      { title: 'Fix' },
    ];

    const snapshot = buildSessionTasksStatus(
      'session-1',
      configWith([], [live]),
      2_000,
      [workflowSnapshot({ meta })],
      { includeWorkflows: true },
    );

    const byId = new Map(snapshot.tasks.map((task) => [task.id, task]));
    expect(byId.get('wf_live')).toMatchObject({ plannedPhases: expected });
    expect(byId.get('wf_saved')).toMatchObject({ plannedPhases: expected });
    expect(
      buildSessionTasksStatus(
        'session-1',
        configWith([]),
        2_000,
        [workflowSnapshot()],
        {
          includeWorkflows: true,
        },
      ).tasks[0],
    ).not.toHaveProperty('plannedPhases');
  });

  it('omits workflow tasks unless the caller opts in', () => {
    const snapshot = buildSessionTasksStatus(
      'session-1',
      configWith([]),
      2_000,
      [workflowSnapshot()],
    );

    expect(snapshot.tasks).toEqual([]);
  });

  it('uses the saved name before metadata is available and exposes the workflow graph', () => {
    const workflow = {
      kind: 'workflow',
      id: 'wf_graph',
      runId: 'wf_graph',
      parentSessionId: 'live-chat',
      toolUseId: 'workflow-call-1',
      description: 'wf_graph',
      meta: null,
      status: 'running',
      startTime: 1_000,
      isBackgrounded: true,
      currentPhase: 'Review',
      phases: ['Inspect', 'Review'],
      phaseVisits: [
        {
          id: 'phase-1',
          index: 0,
          title: 'Inspect',
          startedAt: 1_000,
          endedAt: 1_200,
        },
        { id: 'phase-2', index: 1, title: 'Review', startedAt: 1_200 },
      ],
      currentPhaseVisitId: 'phase-2',
      dispatches: [
        {
          id: 'dispatch-1',
          phaseVisitId: 'phase-1',
          label: 'Scope mapper',
          prompt: 'Inspect the repository',
          status: 'completed',
          dependsOn: [],
          queuedAt: 1_010,
          startedAt: 1_020,
          endedAt: 1_100,
        },
        {
          id: 'dispatch-2',
          phaseVisitId: 'phase-2',
          label: 'Correctness',
          prompt: 'Review correctness',
          subagentId: 'correctness-agent-1',
          status: 'running',
          dependsOn: ['dispatch-1'],
          queuedAt: 1_210,
          startedAt: 1_220,
        },
      ],
      agentsDispatched: 2,
      agentsCompleted: 1,
      agentsRespawned: 3,
      recentLogs: ['Review started'],
      events: [
        {
          id: 'event-1',
          type: 'log',
          at: 1_250,
          message: 'Review started',
        },
        {
          id: 'event-2',
          type: 'approval-requested',
          at: 1_300,
          name: 'write_file',
          dispatchId: 'dispatch-2',
        },
      ],
      tokensSpent: 1_200,
      tokenBudgetTotal: 8_000,
      perPhaseTokens: new Map(),
      script: '',
      workflowName: 'review-and-fix',
      sourceRunId: 'wf_source',
      startMode: 'rerun',
      pendingApprovals: [
        {
          approvalId: 'wfap-1',
          subagentId: 'correctness-agent-1',
          callId: 'call-1',
          name: 'write_file',
          description: 'Update the implementation',
          confirmationDetails: {} as never,
          at: 1_300,
        },
      ],
      outputOffset: 0,
      notified: false,
      outputFile: '',
      abortController: new AbortController(),
    } as WorkflowTask;

    const snapshot = buildSessionTasksStatus(
      'session-1',
      configWith([], [workflow]),
      2_000,
      [],
      { includeWorkflows: true },
    );
    const task = snapshot.tasks.find(
      (candidate) => candidate.kind === 'workflow',
    );

    expect(task).toMatchObject({
      kind: 'workflow',
      id: 'wf_graph',
      parentSessionId: 'live-chat',
      toolUseId: 'workflow-call-1',
      workflowName: 'review-and-fix',
      label: 'review-and-fix',
      currentPhase: 'Review',
      agentsDispatched: 2,
      agentsCompleted: 1,
      agentsRespawned: 3,
      tokensSpent: 1_200,
      tokenBudgetTotal: 8_000,
      sourceRunId: 'wf_source',
      startMode: 'rerun',
      phaseVisits: [
        { id: 'phase-1', title: 'Inspect' },
        { id: 'phase-2', title: 'Review' },
      ],
      dispatches: [
        { id: 'dispatch-1', status: 'completed', dependsOn: [] },
        {
          id: 'dispatch-2',
          status: 'running',
          subagentId: 'correctness-agent-1',
          dependsOn: ['dispatch-1'],
        },
      ],
      pendingApprovalCount: 1,
      pendingApprovals: [
        {
          approvalId: 'wfap-1',
          subagentId: 'correctness-agent-1',
          name: 'write_file',
          description: 'Update the implementation',
        },
      ],
      events: [
        {
          id: 'event-1',
          type: 'log',
          at: 1_250,
          message: 'Review started',
        },
        {
          id: 'event-2',
          type: 'approval-requested',
          at: 1_300,
          name: 'write_file',
          dispatchId: 'dispatch-2',
        },
      ],
    });
  });

  it('restores persisted workflow runs as read-only task history', () => {
    const snapshot = buildSessionTasksStatus(
      'session-1',
      configWith([]),
      2_000,
      [
        workflowSnapshot({
          meta: null,
          toolUseId: 'workflow-call-1',
          workflowName: 'review-and-fix',
          description: 'wf_saved',
        }),
      ],
      { includeWorkflows: true },
    );

    expect(snapshot.tasks).toEqual([
      expect.objectContaining({
        kind: 'workflow',
        id: 'wf_saved',
        toolUseId: 'workflow-call-1',
        label: 'review-and-fix',
        status: 'failed',
        runtimeMs: 500,
        isHistorical: true,
        agentsDispatched: 2,
        agentsCompleted: 1,
        agentsRespawned: 1,
        tokensSpent: 900,
        events: [
          {
            id: 'event-1',
            type: 'workflow-failed',
            at: 1_000,
            error: 'Review failed',
          },
        ],
      }),
    ]);
  });

  // A host decides before asking whether a history entry can be restarted;
  // the args themselves stay on disk, since they can be large.
  it('says when a history entry could not keep its args, and never carries the args', () => {
    const { tasks } = buildSessionTasksStatus(
      'session-1',
      configWith([]),
      2_000,
      [
        workflowSnapshot({
          runId: 'wf_kept',
          args: { prompt: 'secret' },
          argsRecorded: true,
        }),
        workflowSnapshot({ runId: 'wf_none', argsRecorded: true }),
        workflowSnapshot({ runId: 'wf_omitted', argsOmitted: true }),
        // Written before args were kept: it cannot say whether there were any.
        workflowSnapshot({ runId: 'wf_legacy' }),
      ],
      { includeWorkflows: true },
    );
    const at = (id: string) => tasks.find((task) => task.id === id);

    expect(at('wf_kept')).not.toHaveProperty('args');
    expect(at('wf_kept')).not.toHaveProperty('argsOmitted');
    expect(at('wf_kept')).not.toHaveProperty('argsUnavailable');
    expect(at('wf_none')).not.toHaveProperty('argsUnavailable');
    // `argsOmitted` stays as the reason; `argsUnavailable` is the answer.
    expect(at('wf_omitted')).toMatchObject({
      id: 'wf_omitted',
      argsOmitted: true,
      argsUnavailable: true,
    });
    expect(at('wf_omitted')).not.toHaveProperty('args');
    expect(at('wf_legacy')).toMatchObject({ argsUnavailable: true });
    expect(at('wf_legacy')).not.toHaveProperty('argsOmitted');
  });

  // The other end of the contract `acpAgent.test.ts` pins: the daemon
  // refuses on `snapshotArgsUnavailable`, and what a client sees has to be
  // that same answer rather than a second spelling of the question.
  it('puts the daemon-side predicate on the wire, computed rather than restated', () => {
    const snapshots = [
      workflowSnapshot({ runId: 'wf_a', args: { q: 1 }, argsRecorded: true }),
      workflowSnapshot({ runId: 'wf_b', argsRecorded: true }),
      workflowSnapshot({ runId: 'wf_c', argsOmitted: true }),
      workflowSnapshot({ runId: 'wf_d' }),
    ];
    const { tasks } = buildSessionTasksStatus(
      'session-1',
      configWith([]),
      2_000,
      snapshots,
      { includeWorkflows: true },
    );

    for (const snapshot of snapshots) {
      const task = tasks.find((entry) => entry.id === snapshot.runId);
      expect({
        runId: snapshot.runId,
        marked: (task as { argsUnavailable?: true }).argsUnavailable === true,
      }).toEqual({
        runId: snapshot.runId,
        marked: snapshotArgsUnavailable(snapshot) !== undefined,
      });
    }
  });

  it('prefers the in-memory workflow task over a persisted duplicate', () => {
    const workflow = {
      kind: 'workflow',
      id: 'wf_saved',
      runId: 'wf_saved',
      description: 'Live entry',
      meta: { name: 'review-and-fix', description: 'Review and fix' },
      status: 'completed',
      startTime: 500,
      endTime: 1_100,
      isBackgrounded: true,
      currentPhase: null,
      phases: [],
      phaseVisits: [],
      currentPhaseVisitId: null,
      dispatches: [],
      agentsDispatched: 3,
      agentsCompleted: 3,
      recentLogs: [],
      events: [],
      tokensSpent: 1_200,
      tokenBudgetTotal: 4_000,
      perPhaseTokens: new Map(),
      script: '',
      pendingApprovals: [],
      outputOffset: 0,
      notified: true,
      outputFile: '',
      abortController: new AbortController(),
    } as WorkflowTask;

    const snapshot = buildSessionTasksStatus(
      'session-1',
      configWith([], [workflow]),
      2_000,
      [workflowSnapshot()],
      { includeWorkflows: true },
    );
    const workflows = snapshot.tasks.filter(
      (candidate) => candidate.kind === 'workflow',
    );

    expect(workflows).toHaveLength(1);
    expect(workflows[0]).toMatchObject({
      id: 'wf_saved',
      agentsCompleted: 3,
      tokensSpent: 1_200,
    });
    expect(workflows[0]).not.toHaveProperty('isHistorical');
  });

  it('includes active session-scoped cron jobs and wakeups while excluding durable jobs', () => {
    const now = Date.parse('2026-06-01T08:00:00Z');
    const cfg = {
      ...configWith([]),
      isCronEnabled: () => true,
      getCronScheduler: () => ({
        list: () => [
          {
            id: 'durable-1',
            cronExpr: '*/5 * * * *',
            prompt: 'durable check',
            recurring: true,
            durable: true,
            createdAt: now - 60_000,
            expiresAt: Infinity,
            jitterMs: 0,
          },
          {
            id: 'wakeup-1',
            cronExpr: '@wakeup',
            prompt: 'check deploy again',
            recurring: false,
            durable: false,
            createdAt: now - 10_000,
            expiresAt: Infinity,
            jitterMs: 0,
            fireAtMs: now + 90_000,
          },
          {
            id: 'session-cron-1',
            cronExpr: '*/5 * * * *',
            prompt: 'poll build status',
            recurring: true,
            durable: false,
            createdAt: now - 30_000,
            expiresAt: now + 3_600_000,
            lastFiredAt: now - 15_000,
            jitterMs: 0,
            gate: 'git status -s',
          },
        ],
      }),
    } as unknown as Config;

    const snapshot = buildSessionTasksStatus('session-1', cfg, now);
    expect(snapshot.scheduledTasks).toHaveLength(2);
    expect(snapshot.scheduledTasks?.[0]).toMatchObject({
      id: 'session-cron-1',
      source: 'cron',
      cronExpr: '*/5 * * * *',
      prompt: 'poll build status',
      recurring: true,
      expiresAt: now + 3_600_000,
      lastFiredAt: now - 15_000,
      gate: 'git status -s',
    });
    expect(snapshot.scheduledTasks?.[0]?.nextRunAt).toBe(now);
    expect(snapshot.scheduledTasks?.[1]).toEqual({
      id: 'wakeup-1',
      source: 'wakeup',
      cronExpr: '@wakeup',
      prompt: 'check deploy again',
      recurring: false,
      createdAt: now - 10_000,
      expiresAt: null,
      lastFiredAt: null,
      nextRunAt: now + 90_000,
      enabled: true,
    });
  });

  it('returns an authoritative empty scheduledTasks snapshot when cron is disabled', () => {
    const cfg = {
      ...configWith([]),
      isCronEnabled: () => false,
      getCronScheduler: () => ({
        list: () => [
          {
            id: 'session-cron-1',
            cronExpr: '*/5 * * * *',
            prompt: 'ignored',
            recurring: true,
            durable: false,
            createdAt: 100,
            expiresAt: Infinity,
            jitterMs: 0,
          },
        ],
      }),
    } as unknown as Config;

    const snapshot = buildSessionTasksStatus('session-1', cfg, 2_000);
    expect(snapshot.scheduledTasks).toEqual([]);
  });

  it('marks a scheduler-disabled pending cron as not enabled', () => {
    const cfg = {
      ...configWith([]),
      isCronEnabled: () => true,
      getCronScheduler: () => ({
        disabled: true,
        list: () => [
          {
            id: 'stopped-cron',
            cronExpr: '*/5 * * * *',
            prompt: 'must not run',
            recurring: true,
            durable: false,
            createdAt: 100,
            expiresAt: Infinity,
            jitterMs: 0,
          },
        ],
      }),
    } as unknown as Config;

    const snapshot = buildSessionTasksStatus('session-1', cfg, 2_000);
    expect(snapshot.scheduledTasks).toEqual([
      expect.objectContaining({
        id: 'stopped-cron',
        source: 'cron',
        enabled: false,
      }),
    ]);
  });
});

describe('buildSessionTasksStatus shell identity', () => {
  it('uses human description as label and carries toolUseId for shell tasks', () => {
    const config = {
      getBackgroundTaskRegistry: () => ({ getAll: () => [] }),
      getBackgroundShellRegistry: () => ({
        getAll: () => [
          {
            id: 'bg_stage20',
            shellId: 'bg_stage20',
            kind: 'shell',
            command: 'sleep 590 && gh run view',
            description: 'Capture review-pr completion (stage 20)',
            toolUseId: 'call_stage20',
            cwd: '/repo',
            status: 'completed',
            startTime: 1_000,
            endTime: 2_000,
            outputFile: '/tmp/shell-bg_stage20.output',
            outputPath: '/tmp/shell-bg_stage20.output',
            exitCode: 0,
          },
        ],
      }),
      getMonitorRegistry: () => ({ getAll: () => [] }),
      getWorkflowRunRegistry: () => ({ list: () => [] }),
    } as unknown as Config;

    const snapshot = buildSessionTasksStatus('session-1', config, 3_000);
    expect(snapshot.tasks).toEqual([
      expect.objectContaining({
        kind: 'shell',
        id: 'bg_stage20',
        label: 'Capture review-pr completion (stage 20)',
        description: 'Capture review-pr completion (stage 20)',
        command: 'sleep 590 && gh run view',
        toolUseId: 'call_stage20',
      }),
    ]);
  });
});

describe('buildSessionTasksStatus agent canPause and pauseBlockedReason (#267)', () => {
  const serializeOne = (overrides: Partial<AgentTask>) =>
    buildSessionTasksStatus(
      'session-1',
      configWith([agentTask(overrides)]),
      2_000,
    ).tasks[0] as ServeSessionAgentTaskStatus;

  it('sets canPause true for a running background agent with metaPath and no blockers', () => {
    const task = serializeOne({
      status: 'running',
      isBackgrounded: true,
      metaPath: '/tmp/agent-1.meta.json',
    });

    expect(task.canPause).toBe(true);
    expect(task.pauseBlockedReason).toBeUndefined();
  });

  it('sets canPause false without pauseBlockedReason for a running foreground agent', () => {
    const task = serializeOne({
      status: 'running',
      isBackgrounded: false,
      metaPath: '/tmp/agent-1.meta.json',
    });

    expect(task.canPause).toBe(false);
    expect(task.pauseBlockedReason).toBeUndefined();
  });

  it.each([
    [
      'worktree isolation',
      { isolation: 'worktree' as const },
      'Background task worktree isolation cannot be reconstructed after session restore.',
    ],
    [
      'container isolation',
      { isolation: 'container' as const },
      'Container background tasks cannot be resumed. Start a new container agent to continue.',
    ],
    [
      'container executionBackend',
      { executionBackend: 'container' as const },
      'Container background tasks cannot be resumed. Start a new container agent to continue.',
    ],
    [
      'external executor',
      { executor: 'codex' },
      'External executor "codex" background runs cannot be paused and resumed.',
    ],
    ['missing metaPath', { metaPath: undefined }, 'no metadata sidecar path'],
    [
      'explicit resumeBlockedReason',
      { resumeBlockedReason: 'Fork context is unavailable.' },
      'Fork context is unavailable.',
    ],
  ])(
    'sets canPause false with concrete pauseBlockedReason for %s',
    (_label, extra, expectedSubstring) => {
      const task = serializeOne({
        status: 'running',
        isBackgrounded: true,
        metaPath: '/tmp/agent-1.meta.json',
        ...extra,
      });

      expect(task.canPause).toBe(false);
      expect(task.pauseBlockedReason).toContain(expectedSubstring);
    },
  );

  it('falls back to persistedCliFlags.model for sidecars without a top-level model (#308)', async () => {
    const projectDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'agents-model-fallback-'),
    );
    try {
      const sessionDir = path.join(projectDir, 'subagents', 'session-fg');
      fs.mkdirSync(sessionDir, { recursive: true });
      fs.writeFileSync(
        path.join(sessionDir, 'agent-fg-1.meta.json'),
        JSON.stringify({
          agentId: 'fg-1',
          agentType: 'general-purpose',
          description: 'Foreground review',
          parentSessionId: 'session-fg',
          toolUseId: 'tu-fg-1',
          parentAgentId: null,
          createdAt: '2026-12-19T00:00:00.000Z',
          lastUpdatedAt: '2026-12-19T00:01:00.000Z',
          status: 'completed',
          isBackgrounded: false,
          persistedCliFlags: {
            model: 'qwen3.8-flash-next-trtllm',
          },
        }),
      );

      const snapshot = await buildSessionAgentsStatus(
        'session-fg',
        configWith([], [], projectDir),
        2_000,
      );
      expect(snapshot.tasks).toHaveLength(1);
      expect(snapshot.tasks[0]?.model).toBe('qwen3.8-flash-next-trtllm');
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });
});

describe('agent snapshot payload bounding (#323)', () => {
  it('passes small prompts, previews, and messages through unmodified', async () => {
    const messages = [
      { role: 'user' as const, content: 'Inspect package.json', timestamp: 10 },
      {
        role: 'assistant' as const,
        content: 'Thinking about dependencies',
        timestamp: 20,
        thought: true,
      },
      {
        role: 'assistant' as const,
        content: 'All dependencies look clean.',
        timestamp: 30,
      },
    ];
    const running = agentTask({
      id: 'small-running',
      agentId: 'small-running',
      status: 'running',
      isBackgrounded: true,
      prompt: 'Inspect package.json',
      messages,
    });
    const cfg = configWith([running]);

    const tasksSnapshot = buildSessionTasksStatus('session-1', cfg, 2_000);
    const task = tasksSnapshot.tasks[0] as ServeSessionAgentTaskStatus;
    expect(task.prompt).toBe('Inspect package.json');
    expect(task.latestText).toBe('All dependencies look clean.');
    expect(task.latestThought).toBe('Thinking about dependencies');
    expect(task.messages).toEqual(messages);

    const agentsSnapshot = await buildSessionAgentsStatus(
      'session-1',
      cfg,
      2_000,
    );
    expect(agentsSnapshot.tasks[0]?.messages).toEqual(messages);
    expect(agentsSnapshot.tasks[0]?.prompt).toBe('Inspect package.json');
    expect(agentsSnapshot.tasks[0]?.latestText).toBe(
      'All dependencies look clean.',
    );
  });

  it('caps prompt at head and latestText/latestThought at tail to 4,000 chars', () => {
    const hugePrompt = `PROMPT_START_${'p'.repeat(10_000)}_PROMPT_END`;
    const hugeText = `TEXT_START_${'t'.repeat(10_000)}_TEXT_END`;
    const hugeThought = `THOUGHT_START_${'h'.repeat(10_000)}_THOUGHT_END`;
    const task = buildSessionTasksStatus(
      'session-1',
      configWith([
        agentTask({
          id: 'long-fields',
          agentId: 'long-fields',
          status: 'running',
          prompt: hugePrompt,
          latestText: hugeText,
          latestThought: hugeThought,
        }),
      ]),
      2_000,
    ).tasks[0] as ServeSessionAgentTaskStatus;

    expect(task.prompt?.length).toBe(MAX_TASK_TEXT_PREVIEW_CHARS);
    expect(task.prompt?.startsWith('PROMPT_START_')).toBe(true);
    expect(task.prompt?.endsWith('...')).toBe(true);

    expect(task.latestText?.length).toBe(MAX_TASK_TEXT_PREVIEW_CHARS);
    expect(task.latestText?.startsWith('...')).toBe(true);
    expect(task.latestText?.endsWith('_TEXT_END')).toBe(true);

    expect(task.latestThought?.length).toBe(MAX_TASK_TEXT_PREVIEW_CHARS);
    expect(task.latestThought?.startsWith('...')).toBe(true);
    expect(task.latestThought?.endsWith('_THOUGHT_END')).toBe(true);
  });

  it('omits messages on terminal tasks in buildSessionTasksStatus while keeping summary fields and bounded /agents messages', async () => {
    const messages = Array.from({ length: 25 }, (_, i) => ({
      role: (i === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `msg-${i}-${'x'.repeat(250)}`,
      timestamp: 1_000 + i,
    }));
    const stats = {
      toolUses: 4,
      durationMs: 12_000,
      totalTokens: 5_000,
      inputTokens: 3_000,
      outputTokens: 2_000,
    };
    const recentActivities = [
      { name: 'Read', description: 'src/index.ts', at: 1_500 },
    ];
    const terminalAgents = (['completed', 'failed', 'cancelled'] as const).map(
      (status, idx) =>
        agentTask({
          id: `term-${status}`,
          agentId: `term-${status}`,
          status,
          startTime: 1_000 + idx,
          endTime: 2_000 + idx,
          stats,
          recentActivities,
          messages,
        }),
    );
    const cfg = configWith(terminalAgents);

    const tasksSnapshot = buildSessionTasksStatus('session-1', cfg, 3_000);
    expect(tasksSnapshot.tasks).toHaveLength(3);
    for (const raw of tasksSnapshot.tasks) {
      const task = raw as ServeSessionAgentTaskStatus;
      expect(task.messages).toBeUndefined();
      expect(task.latestText).toContain('msg-24-');
      expect(task.stats).toEqual(stats);
      expect(task.recentActivities).toEqual(recentActivities);
    }

    const agentsSnapshot = await buildSessionAgentsStatus(
      'session-1',
      cfg,
      3_000,
    );
    expect(agentsSnapshot.tasks).toHaveLength(3);
    for (const task of agentsSnapshot.tasks) {
      expect(task.messages).toBeDefined();
      expect(task.messages!.length).toBeLessThanOrEqual(16);
      expect(task.messages!.at(-1)?.content).toContain('msg-24-');
      expect(task.messages![0]?.content).toContain('msg-9-');
    }
  });

  it('bounds active agent messages in buildSessionTasksStatus to tail 6 / 2k per msg / 8k total', () => {
    const messages = Array.from({ length: 12 }, (_, i) => ({
      role: 'assistant' as const,
      content: `TURN_${i}_${'a'.repeat(5_000)}_END_${i}`,
      timestamp: 1_000 + i,
    }));
    const task = buildSessionTasksStatus(
      'session-1',
      configWith([
        agentTask({
          id: 'active-heavy',
          agentId: 'active-heavy',
          status: 'running',
          isBackgrounded: true,
          messages,
        }),
      ]),
      2_000,
    ).tasks[0] as ServeSessionAgentTaskStatus;

    expect(task.messages).toBeDefined();
    expect(task.messages!.length).toBeLessThanOrEqual(6);
    expect(task.messages!.length).toBeGreaterThan(0);
    let totalChars = 0;
    for (const msg of task.messages!) {
      expect(msg.content.length).toBeLessThanOrEqual(2_000);
      totalChars += msg.content.length;
    }
    expect(totalChars).toBeLessThanOrEqual(8_000);
    expect(task.messages!.at(-1)?.content.endsWith('_END_11')).toBe(true);
  });

  it('bounds disk sidecar transcripts in buildSessionAgentsStatus without modifying files on disk', async () => {
    const projectDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'agents-bound-disk-'),
    );
    const sessionDir = path.join(projectDir, 'subagents', 'session-bound');
    fs.mkdirSync(sessionDir, { recursive: true });
    const metaPath = path.join(sessionDir, 'agent-heavy.meta.json');
    const transcriptPath = path.join(sessionDir, 'agent-heavy.jsonl');
    const lines = [
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-23T00:00:00.000Z',
        message: {
          role: 'user',
          parts: [{ text: `USER_PROMPT_${'u'.repeat(8_000)}_TAIL` }],
        },
      }),
      ...Array.from({ length: 24 }, (_, i) =>
        JSON.stringify({
          type: 'assistant',
          timestamp: `2026-12-23T00:00:${String(i + 1).padStart(2, '0')}.000Z`,
          message: {
            role: 'model',
            parts: [
              { text: `ASSISTANT_${i}_${'z'.repeat(8_000)}_TAIL_${i}` },
            ],
          },
        }),
      ),
    ];
    const originalTranscript = `${lines.join('\n')}\n`;
    try {
      fs.writeFileSync(
        metaPath,
        JSON.stringify({
          agentId: 'heavy',
          agentType: 'general-purpose',
          description: 'heavy disk agent',
          parentSessionId: 'session-bound',
          parentAgentId: null,
          createdAt: '2026-12-23T00:00:00.000Z',
          lastUpdatedAt: '2026-12-23T00:01:00.000Z',
          status: 'completed',
          isBackgrounded: true,
        }),
      );
      fs.writeFileSync(transcriptPath, originalTranscript);

      const snapshot = await buildSessionAgentsStatus(
        'session-bound',
        configWith([], [], projectDir),
        Date.parse('2026-12-23T00:02:00.000Z'),
      );
      const task = snapshot.tasks[0]!;
      expect(task.prompt?.length).toBe(MAX_TASK_TEXT_PREVIEW_CHARS);
      expect(task.prompt?.startsWith('USER_PROMPT_')).toBe(true);
      expect(task.latestText?.length).toBe(MAX_TASK_TEXT_PREVIEW_CHARS);
      expect(task.latestText?.endsWith('_TAIL_23')).toBe(true);
      expect(task.messages).toBeDefined();
      expect(task.messages!.length).toBeLessThanOrEqual(16);
      const totalChars = task.messages!.reduce(
        (sum, m) => sum + m.content.length,
        0,
      );
      expect(totalChars).toBeLessThanOrEqual(24_000);
      for (const msg of task.messages!) {
        expect(msg.content.length).toBeLessThanOrEqual(4_000);
      }
      expect(task.messages!.at(-1)?.content.endsWith('_TAIL_23')).toBe(true);

      // Full transcript on disk must remain completely untouched.
      expect(fs.readFileSync(transcriptPath, 'utf8')).toBe(originalTranscript);
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('keeps a 23-agent session with 200 KB transcripts well below the 256 KB ACP frame threshold', () => {
    const hugeMessages = Array.from({ length: 40 }, (_, i) => ({
      role: (i === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `M_${i}_${'q'.repeat(5_000)}`,
      timestamp: 1_000 + i,
    }));
    const agents = Array.from({ length: 23 }, (_, i) =>
      agentTask({
        id: `agent-${i}`,
        agentId: `agent-${i}`,
        description: `Worker ${i}`,
        status: i < 20 ? 'completed' : 'running',
        isBackgrounded: true,
        startTime: 1_000 + i * 10,
        endTime: i < 20 ? 2_000 + i * 10 : undefined,
        prompt: `Analyze module ${i} thoroughly.`,
        messages: hugeMessages,
      }),
    );

    const snapshot = buildSessionTasksStatus(
      'session-heavy-23',
      configWith(agents),
      5_000,
    );
    const serializedBytes = Buffer.byteLength(JSON.stringify(snapshot), 'utf8');
    expect(serializedBytes).toBeLessThan(256 * 1024);
  });

  it('keeps 23 worst-case saturated agent tasks well below 180 KB on buildSessionTasksStatus (#327)', () => {
    const hugeActivities = Array.from({ length: 50 }, (_, idx) => ({
      name: `ToolName_${idx}_${'n'.repeat(300)}`,
      description: `ActivityDesc_${idx}_${'d'.repeat(1_024)}`,
      at: 1_000 + idx,
    }));
    const hugeMessages = Array.from({ length: 20 }, (_, i) => ({
      role: (i === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `MSG_${i}_${'m'.repeat(5_000)}`,
      timestamp: 1_000 + i,
    }));
    const agents = Array.from({ length: 23 }, (_, i) =>
      agentTask({
        id: `sat-agent-${i}`,
        agentId: `sat-agent-${i}`,
        description: `Saturated worker ${i}`,
        status: i < 20 ? 'failed' : 'running',
        isBackgrounded: true,
        startTime: 1_000 + i * 10,
        endTime: i < 20 ? 2_000 + i * 10 : undefined,
        prompt: `PROMPT_${i}_${'p'.repeat(10 * 1024)}`,
        latestText: `TEXT_${i}_${'t'.repeat(10 * 1024)}`,
        latestThought: `THOUGHT_${i}_${'h'.repeat(10 * 1024)}`,
        error: `ERROR_${i}_${'e'.repeat(10 * 1024)}`,
        recentActivities: hugeActivities,
        messages: hugeMessages,
      }),
    );

    const snapshot = buildSessionTasksStatus(
      'session-saturated-23',
      configWith(agents),
      5_000,
    );
    const serializedBytes = Buffer.byteLength(JSON.stringify(snapshot), 'utf8');
    expect(snapshot.tasks).toHaveLength(23);
    expect(serializedBytes).toBeLessThan(160 * 1024);
    expect(serializedBytes).toBeLessThan(180 * 1024);

    // Every task retains bounded tail activities and truncated head/tail previews.
    for (const raw of snapshot.tasks) {
      const task = raw as ServeSessionAgentTaskStatus;
      expect(task.recentActivities?.length).toBeLessThanOrEqual(4);
      expect(task.recentActivities?.at(-1)?.name.startsWith('ToolName_49_')).toBe(
        true,
      );
      expect(task.recentActivities?.at(-1)?.description.length).toBeLessThanOrEqual(
        160,
      );
      expect(task.error?.startsWith('ERROR_')).toBe(true);
      expect(task.error?.length).toBeLessThanOrEqual(400);
    }
  });

  it('leaves small normal agent, shell, and monitor tasks completely unmodified (#327)', () => {
    const normalActivities = [
      { name: 'Read', description: 'src/index.ts', at: 1_100 },
      { name: 'Edit', description: 'src/app.ts', at: 1_200 },
    ];
    const normalEvents = [
      { at: 1_100, line: 'build started' },
      { at: 1_200, line: 'build green' },
    ];
    const cfg = {
      storage: { getProjectDir: () => '/tmp' },
      getBackgroundTaskRegistry: () => ({
        getAll: () => [
          agentTask({
            id: 'normal-agent',
            agentId: 'normal-agent',
            description: 'Small review',
            status: 'completed',
            endTime: 1_500,
            prompt: 'Review src/index.ts',
            latestText: 'Looks clean.',
            latestThought: 'Checked edge cases.',
            error: 'minor warning',
            recentActivities: normalActivities,
          }),
        ],
      }),
      getBackgroundShellRegistry: () => ({
        getAll: () => [
          {
            id: 'sh-normal',
            shellId: 'sh-normal',
            kind: 'shell',
            description: 'Run unit tests',
            command: 'npm test',
            cwd: '/repo',
            status: 'failed',
            startTime: 1_000,
            endTime: 1_200,
            outputFile: '/tmp/sh.log',
            exitCode: 1,
            error: 'exit code 1',
          },
        ],
      }),
      getMonitorRegistry: () => ({
        getAll: () => [
          {
            kind: 'monitor',
            id: 'mon-normal',
            monitorId: 'mon-normal',
            description: 'watch build',
            command: 'npm run watch',
            status: 'running',
            startTime: 1_000,
            eventCount: 2,
            lastEventTime: 1_200,
            droppedLines: 0,
            recentEvents: normalEvents,
            error: 'transient hiccup',
          } as MonitorTask,
        ],
      }),
      getWorkflowRunRegistry: () => ({ list: () => [] }),
    } as unknown as Config;

    const snapshot = buildSessionTasksStatus('session-normal', cfg, 2_000);
    const agent = snapshot.tasks.find(
      (t) => t.kind === 'agent',
    ) as ServeSessionAgentTaskStatus;
    expect(agent.prompt).toBe('Review src/index.ts');
    expect(agent.latestText).toBe('Looks clean.');
    expect(agent.latestThought).toBe('Checked edge cases.');
    expect(agent.error).toBe('minor warning');
    expect(agent.recentActivities).toEqual(normalActivities);

    const shell = snapshot.tasks.find((t) => t.kind === 'shell');
    expect(shell).toMatchObject({
      command: 'npm test',
      error: 'exit code 1',
    });

    const monitor = snapshot.tasks.find((t) => t.kind === 'monitor');
    expect(monitor).toMatchObject({
      command: 'npm run watch',
      error: 'transient hiccup',
      recentEvents: normalEvents,
    });
  });

  it('bounds oversized recentActivities, shell/monitor command & error, and monitor recentEvents (#327)', () => {
    const cfg = {
      storage: { getProjectDir: () => '/tmp' },
      getBackgroundTaskRegistry: () => ({
        getAll: () => [
          agentTask({
            id: 'a-big-act',
            agentId: 'a-big-act',
            status: 'completed',
            endTime: 1_500,
            error: `ERR_${'x'.repeat(2_000)}`,
            recentActivities: Array.from({ length: 15 }, (_, i) => ({
              name: `N_${i}_${'a'.repeat(200)}`,
              description: `D_${i}_${'b'.repeat(600)}`,
              at: 1_000 + i,
            })),
          }),
        ],
      }),
      getBackgroundShellRegistry: () => ({
        getAll: () => [
          {
            id: 'sh-big',
            shellId: 'sh-big',
            kind: 'shell',
            description: '',
            command: `CMD_${'c'.repeat(2_500)}`,
            cwd: '/repo',
            status: 'failed',
            startTime: 1_000,
            endTime: 1_200,
            outputFile: '/tmp/sh-big.log',
            exitCode: 1,
            error: `SHERR_${'e'.repeat(2_500)}`,
          },
        ],
      }),
      getMonitorRegistry: () => ({
        getAll: () => [
          {
            kind: 'monitor',
            id: 'mon-big',
            monitorId: 'mon-big',
            description: 'noisy monitor',
            command: `MONCMD_${'m'.repeat(2_500)}`,
            status: 'running',
            startTime: 1_000,
            eventCount: 35,
            lastEventTime: 1_500,
            droppedLines: 0,
            recentEvents: Array.from({ length: 35 }, (_, i) => ({
              at: 1_000 + i,
              line: `LINE_${i}_${'l'.repeat(1_000)}`,
            })),
          } as MonitorTask,
        ],
      }),
      getWorkflowRunRegistry: () => ({ list: () => [] }),
    } as unknown as Config;

    const snapshot = buildSessionTasksStatus('session-bounds', cfg, 2_000);
    const agent = snapshot.tasks.find(
      (t) => t.kind === 'agent',
    ) as ServeSessionAgentTaskStatus;
    expect(agent.error?.length).toBe(1_000);
    expect(agent.recentActivities).toHaveLength(8);
    expect(agent.recentActivities?.[0]?.name.startsWith('N_7_')).toBe(true);
    expect(agent.recentActivities?.[0]?.name.length).toBe(120);
    expect(agent.recentActivities?.[0]?.description.length).toBe(240);

    const shell = snapshot.tasks.find((t) => t.kind === 'shell') as {
      command: string;
      label: string;
      error?: string;
    };
    expect(shell.command.length).toBe(1_000);
    expect(shell.label.length).toBe(1_000);
    expect(shell.error?.length).toBe(1_000);

    const monitor = snapshot.tasks.find((t) => t.kind === 'monitor') as {
      command: string;
      recentEvents?: Array<{ at: number; line: string }>;
    };
    expect(monitor.command.length).toBe(1_000);
    expect(monitor.recentEvents).toHaveLength(20);
    expect(monitor.recentEvents?.[0]?.line.startsWith('LINE_15_')).toBe(true);
    expect(monitor.recentEvents?.[0]?.line.length).toBe(500);
  });
});
