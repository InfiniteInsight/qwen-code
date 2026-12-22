/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  chatRecord,
  createEmptyStream,
  createFailingStream,
  mockChat,
  mockChatRecordingService,
  mockConfig,
  mockFileHistoryService,
  session,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import { RequestError } from '@agentclientprotocol/sdk';
import type { Content } from '@google/genai';
import * as core from '@qwen-code/qwen-code-core';
import { markApiHistoryPrompt } from '@qwen-code/qwen-code-core/services/session-api-history.js';
import * as nonInteractiveCliCommands from '../../nonInteractiveCliCommands.js';

import {
  computeInitialTurnFromHistory,
  LOOP_DETECTED_TURN_ERROR_MESSAGE,
  resolveExistingFile,
} from './Session.js';

describe('computeInitialTurnFromHistory', () => {
  it('uses the largest numeric prompt id suffix for the current session', () => {
    expect(
      computeInitialTurnFromHistory(
        [
          chatRecord({
            uuid: 'user-1',
            promptId: 'test-session-id########1',
            message: { parts: [{ text: '1' }] },
          }),
          chatRecord({
            uuid: 'system-1',
            timestamp: '2026-05-17T07:27:23.470Z',
            type: 'system',
            subtype: 'ui_telemetry',
            systemPayload: {
              uiEvent: {
                prompt_id: 'test-session-id########2',
              },
            },
          }),
          chatRecord({
            uuid: 'system-notification',
            timestamp: '2026-05-17T07:27:24.000Z',
            type: 'system',
            subtype: 'ui_telemetry',
            systemPayload: {
              uiEvent: {
                prompt_id: 'test-session-id########notification123',
              },
            },
          }),
          chatRecord({
            uuid: 'other-session',
            sessionId: 'other-session-id',
            timestamp: '2026-05-17T07:27:25.000Z',
            promptId: 'other-session-id########99',
            message: { parts: [{ text: 'other' }] },
          }),
        ],
        'test-session-id',
      ),
    ).toBe(2);
  });

  it('falls back to user message count when prompt ids are absent', () => {
    expect(
      computeInitialTurnFromHistory(
        [
          chatRecord({
            uuid: 'user-1',
            message: { parts: [{ text: '1' }] },
          }),
          chatRecord({
            uuid: 'assistant-1',
            timestamp: '2026-05-17T07:27:18.861Z',
            type: 'assistant',
            message: { parts: [{ text: 'answer 1' }] },
          }),
          chatRecord({
            uuid: 'realtime-user',
            timestamp: '2026-05-17T07:27:19.000Z',
            subtype: 'realtime_message',
            message: { parts: [{ text: 'voice question' }] },
          }),
          chatRecord({
            uuid: 'user-2',
            timestamp: '2026-05-17T07:27:20.446Z',
            message: { parts: [{ text: '2' }] },
          }),
          chatRecord({
            uuid: 'other-session',
            sessionId: 'other-session-id',
            timestamp: '2026-05-17T07:27:25.000Z',
            message: { parts: [{ text: 'other' }] },
          }),
        ],
        'test-session-id',
      ),
    ).toBe(2);
  });
});

describe('resolveExistingFile', () => {
  it('returns undefined when the path does not exist', () => {
    expect(
      resolveExistingFile('/tmp/missing.png', () => {
        throw new Error('ENOENT');
      }),
    ).toBeUndefined();
  });

  it('returns undefined when the path is not a file or directory', () => {
    expect(
      resolveExistingFile(
        '/tmp/dir',
        (resolved) => resolved,
        () => ({ isFile: () => false, isDirectory: () => false }),
      ),
    ).toBeUndefined();
  });

  it('returns undefined when stat fails after resolution succeeds', () => {
    expect(
      resolveExistingFile(
        '/tmp/image.png',
        (resolved) => resolved,
        () => {
          throw new Error('EACCES');
        },
      ),
    ).toBeUndefined();
  });

  it('returns the canonical path for an existing file', () => {
    expect(
      resolveExistingFile(
        '/tmp/alias.png',
        () => '/tmp/image.png',
        () => ({ isFile: () => true }),
      ),
    ).toBe('/tmp/image.png');
  });

  it('returns the canonical path for an existing directory', () => {
    expect(
      resolveExistingFile(
        '/tmp/alias',
        () => '/tmp/dir',
        () => ({ isFile: () => false, isDirectory: () => true }),
      ),
    ).toBe('/tmp/dir');
  });
});

describe('Session fork regression tests', () => {
  setupSessionTests();

  const trustedContext: core.InvocationContextV1 = {
    version: 1,
    sessionId: 'test-session-id',
    promptId: 'daemon-prompt-1',
  };

  it('does not throw a TDZ ReferenceError when the deferred drain interval fires while closing', async () => {
    const request = {
      kind: 'agent_message' as const,
      recordKey: 'run-1:result',
      modelText: '<agent_message from="claude-B">done</agent_message>',
      payload: {
        displayText: 'done',
        author: { agentId: 'agent-1', name: 'claude-B' },
        runId: 'run-1',
        status: 'completed' as const,
      },
    };
    vi.useFakeTimers();
    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);
    try {
      const idle = vi.spyOn(session, 'isTurnIdle').mockReturnValue(false);
      await expect(session.appendExternalRecord(request)).resolves.toEqual({
        recordId: '',
        created: true,
        deferred: true,
      });

      // Turn settles and session begins closing before the 500ms interval
      // fires, so the drain loop exits synchronously on its first iteration.
      idle.mockReturnValue(true);
      session.beginClose();

      await vi.advanceTimersByTimeAsync(500);
      expect(unhandled).toEqual([]);

      await session.flushDeferredExternalRecords();
      expect(
        mockChatRecordingService.recordExternalAgentRecordStrict,
      ).toHaveBeenCalledOnce();
      expect(
        mockChatRecordingService.recordExternalAgentRecordStrict,
      ).toHaveBeenCalledWith(request);
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
      vi.useRealTimers();
    }
  });

  it('cancels background tasks and drops queued notifications from rewound turns while preserving surviving turns (#512)', () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'turn 0' }] },
      {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'call-turn-0',
              name: 'agent',
              args: {},
            },
          },
        ],
      },
      { role: 'user', parts: [{ text: 'turn 1' }] },
      {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'call-turn-1',
              name: 'agent',
              args: {},
            },
          },
        ],
      },
    ];
    markApiHistoryPrompt(history[0]!, 'p0');
    markApiHistoryPrompt(history[2]!, 'p1');
    vi.mocked(mockChat.getHistory).mockReturnValue(history);
    vi.mocked(mockChat.getHistoryShallow).mockReturnValue(history);
    vi.mocked(mockFileHistoryService.getSnapshots).mockReturnValue([
      {
        promptId: 'p0',
        timestamp: new Date('2026-06-13T00:00:00.000Z'),
        trackedFileBackups: {},
      },
      {
        promptId: 'p1',
        timestamp: new Date('2026-06-13T00:01:00.000Z'),
        trackedFileBackups: {},
      },
    ]);

    const survivingAgent = {
      id: 'agent-0',
      status: 'running',
      startTime: Date.parse('2026-06-13T00:00:10.000Z'),
      toolUseId: 'call-turn-0',
      sourceTurnId: 'p0',
      notified: false,
    };
    const rewoundAgent = {
      id: 'agent-1',
      status: 'running',
      startTime: Date.parse('2026-06-13T00:01:10.000Z'),
      toolUseId: 'call-turn-1',
      sourceTurnId: 'p1',
      notified: false,
    };
    const cancelAgent = vi.fn();
    const existingRegistry = mockConfig.getBackgroundTaskRegistry();
    mockConfig.getBackgroundTaskRegistry = vi.fn().mockReturnValue({
      ...existingRegistry,
      getAll: () => [survivingAgent, rewoundAgent],
      cancel: cancelAgent,
    } as never);

    session.rewindToTurn(1);

    expect(cancelAgent).toHaveBeenCalledTimes(1);
    expect(cancelAgent).toHaveBeenCalledWith('agent-1', { notify: false });
    expect(rewoundAgent.notified).toBe(true);
    expect(survivingAgent.notified).toBe(false);
  });

  it('names the stop reason of an error turn so a failure cannot read as a clean end', async () => {
    mockChat.sendMessageStream = vi
      .fn()
      .mockResolvedValue(createFailingStream('model exploded'));

    await expect(
      session.prompt(
        {
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'boom' }],
        },
        trustedContext,
      ),
    ).rejects.toThrow('model exploded');

    expect(
      mockChatRecordingService.recordTurnResult.mock.calls[0][0],
    ).toMatchObject({ state: 'error', stopReason: 'error' });
  });

  it('keeps a loop-detected turn error in the durable turn result', async () => {
    mockChat.sendMessageStream = vi.fn().mockResolvedValue(
      (async function* () {
        yield* [];
        throw new RequestError(-32603, LOOP_DETECTED_TURN_ERROR_MESSAGE, {
          code: 'LOOP_DETECTED',
          errorKind: 'loop_detected',
          loopType: core.LoopType.GLOBAL_TOOL_CALL_DUPLICATE,
        });
      })(),
    );

    await expect(
      session.prompt(
        {
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'loop me' }],
        },
        trustedContext,
      ),
    ).rejects.toMatchObject({
      data: { code: 'LOOP_DETECTED', errorKind: 'loop_detected' },
    });

    expect(
      mockChatRecordingService.recordTurnResult.mock.calls[0][0],
    ).toMatchObject({
      state: 'error',
      stopReason: 'error',
      error: {
        message: LOOP_DETECTED_TURN_ERROR_MESSAGE,
        code: 'LOOP_DETECTED',
        errorKind: 'loop_detected',
        loopType: core.LoopType.GLOBAL_TOOL_CALL_DUPLICATE,
      },
    });
  });

  it('accepts a trusted context matching the outer ACP sessionId after /clear rotates config.getSessionId()', async () => {
    mockConfig.getSessionId = vi
      .fn()
      .mockReturnValue('rotated-transcript-session-id');
    session.rebindGoalRuntimeForNewSession();
    mockChat.sendMessageStream = vi
      .fn()
      .mockResolvedValue(createEmptyStream());

    const clearContext: core.InvocationContextV1 = {
      version: 1,
      sessionId: 'test-session-id',
      promptId: 'daemon-prompt-after-clear',
    };

    const res = await session.prompt(
      {
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'prompt after /clear' }],
      },
      clearContext,
    );

    expect(res.stopReason).toBe('end_turn');
    expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
  });

  it('does not record user turn, capture cache-safe params, or emit follow-up suggestions when UserPromptSubmit blocks the prompt', async () => {
    const existingRecorder = mockConfig.getChatRecordingService();
    const recordUserMessage = vi.fn();
    mockConfig.getChatRecordingService = vi.fn().mockReturnValue({
      ...existingRecorder,
      recordUserMessage,
      recordThought: vi.fn(),
      recordMessageTokens: vi.fn(),
      recordSlashCommand: vi.fn(),
      flush: vi.fn(),
    });
    mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
    mockConfig.hasHooksForEvent = vi
      .fn()
      .mockImplementation((event: string) => event === 'UserPromptSubmit');
    mockConfig.getMessageBus = vi.fn().mockReturnValue({
      request: vi.fn().mockResolvedValue({
        type: core.MessageBusType.HOOK_EXECUTION_RESPONSE,
        correlationId: 'hook-1',
        success: true,
        output: {
          decision: 'block',
          reason: 'Rejected by UserPromptSubmit policy',
        },
      }),
    });
    const generateMock = vi.mocked(core.generatePromptSuggestion);
    generateMock.mockResolvedValue({ suggestion: 'should not emit' } as never);

    const res = await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'blocked prompt' }],
    });

    expect(res.stopReason).toBe('end_turn');
    expect(recordUserMessage).not.toHaveBeenCalled();
    expect(generateMock).not.toHaveBeenCalled();
  });

  it('records /clear slash_command on the pre-rotation recorder and skips recording failed local slash commands', async () => {
    const existingRecorder = mockConfig.getChatRecordingService();
    const oldRecordUserMessage = vi.fn();
    const oldRecordSlashCommand = vi.fn();
    const newRecordUserMessage = vi.fn();
    const newRecordSlashCommand = vi.fn();
    const oldRecorder = {
      ...existingRecorder,
      recordUserMessage: oldRecordUserMessage,
      recordSlashCommand: oldRecordSlashCommand,
      flush: vi.fn(),
    };
    const newRecorder = {
      ...existingRecorder,
      recordUserMessage: newRecordUserMessage,
      recordSlashCommand: newRecordSlashCommand,
      flush: vi.fn(),
    };
    let rotated = false;
    mockConfig.getChatRecordingService = vi
      .fn()
      .mockImplementation(() => (rotated ? newRecorder : oldRecorder));
    vi.mocked(nonInteractiveCliCommands.handleSlashCommand).mockImplementation(
      async (rawPrompt: string) => {
        if (rawPrompt === '/clear') {
          rotated = true;
          return {
            type: 'message',
            content: 'Conversation cleared.',
            messageType: 'info',
          };
        }
        return {
          type: 'message',
          content: 'Invalid argument',
          messageType: 'error',
        };
      },
    );

    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: '/clear' }],
    });

    expect(oldRecordUserMessage).toHaveBeenCalledTimes(1);
    expect(oldRecordSlashCommand).toHaveBeenCalledWith(
      expect.objectContaining({ rawCommand: '/clear', phase: 'result' }),
    );
    expect(newRecordUserMessage).not.toHaveBeenCalled();
    expect(newRecordSlashCommand).not.toHaveBeenCalled();

    await expect(
      session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: '/badcmd' }],
      }),
    ).rejects.toThrow('Invalid argument');

    expect(newRecordUserMessage).not.toHaveBeenCalled();
    expect(newRecordSlashCommand).not.toHaveBeenCalled();
  });

  it('does not record user message when a no_command slash-prefixed prompt is blocked by UserPromptSubmit hook', async () => {
    const recordUserMessage = vi.fn();
    const recorder = {
      ...mockConfig.getChatRecordingService(),
      recordUserMessage,
      flush: vi.fn(),
    };
    mockConfig.getChatRecordingService = vi.fn().mockReturnValue(recorder);
    mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
    mockConfig.hasHooksForEvent = vi.fn().mockReturnValue(true);
    mockConfig.getMessageBus = vi.fn().mockReturnValue({
      request: vi.fn().mockResolvedValue({
        output: { decision: 'block', reason: 'Path prompt blocked' },
      }),
    });
    vi.mocked(
      nonInteractiveCliCommands.handleSlashCommand,
    ).mockResolvedValueOnce({
      type: 'no_command',
    });

    const res = await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: '/etc/hosts check this file' }],
    });

    expect(res.stopReason).toBe('end_turn');
    expect(recordUserMessage).not.toHaveBeenCalled();
  });
});
