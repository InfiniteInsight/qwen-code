/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { StrictMode } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import {
  BackgroundTaskRegistry,
  ToolConfirmationOutcome,
  uiTelemetryService,
} from '@qwen-code/qwen-code-core';
import { StreamingState, type HistoryItemWithoutId } from '../../types.js';
import {
  useDaemonStream,
  type AddHistoryItem,
  type DaemonPromptBlock,
  type DaemonSessionDriver,
  type DaemonPermissionResponse,
} from './useDaemonStream.js';
import { useDaemonStreamAdapter } from './useDaemonStreamAdapter.js';
import { DaemonStreamContext } from './DaemonStreamContext.js';
import type { DaemonFrame } from './projectDaemonEvent.js';
import {
  HOOK_TEXT,
  PROMPT_TEXT,
  afterTurn,
  capturedTurn,
  compactedTurn,
  turnError,
} from './two-client-turn.fixture.js';

/**
 * A controllable fake daemon driver: tests `push()` frames into the live
 * `events()` subscription and assert the hook's projected state, plus record
 * prompt/cancel/permission calls.
 */
function makeFakeDriver(
  opts: {
    clientId?: string;
    throwOnce?: string;
    manualPrompt?: boolean;
    /** Load-response transcript, as `DaemonSessionClient.load` retains it. */
    replay?: { compactedReplay: DaemonFrame[]; liveJournal: DaemonFrame[] };
    historyHasMore?: boolean;
    replayPartial?: boolean;
    replayDegraded?: boolean;
    hasActivePrompt?: boolean;
    lastEventId?: number;
    /** The load response's ACP state (`models`, `modes`, `configOptions`). */
    state?: { models?: unknown; modes?: unknown; configOptions?: unknown };
    /** Shared ordering log: `subscribe` is pushed when events() starts. */
    log?: string[];
  } = {},
) {
  const queue: DaemonFrame[] = [];
  let wake: (() => void) | null = null;
  let ended = false;
  let eventsCalls = 0;
  let consumeCalls = 0;
  let replay = opts.replay;
  let resolvePrompt: ((v: unknown) => void) | null = null;
  let rejectPrompt: ((e: unknown) => void) | null = null;
  const prompts: Array<{ prompt: DaemonPromptBlock[] }> = [];
  const permissions: Array<{
    requestId: string;
    response: DaemonPermissionResponse;
  }> = [];
  let cancels = 0;
  let lastSignal: AbortSignal | undefined;

  const driver: DaemonSessionDriver & {
    push: (f: DaemonFrame) => void;
    end: () => void;
    finishPrompt: (result?: unknown) => void;
    failPrompt: (error: unknown) => void;
    stats: () => {
      eventsCalls: number;
      prompts: typeof prompts;
      permissions: typeof permissions;
      cancels: number;
      aborted: boolean;
      consumeCalls: number;
    };
  } = {
    clientId: opts.clientId,
    state: opts.state,
    get replaySnapshot() {
      return replay;
    },
    consumeReplaySnapshot: opts.replay
      ? () => {
          consumeCalls += 1;
          const snapshot = replay;
          replay = { compactedReplay: [], liveJournal: [] };
          return snapshot;
        }
      : undefined,
    historyHasMore: opts.historyHasMore,
    replayPartial: opts.replayPartial,
    replayDegraded: opts.replayDegraded,
    hasActivePrompt: opts.hasActivePrompt,
    lastEventId: opts.lastEventId,
    async *events({ signal } = {}) {
      eventsCalls += 1;
      opts.log?.push('subscribe');
      lastSignal = signal;
      if (opts.throwOnce && eventsCalls === 1) {
        throw new Error(opts.throwOnce);
      }
      for (;;) {
        if (signal?.aborted) return;
        if (queue.length) {
          const next = queue.shift()!;
          yield next;
          continue;
        }
        if (ended) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
          signal?.addEventListener('abort', () => resolve(), { once: true });
        });
      }
    },
    async prompt(req) {
      prompts.push(req);
      if (opts.manualPrompt) {
        return new Promise((resolve, reject) => {
          resolvePrompt = resolve;
          rejectPrompt = reject;
        });
      }
      return { stopReason: 'end_turn' };
    },
    async cancel() {
      cancels += 1;
    },
    async respondToSessionPermission(requestId, response) {
      permissions.push({ requestId, response });
      return true;
    },
    push(f) {
      queue.push(f);
      wake?.();
      wake = null;
    },
    end() {
      ended = true;
      wake?.();
      wake = null;
    },
    finishPrompt(result: unknown = { stopReason: 'end_turn' }) {
      resolvePrompt?.(result);
      resolvePrompt = null;
    },
    failPrompt(error: unknown) {
      rejectPrompt?.(error);
      rejectPrompt = null;
    },
    stats() {
      return {
        eventsCalls,
        prompts,
        permissions,
        cancels,
        aborted: lastSignal?.aborted ?? false,
        consumeCalls,
      };
    },
  };
  return driver;
}

const su = (
  update: Record<string, unknown>,
  originatorClientId?: string,
): DaemonFrame => ({
  type: 'session_update',
  data: { sessionId: 's1', update },
  originatorClientId,
});

describe('useDaemonStream', () => {
  it('streams a text turn into history and tracks streaming state', async () => {
    const driver = makeFakeDriver({ clientId: 'me' });
    const added: HistoryItemWithoutId[] = [];
    const addItem = vi.fn((item: HistoryItemWithoutId) => {
      added.push(item);
      return added.length;
    });
    const { result } = renderHook(() => useDaemonStream(driver, addItem));

    act(() => {
      driver.push(
        su(
          {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'PO' },
          },
          'me',
        ),
      );
      driver.push(
        su(
          {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'NG' },
          },
          'me',
        ),
      );
    });

    await waitFor(() =>
      expect(result.current.streamingState).toBe(StreamingState.Responding),
    );
    await waitFor(() =>
      expect(result.current.pendingHistoryItems).toEqual([
        { type: 'gemini', text: 'PONG' },
      ]),
    );

    act(() => driver.push({ type: 'turn_complete', data: {} }));

    await waitFor(() =>
      expect(result.current.streamingState).toBe(StreamingState.Idle),
    );
    expect(added).toContainEqual({ type: 'gemini', text: 'PONG' });
    expect(result.current.pendingHistoryItems).toEqual([]);
  });

  it('finalizes the turn when prompt() resolves — no turn_complete frame (0.17.x)', async () => {
    // The fork's daemon signals completion via the prompt() HTTP response, not a
    // turn_complete SSE frame. The hook must finalize (commit + Idle) on resolve.
    const driver = makeFakeDriver({ clientId: 'me', manualPrompt: true });
    const committed: HistoryItemWithoutId[] = [];
    const addItem = vi.fn((item: HistoryItemWithoutId) => {
      committed.push(item);
      return committed.length;
    });
    const { result } = renderHook(() => useDaemonStream(driver, addItem));

    let p: Promise<void> = Promise.resolve();
    act(() => {
      p = result.current.submitQuery('hey');
    });
    // Stream the reply WITHOUT any turn_complete frame.
    act(() => {
      driver.push(
        su(
          {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Going' },
          },
          'me',
        ),
      );
      driver.push(
        su(
          {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: ' well' },
          },
          'me',
        ),
      );
    });
    await waitFor(() =>
      expect(result.current.pendingHistoryItems).toEqual([
        { type: 'gemini', text: 'Going well' },
      ]),
    );
    expect(result.current.streamingState).toBe(StreamingState.Responding);

    // The daemon's prompt() HTTP call resolves with the turn's stopReason.
    await act(async () => {
      driver.finishPrompt({ stopReason: 'end_turn' });
      await p;
    });

    expect(committed).toContainEqual({ type: 'user', text: 'hey' });
    expect(committed).toContainEqual({ type: 'gemini', text: 'Going well' });
    expect(result.current.streamingState).toBe(StreamingState.Idle);
    expect(result.current.pendingHistoryItems).toEqual([]);
  });

  it('submitQuery echoes locally and forwards to the daemon', async () => {
    const driver = makeFakeDriver({ clientId: 'me' });
    const added: HistoryItemWithoutId[] = [];
    const addItem = vi.fn((item: HistoryItemWithoutId) => {
      added.push(item);
      return added.length;
    });
    const { result } = renderHook(() => useDaemonStream(driver, addItem));

    await act(async () => {
      await result.current.submitQuery('hello');
    });

    expect(added).toEqual([{ type: 'user', text: 'hello' }]);
    expect(driver.stats().prompts).toEqual([
      { prompt: [{ type: 'text', text: 'hello' }] },
    ]);
  });

  it('does NOT double-render our own turn: local echo + dropped daemon self-echo', async () => {
    const driver = makeFakeDriver({ clientId: 'me' });
    const userItems: HistoryItemWithoutId[] = [];
    const addItem = vi.fn((item: HistoryItemWithoutId) => {
      if (item.type === 'user') userItems.push(item);
      return userItems.length;
    });
    const { result } = renderHook(() => useDaemonStream(driver, addItem));

    await act(async () => {
      await result.current.submitQuery('hello');
    });
    // The daemon echoes our own input back, tagged with OUR clientId.
    act(() =>
      driver.push(
        su(
          {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: 'hello' },
          },
          'me',
        ),
      ),
    );
    act(() => driver.push({ type: 'turn_complete', data: {} }));
    await waitFor(() =>
      expect(result.current.streamingState).toBe(StreamingState.Idle),
    );

    // Exactly ONE user line — the local echo; the self-echo was dropped.
    expect(userItems).toEqual([{ type: 'user', text: 'hello' }]);
  });

  it('renders a turn from another client (the phone) — different originator', async () => {
    const driver = makeFakeDriver({ clientId: 'me' });
    const userItems: HistoryItemWithoutId[] = [];
    const addItem = vi.fn((item: HistoryItemWithoutId) => {
      if (item.type === 'user') userItems.push(item);
      return userItems.length;
    });
    renderHook(() => useDaemonStream(driver, addItem));

    act(() =>
      driver.push(
        su(
          {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: 'from phone' },
          },
          'phone',
        ),
      ),
    );

    await waitFor(() =>
      expect(userItems).toEqual([{ type: 'user', text: 'from phone' }]),
    );
  });

  it('cancelOngoingRequest cancels the daemon turn', async () => {
    const driver = makeFakeDriver({ clientId: 'me' });
    const { result } = renderHook(() => useDaemonStream(driver, vi.fn()));
    act(() => result.current.cancelOngoingRequest());
    await waitFor(() => expect(driver.stats().cancels).toBe(1));
  });

  it('exposes the permission gate and posts a vote (select / cancel)', async () => {
    const driver = makeFakeDriver({ clientId: 'me' });
    const { result } = renderHook(() => useDaemonStream(driver, vi.fn()));

    act(() => {
      driver.push(
        su(
          {
            sessionUpdate: 'tool_call',
            toolCallId: 'call_1',
            _meta: { toolName: 'write_file' },
            title: 'Write file',
            status: 'in_progress',
          },
          'me',
        ),
      );
      driver.push({
        type: 'permission_request',
        data: {
          requestId: 'req_1',
          toolCall: { toolCallId: 'call_1' },
          options: [{ optionId: 'proceed_once' }, { optionId: 'cancel' }],
        },
      });
    });

    await waitFor(() =>
      expect(result.current.activePermission?.requestId).toBe('req_1'),
    );
    expect(result.current.streamingState).toBe(
      StreamingState.WaitingForConfirmation,
    );

    await act(async () => {
      await result.current.respondToPermission('proceed_once');
    });
    expect(driver.stats().permissions).toEqual([
      {
        requestId: 'req_1',
        response: {
          outcome: { outcome: 'selected', optionId: 'proceed_once' },
        },
      },
    ]);

    await act(async () => {
      await result.current.respondToPermission(null);
    });
    expect(driver.stats().permissions[1]).toEqual({
      requestId: 'req_1',
      response: { outcome: { outcome: 'cancelled' } },
    });
  });

  it('attaches an answerable confirmation to the gated tool (outcome → optionId)', async () => {
    // An edit gate arrives as a permission_request with no prior tool_call; the
    // reducer seeds the tool and the hook attaches a confirmation whose
    // onConfirm maps the chosen outcome to the daemon optionId by `kind`.
    const driver = makeFakeDriver({ clientId: 'me' });
    const { result } = renderHook(() => useDaemonStream(driver, vi.fn()));

    act(() => {
      driver.push({
        type: 'permission_request',
        data: {
          requestId: 'req_1',
          toolCall: {
            toolCallId: 'call_1',
            title: 'Writing to /tmp/x.txt',
            status: 'pending',
          },
          options: [
            { kind: 'allow_always', optionId: 'proceed_always' },
            { kind: 'allow_once', optionId: 'proceed_once' },
            { kind: 'reject_once', optionId: 'cancel' },
          ],
        },
      });
    });

    await waitFor(() =>
      expect(result.current.streamingState).toBe(
        StreamingState.WaitingForConfirmation,
      ),
    );

    const group = result.current.pendingHistoryItems.find(
      (i) => i.type === 'tool_group',
    );
    if (!group || group.type !== 'tool_group') {
      throw new Error('expected a tool_group in pendingHistoryItems');
    }
    const tool = group.tools.find((t) => t.callId === 'call_1');
    const details = tool?.confirmationDetails;
    expect(details?.type).toBe('info');

    // "Allow always" → the daemon's allow_always optionId.
    await act(async () => {
      await details!.onConfirm(ToolConfirmationOutcome.ProceedAlways);
    });
    expect(driver.stats().permissions).toEqual([
      {
        requestId: 'req_1',
        response: {
          outcome: { outcome: 'selected', optionId: 'proceed_always' },
        },
      },
    ]);

    // Esc/No → the reject_once optionId.
    await act(async () => {
      await details!.onConfirm(ToolConfirmationOutcome.Cancel);
    });
    expect(driver.stats().permissions[1]).toEqual({
      requestId: 'req_1',
      response: { outcome: { outcome: 'selected', optionId: 'cancel' } },
    });
  });

  it('retries when the daemon reports an existing subscription (StrictMode race)', async () => {
    const driver = makeFakeDriver({
      clientId: 'me',
      throwOnce:
        'Another event subscription is already active on this session.',
    });
    const added: HistoryItemWithoutId[] = [];
    const addItem = vi.fn((item: HistoryItemWithoutId) => {
      added.push(item);
      return added.length;
    });
    const { result } = renderHook(() => useDaemonStream(driver, addItem));

    // First events() call threw; the hook must retry and then stream normally.
    await waitFor(() => expect(driver.stats().eventsCalls).toBeGreaterThan(1));
    act(() =>
      driver.push(
        su(
          {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'ok' },
          },
          'me',
        ),
      ),
    );
    await waitFor(() =>
      expect(result.current.pendingHistoryItems).toEqual([
        { type: 'gemini', text: 'ok' },
      ]),
    );
    expect(result.current.initError).toBeNull();
  });

  describe('model and approval mode follow the daemon', () => {
    const loadState = {
      models: { currentModelId: 'flint(openai)', availableModels: [] },
      modes: { currentModeId: 'default', availableModes: [] },
    };

    it('starts from the load response state', () => {
      const driver = makeFakeDriver({ clientId: 'c1', state: loadState });
      const { result } = renderHook(() => useDaemonStream(driver, vi.fn()));
      expect(result.current.daemonModelId).toBe('flint(openai)');
      expect(result.current.daemonApprovalMode).toBe('default');
    });

    it('has neither before the daemon says anything', () => {
      const driver = makeFakeDriver({ clientId: 'c1' });
      const { result } = renderHook(() => useDaemonStream(driver, vi.fn()));
      expect(result.current.daemonModelId).toBeUndefined();
      expect(result.current.daemonApprovalMode).toBeUndefined();
    });

    it('follows a model_switched frame', async () => {
      const driver = makeFakeDriver({ clientId: 'c1', state: loadState });
      const { result } = renderHook(() => useDaemonStream(driver, vi.fn()));
      await waitFor(() => expect(driver.stats().eventsCalls).toBe(1));
      act(() => {
        driver.push({
          id: 5,
          type: 'model_switched',
          data: { sessionId: 's1', modelId: 'qwen3-coder(openai)' },
          originatorClientId: 'phone',
        });
      });
      await waitFor(() =>
        expect(result.current.daemonModelId).toBe('qwen3-coder(openai)'),
      );
    });

    it('follows an approval_mode_changed frame', async () => {
      const driver = makeFakeDriver({ clientId: 'c1', state: loadState });
      const { result } = renderHook(() => useDaemonStream(driver, vi.fn()));
      await waitFor(() => expect(driver.stats().eventsCalls).toBe(1));
      act(() => {
        driver.push({
          id: 6,
          type: 'approval_mode_changed',
          data: { previous: 'default', next: 'yolo', persisted: false },
        });
      });
      await waitFor(() =>
        expect(result.current.daemonApprovalMode).toBe('yolo'),
      );
    });

    it('lets the load state win over older replayed frames', () => {
      const driver = makeFakeDriver({
        clientId: 'c1',
        state: loadState,
        replay: {
          compactedReplay: [
            { id: 1, type: 'model_switched', data: { modelId: 'ancient' } },
            {
              id: 2,
              type: 'approval_mode_changed',
              data: { next: 'plan' },
            },
          ],
          liveJournal: [],
        },
      });
      const { result } = renderHook(() => useDaemonStream(driver, vi.fn()));
      expect(result.current.daemonModelId).toBe('flint(openai)');
      expect(result.current.daemonApprovalMode).toBe('default');
    });

    it('falls back to replayed frames when the load state names nothing', () => {
      const driver = makeFakeDriver({
        clientId: 'c1',
        state: {},
        replay: {
          compactedReplay: [
            { id: 1, type: 'model_switched', data: { modelId: 'replayed' } },
          ],
          liveJournal: [],
        },
      });
      const { result } = renderHook(() => useDaemonStream(driver, vi.fn()));
      expect(result.current.daemonModelId).toBe('replayed');
    });
  });

  describe('attach-time history (replay snapshot from load)', () => {
    // Two compacted turns typed on the phone: user chunks carry no
    // originatorClientId (verified against a live daemon), and compacted
    // turns end with their turn_complete boundary.
    const replayTurns = (): DaemonFrame[] => [
      {
        id: 4,
        ...su({
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'Please review the size' },
        }),
      },
      {
        id: 9,
        ...su({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'It looks fine.' },
        }),
      },
      { id: 10, type: 'turn_complete', data: { stopReason: 'end_turn' } },
      {
        id: 11,
        ...su({
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'Thanks' },
        }),
      },
      {
        id: 15,
        ...su({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'You are welcome.' },
        }),
      },
      { id: 16, type: 'turn_complete', data: { stopReason: 'end_turn' } },
    ];

    const recordingAddItem = (log: string[]) => {
      const added: HistoryItemWithoutId[] = [];
      const addItem = vi.fn((item: HistoryItemWithoutId) => {
        added.push(item);
        log.push(`add:${item.type}`);
        return added.length;
      });
      return { added, addItem };
    };

    it('renders the replayed turns as history before any live frame', async () => {
      const log: string[] = [];
      const driver = makeFakeDriver({
        clientId: 'me',
        replay: { compactedReplay: replayTurns(), liveJournal: [] },
        lastEventId: 16,
        log,
      });
      const { added, addItem } = recordingAddItem(log);
      const { result } = renderHook(() => useDaemonStream(driver, addItem));

      await waitFor(() => expect(driver.stats().eventsCalls).toBe(1));
      expect(added).toEqual([
        { type: 'user', text: 'Please review the size' },
        { type: 'gemini', text: 'It looks fine.' },
        { type: 'user', text: 'Thanks' },
        { type: 'gemini', text: 'You are welcome.' },
      ]);
      // Every seeded item was committed before the live subscription opened.
      expect(log.indexOf('subscribe')).toBe(4);
      expect(result.current.streamingState).toBe(StreamingState.Idle);
      expect(result.current.pendingHistoryItems).toEqual([]);
      // The raw snapshot is released once it is in history.
      expect(driver.stats().consumeCalls).toBe(1);
      expect(driver.replaySnapshot).toEqual({
        compactedReplay: [],
        liveJournal: [],
      });
    });

    it('still drops a self-originated live echo after seeding, and renders the phone', async () => {
      const log: string[] = [];
      const driver = makeFakeDriver({
        clientId: 'me',
        replay: { compactedReplay: replayTurns(), liveJournal: [] },
        lastEventId: 16,
        log,
      });
      const { added, addItem } = recordingAddItem(log);
      renderHook(() => useDaemonStream(driver, addItem));
      await waitFor(() => expect(driver.stats().eventsCalls).toBe(1));
      expect(added).toHaveLength(4);

      act(() => {
        driver.push({
          id: 17,
          ...su(
            {
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text: 'typed in this tab' },
            },
            'me',
          ),
        });
        driver.push({ id: 18, type: 'turn_complete', data: {} });
        driver.push({
          id: 19,
          ...su(
            {
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text: 'from phone' },
            },
            'phone',
          ),
        });
      });

      await waitFor(() =>
        expect(added.at(-1)).toEqual({ type: 'user', text: 'from phone' }),
      );
      expect(added.filter((i) => i.type === 'user')).toEqual([
        { type: 'user', text: 'Please review the size' },
        { type: 'user', text: 'Thanks' },
        { type: 'user', text: 'from phone' },
      ]);
    });

    it('commits one info line first when earlier history is not shown', async () => {
      const log: string[] = [];
      const driver = makeFakeDriver({
        clientId: 'me',
        replay: { compactedReplay: replayTurns(), liveJournal: [] },
        historyHasMore: true,
        log,
      });
      const { added, addItem } = recordingAddItem(log);
      renderHook(() => useDaemonStream(driver, addItem));
      await waitFor(() => expect(driver.stats().eventsCalls).toBe(1));

      expect(added[0]?.type).toBe('info');
      expect(added.filter((i) => i.type === 'info')).toHaveLength(1);
      expect(added.slice(1).map((i) => i.type)).toEqual([
        'user',
        'gemini',
        'user',
        'gemini',
      ]);
    });

    it('commits one info line when the replay is partial or degraded', async () => {
      const log: string[] = [];
      const driver = makeFakeDriver({
        clientId: 'me',
        replay: { compactedReplay: replayTurns(), liveJournal: [] },
        replayPartial: true,
        replayDegraded: true,
        log,
      });
      const { added, addItem } = recordingAddItem(log);
      renderHook(() => useDaemonStream(driver, addItem));
      await waitFor(() => expect(driver.stats().eventsCalls).toBe(1));

      expect(added.filter((i) => i.type === 'info')).toHaveLength(1);
      expect(added[0]?.type).toBe('info');
    });

    it('seeds exactly once under StrictMode (effects run twice)', async () => {
      const log: string[] = [];
      const driver = makeFakeDriver({
        clientId: 'me',
        replay: { compactedReplay: replayTurns(), liveJournal: [] },
        log,
      });
      const { added, addItem } = recordingAddItem(log);
      renderHook(() => useDaemonStream(driver, addItem), {
        wrapper: StrictMode,
      });
      await waitFor(() =>
        expect(driver.stats().eventsCalls).toBeGreaterThanOrEqual(1),
      );
      expect(added).toHaveLength(4);
      expect(driver.stats().consumeCalls).toBe(1);
    });

    it('keeps an in-flight replayed turn live when the daemon reports an active prompt', async () => {
      const log: string[] = [];
      const driver = makeFakeDriver({
        clientId: 'me',
        replay: {
          compactedReplay: replayTurns(),
          liveJournal: [
            {
              id: 17,
              ...su(
                {
                  sessionUpdate: 'user_message_chunk',
                  content: { type: 'text', text: 'still running' },
                },
                'phone',
              ),
            },
            {
              id: 18,
              ...su(
                {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'Work' },
                },
                'phone',
              ),
            },
          ],
        },
        hasActivePrompt: true,
        lastEventId: 18,
        log,
      });
      const { added, addItem } = recordingAddItem(log);
      const { result } = renderHook(() => useDaemonStream(driver, addItem));
      await waitFor(() => expect(driver.stats().eventsCalls).toBe(1));

      expect(added.at(-1)).toEqual({ type: 'user', text: 'still running' });
      expect(result.current.streamingState).toBe(StreamingState.Responding);
      expect(result.current.pendingHistoryItems).toEqual([
        { type: 'gemini', text: 'Work' },
      ]);

      // The live stream continues the same turn and completes it.
      act(() => {
        driver.push({
          id: 19,
          ...su(
            {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: ' done' },
            },
            'phone',
          ),
        });
        driver.push({ id: 20, type: 'turn_complete', data: {} });
      });
      await waitFor(() =>
        expect(result.current.streamingState).toBe(StreamingState.Idle),
      );
      expect(added.at(-1)).toEqual({ type: 'gemini', text: 'Work done' });
    });
  });

  // #195: frames as a live daemon sends them with a phone and this tab on one
  // session. After each turn_complete the daemon still publishes content-less
  // chunks (a background request's lifecycle markers); the tab must stay idle.
  describe('turn end with another client attached (#195)', () => {
    // A frame the reducer applies visibly, pushed last: once the hook shows
    // it, every frame before it has been folded in.
    const marker = (modelId: string): DaemonFrame => ({
      type: 'model_switched',
      data: { modelId },
    });

    const recording = () => {
      const added: HistoryItemWithoutId[] = [];
      const addItem = vi.fn((item: HistoryItemWithoutId) => {
        added.push(item);
        return added.length;
      });
      return { added, addItem };
    };

    it('a phone-sent turn goes idle on its turn_complete and stays idle', async () => {
      const driver = makeFakeDriver({ clientId: 'me' });
      const { added, addItem } = recording();
      const { result } = renderHook(() => useDaemonStream(driver, addItem));

      const turn = capturedTurn(2, 'phone', 'prompt-phone');
      act(() => {
        for (const f of turn) driver.push(f);
      });
      await waitFor(() =>
        expect(added).toContainEqual({
          type: 'gemini',
          text: `pong${HOOK_TEXT}`,
        }),
      );
      act(() => {
        for (const f of afterTurn(2 + turn.length)) driver.push(f);
        driver.push(marker('after-phone'));
      });
      await waitFor(() =>
        expect(result.current.daemonModelId).toBe('after-phone'),
      );

      expect(result.current.streamingState).toBe(StreamingState.Idle);
      expect(result.current.pendingHistoryItems).toEqual([]);
      expect(added.filter((i) => i.type === 'user')).toEqual([
        { type: 'user', text: PROMPT_TEXT },
      ]);
    });

    it("the tab's own turn goes idle while the phone is attached", async () => {
      const driver = makeFakeDriver({ clientId: 'me', manualPrompt: true });
      const { added, addItem } = recording();
      const { result } = renderHook(() => useDaemonStream(driver, addItem));

      // The phone's turn first, then the tab answers.
      const phone = capturedTurn(2, 'phone', 'prompt-phone');
      act(() => {
        for (const f of [...phone, ...afterTurn(2 + phone.length)]) {
          driver.push(f);
        }
        driver.push(marker('after-phone'));
      });
      await waitFor(() =>
        expect(result.current.daemonModelId).toBe('after-phone'),
      );
      expect(result.current.streamingState).toBe(StreamingState.Idle);

      let sent: Promise<void> = Promise.resolve();
      act(() => {
        sent = result.current.submitQuery(PROMPT_TEXT);
      });
      const tab = capturedTurn(4 + phone.length, 'me', 'prompt-tab');
      act(() => {
        for (const f of tab) driver.push(f);
      });
      await waitFor(() =>
        expect(added.at(-1)).toEqual({
          type: 'gemini',
          text: `pong${HOOK_TEXT}`,
        }),
      );
      // The SDK resolves prompt() off that same turn_complete.
      await act(async () => {
        driver.finishPrompt({ stopReason: 'end_turn' });
        await sent;
      });
      act(() => {
        for (const f of afterTurn(4 + phone.length + tab.length)) {
          driver.push(f);
        }
        driver.push(marker('after-tab'));
      });
      await waitFor(() =>
        expect(result.current.daemonModelId).toBe('after-tab'),
      );

      expect(result.current.streamingState).toBe(StreamingState.Idle);
      expect(result.current.pendingHistoryItems).toEqual([]);
      // Phone's line rendered from the stream, the tab's own line once (local
      // echo; the daemon's self-echo is dropped).
      expect(added.filter((i) => i.type === 'user')).toEqual([
        { type: 'user', text: PROMPT_TEXT },
        { type: 'user', text: PROMPT_TEXT },
      ]);
      expect(added.filter((i) => i.type === 'gemini')).toHaveLength(2);
    });

    it('renders every live frame after a seeded load and ends the turn', async () => {
      // Attached with `load` after the phone's first turn; the live stream
      // resumes at the load's lastEventId + 1 (as captured).
      const loaded = compactedTurn(2, 'phone', 'prompt-1');
      const driver = makeFakeDriver({
        clientId: 'me',
        replay: { compactedReplay: loaded.compactedReplay, liveJournal: [] },
        lastEventId: loaded.lastEventId,
      });
      const { added, addItem } = recording();
      const { result } = renderHook(() => useDaemonStream(driver, addItem));
      await waitFor(() => expect(driver.stats().eventsCalls).toBe(1));
      expect(added).toHaveLength(3);

      const next = capturedTurn(loaded.lastEventId + 1, 'phone', 'prompt-2');
      act(() => {
        for (const f of next) driver.push(f);
      });
      await waitFor(() => expect(added).toHaveLength(6));
      act(() => {
        for (const f of afterTurn(loaded.lastEventId + 1 + next.length)) {
          driver.push(f);
        }
        driver.push(marker('after-live'));
      });
      await waitFor(() =>
        expect(result.current.daemonModelId).toBe('after-live'),
      );

      expect(added.slice(3)).toEqual([
        { type: 'user', text: PROMPT_TEXT },
        { type: 'gemini_thought', text: 'The user asked for pong.' },
        { type: 'gemini', text: `pong${HOOK_TEXT}` },
      ]);
      expect(result.current.streamingState).toBe(StreamingState.Idle);
      expect(result.current.pendingHistoryItems).toEqual([]);
    });
  });

  // A failed prompt: the daemon publishes turn_error (not turn_complete) and
  // the SDK rejects prompt() with its turn error, before it hands the frame on.
  it("the tab's own failed turn goes idle, shows the error once, and does not throw", async () => {
    const driver = makeFakeDriver({ clientId: 'me', manualPrompt: true });
    const added: HistoryItemWithoutId[] = [];
    const addItem = vi.fn((item: HistoryItemWithoutId) => {
      added.push(item);
      return added.length;
    });
    const { result } = renderHook(() => useDaemonStream(driver, addItem));

    let sent: Promise<void> = Promise.resolve();
    act(() => {
      sent = result.current.submitQuery(PROMPT_TEXT);
    });
    // The turn streams 'pong', then the model request dies.
    act(() => {
      for (const f of capturedTurn(2, 'me', 'prompt-tab').slice(0, 9)) {
        driver.push(f);
      }
    });
    await waitFor(() =>
      expect(result.current.pendingHistoryItems).toEqual([
        { type: 'gemini', text: 'pong' },
      ]),
    );
    await act(async () => {
      driver.failPrompt(
        Object.assign(new Error('terminated'), {
          status: 500,
          code: 'turn_error',
          _daemonTurnError: true,
        }),
      );
      await sent;
    });
    act(() => {
      driver.push(turnError(11, 'me', 'prompt-tab'));
      driver.push({ type: 'model_switched', data: { modelId: 'after' } });
    });
    await waitFor(() => expect(result.current.daemonModelId).toBe('after'));

    expect(result.current.streamingState).toBe(StreamingState.Idle);
    expect(result.current.pendingHistoryItems).toEqual([]);
    expect(added.map((i) => i.type)).toEqual([
      'user',
      'gemini_thought',
      'gemini',
      'error',
    ]);
    expect(added[2]).toEqual({ type: 'gemini', text: 'pong' });
  });

  it('aborts the subscription on unmount', async () => {
    const driver = makeFakeDriver({ clientId: 'me' });
    const { unmount } = renderHook(() => useDaemonStream(driver, vi.fn()));
    // Let the subscription establish.
    await waitFor(() => expect(driver.stats().eventsCalls).toBe(1));
    unmount();
    await waitFor(() => expect(driver.stats().aborted).toBe(true));
  });

  it('commits completed sub-turns mid-turn, shows live gemini_thought, and keeps pendingHistoryItems referentially stable during tool execution (#247, #527)', async () => {
    const driver = makeFakeDriver({ clientId: 'me' });
    const added: HistoryItemWithoutId[] = [];
    const addItem = vi.fn((item: HistoryItemWithoutId) => {
      added.push(item);
      return added.length;
    });
    const { result } = renderHook(() => useDaemonStream(driver, addItem));
    await waitFor(() => expect(driver.stats().eventsCalls).toBe(1));

    act(() => {
      driver.push(
        su(
          {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'First step.' },
          },
          'phone',
        ),
      );
    });
    await waitFor(() =>
      expect(result.current.pendingHistoryItems).toEqual([
        { type: 'gemini', text: 'First step.' },
      ]),
    );
    const pendingBeforeThought = result.current.pendingHistoryItems;

    // Streaming thought tokens commit pre-thought text and render live as `gemini_thought`.
    act(() => {
      driver.push(
        su(
          {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: '**Thinking** token 1' },
          },
          'phone',
        ),
      );
    });
    // Wait for the thought to commit pre-thought text and update thought summary:
    await waitFor(() =>
      expect(result.current.thought?.subject).toBe('Thinking'),
    );
    expect(added).toEqual([{ type: 'gemini', text: 'First step.' }]);
    expect(result.current.pendingHistoryItems).toEqual([
      { type: 'gemini_thought', text: '**Thinking** token 1' },
    ]);

    // Now when a tool starts, the thought commits and with an active tool in pendingHistoryItems, further thought tokens keep pendingHistoryItems referentially identical:
    act(() => {
      driver.push(
        su(
          {
            sessionUpdate: 'tool_call',
            toolCallId: 'call_1',
            status: 'in_progress',
            title: 'Shell: ls',
            _meta: { toolName: 'run_shell_command' },
          },
          'phone',
        ),
      );
    });
    await waitFor(() =>
      expect(result.current.pendingHistoryItems).toEqual([
        expect.objectContaining({ type: 'tool_group' }),
      ]),
    );
    expect(added).toEqual([
      { type: 'gemini', text: 'First step.' },
      { type: 'gemini_thought', text: '**Thinking** token 1' },
    ]);
    const pendingDuringTool = result.current.pendingHistoryItems;
    expect(pendingDuringTool).not.toBe(pendingBeforeThought);

    act(() => {
      driver.push(
        su(
          {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: '**Still thinking** token 2' },
          },
          'phone',
        ),
      );
    });
    await waitFor(() =>
      expect(result.current.thought?.subject).toBe('Still thinking'),
    );
    expect(result.current.pendingHistoryItems).toBe(pendingDuringTool);
  });

  it('submitQuery immediately transitions streamingState to Responding and resets to Idle if driver.prompt fails before SSE', async () => {
    const driver = makeFakeDriver({ clientId: 'me', manualPrompt: true });
    const added: HistoryItemWithoutId[] = [];
    const addItem = vi.fn((item: HistoryItemWithoutId) => {
      added.push(item);
      return added.length;
    });
    const { result } = renderHook(() => useDaemonStream(driver, addItem));

    let sent!: Promise<void>;
    act(() => {
      sent = result.current.submitQuery('hello');
    });
    // Immediately Responding while waiting for the first SSE chunk
    expect(result.current.streamingState).toBe(StreamingState.Responding);
    expect(added).toEqual([{ type: 'user', text: 'hello' }]);

    await act(async () => {
      driver.failPrompt(new Error('network error'));
      await expect(sent).rejects.toThrow('network error');
    });
    expect(result.current.streamingState).toBe(StreamingState.Idle);
  });

  it('useDaemonStreamAdapter routes bare ? and local commands to handleSlashCommand and forwards /clear (/reset, /new) to driver.prompt', async () => {
    const driver = makeFakeDriver({ clientId: 'me' });
    const handleSlashCommand = vi.fn().mockResolvedValue(false);
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <DaemonStreamContext.Provider value={driver}>
        {children}
      </DaemonStreamContext.Provider>
    );
    const { result } = renderHook(
      () =>
        (
          useDaemonStreamAdapter as (
            ...args: unknown[]
          ) => ReturnType<typeof useDaemonStreamAdapter>
        )(
          {} as never,
          [],
          vi.fn(),
          {} as never,
          true,
          {} as never,
          vi.fn(),
          handleSlashCommand,
        ),
      { wrapper },
    );

    await act(async () => {
      await result.current.submitQuery('?');
    });
    expect(handleSlashCommand).toHaveBeenCalledWith(
      '?',
      undefined,
      undefined,
      undefined,
      undefined,
    );
    expect(driver.stats().prompts).toEqual([]);

    await act(async () => {
      await result.current.submitQuery('/reset');
    });
    expect(handleSlashCommand).toHaveBeenCalledWith(
      '/reset',
      undefined,
      undefined,
      undefined,
      undefined,
    );
    expect(driver.stats().prompts).toEqual([
      { prompt: [{ type: 'text', text: '/clear' }] },
    ]);

    // Real useSlashCommandProcessor returns { type: 'handled' } for /clear
    handleSlashCommand.mockResolvedValueOnce({ type: 'handled' });
    await act(async () => {
      await result.current.submitQuery('/clear');
    });
    expect(driver.stats().prompts).toEqual([
      { prompt: [{ type: 'text', text: '/clear' }] },
      { prompt: [{ type: 'text', text: '/clear' }] },
    ]);
  });

  it('useDaemonStreamAdapter clears pending state and suppresses "Conversation cleared." after /clear', async () => {
    const driver = makeFakeDriver({ clientId: 'me', manualPrompt: true });
    const added: HistoryItemWithoutId[] = [];
    const addItem = vi.fn((item: HistoryItemWithoutId) => {
      added.push(item);
      return added.length;
    });
    const handleSlashCommand = vi.fn().mockResolvedValue({ type: 'handled' });
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <DaemonStreamContext.Provider value={driver}>
        {children}
      </DaemonStreamContext.Provider>
    );
    const { result } = renderHook(
      () =>
        (
          useDaemonStreamAdapter as (
            ...args: unknown[]
          ) => ReturnType<typeof useDaemonStreamAdapter>
        )(
          {} as never,
          [],
          addItem,
          {} as never,
          true,
          {} as never,
          vi.fn(),
          handleSlashCommand,
        ),
      { wrapper },
    );

    let clearPromise!: Promise<void>;
    act(() => {
      clearPromise = result.current.submitQuery('/clear');
    });
    await waitFor(() => expect(driver.stats().prompts).toHaveLength(1));

    // Daemon streams "Conversation cleared." and turn_complete during /clear
    act(() => {
      driver.push(
        su(
          {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Conversation cleared.' },
          },
          'me',
        ),
      );
      driver.push({ type: 'turn_complete', data: { stopReason: 'end_turn' } });
    });

    await act(async () => {
      driver.finishPrompt({ stopReason: 'end_turn' });
      await clearPromise;
    });

    expect(result.current.streamingState).toBe(StreamingState.Idle);
    expect(result.current.pendingHistoryItems).toEqual([]);
    expect(added).toEqual([]);
  });

  it('useDaemonStreamAdapter invokes onAdmissionFailed instead of aborting the active daemon turn when submitQuery is called while Responding', async () => {
    const driver = makeFakeDriver({ clientId: 'me', manualPrompt: true });
    const handleSlashCommand = vi.fn().mockResolvedValue(false);
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <DaemonStreamContext.Provider value={driver}>
        {children}
      </DaemonStreamContext.Provider>
    );
    const { result } = renderHook(
      () =>
        (
          useDaemonStreamAdapter as (
            ...args: unknown[]
          ) => ReturnType<typeof useDaemonStreamAdapter>
        )(
          {} as never,
          [],
          vi.fn(),
          {} as never,
          true,
          {} as never,
          vi.fn(),
          handleSlashCommand,
        ),
      { wrapper },
    );

    let firstTurn!: Promise<void>;
    act(() => {
      firstTurn = result.current.submitQuery('first turn');
    });
    expect(result.current.streamingState).toBe(StreamingState.Responding);

    const onAdmissionFailed = vi.fn();
    const onDeliveryFailed = vi.fn();
    await act(async () => {
      await result.current.submitQuery(
        '/btw side question',
        undefined,
        undefined,
        { onAdmissionFailed, onDeliveryFailed },
      );
    });
    expect(onAdmissionFailed).toHaveBeenCalledTimes(1);
    expect(onDeliveryFailed).toHaveBeenCalledTimes(1);
    expect(driver.stats().prompts).toHaveLength(1);

    await act(async () => {
      driver.finishPrompt({ stopReason: 'end_turn' });
      await firstTurn;
    });
  });

  it('useDaemonStreamAdapter surfaces an error item and calls onDeliveryFailed when submitQuery rejects', async () => {
    const driver = makeFakeDriver({ clientId: 'me' });
    driver.prompt = vi
      .fn()
      .mockRejectedValueOnce(new Error('ACP prompt rejected'));
    const addItem = vi.fn();
    const onDeliveryFailed = vi.fn();
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <DaemonStreamContext.Provider value={driver}>
        {children}
      </DaemonStreamContext.Provider>
    );
    const { result } = renderHook(
      () =>
        (
          useDaemonStreamAdapter as (
            ...args: unknown[]
          ) => ReturnType<typeof useDaemonStreamAdapter>
        )(
          {} as never,
          [],
          addItem,
          {} as never,
          true,
          {} as never,
          vi.fn(),
          undefined,
        ),
      { wrapper },
    );

    await act(async () => {
      await result.current.submitQuery('hello', undefined, undefined, {
        onDeliveryFailed,
      });
    });

    expect(onDeliveryFailed).toHaveBeenCalledTimes(1);
    expect(addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        text: expect.stringContaining('ACP prompt rejected'),
      }),
      expect.any(Number),
    );
  });

  it('suppresses ACP clearCommand output ("Context cleared...") and does not leak pending clear state into the next turn when turn_complete is omitted', async () => {
    const driver = makeFakeDriver({ clientId: 'me', manualPrompt: true });
    const added: HistoryItemWithoutId[] = [];
    const addItem = vi.fn((item: HistoryItemWithoutId) => {
      added.push(item);
      return added.length;
    });
    const handleSlashCommand = vi.fn().mockResolvedValue({ type: 'handled' });
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <DaemonStreamContext.Provider value={driver}>
        {children}
      </DaemonStreamContext.Provider>
    );
    const { result } = renderHook(
      () =>
        (
          useDaemonStreamAdapter as (
            ...args: unknown[]
          ) => ReturnType<typeof useDaemonStreamAdapter>
        )(
          {} as never,
          [],
          addItem,
          {} as never,
          true,
          {} as never,
          vi.fn(),
          handleSlashCommand,
        ),
      { wrapper },
    );

    let clearPromise!: Promise<void>;
    act(() => {
      clearPromise = result.current.submitQuery('/clear');
    });
    await waitFor(() => expect(driver.stats().prompts).toHaveLength(1));

    // Daemon streams actual clearCommand output without a separate turn_complete SSE frame (0.17.x).
    act(() => {
      driver.push(
        su(
          {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'Context cleared. Previous messages are no longer in context.',
            },
          },
          'me',
        ),
      );
    });

    await act(async () => {
      driver.finishPrompt({ stopReason: 'end_turn' });
      await clearPromise;
    });

    expect(result.current.pendingHistoryItems).toEqual([]);
    expect(added).toEqual([]);

    // Next user turn must NOT have its response chunks suppressed.
    let nextTurn!: Promise<void>;
    act(() => {
      nextTurn = result.current.submitQuery('hello after clear');
    });
    await waitFor(() => expect(driver.stats().prompts).toHaveLength(2));

    act(() => {
      driver.push(
        su(
          {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Real assistant reply' },
          },
          'me',
        ),
      );
      driver.push({ type: 'turn_complete', data: { stopReason: 'end_turn' } });
    });

    await act(async () => {
      driver.finishPrompt({ stopReason: 'end_turn' });
      await nextTurn;
    });

    expect(added).toContainEqual({
      type: 'gemini',
      text: 'Real assistant reply',
    });
  });

  it('preserves in-flight turn state and pending text across a transient SSE EOF without terminal session event (#508)', async () => {
    const driver = makeFakeDriver({ clientId: 'me' });
    const added: HistoryItemWithoutId[] = [];
    const addItem = vi.fn((item: HistoryItemWithoutId) => {
      added.push(item);
      return added.length;
    });
    const { result } = renderHook(() => useDaemonStream(driver, addItem));
    await waitFor(() => expect(driver.stats().eventsCalls).toBe(1));

    act(() => {
      driver.push(
        su(
          {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Part 1 ' },
          },
          'phone',
        ),
      );
      // Simulate transient SSE EOF without session_closed / session_died.
      driver.end();
    });

    await waitFor(() =>
      expect(result.current.pendingHistoryItems).toEqual([
        { type: 'gemini', text: 'Part 1 ' },
      ]),
    );
    // Streaming state must remain Responding and partial text must not be prematurely committed.
    expect(result.current.streamingState).toBe(StreamingState.Responding);
    expect(added).toEqual([]);
  });

  it('does not finalize an active remote turn when submitQuery rejects with a 409 session-busy error (#508)', async () => {
    const driver = makeFakeDriver({ clientId: 'me', manualPrompt: true });
    const added: HistoryItemWithoutId[] = [];
    const addItem = vi.fn((item: HistoryItemWithoutId) => {
      added.push(item);
      return added.length;
    });
    const { result } = renderHook(() => useDaemonStream(driver, addItem));
    await waitFor(() => expect(driver.stats().eventsCalls).toBe(1));

    // Remote client starts a turn.
    act(() => {
      driver.push(
        su(
          {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Remote streaming...' },
          },
          'phone',
        ),
      );
    });
    await waitFor(() =>
      expect(result.current.streamingState).toBe(StreamingState.Responding),
    );

    let sent!: Promise<void>;
    act(() => {
      sent = result.current.submitQuery('concurrent prompt');
    });

    await act(async () => {
      driver.failPrompt(
        Object.assign(new Error('Session is busy (409)'), {
          status: 409,
          code: 'session_busy',
        }),
      );
      await expect(sent).rejects.toThrow('Session is busy (409)');
    });

    // Remote turn must stay Responding and keep its partial text in pendingHistoryItems.
    expect(result.current.streamingState).toBe(StreamingState.Responding);
    expect(result.current.pendingHistoryItems).toEqual([
      { type: 'gemini', text: 'Remote streaming...' },
    ]);
    expect(added).toEqual([{ type: 'user', text: 'concurrent prompt' }]);
  });

  it('useDaemonStreamAdapter enqueues slash command submit_prompt into midTurnRestoreRef when stream becomes busy while slash command resolves (#508)', async () => {
    const driver = makeFakeDriver({ clientId: 'me', manualPrompt: true });
    let resolveSlash!: (val: {
      type: 'submit_prompt';
      content: string;
    }) => void;
    const handleSlashCommand = vi.fn(
      () =>
        new Promise<{ type: 'submit_prompt'; content: string }>((resolve) => {
          resolveSlash = resolve;
        }),
    );
    const midTurnRestore = vi.fn();
    const midTurnRestoreRef = { current: midTurnRestore };

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <DaemonStreamContext.Provider value={driver}>
        {children}
      </DaemonStreamContext.Provider>
    );
    const { result } = renderHook(
      () =>
        (
          useDaemonStreamAdapter as (
            ...args: unknown[]
          ) => ReturnType<typeof useDaemonStreamAdapter>
        )(
          {} as never,
          [],
          vi.fn(),
          {} as never,
          true,
          {} as never,
          vi.fn(),
          handleSlashCommand,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          midTurnRestoreRef,
        ),
      { wrapper },
    );

    let slashSubmit!: Promise<void>;
    act(() => {
      slashSubmit = result.current.submitQuery('/commit');
    });

    // While /commit is resolving, a remote turn starts streaming.
    act(() => {
      driver.push(
        su(
          {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Remote turn active' },
          },
          'phone',
        ),
      );
    });
    await waitFor(() =>
      expect(result.current.streamingState).toBe(StreamingState.Responding),
    );

    await act(async () => {
      resolveSlash({ type: 'submit_prompt', content: 'expanded slash prompt' });
      await slashSubmit;
    });

    expect(midTurnRestore).toHaveBeenCalledWith([
      expect.objectContaining({
        text: 'expanded slash prompt',
        deferUntilIdle: false,
      }),
    ]);
    expect(driver.stats().prompts).toEqual([]);
  });

  it('synchronizes daemon subagent tasks and live _meta.parentToolCallId frames into BackgroundTaskRegistry', async () => {
    const registry = new BackgroundTaskRegistry();
    const fakeConfig = {
      getBackgroundTaskRegistry: () => registry,
    };
    const cancelTask = vi.fn().mockResolvedValue({ cancelled: true });
    const messageSubagentSession = vi.fn().mockResolvedValue({});
    let agentsPayload: {
      tasks: Array<{
        kind: 'agent';
        id: string;
        description: string;
        subagentType: string;
        status: 'running' | 'completed';
        startTime: number;
        isBackgrounded: boolean;
        toolUseId: string;
        stats: { totalTokens: number; toolUses: number; durationMs: number };
        recentActivities: Array<{
          name: string;
          description: string;
          at: number;
        }>;
      }>;
    } = {
      tasks: [
        {
          kind: 'agent',
          id: 'agent-1',
          description: 'Explore auth module',
          subagentType: 'explore',
          status: 'running',
          startTime: 1000,
          isBackgrounded: false,
          toolUseId: 'call-agent-1',
          stats: { totalTokens: 450, toolUses: 1, durationMs: 1200 },
          recentActivities: [
            { name: 'Read', description: 'src/auth.ts', at: 1100 },
          ],
        },
      ],
    };
    const baseDriver = makeFakeDriver({ clientId: 'tui-client-1' });
    const driver: DaemonSessionDriver = {
      ...baseDriver,
      session: { sessionId: 'sess-1' },
      client: { messageSubagentSession },
      agents: vi.fn(async () => agentsPayload),
      cancelTask,
    };
    const addItem = vi.fn(() => 0);

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <DaemonStreamContext.Provider value={driver}>
        {children}
      </DaemonStreamContext.Provider>
    );

    renderHook(
      () =>
        (
          useDaemonStreamAdapter as (
            ...args: unknown[]
          ) => ReturnType<typeof useDaemonStreamAdapter>
        )(
          {} as never,
          [],
          addItem,
          fakeConfig as never,
          true,
          {} as never,
          vi.fn(),
        ),
      { wrapper },
    );

    await waitFor(() => {
      const entry = registry.get('agent-1');
      expect(entry).toBeDefined();
      expect(entry?.subagentType).toBe('explore');
      expect(entry?.description).toBe('Explore auth module');
      expect(entry?.toolUseId).toBe('call-agent-1');
    });

    // Stream live child thought, tool_call, and speech chunks tagged with _meta.parentToolCallId
    act(() => {
      baseDriver.push(
        su({
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'Checking token validation' },
          _meta: { parentToolCallId: 'call-agent-1' },
        }),
      );
      baseDriver.push(
        su({
          sessionUpdate: 'tool_call',
          toolCallId: 'child-tc-1',
          title: 'Grep',
          rawInput: { pattern: 'verifyToken' },
          _meta: { parentToolCallId: 'call-agent-1', toolName: 'Grep' },
        }),
      );
      baseDriver.push(
        su({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Found verifyToken in auth.ts' },
          _meta: { parentToolCallId: 'call-agent-1' },
        }),
      );
    });

    await waitFor(() => {
      const entry = registry.get('agent-1');
      expect(entry?.latestThought).toBe('Checking token validation');
      expect(entry?.liveText).toBe('Found verifyToken in auth.ts');
      expect(entry?.activityPhase).toBe('responding');
      expect(entry?.recentActivities?.at(-1)).toMatchObject({
        name: 'Grep',
        description: 'verifyToken',
      });
    });

    // Sending a message to the running subagent forwards to daemon client
    act(() => {
      registry.queueMessage('agent-1', 'Check refresh tokens too');
    });
    await waitFor(() => {
      expect(messageSubagentSession).toHaveBeenCalledWith(
        'sess-1',
        'agent-1',
        'Check refresh tokens too',
      );
    });

    // Cancelling the subagent in local registry forwards to driver.cancelTask
    act(() => {
      registry.cancel('agent-1');
    });
    await waitFor(() => {
      expect(cancelTask).toHaveBeenCalledWith('agent-1', 'agent');
    });

    // Subsequent task_changed event reconciles completed state
    agentsPayload = {
      tasks: [
        {
          ...agentsPayload.tasks[0]!,
          status: 'completed' as const,
        },
      ],
    };
    act(() => {
      baseDriver.push({ type: 'task_changed', data: {} });
    });
    await waitFor(() => {
      expect(registry.get('agent-1')?.status).toBe('completed');
    });
  });

  it('updates uiTelemetryService, retries last prompt, forwards approval mode changes, and drains mid-turn steering messages (#526)', async () => {
    const baseDriver = makeFakeDriver({ clientId: 'me', manualPrompt: true });
    const setApprovalMode = vi.fn().mockResolvedValue({});
    const enqueueMidTurnMessage = vi
      .fn()
      .mockResolvedValueOnce({ accepted: true })
      .mockResolvedValueOnce({ accepted: false });
    const sendMidTurnMessagesNow = vi.fn().mockResolvedValue({ nudged: true });
    const driver: DaemonSessionDriver = {
      ...baseDriver,
      setApprovalMode,
      enqueueMidTurnMessage,
      sendMidTurnMessagesNow,
    };

    const queuedMidTurn = ['steer 1', 'steer 2'];
    const midTurnDrain = vi.fn(() =>
      queuedMidTurn.splice(0, queuedMidTurn.length),
    );
    const midTurnDrainRef = { current: midTurnDrain };
    const midTurnRestore = vi.fn();
    const midTurnRestoreRef = { current: midTurnRestore };

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <DaemonStreamContext.Provider value={driver}>
        {children}
      </DaemonStreamContext.Provider>
    );

    const { result } = renderHook(
      () =>
        (
          useDaemonStreamAdapter as (
            ...args: unknown[]
          ) => ReturnType<typeof useDaemonStreamAdapter>
        )(
          {} as never,
          [],
          vi.fn(),
          {} as never,
          true,
          {} as never,
          vi.fn(),
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          midTurnDrainRef,
          undefined,
          undefined,
          undefined,
          midTurnRestoreRef,
        ),
      { wrapper },
    );

    // 1. Start a turn; midTurnDrainRef should be drained and forwarded to enqueueMidTurnMessage
    let p1!: Promise<void>;
    act(() => {
      p1 = result.current.submitQuery('initial prompt');
    });
    await waitFor(() => {
      expect(enqueueMidTurnMessage).toHaveBeenCalledTimes(2);
    });
    expect(enqueueMidTurnMessage).toHaveBeenNthCalledWith(1, 'steer 1');
    expect(enqueueMidTurnMessage).toHaveBeenNthCalledWith(2, 'steer 2');
    expect(sendMidTurnMessagesNow).toHaveBeenCalledTimes(1);
    expect(midTurnRestore).toHaveBeenCalledWith(['steer 2']);

    // 2. Stream usage chunk and verify uiTelemetryService.getLastPromptTokenCount() updates
    act(() => {
      baseDriver.push(
        su({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: {
            usage: {
              inputTokens: 31_415,
              outputTokens: 271,
              totalTokens: 31_686,
            },
            durationMs: 1200,
          },
        }),
      );
    });
    await waitFor(() => {
      expect(uiTelemetryService.getLastPromptTokenCount()).toBe(31_415);
    });

    await act(async () => {
      baseDriver.finishPrompt({ stopReason: 'end_turn' });
      await p1;
    });
    expect(result.current.streamingState).toBe(StreamingState.Idle);

    // 3. retryLastPrompt re-submits 'initial prompt' when Idle
    let pRetry!: Promise<void>;
    act(() => {
      pRetry = result.current.retryLastPrompt();
    });
    await waitFor(() => {
      expect(baseDriver.stats().prompts).toHaveLength(2);
    });
    expect(baseDriver.stats().prompts[1]).toEqual({
      prompt: [{ type: 'text', text: 'initial prompt' }],
    });
    await act(async () => {
      baseDriver.finishPrompt({ stopReason: 'end_turn' });
      await pRetry;
    });

    // 4. handleApprovalModeChange forwards to driver.setApprovalMode
    await act(async () => {
      await result.current.handleApprovalModeChange('yolo' as never);
    });
    expect(setApprovalMode).toHaveBeenCalledWith('yolo');
  });

  it('supports shell mode execution, /continue, multimodal image blocks, and shell/monitor task sync (#528)', async () => {
    const baseDriver = makeFakeDriver({ clientId: 'me', manualPrompt: true });
    const shellCommand = vi.fn().mockResolvedValue({
      exitCode: 0,
      output: 'hello from daemon shell\n',
      aborted: false,
    });
    const continueSession = vi.fn().mockResolvedValue({ status: 'continued' });
    const btw = vi.fn().mockResolvedValue({ answer: 'side answer' });
    const cancelTask = vi.fn().mockResolvedValue({ cancelled: true });
    const tasks = vi.fn().mockResolvedValue({
      tasks: [
        {
          kind: 'shell' as const,
          id: 'sh-1',
          description: 'npm run dev',
          command: 'npm run dev',
          cwd: '/repo',
          pid: 4242,
          status: 'running' as const,
          startTime: 1000,
          outputFile: '/tmp/sh-1.output',
        },
        {
          kind: 'monitor' as const,
          id: 'mon-1',
          description: 'Watch logs',
          command: 'tail -f app.log',
          pid: 4343,
          status: 'running' as const,
          startTime: 1100,
          eventCount: 3,
          lastEventTime: 1200,
          droppedLines: 0,
        },
      ],
    });
    const driver: DaemonSessionDriver = {
      ...baseDriver,
      shellCommand,
      continueSession,
      btw,
      tasks,
      cancelTask,
    };

    const agentRegistry = new BackgroundTaskRegistry();
    const shellEntries = new Map<string, Record<string, unknown>>();
    const monitorEntries = new Map<string, Record<string, unknown>>();
    const mockConfig = {
      getBackgroundTaskRegistry: () => agentRegistry,
      getBackgroundShellRegistry: () => ({
        get: (id: string) => shellEntries.get(id),
        getAll: () => [...shellEntries.values()],
        register: (reg: Record<string, unknown>) => {
          shellEntries.set(String(reg['shellId']), reg);
          return reg;
        },
        complete: vi.fn(),
        fail: vi.fn(),
        cancel: vi.fn(),
      }),
      getMonitorRegistry: () => ({
        get: (id: string) => monitorEntries.get(id),
        getAll: () => [...monitorEntries.values()],
        register: (reg: Record<string, unknown>) => {
          monitorEntries.set(String(reg['monitorId']), reg);
          return reg;
        },
        complete: vi.fn(),
        fail: vi.fn(),
        cancel: vi.fn(),
      }),
    };

    const added: HistoryItemWithoutId[] = [];
    const addItem: AddHistoryItem = (item) => {
      added.push(item);
      return added.length;
    };
    const handleSlashCommand = vi.fn().mockResolvedValue({ type: 'handled' });

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <DaemonStreamContext.Provider value={driver}>
        {children}
      </DaemonStreamContext.Provider>
    );

    const { result } = renderHook(
      () =>
        (
          useDaemonStreamAdapter as (
            ...args: unknown[]
          ) => ReturnType<typeof useDaemonStreamAdapter>
        )(
          {} as never,
          [],
          addItem,
          mockConfig as never,
          true,
          {} as never,
          vi.fn(),
          handleSlashCommand,
        ),
      { wrapper },
    );

    // 1. Background shell and monitor tasks are synced into local registries
    await waitFor(() => {
      expect(shellEntries.has('sh-1')).toBe(true);
      expect(monitorEntries.has('mon-1')).toBe(true);
    });

    // 2. Shell mode execution via metadata.shellMode calls driver.shellCommand
    await act(async () => {
      await result.current.submitQuery('echo hi', undefined, undefined, {
        shellMode: true,
      });
    });
    expect(shellCommand).toHaveBeenCalledWith('echo hi');
    expect(added).toContainEqual({ type: 'user_shell', text: 'echo hi' });

    // 3. /continue invokes driver.continueSession()
    await act(async () => {
      await result.current.submitQuery('/continue');
    });
    expect(continueSession).toHaveBeenCalledTimes(1);

    // 4. Multimodal PartListUnion with inlineData image sends text + image blocks
    let pMulti!: Promise<void>;
    act(() => {
      pMulti = result.current.submitQuery([
        { text: 'describe this image' },
        {
          inlineData: {
            data: 'aGVsbG8=',
            mimeType: 'image/png',
          },
        },
      ]);
    });
    await waitFor(() => {
      expect(baseDriver.stats().prompts).toHaveLength(1);
    });
    expect(baseDriver.stats().prompts[0]).toEqual({
      prompt: [
        { type: 'text', text: 'describe this image' },
        { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
      ],
    });

    // 5. While Responding, /btw is allowed through when driver.btw is available
    await act(async () => {
      await result.current.submitQuery('/btw quick question');
    });
    expect(handleSlashCommand).toHaveBeenCalledWith(
      '/btw quick question',
      undefined,
      undefined,
      undefined,
      undefined,
    );

    await act(async () => {
      baseDriver.finishPrompt({ stopReason: 'end_turn' });
      await pMulti;
    });
  });

  it('runShellCommand does not duplicate shell output when SSE user_shell_result arrives before shellCommand resolves', async () => {
    const baseDriver = makeFakeDriver({ clientId: 'me' });
    const shellCommand = vi.fn().mockImplementation(async (cmd: string) => {
      baseDriver.push({
        type: 'user_shell_command',
        data: { command: cmd },
        originatorClientId: 'me',
      });
      baseDriver.push(
        su(
          {
            sessionUpdate: 'shell_output',
            output: 'hello from sse\n',
          },
          'me',
        ),
      );
      baseDriver.push({
        type: 'user_shell_result',
        data: { exitCode: 0, aborted: false },
        originatorClientId: 'me',
      });
      await new Promise((r) => setTimeout(r, 10));
      return { exitCode: 0, output: 'hello from sse\n', aborted: false };
    });
    const driver = Object.assign(baseDriver, { shellCommand });
    const added: HistoryItemWithoutId[] = [];
    const addItem: AddHistoryItem = (item) => {
      added.push(item);
      return added.length;
    };
    const { result } = renderHook(() => useDaemonStream(driver, addItem));
    await waitFor(() => expect(result.current.initError).toBeNull());

    await act(async () => {
      await result.current.runShellCommand?.('echo hello');
    });

    const toolGroupItems = added.filter((item) => item.type === 'tool_group');
    expect(toolGroupItems).toHaveLength(1);
  });

  it('permission_request without toolCallId synthesizes a fallback toolCallId and respondToPermission clears stale gates when daemon returns false', async () => {
    const baseDriver = makeFakeDriver({ clientId: 'me' });
    const respondToSessionPermission = vi.fn().mockResolvedValue(false);
    const driver = Object.assign(baseDriver, { respondToSessionPermission });
    const added: HistoryItemWithoutId[] = [];
    const addItem: AddHistoryItem = (item) => {
      added.push(item);
      return added.length;
    };
    const { result } = renderHook(() => useDaemonStream(driver, addItem));
    await waitFor(() => expect(result.current.initError).toBeNull());

    act(() => {
      baseDriver.push({
        type: 'permission_request',
        data: {
          requestId: 'req-no-tcid',
          toolCall: { title: 'Edit file' },
          options: [
            { optionId: 'allow_once', kind: 'allow_once', name: 'Yes' },
          ],
        },
      });
    });

    await waitFor(() => {
      expect(result.current.streamingState).toBe(
        StreamingState.WaitingForConfirmation,
      );
    });
    expect(result.current.activePermission?.toolCallId).toBe('req-no-tcid');
    const toolGroup = result.current.pendingHistoryItems.find(
      (i) => i.type === 'tool_group',
    );
    expect(toolGroup).toBeDefined();

    await act(async () => {
      await result.current.respondToPermission('allow_once');
    });
    expect(result.current.activePermission).toBeUndefined();
    expect(result.current.streamingState).toBe(StreamingState.Responding);
  });

  it('seeds daemonReasoningEffort from driver.state.configOptions, surfaces daemonFollowupSuggestion, and routes interactive commands (/skills, /extensions, /diff, /doctor, /docs, /update, /insight, /init) locally', async () => {
    const baseDriver = makeFakeDriver({
      clientId: 'me',
      state: {
        configOptions: [{ id: 'reasoning_effort', currentValue: 'max' }],
      },
    });
    const added: HistoryItemWithoutId[] = [];
    const addItem: AddHistoryItem = (item) => {
      added.push(item);
      return added.length;
    };
    const handleSlashCommand = vi.fn().mockResolvedValue({ type: 'handled' });
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <DaemonStreamContext.Provider value={baseDriver}>
        {children}
      </DaemonStreamContext.Provider>
    );

    const { result } = renderHook(
      () =>
        (
          useDaemonStreamAdapter as (
            ...args: unknown[]
          ) => ReturnType<typeof useDaemonStreamAdapter>
        )(
          {} as never,
          [],
          addItem,
          {} as never,
          true,
          {} as never,
          vi.fn(),
          handleSlashCommand,
        ),
      { wrapper },
    );

    expect(result.current.daemonReasoningEffort).toBe('max');

    act(() => {
      baseDriver.push({
        type: 'followup_suggestion',
        data: { sessionId: 's1', suggestion: 'Check git diff' },
      });
    });

    await waitFor(() => {
      expect(result.current.daemonFollowupSuggestion).toBe('Check git diff');
    });

    for (const cmd of [
      '/skills',
      '/extensions',
      '/diff',
      '/doctor',
      '/docs',
      '/update',
      '/insight',
      '/init',
      '/continue sess-2',
    ]) {
      await act(async () => {
        await result.current.submitQuery(cmd);
      });
      expect(handleSlashCommand).toHaveBeenCalledWith(
        cmd,
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }
    expect(baseDriver.stats().prompts).toHaveLength(0);
  });

  it('resets projection state when swapping to a new driver without a replaySnapshot', async () => {
    const firstDriver = makeFakeDriver({
      clientId: 'client-1',
      lastEventId: 10,
      state: {
        models: { currentModelId: 'old-model' },
        modes: { currentModeId: 'yolo' },
        configOptions: [{ id: 'reasoning_effort', currentValue: 'high' }],
      },
    });
    const added: HistoryItemWithoutId[] = [];
    const addItem: AddHistoryItem = (item) => {
      added.push(item);
      return added.length;
    };

    const { result, rerender } = renderHook(
      ({ drv }) => useDaemonStream(drv, addItem),
      { initialProps: { drv: firstDriver as DaemonSessionDriver } },
    );
    await waitFor(() => expect(result.current.initError).toBeNull());

    act(() => {
      firstDriver.push(
        su({
          sessionUpdate: 'session_info_update',
          title: 'Old Session Title',
        }),
      );
      firstDriver.push({
        type: 'followup_suggestion',
        data: { sessionId: 's-old', suggestion: 'Old suggestion' },
      });
      firstDriver.push({
        type: 'permission_request',
        data: {
          requestId: 'req-stale',
          toolCall: { toolCallId: 'tc-stale', title: 'Write file' },
          options: [
            { optionId: 'allow_once', kind: 'allow_once', name: 'Yes' },
          ],
        },
      });
    });

    await waitFor(() => {
      expect(result.current.daemonModelId).toBe('old-model');
      expect(result.current.daemonApprovalMode).toBe('yolo');
      expect(result.current.daemonReasoningEffort).toBe('high');
      expect(result.current.daemonSessionTitle).toBe('Old Session Title');
      expect(result.current.daemonFollowupSuggestion).toBe('Old suggestion');
      expect(result.current.activePermission?.requestId).toBe('req-stale');
    });

    const nextDriverBase = makeFakeDriver({
      clientId: 'client-2',
      lastEventId: 42,
      state: {
        models: { currentModelId: 'new-model' },
        modes: { currentModeId: 'plan' },
        configOptions: [{ id: 'reasoning_effort', currentValue: 'low' }],
      },
    });
    const nextDriver: DaemonSessionDriver = Object.assign(nextDriverBase, {
      consumeReplaySnapshot: () => undefined,
    });
    expect(nextDriver.consumeReplaySnapshot?.()).toBeUndefined();
    expect(nextDriver.replaySnapshot).toBeUndefined();

    rerender({ drv: nextDriver });

    await waitFor(() => {
      expect(result.current.daemonModelId).toBe('new-model');
      expect(result.current.daemonApprovalMode).toBe('plan');
      expect(result.current.daemonReasoningEffort).toBe('low');
      expect(result.current.daemonSessionTitle).toBeUndefined();
      expect(result.current.daemonFollowupSuggestion).toBeUndefined();
      expect(result.current.activePermission).toBeUndefined();
      expect(result.current.streamingState).toBe(StreamingState.Idle);
    });
  });

  it('updates driver.state.models and configOptions when config_option_update arrives over SSE', async () => {
    const driver = makeFakeDriver({
      clientId: 'me',
      state: {
        models: {
          currentModelId: 'qwen4-35b-a3b(openai)',
          availableModels: [
            {
              modelId: 'qwen4-35b-a3b(openai)',
              name: 'Qwen4 35B',
              _meta: { contextLimit: 360448 },
            },
          ],
        },
      },
    });
    const added: HistoryItemWithoutId[] = [];
    const addItem: AddHistoryItem = (item) => {
      added.push(item);
      return added.length;
    };
    const { result } = renderHook(() => useDaemonStream(driver, addItem));
    await waitFor(() => expect(result.current.initError).toBeNull());

    act(() => {
      driver.push(
        su({
          sessionUpdate: 'config_option_update',
          configOptions: [
            {
              id: 'model',
              category: 'model',
              currentValue: 'qwen4-35b-a3b(openai)',
              options: [
                { value: 'qwen4-35b-a3b(openai)', name: 'Qwen4 35B' },
                {
                  value: 'nemo-chonk-nano-95b(openai)',
                  name: 'Nemo Chonk Nano 95B',
                },
              ],
            },
          ],
          _meta: {
            'qwen.models': {
              currentModelId: 'qwen4-35b-a3b(openai)',
              availableModels: [
                {
                  modelId: 'qwen4-35b-a3b(openai)',
                  name: 'Qwen4 35B',
                  _meta: { contextLimit: 360448 },
                },
                {
                  modelId: 'nemo-chonk-nano-95b(openai)',
                  name: 'Nemo Chonk Nano 95B',
                  _meta: { contextLimit: 1048576 },
                },
              ],
            },
          },
        }),
      );
    });

    await waitFor(() => {
      const models = driver.state?.models as
        | {
            availableModels?: Array<{
              modelId: string;
              _meta?: { contextLimit?: number };
            }>;
          }
        | undefined;
      expect(models?.availableModels?.map((m) => m.modelId)).toEqual([
        'qwen4-35b-a3b(openai)',
        'nemo-chonk-nano-95b(openai)',
      ]);
      expect(models?.availableModels?.[1]?._meta?.contextLimit).toBe(1048576);
      expect(driver.state?.configOptions).toHaveLength(1);
    });
  });

  it('self-heals stale Responding state and breaks the drain loop when enqueueMidTurnMessage returns session_idle (#340)', async () => {
    const baseDriver = makeFakeDriver({ clientId: 'me', manualPrompt: true });
    const enqueueMidTurnMessage = vi
      .fn()
      .mockResolvedValue({ accepted: false, reason: 'session_idle' });
    const sendMidTurnMessagesNow = vi.fn().mockResolvedValue({ nudged: false });
    const driver: DaemonSessionDriver = {
      ...baseDriver,
      enqueueMidTurnMessage,
      sendMidTurnMessagesNow,
    };

    const queue: Array<{
      key: string;
      text: string;
      deferUntilIdle: boolean;
    }> = [{ key: 'q-1', text: 'queued after cron', deferUntilIdle: false }];
    const midTurnDrain = vi.fn((includeDeferred = false) => {
      const drained = queue.filter((m) => includeDeferred || !m.deferUntilIdle);
      const keep = queue.filter((m) => !(includeDeferred || !m.deferUntilIdle));
      queue.splice(0, queue.length, ...keep);
      return drained;
    });
    const midTurnRestore = vi.fn((restored: typeof queue) => {
      queue.unshift(...restored);
    });
    const added: HistoryItemWithoutId[] = [];
    const addItem: AddHistoryItem = (item) => {
      added.push(item);
      return added.length;
    };

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <DaemonStreamContext.Provider value={driver}>
        {children}
      </DaemonStreamContext.Provider>
    );

    const { result, rerender } = renderHook(
      () =>
        (
          useDaemonStreamAdapter as (
            ...args: unknown[]
          ) => ReturnType<typeof useDaemonStreamAdapter>
        )(
          {} as never,
          [],
          addItem,
          {} as never,
          true,
          {} as never,
          vi.fn(),
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          { current: midTurnDrain },
          undefined,
          undefined,
          undefined,
          { current: midTurnRestore },
        ),
      { wrapper },
    );

    // Simulate a cron/remote turn leaving the TUI stuck in Responding without turn_complete.
    act(() => {
      baseDriver.push(
        su({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'cron reply' },
        }),
      );
    });

    await waitFor(() => {
      expect(enqueueMidTurnMessage).toHaveBeenCalledTimes(1);
      expect(result.current.streamingState).toBe(StreamingState.Idle);
    });

    // Trigger additional re-renders; no further mid-turn drains occur.
    rerender();
    rerender();
    expect(enqueueMidTurnMessage).toHaveBeenCalledTimes(1);
    expect(sendMidTurnMessagesNow).not.toHaveBeenCalled();
    expect(midTurnRestore).toHaveBeenCalledTimes(1);
    expect(queue).toEqual([
      { key: 'q-1', text: 'queued after cron', deferUntilIdle: false },
    ]);
    expect(added).toContainEqual({ type: 'gemini', text: 'cron reply' });
  });

  it('defers rejected mid-turn messages until Idle instead of hot-looping re-drains (#340)', async () => {
    const baseDriver = makeFakeDriver({ clientId: 'me', manualPrompt: true });
    const enqueueMidTurnMessage = vi
      .fn()
      .mockResolvedValue({ accepted: false, reason: 'queue_full' });
    const driver: DaemonSessionDriver = {
      ...baseDriver,
      enqueueMidTurnMessage,
    };

    const queue: Array<{
      key: string;
      text: string;
      deferUntilIdle: boolean;
    }> = [{ key: 'q-2', text: 'follow up', deferUntilIdle: false }];
    const midTurnDrain = vi.fn((includeDeferred = false) => {
      const drained = queue.filter((m) => includeDeferred || !m.deferUntilIdle);
      const keep = queue.filter((m) => !(includeDeferred || !m.deferUntilIdle));
      queue.splice(0, queue.length, ...keep);
      return drained;
    });
    const midTurnRestore = vi.fn((restored: typeof queue) => {
      queue.unshift(...restored);
    });

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <DaemonStreamContext.Provider value={driver}>
        {children}
      </DaemonStreamContext.Provider>
    );

    const { result, rerender } = renderHook(
      () =>
        (
          useDaemonStreamAdapter as (
            ...args: unknown[]
          ) => ReturnType<typeof useDaemonStreamAdapter>
        )(
          {} as never,
          [],
          vi.fn(),
          {} as never,
          true,
          {} as never,
          vi.fn(),
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          { current: midTurnDrain },
          undefined,
          undefined,
          undefined,
          { current: midTurnRestore },
        ),
      { wrapper },
    );

    let p1!: Promise<void>;
    act(() => {
      p1 = result.current.submitQuery('active turn');
    });

    await waitFor(() => {
      expect(midTurnRestore).toHaveBeenCalledTimes(1);
    });
    expect(result.current.streamingState).toBe(StreamingState.Responding);
    expect(queue).toEqual([
      { key: 'q-2', text: 'follow up', deferUntilIdle: true },
    ]);

    // Subsequent re-renders while Responding must NOT re-drain or loop.
    rerender();
    rerender();
    rerender();
    expect(enqueueMidTurnMessage).toHaveBeenCalledTimes(1);
    expect(midTurnRestore).toHaveBeenCalledTimes(1);

    await act(async () => {
      baseDriver.finishPrompt({ stopReason: 'end_turn' });
      await p1;
    });
  });
});
