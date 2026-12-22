/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as v8 from 'node:v8';
import { runInNewContext } from 'node:vm';
import { ClientSideConnection, RequestError } from '@agentclientprotocol/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AcpSessionBridge } from '../bridgeTypes.js';
import type { AcpChannel } from './channel.js';
import {
  _channelUnavailableWaiterCountForTest,
  raceChannelUnavailable,
} from './channel-transport.js';
import {
  collectedAfterGc,
  makeBridge,
  makeChannel,
  nativeRaceRetainsValues,
  WS_A,
} from '../internal/testUtils.js';
import { _sessionEntryForTest } from '../session/session-control-plane.js';
import { SessionAttachmentStore } from '../session/sessionAttachments.js';
import {
  BridgeChannelClosedError,
  BridgeTimeoutError,
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '../status.js';
import { WorkspaceDrainingError } from '../bridgeErrors.js';

// Runs a few operations in a frame of its own, so nothing but the returned
// WeakRef points at the first result once it returns. The first operation is
// the one that builds the channel's memoised signal.
async function finishOperations(channel: AcpChannel): Promise<WeakRef<object>> {
  let first: WeakRef<object> | undefined;
  for (let call = 0; call < 3; call++) {
    const result = { call };
    expect(
      await raceChannelUnavailable(
        channel,
        Promise.resolve(result),
        'during test',
      ),
    ).toBe(result);
    first ??= new WeakRef(result);
  }
  return first!;
}

describe('channel transport', () => {
  it('races every operation against a single reaction on channel.exited', async () => {
    const handle = makeChannel();
    const exited: AcpChannel['exited'] = new Promise(() => {});
    const then = exited.then.bind(exited);
    let reactions = 0;
    exited.then = ((...args: Parameters<typeof then>) => {
      reactions += 1;
      return then(...args);
    }) as typeof exited.then;
    const channel: AcpChannel = { ...handle.channel, exited };
    try {
      for (const value of [1, 2, 3]) {
        await expect(
          raceChannelUnavailable(
            channel,
            Promise.resolve(value),
            'during test',
          ),
        ).resolves.toBe(value);
      }
      expect(reactions).toBe(1);
    } finally {
      await handle.channel.kill();
    }
  });

  it('leaves each settled operation collectable while the channel stays open', async ({
    skip,
  }) => {
    skip(
      !(await nativeRaceRetainsValues()),
      'native Promise.race does not retain finished values on this runtime',
    );
    const handle = makeChannel();
    try {
      const finished = await finishOperations(handle.channel);
      expect(await collectedAfterGc(finished)).toBe(true);
    } finally {
      await handle.channel.kill();
    }
  });

  it('labels each closed-channel rejection with its own operation', async () => {
    const handle = makeChannel();
    handle.crash();
    const pending = () => new Promise<never>(() => {});
    try {
      const load = raceChannelUnavailable(
        handle.channel,
        pending(),
        'during session/load',
      );
      const cleanup = raceChannelUnavailable(
        handle.channel,
        pending(),
        'during branchSession cleanup',
      );
      await expect(load).rejects.toBeInstanceOf(BridgeChannelClosedError);
      await expect(load).rejects.toMatchObject({
        context: 'during session/load',
      });
      await expect(cleanup).rejects.toMatchObject({
        context: 'during branchSession cleanup',
      });
    } finally {
      await handle.channel.kill();
    }
  });

  it('forces a hanging teardown at the configured deadline and retries it on the next shutdown', async () => {
    vi.useFakeTimers();
    const handle = makeChannel();
    const cleanup = handle.channel.kill;
    let release!: () => void;
    const killing = new Promise<void>((resolve) => {
      release = resolve;
    });
    const kill = vi.fn(() => killing);
    const killSync = vi.fn();
    handle.channel = { ...handle.channel, kill, killSync };
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      initializeTimeoutMs: 40,
    });

    try {
      const { sessionId } = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
      });
      const shutdown = bridge.shutdown();
      const result = shutdown.catch((error: unknown) => error);
      expect(kill).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(39);
      expect(killSync).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);

      const error = await result;
      expect(error).toBeInstanceOf(BridgeTimeoutError);
      expect(error).toMatchObject({
        label: 'bridge shutdown teardown',
        timeoutMs: 40,
      });
      expect(killSync).toHaveBeenCalledOnce();
      // A channel-only failure is not cached: the next shutdown retries the
      // teardown, and callers joining it share that attempt.
      const retry = bridge.shutdown();
      expect(retry).not.toBe(shutdown);
      expect(bridge.shutdown()).toBe(retry);
      expect(kill).toHaveBeenCalledTimes(2);
      const settled = vi.fn();
      void retry.then(settled, settled);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).not.toHaveBeenCalled();
      release();
      await expect(retry).resolves.toBeUndefined();
      await expect(bridge.closeSession(sessionId)).rejects.toBeInstanceOf(
        WorkspaceDrainingError,
      );
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      release();
      await cleanup();
      vi.useRealTimers();
    }
  });

  it.each(['reject', 'throw'])(
    'preserves both failures across a shutdown retry (%s)',
    async (failureMode) => {
      const handle = makeChannel();
      const cleanup = handle.channel.kill;
      const firstKillFailure = new Error('graceful teardown failed');
      const firstForceFailure = new Error('forced teardown failed');
      const retryKillFailure = new Error('graceful teardown failed on retry');
      const retryForceFailure = new Error('forced teardown failed on retry');
      // Each attempt runs kill and then killSync, so only killSync advances it.
      let attempt = 0;
      const kill = vi.fn(() => {
        const failure = attempt === 0 ? firstKillFailure : retryKillFailure;
        if (failureMode === 'throw') throw failure;
        return Promise.reject(failure);
      });
      const killSync = vi.fn(() => {
        throw attempt++ === 0 ? firstForceFailure : retryForceFailure;
      });
      handle.channel = { ...handle.channel, kill, killSync };
      const bridge = makeBridge({ channelFactory: async () => handle.channel });

      try {
        await bridge.spawnOrAttach({ workspaceCwd: WS_A });
        const error = await bridge
          .shutdown()
          .catch((reason: unknown) => reason);
        expect(kill).toHaveBeenCalledOnce();
        expect(killSync).toHaveBeenCalledOnce();
        const label = 'ACP channel teardown failed (bridge shutdown)';
        expect(error).toBeInstanceOf(AggregateError);
        expect(error).toMatchObject({
          message: label,
          errors: [firstKillFailure, firstForceFailure],
        });
        // Both stages fail again, each with its own failure: the retried
        // shutdown reports that attempt's failures.
        const retryError = await bridge
          .shutdown()
          .catch((reason: unknown) => reason);
        expect(retryError).not.toBe(error);
        expect(retryError).toBeInstanceOf(AggregateError);
        expect(retryError).toMatchObject({
          message: label,
          errors: [retryKillFailure, retryForceFailure],
        });
        expect(kill).toHaveBeenCalledTimes(2);
        expect(killSync).toHaveBeenCalledTimes(2);
      } finally {
        await cleanup();
      }
    },
  );

  it('replays a shutdown failure that session cleanup caused instead of retrying it', async () => {
    const handle = makeChannel();
    const failure = new Error('attachment cleanup EACCES');
    const close = vi
      .spyOn(SessionAttachmentStore.prototype, 'close')
      .mockRejectedValue(failure);
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    try {
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const first = bridge.shutdown();
      await expect(first).rejects.toBe(failure);
      // Session cleanup cannot be replayed: with nothing left to close, the
      // next shutdowns replay the failure instead of running the teardown again.
      expect(bridge.shutdown()).toBe(first);
      await expect(bridge.shutdown()).rejects.toBe(failure);
      expect(close).toHaveBeenCalledOnce();
    } finally {
      close.mockRestore();
    }
  });

  it('replays a shutdown failure that both the channel and session cleanup caused', async () => {
    const handle = makeChannel();
    const channelFailure = new Error('raw exit was not confirmed');
    const cleanupFailure = new Error('attachment cleanup EACCES');
    const shutdownFailure = {
      message: 'ACP bridge shutdown failed',
      errors: [channelFailure, cleanupFailure],
    };
    const kill = vi.fn().mockRejectedValue(channelFailure);
    handle.channel = { ...handle.channel, kill };
    const close = vi
      .spyOn(SessionAttachmentStore.prototype, 'close')
      .mockRejectedValue(cleanupFailure);
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    try {
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const first = bridge.shutdown();
      await expect(first).rejects.toMatchObject(shutdownFailure);
      // A failed session cleanup rules out a retry even when the channel
      // teardown failed too: the failure is replayed and the kill is not re-run.
      expect(bridge.shutdown()).toBe(first);
      await expect(bridge.shutdown()).rejects.toMatchObject(shutdownFailure);
      expect(kill).toHaveBeenCalledOnce();
    } finally {
      close.mockRestore();
    }
  });

  it('maps rejected transport failure to channel-closed before process exit', async () => {
    let rejectTransport!: (error: Error) => void;
    const transportFailed = new Promise<unknown>((_resolve, reject) => {
      rejectTransport = reject;
    });
    let startPrompt!: () => void;
    const promptStarted = new Promise<void>((resolve) => {
      startPrompt = resolve;
    });
    let finishPrompt!: (result: { stopReason: 'end_turn' }) => void;
    const promptResult = new Promise<{ stopReason: 'end_turn' }>((resolve) => {
      finishPrompt = resolve;
    });
    const handle = makeChannel({
      promptImpl: () => {
        startPrompt();
        return promptResult;
      },
    });
    handle.channel = { ...handle.channel, transportFailed };
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const exited = vi.fn();
    void handle.channel.exited.then(exited);

    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const result = bridge
        .sendPrompt(session.sessionId, {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'wait for transport failure' }],
        })
        .catch((error: unknown) => error);
      await promptStarted;
      rejectTransport(new Error('raw transport failure'));

      const error = await result;
      expect(error).toBeInstanceOf(BridgeChannelClosedError);
      expect(error).toMatchObject({
        context: `mid-request (session ${session.sessionId})`,
      });
      expect(exited).not.toHaveBeenCalled();
      expect(handle.killed).toBe(false);
    } finally {
      finishPrompt({ stopReason: 'end_turn' });
      await bridge.shutdown();
    }
  });
});

/**
 * Replies the test transport itself may still hold once every request has
 * settled. The in-memory channel's NDJSON reader is a suspended async function
 * whose registers can keep one message it parsed earlier (heap path: the
 * channel's readable stream, its pending read request, then the reader's
 * generator registers). It is a constant, unlike the per-request retention
 * these tests guard against, which keeps every reply.
 */
const TRANSPORT_HELD_MESSAGES = 1;

/** Runs several full collections, then returns the indexes still alive. */
async function survivorsAfterGc(
  refs: Array<WeakRef<object>>,
): Promise<number[]> {
  v8.setFlagsFromString('--expose_gc');
  const gc = runInNewContext('gc') as () => void;
  // deref() keeps a live target alive past the current job, so dereference
  // nothing until the collections are done: an object something held only
  // briefly would otherwise be pinned by the check itself.
  const tick = () => new Promise((resolve) => setTimeout(resolve, 10));
  for (let attempt = 0; attempt < 5; attempt++) {
    await tick();
    gc();
  }
  await tick();
  return refs.flatMap((ref, index) =>
    ref.deref() === undefined ? [] : [index],
  );
}

/**
 * Settled replies may survive only as the transport's constant hold, which
 * keeps a recent message: never more than one, and never the first reply (a
 * long-lived handler created by the first request would keep exactly that).
 */
function expectOnlyTransportHeld(survivors: number[]): void {
  expect(survivors.length).toBeLessThanOrEqual(TRANSPORT_HELD_MESSAGES);
  expect(survivors).not.toContain(0);
}

/** Resolves once the fake agent has received `count` calls of `method`. */
function agentCalls(
  handle: ReturnType<typeof makeChannel>,
  method: string,
  count: number,
): Promise<void> {
  return vi.waitFor(
    () => {
      expect(
        handle.agent.extMethodCalls.filter((call) => call.method === method),
      ).toHaveLength(count);
    },
    { interval: 5 },
  );
}

/**
 * WeakRefs to what the bridge's ACP connections receive from `method`.
 * Patches the prototype by hand: a vitest spy would record (and so retain)
 * every result.
 */
function captureConnectionReplies(
  method: 'extMethod' | 'newSession',
  accept: (args: unknown[]) => boolean = () => true,
): { refs: Array<WeakRef<object>>; restore: () => void } {
  const proto = ClientSideConnection.prototype as unknown as Record<
    string,
    (...args: unknown[]) => Promise<unknown>
  >;
  const original = proto[method]!;
  const refs: Array<WeakRef<object>> = [];
  proto[method] = function (this: unknown, ...args: unknown[]) {
    const reply = original.apply(this, args);
    if (accept(args)) {
      void reply.then(
        (value) => {
          refs.push(new WeakRef(value as object));
        },
        () => {},
      );
    }
    return reply;
  };
  return {
    refs,
    restore: () => {
      proto[method] = original;
    },
  };
}

describe('session requests racing the transport-closed rejection', () => {
  const MOD_ROW = SERVE_CONTROL_EXT_METHODS.sessionModRow;
  const SOURCE = SERVE_CONTROL_EXT_METHODS.sessionSource;
  const askRow = (bridge: AcpSessionBridge, sessionId: string) =>
    bridge.askSessionModRow(sessionId, { component: 'probe', props: {} });

  // The bridge logs its reaper start and the child exit; keep the run quiet.
  beforeEach(() => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const waiterCount = (bridge: AcpSessionBridge, sessionId: string) =>
    _sessionEntryForTest(bridge, sessionId)?.transportClosedFanout?.waiters
      .size;

  it('settles with the agent reply or the agent error', async () => {
    let fail = false;
    const handle = makeChannel({
      extMethodImpl: (method, params) => {
        if (method !== MOD_ROW) return {};
        if (fail) throw RequestError.invalidParams(undefined, 'no row');
        return { v: 1, sessionId: params['sessionId'], marker: 'reply' };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });

    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await expect(askRow(bridge, session.sessionId)).resolves.toEqual({
        v: 1,
        sessionId: session.sessionId,
        marker: 'reply',
      });

      fail = true;
      const error = await askRow(bridge, session.sessionId).catch(
        (reason: unknown) => reason,
      );
      expect(error).not.toBeInstanceOf(BridgeChannelClosedError);
      expect(error).toMatchObject({
        code: -32602,
        message: 'Invalid params: no row',
      });
    } finally {
      await bridge.shutdown();
    }
  });

  it('rejects every pending request with the session channel-closed error when the child exits', async () => {
    const handle = makeChannel({
      extMethodImpl: (method) =>
        method === MOD_ROW ? new Promise(() => {}) : {},
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });

    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const pending = [1, 2, 3].map(() =>
        askRow(bridge, session.sessionId).catch((reason: unknown) => reason),
      );
      await agentCalls(handle, MOD_ROW, 3);
      handle.crash({ exitCode: 1, signalCode: null });

      for (const error of await Promise.all(pending)) {
        expect(error).toBeInstanceOf(BridgeChannelClosedError);
        expect(error).toMatchObject({
          message: `agent channel closed mid-request (session ${session.sessionId})`,
          context: `mid-request (session ${session.sessionId})`,
        });
      }
    } finally {
      await bridge.shutdown();
    }
  });

  it('rejects a request started after the transport failed without waiting for the agent', async () => {
    let rejectTransport!: (error: Error) => void;
    const transportFailed = new Promise<unknown>((_resolve, reject) => {
      rejectTransport = reject;
    });
    const handle = makeChannel({
      extMethodImpl: (method) =>
        method === MOD_ROW || method === SOURCE ? new Promise(() => {}) : {},
    });
    handle.channel = { ...handle.channel, transportFailed };
    const bridge = makeBridge({ channelFactory: async () => handle.channel });

    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const first = askRow(bridge, session.sessionId).catch(
        (reason: unknown) => reason,
      );
      await agentCalls(handle, MOD_ROW, 1);
      rejectTransport(new Error('raw transport failure'));
      expect(await first).toBeInstanceOf(BridgeChannelClosedError);

      const late = bridge.ensureDefaultSessionPersisted!(
        session.sessionId,
      ).catch((reason: unknown) => reason);
      // Microtasks drain before an immediate, so a request that has to wait
      // for the agent (which never answers) is still pending here.
      const outcome = await Promise.race([
        late,
        new Promise((resolve) => setImmediate(() => resolve('pending'))),
      ]);
      expect(outcome).toBeInstanceOf(BridgeChannelClosedError);
      expect(outcome).toMatchObject({
        message: `agent channel closed mid-request (session ${session.sessionId})`,
      });
    } finally {
      await bridge.shutdown();
    }
  });

  it('leaves no waiter behind after 1,000 settled requests on a live session', async () => {
    let calls = 0;
    let hold = false;
    let release!: () => void;
    const held = new Promise<Record<string, unknown>>((resolve) => {
      release = () => resolve({ held: true });
    });
    const handle = makeChannel({
      extMethodImpl: (method) => {
        if (method !== MOD_ROW) return {};
        if (hold) return held;
        calls += 1;
        if (calls % 2 === 0) {
          throw RequestError.internalError(undefined, 'every second call');
        }
        return { v: 1, call: calls };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });

    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const id = session.sessionId;
      const outcomes = await Promise.allSettled(
        Array.from({ length: 1000 }, () => askRow(bridge, id)),
      );
      expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(
        500,
      );
      expect(outcomes.filter((o) => o.status === 'rejected')).toHaveLength(500);
      expect(waiterCount(bridge, id)).toBe(0);

      // The count is live, not vacuously zero: a pending request is in it.
      hold = true;
      const pending = askRow(bridge, id);
      expect(waiterCount(bridge, id)).toBe(1);
      release();
      await expect(pending).resolves.toEqual({ held: true });
      expect(waiterCount(bridge, id)).toBe(0);
    } finally {
      await bridge.shutdown();
    }
  });

  it('lets the replies of settled requests be collected while the session lives', async () => {
    const handle = makeChannel({
      extMethodImpl: (method, params) =>
        method === MOD_ROW
          ? { v: 1, sessionId: params['sessionId'], body: 'x'.repeat(4096) }
          : {},
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    // Only the WeakRef leaves this frame, so the test itself holds no reply.
    const replyRef = async (
      target: AcpSessionBridge,
      sessionId: string,
    ): Promise<WeakRef<object>> =>
      new WeakRef((await askRow(target, sessionId)) as unknown as object);

    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const refs: Array<WeakRef<object>> = [];
      for (let i = 0; i < 200; i++) {
        refs.push(await replyRef(bridge, session.sessionId));
      }
      // The ACP SDK's read loop holds the most recent message until the next
      // one arrives; one more request moves that hold off the tracked replies.
      await askRow(bridge, session.sessionId);
      expectOnlyTransportHeld(await survivorsAfterGc(refs));
    } finally {
      await bridge.shutdown();
    }
  });

  it('does not keep a closed session reachable while its channel lives', async () => {
    const handle = makeChannel({
      extMethodImpl: (method) =>
        method === SERVE_CONTROL_EXT_METHODS.sessionClose
          ? { closed: true }
          : {},
    });
    const channelFactory = vi.fn(async () => handle.channel);
    const bridge = makeBridge({ channelFactory });
    // Only the WeakRef leaves this frame, so the test itself holds no entry.
    const entryRef = (sessionId: string): WeakRef<object> =>
      new WeakRef(_sessionEntryForTest(bridge, sessionId)!);

    try {
      const anchor = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const closing = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        sessionScope: 'thread',
      });
      expect(closing.sessionId).not.toBe(anchor.sessionId);
      // Both sessions share the one channel, which outlives the closed one.
      expect(channelFactory).toHaveBeenCalledOnce();
      // Arm the closing session's fan-out on the shared channel.
      await askRow(bridge, closing.sessionId);
      const ref = entryRef(closing.sessionId);
      await bridge.closeSession(closing.sessionId);
      // Move the SDK read loop's last-message hold off the closed session.
      await askRow(bridge, anchor.sessionId);
      expect(bridge.sessionCount).toBe(1);
      expect(handle.killed).toBe(false);

      expect(await survivorsAfterGc([ref])).toEqual([]);
    } finally {
      await bridge.shutdown();
    }
  });
});

describe('channel requests racing the channel-unavailable rejection', () => {
  const TOOLS = SERVE_STATUS_EXT_METHODS.workspaceTools;
  const TRANSCRIPT = SERVE_STATUS_EXT_METHODS.sessionTranscript;
  const ARTIFACTS = SERVE_CONTROL_EXT_METHODS.sessionArtifactsPersist;

  beforeEach(() => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('settles workspace-scope requests, and rejects them with the workspace channel-closed error when the child exits', async () => {
    let hang = false;
    const handle = makeChannel({
      extMethodImpl: (method) => {
        if (method !== TOOLS && method !== TRANSCRIPT) return {};
        if (hang) return new Promise(() => {});
        return { v: 1, marker: method };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const page = (sessionId: string) =>
      bridge.getSessionTranscriptPage({
        sessionId,
        direction: 'backward',
        limit: 1,
      });

    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await expect(bridge.getWorkspaceToolsStatus()).resolves.toMatchObject({
        marker: TOOLS,
      });
      await expect(page(session.sessionId)).resolves.toMatchObject({
        marker: TRANSCRIPT,
      });

      hang = true;
      const pending = [
        bridge.getWorkspaceToolsStatus(),
        page(session.sessionId),
      ].map((request) => request.catch((reason: unknown) => reason));
      await agentCalls(handle, TOOLS, 2);
      await agentCalls(handle, TRANSCRIPT, 2);
      handle.crash({ exitCode: 1, signalCode: null });

      for (const error of await Promise.all(pending)) {
        expect(error).toBeInstanceOf(BridgeChannelClosedError);
        expect(error).toMatchObject({
          message: 'agent channel closed mid-request (workspace status)',
        });
      }
    } finally {
      await bridge.shutdown();
    }
  });

  it('rejects a restore with the restore channel-closed error when the child exits mid-load', async () => {
    const handle = makeChannel({
      loadSessionImpl: () => new Promise(() => {}),
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });

    try {
      const loading = bridge
        .loadSession({
          sessionId: 'persisted-mid-load',
          workspaceCwd: WS_A,
          suppressWorktreeContextRestore: true,
        })
        .catch((reason: unknown) => reason);
      await vi.waitFor(
        () => expect(handle.agent.loadSessionCalls).toHaveLength(1),
        { interval: 5 },
      );
      handle.crash({ exitCode: 1, signalCode: null });

      const error = await loading;
      expect(error).toBeInstanceOf(BridgeChannelClosedError);
      expect(error).toMatchObject({
        message: 'agent channel closed during session/load',
      });
    } finally {
      await bridge.shutdown();
    }
  });

  it('rejects a session create with the newSession channel-closed error when the child exits', async () => {
    const handle = makeChannel({
      newSessionImpl: (p, self) =>
        self.newSessionCalls.length > 1
          ? new Promise(() => {})
          : { sessionId: `sess:${p.cwd}` },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });

    try {
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const creating = bridge
        .spawnOrAttach({ workspaceCwd: WS_A, sessionScope: 'thread' })
        .catch((reason: unknown) => reason);
      await vi.waitFor(
        () => expect(handle.agent.newSessionCalls).toHaveLength(2),
        { interval: 5 },
      );
      handle.crash({ exitCode: 1, signalCode: null });

      const error = await creating;
      expect(error).toBeInstanceOf(BridgeChannelClosedError);
      expect(error).toMatchObject({
        message: 'agent channel closed during newSession',
      });
    } finally {
      await bridge.shutdown();
    }
  });

  it('cuts off an artifact write when the child exits instead of waiting out its timeout', async () => {
    let hang = false;
    const handle = makeChannel({
      extMethodImpl: (method) =>
        method === ARTIFACTS && hang ? new Promise(() => {}) : {},
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      initializeTimeoutMs: 60_000,
    });

    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      hang = true;
      const writing = bridge.addSessionArtifact(
        session.sessionId,
        { title: 'cut off', url: 'https://example.com/cut-off' },
        { clientId: session.clientId },
      );
      await agentCalls(handle, ARTIFACTS, 1);
      handle.crash({ exitCode: 1, signalCode: null });

      const result = await writing;
      expect(result.changes[0]?.artifact).toMatchObject({
        retention: 'ephemeral',
        persistenceWarning: 'persistence_unavailable',
      });
      expect(result.warningDetails).toEqual([
        expect.objectContaining({ code: 'ARTIFACT_PERSISTENCE_UNAVAILABLE' }),
      ]);
    } finally {
      await bridge.shutdown();
    }
  });

  it('leaves no channel waiter behind after settled workspace-scope requests and artifact writes', async () => {
    let hold = false;
    let release!: () => void;
    const held = new Promise<Record<string, unknown>>((resolve) => {
      release = () => resolve({ v: 1, held: true });
    });
    const handle = makeChannel({
      extMethodImpl: (method) => {
        if (method !== TOOLS) return {};
        return hold ? held : { v: 1 };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const waiters = () => _channelUnavailableWaiterCountForTest(handle.channel);

    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await Promise.all(
        Array.from({ length: 500 }, () => bridge.getWorkspaceToolsStatus()),
      );
      for (let i = 0; i < 20; i++) {
        await bridge.addSessionArtifact(
          session.sessionId,
          { title: `artifact ${i}`, url: `https://example.com/${i}` },
          { clientId: session.clientId },
        );
      }
      expect(waiters()).toBe(0);

      // The count is live, not vacuously zero: a pending request is in it.
      hold = true;
      const pending = bridge.getWorkspaceToolsStatus();
      await vi.waitFor(() => expect(waiters()).toBe(1), { interval: 5 });
      release();
      await expect(pending).resolves.toMatchObject({ held: true });
      expect(waiters()).toBe(0);
    } finally {
      await bridge.shutdown();
    }
  });

  it('lets the replies of settled workspace-scope requests be collected while the channel lives', async () => {
    const handle = makeChannel({
      extMethodImpl: (method) =>
        method === TOOLS || method === TRANSCRIPT
          ? { v: 1, body: 'x'.repeat(4096) }
          : {},
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    // Only the WeakRef leaves this frame, so the test itself holds no reply.
    const replyRef = async (
      request: () => Promise<unknown>,
    ): Promise<WeakRef<object>> => new WeakRef((await request()) as object);

    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const refs: Array<WeakRef<object>> = [];
      for (let i = 0; i < 100; i++) {
        refs.push(await replyRef(() => bridge.getWorkspaceToolsStatus()));
        refs.push(
          await replyRef(() =>
            bridge.getSessionTranscriptPage({
              sessionId: session.sessionId,
              direction: 'backward',
              limit: 1,
            }),
          ),
        );
      }
      // Move the SDK read loop's last-message hold off the tracked replies.
      await bridge.getSessionContextStatus(session.sessionId);
      expectOnlyTransportHeld(await survivorsAfterGc(refs));
    } finally {
      await bridge.shutdown();
    }
  });

  it('lets settled artifact writes leave nothing on channel.exited', async () => {
    const handle = makeChannel();
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const persisted = captureConnectionReplies(
      'extMethod',
      ([method]) => method === ARTIFACTS,
    );

    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      for (let i = 0; i < 50; i++) {
        await bridge.addSessionArtifact(
          session.sessionId,
          { title: `artifact ${i}`, url: `https://example.com/${i}` },
          { clientId: session.clientId },
        );
      }
      await bridge.getSessionContextStatus(session.sessionId);
      expect(persisted.refs.length).toBeGreaterThanOrEqual(50);
      expect(handle.killed).toBe(false);
      expectOnlyTransportHeld(await survivorsAfterGc(persisted.refs));
    } finally {
      persisted.restore();
      await bridge.shutdown();
    }
  });

  it('lets session creates leave nothing on channel.exited', async () => {
    const handle = makeChannel({
      extMethodImpl: (method) =>
        method === SERVE_CONTROL_EXT_METHODS.sessionClose
          ? { closed: true }
          : {},
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const created = captureConnectionReplies('newSession');

    try {
      const anchor = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      for (let i = 0; i < 20; i++) {
        const session = await bridge.spawnOrAttach({
          workspaceCwd: WS_A,
          sessionScope: 'thread',
        });
        await bridge.closeSession(session.sessionId);
      }
      await bridge.getSessionContextStatus(anchor.sessionId);
      expect(created.refs).toHaveLength(21);
      expect(bridge.sessionCount).toBe(1);
      // The anchor session legitimately keeps its own create response.
      expectOnlyTransportHeld(await survivorsAfterGc(created.refs.slice(1)));
    } finally {
      created.restore();
      await bridge.shutdown();
    }
  });

  it('does not keep a closed restored session reachable while its channel lives', async () => {
    const handle = makeChannel({
      extMethodImpl: (method) =>
        method === SERVE_CONTROL_EXT_METHODS.sessionClose
          ? { closed: true }
          : {},
    });
    const channelFactory = vi.fn(async () => handle.channel);
    const bridge = makeBridge({ channelFactory });
    // Only the WeakRef leaves this frame, so the test itself holds no entry.
    const entryRef = (sessionId: string): WeakRef<object> =>
      new WeakRef(_sessionEntryForTest(bridge, sessionId)!);

    try {
      const anchor = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.loadSession({
        sessionId: 'persisted-closed',
        workspaceCwd: WS_A,
        suppressWorktreeContextRestore: true,
      });
      expect(channelFactory).toHaveBeenCalledOnce();
      const ref = entryRef('persisted-closed');
      await bridge.closeSession('persisted-closed');
      await bridge.getSessionContextStatus(anchor.sessionId);
      expect(bridge.sessionCount).toBe(1);
      expect(handle.killed).toBe(false);

      expect(await survivorsAfterGc([ref])).toEqual([]);
    } finally {
      await bridge.shutdown();
    }
  });
});
