/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { LlmEventType, type ServerLlmStreamEvent } from '../core/turn.js';
import { LoopType } from '../telemetry/types.js';

const CHUNK_SIZE = 50;
const NORMAL_THRESHOLD = 10;
const CODE_BLOCK_THRESHOLD = 25;
const NORMAL_MAX_SPAN_CHARS = 1_500;
const CODE_BLOCK_MAX_SPAN_CHARS = 3_750;
const PRUNE_BEHIND_CHARS = 4_000;
const MAX_TRACKED_KEYS = 2_500;

interface ChannelState {
  buffer: string;
  offset: number;
  inCodeFence: boolean;
  /** Maps a 50-char window to recent absolute character offsets where it started. */
  seen: Map<string, number[]>;
}

function createChannelState(): ChannelState {
  return {
    buffer: '',
    offset: 0,
    inCodeFence: false,
    seen: new Map(),
  };
}

/**
 * Lightweight, zero-LLM mid-stream chanting detector (#604).
 *
 * Watches streamed `Thought` and `Content` chunks independently using a rolling
 * 50-character window. Local open-weight models can get stuck repeating a phrase
 * or reasoning sentence indefinitely; catching repetition mid-stream lets
 * `LlmClient.sendMessageStream` halt and close the upstream HTTP stream early
 * instead of burning tens of thousands of tokens.
 *
 * Set `QWEN_DISABLE_CHANTING_GUARD=1` to bypass detection.
 */
export class StreamChantingDetector {
  private thought = createChannelState();
  private content = createChannelState();
  private detectedType: LoopType | null = null;

  resetAttempt(): void {
    this.thought = createChannelState();
    this.content = createChannelState();
    this.detectedType = null;
  }

  getDetectedLoopType(): LoopType | null {
    return this.detectedType;
  }

  /** Feeds one stream event; returns true once chanting is detected. */
  check(event: ServerLlmStreamEvent): boolean {
    if (this.detectedType !== null) return true;
    if (process.env['QWEN_DISABLE_CHANTING_GUARD'] === '1') return false;

    if (
      event.type === LlmEventType.Retry ||
      event.type === LlmEventType.ModelFallback
    ) {
      this.resetAttempt();
      return false;
    }

    if (event.type === LlmEventType.Thought) {
      const piece =
        (event.value.subject ? `${event.value.subject}\n` : '') +
        (event.value.description ?? '');
      if (piece && this.feedChannel(this.thought, piece)) {
        this.detectedType = LoopType.THOUGHT_CHANTING;
        return true;
      }
      return false;
    }

    if (event.type === LlmEventType.Content) {
      if (event.value && this.feedChannel(this.content, event.value)) {
        this.detectedType = LoopType.CHANTING_IDENTICAL_SENTENCES;
        return true;
      }
      return false;
    }

    return false;
  }

  private feedChannel(state: ChannelState, text: string): boolean {
    if (!text) return false;
    const prevLen = state.buffer.length;
    state.buffer += text;

    if (state.buffer.length < CHUNK_SIZE) {
      // Still track code fences for short chunks before buffer reaches CHUNK_SIZE.
      const fenceScanStart = Math.max(0, prevLen - 2);
      let idx = state.buffer.indexOf('```', fenceScanStart);
      while (idx !== -1) {
        state.inCodeFence = !state.inCodeFence;
        idx = state.buffer.indexOf('```', idx + 3);
      }
      return false;
    }

    // Track code-fence transitions inline as we advance through newly arrived
    // positions so a single chunk containing both opening and closing fences
    // still applies CODE_BLOCK_THRESHOLD inside the fence.
    const firstNewStart = Math.max(0, prevLen - CHUNK_SIZE + 1);
    const lastStart = state.buffer.length - CHUNK_SIZE;
    let fenceCursor = Math.max(0, prevLen - 2);
    let nextFence = state.buffer.indexOf('```', fenceCursor);

    for (let i = firstNewStart; i <= lastStart; i++) {
      while (nextFence !== -1 && nextFence <= i) {
        state.inCodeFence = !state.inCodeFence;
        fenceCursor = nextFence + 3;
        nextFence = state.buffer.indexOf('```', fenceCursor);
      }

      const chunk = state.buffer.slice(i, i + CHUNK_SIZE);
      // Skip whitespace-only windows (e.g. indented blank lines or tables).
      if (chunk.trim().length === 0) continue;

      const threshold = state.inCodeFence
        ? CODE_BLOCK_THRESHOLD
        : NORMAL_THRESHOLD;
      const maxSpan = state.inCodeFence
        ? CODE_BLOCK_MAX_SPAN_CHARS
        : NORMAL_MAX_SPAN_CHARS;

      const absPos = state.offset + i;
      let positions = state.seen.get(chunk);
      if (!positions) {
        positions = [absPos];
        state.seen.set(chunk, positions);
      } else {
        positions.push(absPos);
        // Drop occurrences older than maxSpan so only tight chanting triggers.
        while (positions.length > 0 && absPos - positions[0]! > maxSpan) {
          positions.shift();
        }
        if (positions.length >= threshold) {
          return true;
        }
      }
    }

    // Advance fence state for any trailing ``` in the retained overlap suffix.
    while (nextFence !== -1) {
      state.inCodeFence = !state.inCodeFence;
      fenceCursor = nextFence + 3;
      nextFence = state.buffer.indexOf('```', fenceCursor);
    }

    // Keep only the trailing CHUNK_SIZE - 1 chars needed for boundary overlap.
    const drop = state.buffer.length - (CHUNK_SIZE - 1);
    if (drop > 0) {
      state.buffer = state.buffer.slice(drop);
      state.offset += drop;
    }

    // Bound memory on long streams by pruning stale keys.
    if (state.seen.size > MAX_TRACKED_KEYS) {
      const cutoff = state.offset - PRUNE_BEHIND_CHARS;
      for (const [key, positions] of state.seen) {
        if (
          positions.length === 0 ||
          positions[positions.length - 1]! < cutoff
        ) {
          state.seen.delete(key);
        }
      }
    }

    return false;
  }
}
