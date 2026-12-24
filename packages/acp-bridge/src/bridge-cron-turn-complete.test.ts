/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';

describe('cron turn completion (_qwencode/end_turn source=cron, #340)', () => {
  it('publishes turn_complete when a cron turn finishes so attached clients return to Idle', async () => {
    const handle = makeChannel({
      promptImpl: () => ({ stopReason: 'end_turn' }),
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const ac = new AbortController();
    try {
      const { sessionId } = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
      });
      const seen: Array<{ type: string; promptId?: string; data?: unknown }> =
        [];
      const sub = (async () => {
        for await (const event of bridge.subscribeEvents(sessionId, {
          signal: ac.signal,
        })) {
          seen.push({
            type: event.type,
            promptId: event.promptId,
            data: event.data,
          });
        }
      })();

      const promptId = `${sessionId}########cron1798103490540`;
      await handle.agentConnection.extNotification('_qwencode/end_turn', {
        sessionId,
        source: 'cron',
        reason: 'end_turn',
        promptId,
      });

      await vi.waitFor(() => {
        expect(
          seen.some(
            (e) => e.type === 'turn_complete' && e.promptId === promptId,
          ),
        ).toBe(true);
      });
      const complete = seen.find(
        (e) => e.type === 'turn_complete' && e.promptId === promptId,
      );
      expect(complete?.data).toMatchObject({
        sessionId,
        stopReason: 'end_turn',
        promptId,
        source: 'cron',
      });
      ac.abort();
      await sub.catch(() => {});
    } finally {
      ac.abort();
      await bridge.shutdown();
    }
  });

  it('ignores cron end_turn while a foreground prompt owns the session', async () => {
    let releasePrompt!: () => void;
    const handle = makeChannel({
      promptImpl: () =>
        new Promise<{ stopReason: 'end_turn' }>((resolve) => {
          releasePrompt = () => resolve({ stopReason: 'end_turn' });
        }),
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const ac = new AbortController();
    try {
      const { sessionId } = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
      });
      const seen: Array<{ type: string; promptId?: string }> = [];
      const sub = (async () => {
        for await (const event of bridge.subscribeEvents(sessionId, {
          signal: ac.signal,
        })) {
          seen.push({ type: event.type, promptId: event.promptId });
        }
      })();

      const fgPrompt = bridge.sendPrompt(sessionId, {
        sessionId,
        prompt: [{ type: 'text', text: 'foreground' }],
      });
      await vi.waitFor(() => {
        expect(bridge.getSessionSummary(sessionId)?.hasActivePrompt).toBe(true);
      });

      const cronPromptId = `${sessionId}########cron999`;
      await handle.agentConnection.extNotification('_qwencode/end_turn', {
        sessionId,
        source: 'cron',
        reason: 'end_turn',
        promptId: cronPromptId,
      });

      // Give notification microtasks a chance to flush.
      await new Promise((r) => setTimeout(r, 25));
      expect(
        seen.some(
          (e) => e.type === 'turn_complete' && e.promptId === cronPromptId,
        ),
      ).toBe(false);

      releasePrompt();
      await fgPrompt;
      ac.abort();
      await sub.catch(() => {});
    } finally {
      ac.abort();
      await bridge.shutdown();
    }
  });
});
