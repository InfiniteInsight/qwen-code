/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mockConnectionState,
  userSettingsPath,
  realFsPromises,
  mockListSavedWorkflows,
} from './__tests__/acp-agent-mocks.js';
import {
  setupSessionMocks,
  mockConfig,
  makeSessionSettings,
  mockArgv,
  capturedAgentFactory,
  type AgentLike,
  type AgentSideConnectionLike,
  lastSessionMock,
} from './__tests__/acp-agent-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import { sessionIdContext } from '@qwen-code/qwen-code-core';
import * as os from 'node:os';
import * as path from 'node:path';
import { runAcpAgent } from './acpAgent.js';
import { RequestError } from '@agentclientprotocol/sdk';
import { loadCliConfig } from '../config/config.js';
import { buildAvailableCommandsSnapshot } from './session/Session.js';
import {
  SERVE_STATUS_EXT_METHODS,
  SERVE_CONTROL_EXT_METHODS,
} from '@qwen-code/acp-bridge/status';

describe('QwenAgent MCP SSE/HTTP support', () => {
  it('launches fork agents with neutral history text', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    const addHistory = vi.fn();
    const execute = vi.fn().mockResolvedValue({ llmContent: 'ok' });
    const build = vi.fn().mockReturnValue({ execute });
    const directive = `review   this\nbranch ${'x'.repeat(220)}`;
    const collapsed = `review this branch ${'x'.repeat(220)}`;

    Object.assign(innerConfig, {
      getLlmClient: vi.fn().mockReturnValue({
        isInitialized: vi.fn().mockReturnValue(true),
        initialize: vi.fn().mockResolvedValue(undefined),
        waitForMcpReady: vi.fn().mockResolvedValue(undefined),
        getHistoryShallow: vi
          .fn()
          .mockReturnValue([{ role: 'user', parts: [{ text: 'before' }] }]),
        addHistory,
      }),
      getToolRegistry: vi.fn().mockReturnValue({
        getTool: vi.fn((name: string) =>
          name === 'agent' ? { build } : undefined,
        ),
      }),
    });

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionForkAgent, {
        sessionId,
        directive,
      }),
    ).resolves.toEqual({
      sessionId,
      description: `${collapsed.slice(0, 57)}…`,
      launched: true,
    });

    expect(build).toHaveBeenCalledWith({
      description: `${collapsed.slice(0, 57)}…`,
      prompt: directive.trim(),
      subagent_type: 'fork',
      run_in_background: true,
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(addHistory).toHaveBeenCalledWith({
      role: 'user',
      parts: [
        {
          text: `User launched a background fork via /fork. Directive (truncated): ${collapsed.slice(
            0,
            197,
          )}…`,
        },
      ],
    });
    expect(addHistory.mock.calls[0]?.[0]?.parts[0]?.text).not.toContain(
      '[system]',
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rejects /fork before starting a nested agent when an external guard provider is attached', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    const execute = vi.fn();
    const build = vi.fn().mockReturnValue({ execute });
    Object.assign(innerConfig, {
      getLlmClient: vi.fn().mockReturnValue({
        isInitialized: vi.fn().mockReturnValue(true),
        initialize: vi.fn().mockResolvedValue(undefined),
        waitForMcpReady: vi.fn().mockResolvedValue(undefined),
        getHistoryShallow: vi
          .fn()
          .mockReturnValue([{ role: 'user', parts: [{ text: 'before' }] }]),
      }),
      getToolRegistry: vi.fn().mockReturnValue({
        getTool: vi.fn(() => ({ build })),
      }),
    });

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
      {
        privateParentCapability: 'expected-capability',
        externalToolGuardRequired: true,
        externalToolGuardProviderAttached: true,
      },
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      extMethod: vi.fn(),
      get closed() {
        return mockConnectionState.promise;
      },
    } as unknown as AgentSideConnectionLike) as AgentLike;
    await agent.initialize({
      clientCapabilities: {},
      _meta: {
        'qwen-code/private-parent-capability': 'expected-capability',
      },
    });
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionForkAgent, {
        sessionId,
        directive: 'review this branch',
      }),
    ).rejects.toThrow('does not support /fork');
    expect(build).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(loadCliConfig).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      '/tmp',
      undefined,
      expect.anything(),
      expect.any(Function),
      expect.anything(),
      undefined,
      true,
      expect.objectContaining({
        toolInvocationGuard: expect.any(Function),
      }),
      expect.any(Function),
      userSettingsPath,
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('allows /fork past the guard gate under the built-in guard alone', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    const execute = vi.fn().mockResolvedValue({ llmContent: 'ok' });
    const build = vi.fn().mockReturnValue({ execute });
    Object.assign(innerConfig, {
      getLlmClient: vi.fn().mockReturnValue({
        isInitialized: vi.fn().mockReturnValue(true),
        initialize: vi.fn().mockResolvedValue(undefined),
        waitForMcpReady: vi.fn().mockResolvedValue(undefined),
        getHistoryShallow: vi
          .fn()
          .mockReturnValue([{ role: 'user', parts: [{ text: 'before' }] }]),
        addHistory: vi.fn(),
      }),
      getToolRegistry: vi.fn().mockReturnValue({
        getTool: vi.fn(() => ({ build })),
      }),
    });

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
      {
        privateParentCapability: 'expected-capability',
        externalToolGuardRequired: true,
      },
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      extMethod: vi.fn(),
      get closed() {
        return mockConnectionState.promise;
      },
    } as unknown as AgentSideConnectionLike) as AgentLike;
    await agent.initialize({
      clientCapabilities: {},
      _meta: {
        'qwen-code/private-parent-capability': 'expected-capability',
      },
    });
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionForkAgent, {
        sessionId,
        directive: 'review this branch',
      }),
    ).resolves.toMatchObject({ launched: true });
    expect(build).toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rejects sessionForkAgent and sessionShellHistory with session_busy when a turn is active, and records injected history turns when idle (#512)', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    const recordInjectedHistoryTurn = vi.fn().mockResolvedValue(undefined);
    let observedSessionIdInExecute: string | undefined;
    const execute = vi.fn().mockImplementation(async () => {
      observedSessionIdInExecute = sessionIdContext.getStore();
      return { llmContent: 'ok' };
    });
    const build = vi.fn().mockReturnValue({ execute });
    const addHistory = vi.fn();
    Object.assign(innerConfig, {
      getLlmClient: vi.fn().mockReturnValue({
        isInitialized: vi.fn().mockReturnValue(true),
        initialize: vi.fn().mockResolvedValue(undefined),
        waitForMcpReady: vi.fn().mockResolvedValue(undefined),
        getHistoryShallow: vi
          .fn()
          .mockReturnValue([{ role: 'user', parts: [{ text: 'before' }] }]),
        addHistory,
      }),
      getToolRegistry: vi.fn().mockReturnValue({
        getTool: vi.fn(() => ({ build })),
      }),
    });

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      extMethod: vi.fn(),
      get closed() {
        return mockConnectionState.promise;
      },
    } as unknown as AgentSideConnectionLike) as AgentLike;
    await agent.initialize({ clientCapabilities: {} });
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    Object.assign(lastSessionMock!, {
      recordInjectedHistoryTurn,
    });
    lastSessionMock!.isTurnIdle.mockReturnValue(false);

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionForkAgent, {
        sessionId,
        directive: 'fork while busy',
      }),
    ).rejects.toMatchObject({
      code: -32602,
      data: { errorKind: 'session_busy' },
    });
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionShellHistory, {
        sessionId,
        command: 'ls',
        output: 'file.txt',
      }),
    ).rejects.toMatchObject({
      code: -32602,
      data: { errorKind: 'session_busy' },
    });
    expect(addHistory).not.toHaveBeenCalled();

    lastSessionMock!.isTurnIdle.mockReturnValue(true);
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionForkAgent, {
        sessionId,
        directive: 'fork when idle',
      }),
    ).resolves.toMatchObject({ launched: true });
    expect(observedSessionIdInExecute).toBe(sessionId);
    expect(recordInjectedHistoryTurn).toHaveBeenCalledTimes(1);

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionShellHistory, {
        sessionId,
        command: 'echo hi',
        output: 'hi',
      }),
    ).resolves.toMatchObject({ injected: true });
    expect(recordInjectedHistoryTurn).toHaveBeenCalledTimes(2);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('allows cancelling paused agent tasks', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    const cancel = vi.fn();
    const abandon = vi.fn();
    Object.assign(innerConfig, {
      getBackgroundTaskRegistry: vi.fn().mockReturnValue({
        get: vi.fn().mockReturnValue({
          id: 'agent-1',
          kind: 'agent',
          status: 'paused',
        }),
        cancel,
        abandon,
      }),
    });

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskCancel, {
        sessionId,
        taskId: 'agent-1',
        taskKind: 'agent',
      }),
    ).resolves.toEqual({ cancelled: true, status: 'paused' });
    expect(abandon).toHaveBeenCalledWith('agent-1');
    expect(cancel).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('calls config.abandonBackgroundAgent and resolves agent tasks by toolUseId', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    const pausedTask = {
      id: 'agent-paused-1',
      kind: 'agent' as const,
      status: 'paused' as 'paused' | 'cancelled',
      toolUseId: 'call-paused-1',
    };
    const runningTask = {
      id: 'agent-running-2',
      kind: 'agent' as const,
      status: 'running' as 'running' | 'cancelled',
      toolUseId: 'call-running-2',
    };
    const cancel = vi.fn((id: string) => {
      if (id === runningTask.id) runningTask.status = 'cancelled';
    });
    const abandon = vi.fn();
    const abandonBackgroundAgent = vi.fn((id: string) => {
      if (id === pausedTask.id) {
        pausedTask.status = 'cancelled';
        return true;
      }
      return false;
    });
    Object.assign(innerConfig, {
      abandonBackgroundAgent,
      getBackgroundTaskRegistry: vi.fn().mockReturnValue({
        get: vi.fn().mockReturnValue(undefined),
        getAll: vi.fn().mockReturnValue([pausedTask, runningTask]),
        cancel,
        abandon,
      }),
    });

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskCancel, {
        sessionId,
        taskId: 'call-paused-1',
        taskKind: 'agent',
      }),
    ).resolves.toEqual({ cancelled: true, status: 'cancelled' });
    expect(abandonBackgroundAgent).toHaveBeenCalledWith('agent-paused-1');
    expect(abandon).not.toHaveBeenCalled();

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskCancel, {
        sessionId,
        taskId: 'call-running-2',
        taskKind: 'agent',
      }),
    ).resolves.toEqual({ cancelled: true, status: 'cancelled' });
    expect(cancel).toHaveBeenCalledWith('agent-running-2');

    mockConnectionState.resolve();
    await agentPromise;
  });

  // #259: the daemon's resume and abandon routes reach the child's own resume
  // service, so a daemon-attached TUI never needs a local sidecar.
  describe('sessionTaskResume and sessionTaskAbandon', () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';

    async function startAgent(configOverrides: Record<string, unknown>) {
      const innerConfig = await setupSessionMocks(sessionId);
      Object.assign(innerConfig, configOverrides);
      const agentPromise = runAcpAgent(
        mockConfig,
        makeSessionSettings(),
        mockArgv,
      );
      await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
      const agent = capturedAgentFactory!({
        get closed() {
          return mockConnectionState.promise;
        },
      }) as AgentLike;
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      return {
        agent,
        stop: async () => {
          mockConnectionState.resolve();
          await agentPromise;
        },
      };
    }

    function registryWith(tasks: Array<Record<string, unknown>>) {
      return {
        get: vi.fn((id: string) => tasks.find((task) => task['id'] === id)),
        getAll: vi.fn(() => tasks),
        abandon: vi.fn(),
      };
    }

    it('resumes a paused agent found by its tool call, with the first instruction', async () => {
      const paused = {
        id: 'agent-paused-1',
        kind: 'agent',
        status: 'paused',
        toolUseId: 'call-paused-1',
      };
      const registry = registryWith([paused]);
      const resumeBackgroundAgentWithOutcome = vi.fn(async () => {
        paused.status = 'running';
        return { resumed: true, task: paused };
      });
      const { agent, stop } = await startAgent({
        getBackgroundTaskRegistry: vi.fn().mockReturnValue(registry),
        resumeBackgroundAgentWithOutcome,
      });

      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskResume, {
          sessionId,
          taskId: 'call-paused-1',
          message: '  pick up the TODO list  ',
        }),
      ).resolves.toEqual({ outcome: 'resumed', status: 'running' });
      expect(resumeBackgroundAgentWithOutcome).toHaveBeenCalledWith(
        'agent-paused-1',
        'pick up the TODO list',
      );

      await stop();
    });

    it('answers a refused resume with its code, reason and status', async () => {
      const paused = { id: 'agent-blocked', kind: 'agent', status: 'paused' };
      const resumeBackgroundAgentWithOutcome = vi.fn(async () => ({
        resumed: false,
        code: 'resume_blocked',
        reason: 'Subagent "deleted-agent" is no longer available.',
        task: paused,
      }));
      const { agent, stop } = await startAgent({
        getBackgroundTaskRegistry: vi
          .fn()
          .mockReturnValue(registryWith([paused])),
        resumeBackgroundAgentWithOutcome,
      });

      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskResume, {
          sessionId,
          taskId: 'agent-blocked',
        }),
      ).resolves.toEqual({
        outcome: 'refused',
        code: 'resume_blocked',
        reason: 'Subagent "deleted-agent" is no longer available.',
        status: 'paused',
      });
      expect(resumeBackgroundAgentWithOutcome).toHaveBeenCalledWith(
        'agent-blocked',
        undefined,
      );

      await stop();
    });

    it('answers agent_not_found for an id it cannot resolve', async () => {
      const resumeBackgroundAgentWithOutcome = vi.fn(async () => ({
        resumed: false,
        code: 'agent_not_found',
        reason:
          'No background agent "agent-gone" is registered in this session.',
      }));
      const { agent, stop } = await startAgent({
        getBackgroundTaskRegistry: vi.fn().mockReturnValue(registryWith([])),
        resumeBackgroundAgentWithOutcome,
      });

      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskResume, {
          sessionId,
          taskId: 'agent-gone',
        }),
      ).resolves.toEqual({
        outcome: 'refused',
        code: 'agent_not_found',
        reason:
          'No background agent "agent-gone" is registered in this session.',
      });

      await stop();
    });

    it('hydrates cold paused sidecars via loadPausedBackgroundAgents on sessionTaskResume and sessionTaskMessage (#274)', async () => {
      const items: Array<{
        id: string;
        kind: string;
        status: string;
        toolUseId?: string;
      }> = [];
      const registry = {
        get: vi.fn((id: string) => items.find((t) => t.id === id)),
        getAll: vi.fn(() => items),
      };
      const loadPausedBackgroundAgents = vi.fn(async () => {
        if (items.length === 0) {
          items.push({
            id: 'agent-cold-274',
            kind: 'agent',
            status: 'paused',
            toolUseId: 'call-cold-274',
          });
        }
        return items;
      });
      const resumeBackgroundAgentWithOutcome = vi.fn(async (id: string) => {
        const found = items.find((t) => t.id === id);
        if (found) found.status = 'running';
        return { resumed: true as const, task: found };
      });
      const { agent, stop } = await startAgent({
        getBackgroundTaskRegistry: vi.fn().mockReturnValue(registry),
        loadPausedBackgroundAgents,
        resumeBackgroundAgentWithOutcome,
      });

      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskResume, {
          sessionId,
          taskId: 'call-cold-274',
        }),
      ).resolves.toEqual({ outcome: 'resumed', status: 'running' });
      expect(loadPausedBackgroundAgents).toHaveBeenCalledTimes(1);
      expect(resumeBackgroundAgentWithOutcome).toHaveBeenCalledWith(
        'agent-cold-274',
        undefined,
      );

      items.length = 0;
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskMessage, {
          sessionId,
          taskId: 'call-cold-274',
          message: 'finish the audit',
        }),
      ).resolves.toEqual({
        delivered: true,
        action: 'resumed',
        status: 'running',
      });
      expect(loadPausedBackgroundAgents).toHaveBeenCalledTimes(2);
      expect(resumeBackgroundAgentWithOutcome).toHaveBeenLastCalledWith(
        'agent-cold-274',
        'finish the audit',
      );

      await stop();
    });

    it('rejects a resume whose message is not a string', async () => {
      const { agent, stop } = await startAgent({
        getBackgroundTaskRegistry: vi.fn().mockReturnValue(registryWith([])),
        resumeBackgroundAgentWithOutcome: vi.fn(),
      });

      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskResume, {
          sessionId,
          taskId: 'agent-1',
          message: 42,
        }),
      ).rejects.toThrow('message must be a string');

      await stop();
    });

    it('abandons a paused agent found by its tool call', async () => {
      const paused = {
        id: 'agent-paused-2',
        kind: 'agent',
        status: 'paused',
        toolUseId: 'call-paused-2',
      };
      const registry = registryWith([paused]);
      const abandonBackgroundAgent = vi.fn().mockReturnValue(true);
      const { agent, stop } = await startAgent({
        getBackgroundTaskRegistry: vi.fn().mockReturnValue(registry),
        abandonBackgroundAgent,
      });

      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskAbandon, {
          sessionId,
          taskId: 'call-paused-2',
        }),
      ).resolves.toEqual({ outcome: 'abandoned', status: 'cancelled' });
      expect(abandonBackgroundAgent).toHaveBeenCalledWith('agent-paused-2');
      expect(registry.abandon).not.toHaveBeenCalled();

      await stop();
    });

    it('falls back to the registry abandon for a paused entry without a sidecar', async () => {
      const registry = registryWith([
        { id: 'agent-no-meta', kind: 'agent', status: 'paused' },
      ]);
      const { agent, stop } = await startAgent({
        getBackgroundTaskRegistry: vi.fn().mockReturnValue(registry),
        abandonBackgroundAgent: vi.fn().mockReturnValue(false),
      });

      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskAbandon, {
          sessionId,
          taskId: 'agent-no-meta',
        }),
      ).resolves.toEqual({ outcome: 'abandoned', status: 'cancelled' });
      expect(registry.abandon).toHaveBeenCalledWith('agent-no-meta');

      await stop();
    });

    it('refuses to abandon an agent that is not paused, or is unknown', async () => {
      const registry = registryWith([
        { id: 'agent-running', kind: 'agent', status: 'running' },
      ]);
      const abandonBackgroundAgent = vi.fn();
      const { agent, stop } = await startAgent({
        getBackgroundTaskRegistry: vi.fn().mockReturnValue(registry),
        abandonBackgroundAgent,
      });

      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskAbandon, {
          sessionId,
          taskId: 'agent-running',
        }),
      ).resolves.toEqual({
        outcome: 'refused',
        code: 'not_paused',
        reason:
          'Background agent "agent-running" is running; only a paused agent can be abandoned.',
        status: 'running',
      });
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskAbandon, {
          sessionId,
          taskId: 'agent-gone',
        }),
      ).resolves.toEqual({
        outcome: 'refused',
        code: 'agent_not_found',
        reason:
          'No background agent "agent-gone" is registered in this session.',
      });
      // The running agent is never abandoned; the unknown id is offered to
      // the sidecar fallback, which finds nothing.
      expect(abandonBackgroundAgent.mock.calls).toEqual([['agent-gone']]);
      expect(registry.abandon).not.toHaveBeenCalled();

      await stop();
    });

    // #259 review: a paused row the roster shows only from its sidecar.
    it('abandons a paused agent known only from its sidecar', async () => {
      const registry = registryWith([]);
      const abandonBackgroundAgent = vi.fn().mockReturnValue(true);
      const { agent, stop } = await startAgent({
        getBackgroundTaskRegistry: vi.fn().mockReturnValue(registry),
        abandonBackgroundAgent,
      });

      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskAbandon, {
          sessionId,
          taskId: 'agent-sidecar-only',
        }),
      ).resolves.toEqual({ outcome: 'abandoned', status: 'cancelled' });
      expect(abandonBackgroundAgent).toHaveBeenCalledWith('agent-sidecar-only');
      expect(registry.abandon).not.toHaveBeenCalled();

      await stop();
    });

    // #259 review / rule #211: the phone's message path to a paused agent
    // names why the resume failed instead of a bare resume_failed.
    it('answers a message to a paused agent with the resume refusal code and reason', async () => {
      const paused = { id: 'agent-paused-3', kind: 'agent', status: 'paused' };
      const resumeBackgroundAgent = vi.fn();
      const resumeBackgroundAgentWithOutcome = vi
        .fn()
        .mockResolvedValueOnce({
          resumed: false,
          code: 'capacity_full',
          reason: 'maximum concurrent background agents (4) reached',
          task: paused,
        })
        .mockResolvedValueOnce({ resumed: true, task: paused });
      const { agent, stop } = await startAgent({
        getBackgroundTaskRegistry: vi
          .fn()
          .mockReturnValue(registryWith([paused])),
        resumeBackgroundAgent,
        resumeBackgroundAgentWithOutcome,
      });

      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskMessage, {
          sessionId,
          taskId: 'agent-paused-3',
          message: 'keep going',
        }),
      ).resolves.toEqual({
        delivered: false,
        reason: 'resume_failed',
        code: 'capacity_full',
        detail: 'maximum concurrent background agents (4) reached',
        status: 'paused',
      });
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskMessage, {
          sessionId,
          taskId: 'agent-paused-3',
          message: 'keep going',
        }),
      ).resolves.toEqual({
        delivered: true,
        action: 'resumed',
        status: 'running',
      });
      expect(resumeBackgroundAgentWithOutcome).toHaveBeenCalledWith(
        'agent-paused-3',
        'keep going',
      );
      expect(resumeBackgroundAgent).not.toHaveBeenCalled();

      await stop();
    });

    it('pauses a running background agent found by its tool call (#267)', async () => {
      const running = {
        id: 'agent-running-1',
        kind: 'agent',
        status: 'running',
        toolUseId: 'call-running-1',
      };
      const registry = registryWith([running]);
      const pauseBackgroundAgentWithOutcome = vi.fn((id: string) => {
        running.status = 'paused';
        return { outcome: 'paused' as const, agentId: id };
      });
      const { agent, stop } = await startAgent({
        getBackgroundTaskRegistry: vi.fn().mockReturnValue(registry),
        pauseBackgroundAgentWithOutcome,
      });

      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskPause, {
          sessionId,
          taskId: 'call-running-1',
        }),
      ).resolves.toEqual({
        outcome: 'paused',
        status: 'paused',
        agentId: 'agent-running-1',
      });
      expect(pauseBackgroundAgentWithOutcome).toHaveBeenCalledWith(
        'agent-running-1',
      );

      await stop();
    });

    it('answers a refused pause with its code, reason, and current status (#267)', async () => {
      const fg = {
        id: 'agent-fg-1',
        kind: 'agent',
        status: 'running',
      };
      const pauseBackgroundAgentWithOutcome = vi.fn(() => ({
        outcome: 'refused' as const,
        agentId: 'agent-fg-1',
        code: 'not_backgrounded' as const,
        reason:
          'Foreground agent "agent-fg-1" blocks the current turn and cannot be paused; use Stop instead.',
      }));
      const { agent, stop } = await startAgent({
        getBackgroundTaskRegistry: vi.fn().mockReturnValue(registryWith([fg])),
        pauseBackgroundAgentWithOutcome,
      });

      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskPause, {
          sessionId,
          taskId: 'agent-fg-1',
        }),
      ).resolves.toEqual({
        outcome: 'refused',
        code: 'not_backgrounded',
        reason:
          'Foreground agent "agent-fg-1" blocks the current turn and cannot be paused; use Stop instead.',
        status: 'running',
      });

      await stop();
    });
  });

  it('rejects sessionTaskCancel with invalid params', async () => {
    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskCancel, {
        sessionId: 'session-1',
        taskId: 'task-1',
        taskKind: 'invalid',
      }),
    ).rejects.toThrow(
      'taskKind must be "agent", "shell", "monitor", "workflow", or "cron"',
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('only retries a failed video download in the trusted owning session', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const config = await setupSessionMocks(sessionId);
    const retryDownload = vi
      .fn()
      .mockResolvedValueOnce(true)
      .mockResolvedValue(false);
    const isTrustedFolder = vi.fn(() => true);
    const task = { taskId: 'vid_1', canRetry: false };
    Object.assign(config, {
      isTrustedFolder,
      getVideoTaskManager: () => ({ list: () => [task], retryDownload }),
    });
    const running = runAcpAgent(mockConfig, makeSessionSettings(), mockArgv);
    try {
      await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
      const agent = capturedAgentFactory!({
        get closed() {
          return mockConnectionState.promise;
        },
      }) as AgentLike;
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      const retry = () =>
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.retryVideoDownload, {
          sessionId,
          taskId: task.taskId,
        });
      await expect(retry()).resolves.toEqual({ retried: false });
      task.canRetry = true;
      isTrustedFolder.mockReturnValue(false);
      await expect(retry()).resolves.toEqual({ retried: false });
      isTrustedFolder.mockReturnValue(true);
      await expect(retry()).resolves.toEqual({ retried: true });
      expect(retryDownload).toHaveBeenCalledExactlyOnceWith(task.taskId);
      await expect(retry()).resolves.toEqual({ retried: false });
    } finally {
      mockConnectionState.resolve();
      await running;
    }
  });

  it('reads capped shell-task runtime output from the owning session registry', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    const dir = await realFsPromises.mkdtemp(
      path.join(os.tmpdir(), 'qwen-runtime-detail-'),
    );
    const outputFile = path.join(dir, 'task.output');
    const output = 'x'.repeat(9000) + '\nfinal output';
    await realFsPromises.writeFile(outputFile, output);
    const get = vi.fn((id: string) =>
      id === 'bg_test' ? { status: 'completed', outputFile } : undefined,
    );
    const evs = [{ at: 1, line: 'ev1' }];
    const mon = {
      ...{ id: 'm1', kind: 'monitor', command: 'c', description: 'm' },
      ...{ status: 'completed', startTime: 1, endTime: 2, eventCount: 1 },
      ...{ lastEventTime: 1, droppedLines: 0, recentEvents: evs },
    };
    Object.assign(innerConfig, {
      getBackgroundShellRegistry: () => ({ get, getAll: () => [] }),
      getBackgroundTaskRegistry: () => ({ getAll: () => [] }),
      getMonitorRegistry: () => ({ getAll: () => [mon] }),
    });
    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    try {
      await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
      const agent = capturedAgentFactory!({
        get closed() {
          return mockConnectionState.promise;
        },
      }) as AgentLike;
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      const detail = await agent.extMethod(
        SERVE_STATUS_EXT_METHODS.sessionTaskRuntime,
        { sessionId, taskId: 'bg_test' },
      );
      expect(detail).toMatchObject({
        v: 1,
        sessionId,
        taskId: 'bg_test',
        runtime: {
          outputBytes: Buffer.byteLength(output),
          outputModifiedAt: expect.any(Number),
          outputTail: expect.stringContaining('final output'),
          outputTailTruncated: true,
        },
      });
      expect(detail['runtime']).not.toHaveProperty('memoryBytes');
      const rt = (tailBytes: number) =>
        agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTaskRuntime, {
          sessionId,
          taskId: 'bg_test',
          tailBytes,
        }) as Promise<{
          runtime: { outputTail?: string; outputTailTruncated?: boolean };
        }>;
      const small = (await rt(64)).runtime;
      expect(small.outputTailTruncated).toBe(true);
      expect(Buffer.byteLength(small.outputTail ?? '', 'utf8')).toBe(64);
      await expect(rt(0)).rejects.toThrow('tailBytes');
      await expect(
        agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTaskRuntime, {
          sessionId,
          taskId: 'other',
        }),
      ).resolves.toMatchObject({ runtime: null });
      await expect(
        agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTaskRuntime, {
          sessionId,
          taskId: '',
        }),
      ).rejects.toThrow('Invalid or missing sessionId/taskId');
      expect(get).toHaveBeenCalledWith('bg_test');
      expect(get).toHaveBeenCalledWith('other');
      const mTasks = (inc?: boolean) =>
        agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTasks, {
          sessionId,
          ...(inc ? { includeMonitorEvents: true } : {}),
        }) as Promise<{ tasks: Array<{ recentEvents?: unknown[] }> }>;
      expect((await mTasks()).tasks[0]?.recentEvents).toBeUndefined();
      expect((await mTasks(true)).tasks[0]?.recentEvents).toEqual(evs);
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
      await realFsPromises.rm(dir, { recursive: true, force: true });
    }
  });

  it('recovers evicted terminal shell tasks and output tails from on-disk sidecars', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const tempDir = await realFsPromises.mkdtemp(
      path.join(os.tmpdir(), 'qwen-evicted-shell-'),
    );
    const shellsDir = path.join(tempDir, 'background-shells', sessionId);
    await realFsPromises.mkdir(shellsDir, { recursive: true });
    const outputFile = path.join(shellsDir, 'shell-bg_evicted1.output');
    const output = '{"conclusion":"","status":"in_progress"}\n';
    await realFsPromises.writeFile(outputFile, output, 'utf8');
    await realFsPromises.writeFile(
      path.join(shellsDir, 'shell-bg_evicted1.status'),
      JSON.stringify({
        id: 'bg_evicted1',
        status: 'completed',
        command: 'sleep 590 && gh run view',
        description: 'Capture review-pr completion (stage 1)',
        toolUseId: 'call_stage1',
        cwd: '/repo',
        startTime: '2026-11-29T05:20:00.000Z',
        endTime: '2026-11-29T05:30:00.000Z',
        exitCode: 0,
      }),
      'utf8',
    );
    await realFsPromises.writeFile(
      path.join(shellsDir, 'shell-bg_orphan.status'),
      JSON.stringify({
        id: 'bg_orphan',
        status: 'running',
        command: 'sleep 590',
        cwd: '/repo',
        startTime: '2026-11-29T05:20:00.000Z',
      }),
      'utf8',
    );

    const innerConfig = await setupSessionMocks(sessionId);
    Object.assign(innerConfig, {
      storage: {
        ...innerConfig.storage,
        getProjectTempDir: () => tempDir,
      },
      getBackgroundShellRegistry: vi.fn().mockReturnValue({
        get: vi.fn().mockReturnValue(undefined),
      }),
    });

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    try {
      await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
      const agent = capturedAgentFactory!({
        get closed() {
          return mockConnectionState.promise;
        },
      }) as AgentLike;
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });

      const recovered = await agent.extMethod(
        SERVE_STATUS_EXT_METHODS.sessionTaskRuntime,
        { sessionId, taskId: 'bg_evicted1' },
      );
      expect(recovered).toMatchObject({
        v: 1,
        sessionId,
        taskId: 'bg_evicted1',
        task: {
          kind: 'shell',
          id: 'bg_evicted1',
          label: 'Capture review-pr completion (stage 1)',
          description: 'Capture review-pr completion (stage 1)',
          command: 'sleep 590 && gh run view',
          toolUseId: 'call_stage1',
          status: 'completed',
          exitCode: 0,
          outputFile,
        },
        runtime: {
          outputBytes: Buffer.byteLength(output),
          outputTail: output.trimEnd(),
        },
      });
      expect(recovered['runtime']).not.toHaveProperty('memoryBytes');

      // Orphaned `running` sidecars on disk are refused.
      const orphan = await agent.extMethod(
        SERVE_STATUS_EXT_METHODS.sessionTaskRuntime,
        { sessionId, taskId: 'bg_orphan' },
      );
      expect(orphan).toEqual({
        v: 1,
        sessionId,
        taskId: 'bg_orphan',
        runtime: null,
      });
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
      await realFsPromises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('cancels running shell tasks', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    const requestCancel = vi.fn();
    Object.assign(innerConfig, {
      getBackgroundShellRegistry: vi.fn().mockReturnValue({
        get: vi.fn().mockReturnValue({
          id: 'shell-1',
          kind: 'shell',
          status: 'running',
        }),
        requestCancel,
      }),
    });

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskCancel, {
        sessionId,
        taskId: 'shell-1',
        taskKind: 'shell',
      }),
    ).resolves.toEqual({ cancelled: true, status: 'running' });
    expect(requestCancel).toHaveBeenCalledWith('shell-1');

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('cancels running monitor tasks', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    const cancel = vi.fn();
    Object.assign(innerConfig, {
      getMonitorRegistry: vi.fn().mockReturnValue({
        get: vi.fn().mockReturnValue({
          id: 'monitor-1',
          kind: 'monitor',
          status: 'running',
        }),
        cancel,
      }),
    });

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskCancel, {
        sessionId,
        taskId: 'monitor-1',
        taskKind: 'monitor',
      }),
    ).resolves.toEqual({ cancelled: true, status: 'running' });
    expect(cancel).toHaveBeenCalledWith('monitor-1');

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('cancels active workflow tasks', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    innerConfig.isWorkflowsEnabled.mockReturnValue(true);
    const task = {
      id: 'wf-1',
      runId: 'wf-1',
      kind: 'workflow' as const,
      status: 'paused' as 'paused' | 'cancelled',
    };
    let resolveCompletion!: () => void;
    const completion = new Promise<void>((resolve) => {
      resolveCompletion = resolve;
    });
    const cancel = vi.fn(() => {
      task.status = 'cancelled';
    });
    Object.assign(innerConfig, {
      getWorkflowRunRegistry: vi.fn().mockReturnValue({
        get: vi.fn().mockReturnValue(task),
        getHandle: vi.fn().mockReturnValue({ completion }),
        cancel,
      }),
    });

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    let settled = false;
    const request = agent
      .extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskCancel, {
        sessionId,
        taskId: 'wf-1',
        taskKind: 'workflow',
      })
      .then((result) => {
        settled = true;
        return result;
      });
    await Promise.resolve();
    expect(settled).toBe(false);
    resolveCompletion();
    await expect(request).resolves.toEqual({
      cancelled: true,
      status: 'cancelled',
    });
    expect(cancel).toHaveBeenCalledWith('wf-1', expect.any(Number));

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('cancels a workflow that has been reserved but not yet registered', async () => {
    // Between `reserveStart` and `register` the runner is loading the
    // script or replaying the journal; the registry has no entry yet.
    // The liveness gate already counts that window as live — cancel
    // answered "not_found" for it, so a client watching the run start
    // could not stop it until it registered.
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    innerConfig.isWorkflowsEnabled.mockReturnValue(true);
    const cancel = vi.fn();
    const cancelStarting = vi.fn().mockReturnValue(true);
    Object.assign(innerConfig, {
      getWorkflowRunRegistry: vi.fn().mockReturnValue({
        get: vi.fn().mockReturnValue(undefined),
        getHandle: vi.fn().mockReturnValue(undefined),
        isStarting: vi.fn((runId: string) => runId === 'wf-starting'),
        cancelStarting,
        cancel,
      }),
    });

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskCancel, {
        sessionId,
        taskId: 'wf-starting',
        taskKind: 'workflow',
      }),
    ).resolves.toEqual({ cancelled: true, status: 'cancelled' });
    expect(cancelStarting).toHaveBeenCalledWith('wf-starting');
    expect(cancel).not.toHaveBeenCalled();

    // A run that is neither registered nor starting is still not found.
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskCancel, {
        sessionId,
        taskId: 'wf-unknown',
        taskKind: 'workflow',
      }),
    ).resolves.toEqual({ cancelled: false, reason: 'not_found' });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('cancels a retry whose starting window is shadowed by its terminal entry', async () => {
    // A retry reuses its runId, so the old terminal entry stays in the
    // registry for the whole starting window (`reserveStart` writes only
    // the starting map). Gating the starting branch on `!task` made it
    // unreachable for retries: the status guard answered "not_running"
    // about a run that was actively starting, and the retry went on to
    // register and dispatch agents after the user was told nothing ran.
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    innerConfig.isWorkflowsEnabled.mockReturnValue(true);
    const cancel = vi.fn();
    const cancelStarting = vi.fn().mockReturnValue(true);
    Object.assign(innerConfig, {
      getWorkflowRunRegistry: vi.fn().mockReturnValue({
        get: vi.fn((runId: string) =>
          runId === 'wf-retrying' ? { runId, status: 'failed' } : undefined,
        ),
        getHandle: vi.fn().mockReturnValue(undefined),
        isStarting: vi.fn((runId: string) => runId === 'wf-retrying'),
        cancelStarting,
        cancel,
      }),
    });

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskCancel, {
        sessionId,
        taskId: 'wf-retrying',
        taskKind: 'workflow',
      }),
    ).resolves.toEqual({ cancelled: true, status: 'cancelled' });
    expect(cancelStarting).toHaveBeenCalledWith('wf-retrying');
    expect(cancel).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('cancels session-scoped cron/wakeup tasks and refuses durable tasks via sessionTaskCancel', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    const deleteCron = vi.fn().mockResolvedValue(true);
    const cancelCron = vi.fn().mockReturnValue(true);
    const cancelWakeup = vi.fn().mockReturnValue(true);
    Object.assign(innerConfig, {
      isCronEnabled: vi.fn().mockReturnValue(true),
      getCronScheduler: vi.fn().mockReturnValue({
        list: vi.fn().mockReturnValue([
          {
            id: 'session-cron-1',
            cronExpr: '*/5 * * * *',
            prompt: 'poll',
            recurring: true,
            durable: false,
            createdAt: 100,
            expiresAt: Infinity,
            jitterMs: 0,
          },
          {
            id: 'durable-1',
            cronExpr: '0 9 * * *',
            prompt: 'daily',
            recurring: true,
            durable: true,
            createdAt: 100,
            expiresAt: Infinity,
            jitterMs: 0,
          },
          {
            id: 'shared-source',
            cronExpr: '*/5 * * * *',
            durable: true,
            sessionId: 'owner-a',
          },
          {
            id: 'shared-source',
            cronExpr: '*/5 * * * *',
            durable: false,
          },
          {
            id: 'shared-source',
            cronExpr: '@wakeup',
            durable: false,
          },
          {
            id: 'legacy-unbound-sibling',
            cronExpr: '*/5 * * * *',
            durable: false,
          },
          {
            id: 'legacy-unbound-sibling',
            cronExpr: '*/5 * * * *',
            durable: true,
          },
          {
            id: 'source-bound-sibling',
            cronExpr: '*/5 * * * *',
            durable: true,
            sessionId: 'owner-a',
          },
          {
            id: 'source-bound-sibling',
            cronExpr: '*/5 * * * *',
            durable: false,
          },
          {
            id: 'legacy-wakeup',
            cronExpr: '@wakeup',
            durable: false,
          },
        ]),
        delete: deleteCron,
        cancelSessionCron: cancelCron,
        cancelWakeup,
      }),
    });

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskCancel, {
        sessionId,
        taskId: 'session-cron-1',
        taskKind: 'cron',
      }),
    ).resolves.toEqual({ cancelled: true });
    expect(cancelCron).toHaveBeenCalledExactlyOnceWith('session-cron-1');
    expect(deleteCron).not.toHaveBeenCalled();

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskCancel, {
        sessionId,
        taskId: 'durable-1',
        taskKind: 'cron',
      }),
    ).resolves.toEqual({ cancelled: false, reason: 'not_session_scoped' });
    expect(deleteCron).not.toHaveBeenCalledWith('durable-1');

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskCancel, {
        sessionId,
        taskId: 'missing-cron',
        taskKind: 'cron',
      }),
    ).resolves.toEqual({ cancelled: false, reason: 'not_found' });

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskCancel, {
        sessionId,
        taskId: 'shared-source',
        taskKind: 'cron',
      }),
    ).resolves.toEqual({ cancelled: false, reason: 'ambiguous' });
    expect(cancelCron).not.toHaveBeenCalledWith('shared-source');
    expect(cancelWakeup).not.toHaveBeenCalledWith('shared-source');
    expect(deleteCron).not.toHaveBeenCalledWith('shared-source');

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskCancel, {
        sessionId,
        taskId: 'shared-source',
        taskKind: 'cron',
        source: 'wakeup',
      }),
    ).resolves.toEqual({ cancelled: true });
    expect(cancelWakeup).toHaveBeenCalledExactlyOnceWith('shared-source');
    expect(cancelCron).not.toHaveBeenCalledWith('shared-source');

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskCancel, {
        sessionId,
        taskId: 'shared-source',
        taskKind: 'cron',
        source: 'cron',
      }),
    ).resolves.toEqual({ cancelled: true });
    expect(cancelCron).toHaveBeenNthCalledWith(2, 'shared-source');
    expect(cancelWakeup).toHaveBeenCalledTimes(1);

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskCancel, {
        sessionId,
        taskId: 'legacy-unbound-sibling',
        taskKind: 'cron',
      }),
    ).resolves.toEqual({ cancelled: true });
    expect(cancelCron).toHaveBeenCalledWith('legacy-unbound-sibling');
    expect(deleteCron).not.toHaveBeenCalledWith('legacy-unbound-sibling');

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskCancel, {
        sessionId,
        taskId: 'source-bound-sibling',
        taskKind: 'cron',
        source: 'cron',
      }),
    ).resolves.toEqual({ cancelled: true });
    expect(cancelCron).toHaveBeenCalledWith('source-bound-sibling');

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskCancel, {
        sessionId,
        taskId: 'legacy-wakeup',
        taskKind: 'cron',
      }),
    ).resolves.toEqual({ cancelled: true });
    expect(cancelWakeup).toHaveBeenCalledWith('legacy-wakeup');
    expect(deleteCron).not.toHaveBeenCalled();

    const sdk = await vi.importActual<
      typeof import('@agentclientprotocol/sdk')
    >('@agentclientprotocol/sdk');
    vi.mocked(RequestError.invalidParams).mockImplementationOnce(
      sdk.RequestError.invalidParams,
    );
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskCancel, {
        sessionId,
        taskId: 'task-1',
        taskKind: 'agent',
        source: 'wakeup',
      }),
    ).rejects.toMatchObject({
      code: -32602,
      message: expect.stringContaining(
        'source is valid only for taskKind "cron"',
      ),
    });
    expect(deleteCron).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('handles disabled cron and an unsuccessful cron deletion separately', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    let enabled = false;
    const cancelCron = vi
      .fn()
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    Object.assign(innerConfig, {
      isCronEnabled: vi.fn().mockImplementation(() => enabled),
      getCronScheduler: vi.fn().mockReturnValue({
        list: vi
          .fn()
          .mockReturnValue([{ id: 'session-cron-1', durable: false }]),
        cancelSessionCron: cancelCron,
      }),
    });

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskCancel, {
        sessionId,
        taskId: 'session-cron-1',
        taskKind: 'cron',
      }),
    ).resolves.toEqual({ cancelled: false, reason: 'disabled' });
    expect(cancelCron).not.toHaveBeenCalled();

    enabled = true;
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskCancel, {
        sessionId,
        taskId: 'session-cron-1',
        taskKind: 'cron',
      }),
    ).resolves.toEqual({ cancelled: false });
    expect(cancelCron).toHaveBeenCalledWith('session-cron-1');

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskCancel, {
        sessionId,
        taskId: 'session-cron-1',
        taskKind: 'cron',
      }),
    ).resolves.toEqual({ cancelled: true });
    expect(cancelCron).toHaveBeenCalledTimes(2);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each([
    ['workflows are disabled', false, false, false, true],
    ['bare mode is active', true, true, false, true],
    ['the workspace is untrusted', true, false, true, false],
  ])(
    'does not advertise or execute workflow controls when %s',
    async (
      _condition,
      workflowsEnabled,
      bareMode,
      folderTrustFeature,
      folderTrust,
    ) => {
      const sessionId = '11111111-1111-1111-1111-111111111111';
      const innerConfig = await setupSessionMocks(sessionId);
      innerConfig.isWorkflowsEnabled.mockReturnValue(workflowsEnabled);
      innerConfig.getBareMode.mockReturnValue(bareMode);
      innerConfig.getFolderTrustFeature.mockReturnValue(folderTrustFeature);
      innerConfig.getFolderTrust.mockReturnValue(folderTrust);
      const get = vi.fn();
      const cancel = vi.fn();
      Object.assign(innerConfig, {
        getBackgroundTaskRegistry: vi.fn().mockReturnValue({
          getAll: vi.fn().mockReturnValue([]),
        }),
        getBackgroundShellRegistry: vi.fn().mockReturnValue({
          getAll: vi.fn().mockReturnValue([]),
        }),
        getMonitorRegistry: vi.fn().mockReturnValue({
          getAll: vi.fn().mockReturnValue([]),
        }),
        getWorkflowRunRegistry: vi.fn().mockReturnValue({ get, cancel }),
      });
      vi.mocked(buildAvailableCommandsSnapshot).mockResolvedValueOnce({
        availableCommands: [
          {
            name: 'workflows',
            description: 'Custom workflows command',
            input: null,
            _meta: { source: 'skill-dir-command' },
          },
          { name: 'init', description: 'Initialize', input: null },
        ],
        availableSkills: [],
      });

      const agentPromise = runAcpAgent(
        mockConfig,
        makeSessionSettings(),
        mockArgv,
      );
      await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
      const agent = capturedAgentFactory!({
        get closed() {
          return mockConnectionState.promise;
        },
      }) as AgentLike;

      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      await expect(
        agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionSupportedCommands, {
          sessionId,
        }),
      ).resolves.toMatchObject({
        availableCommands: workflowsEnabled
          ? [{ name: 'init', description: 'Initialize', input: null }]
          : [
              {
                name: 'workflows',
                description: 'Custom workflows command',
                input: null,
                _meta: { source: 'skill-dir-command' },
              },
              { name: 'init', description: 'Initialize', input: null },
            ],
        workflowsEnabled: false,
        savedWorkflows: [],
      });
      await expect(
        agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTasks, {
          sessionId,
          includeWorkflows: true,
        }),
      ).resolves.toMatchObject({ sessionId, tasks: [] });
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskCancel, {
          sessionId,
          taskId: 'wf-1',
          taskKind: 'workflow',
        }),
      ).resolves.toEqual({ cancelled: false, reason: 'disabled' });
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction, {
          sessionId,
          taskId: 'wf-1',
          action: 'delete-history',
        }),
      ).resolves.toEqual({ changed: false });
      expect(mockListSavedWorkflows).not.toHaveBeenCalled();
      expect(lastSessionMock!.refreshWorkflowHistory).not.toHaveBeenCalled();
      expect(get).not.toHaveBeenCalled();
      expect(cancel).not.toHaveBeenCalled();
      expect(lastSessionMock!.deleteWorkflowHistory).not.toHaveBeenCalled();

      mockConnectionState.resolve();
      await agentPromise;
    },
  );
});
