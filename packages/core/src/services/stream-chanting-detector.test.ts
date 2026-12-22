/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import { LlmEventType } from '../core/turn.js';
import { LoopType } from '../telemetry/types.js';
import { StreamChantingDetector } from './stream-chanting-detector.js';

describe('StreamChantingDetector', () => {
  const originalDisable = process.env['QWEN_DISABLE_CHANTING_GUARD'];

  afterEach(() => {
    if (originalDisable === undefined) {
      delete process.env['QWEN_DISABLE_CHANTING_GUARD'];
    } else {
      process.env['QWEN_DISABLE_CHANTING_GUARD'] = originalDisable;
    }
  });

  it('detects repeated thought chanting across streamed chunks', () => {
    const detector = new StreamChantingDetector();
    const sentence =
      'Wait, let me double check the exact path before proceeding. ';
    let hit = false;
    for (let i = 0; i < 20; i++) {
      hit = detector.check({
        type: LlmEventType.Thought,
        value: { subject: '', description: sentence },
      });
      if (hit) break;
    }
    expect(hit).toBe(true);
    expect(detector.getDetectedLoopType()).toBe(LoopType.THOUGHT_CHANTING);
  });

  it('detects short-phrase content chanting like repeated single tokens', () => {
    const detector = new StreamChantingDetector();
    let hit = false;
    for (let i = 0; i < 40; i++) {
      hit = detector.check({
        type: LlmEventType.Content,
        value: 'Enser. ',
      });
      if (hit) break;
    }
    expect(hit).toBe(true);
    expect(detector.getDetectedLoopType()).toBe(
      LoopType.CHANTING_IDENTICAL_SENTENCES,
    );
  });

  it('does not false-positive on normal prose or moderate code-block repetition', () => {
    const detector = new StreamChantingDetector();
    const prose = Array.from(
      { length: 40 },
      (_, i) =>
        `Step ${i + 1}: Inspect module_${i}.ts and verify export symbol_${i} matches contract.\n`,
    ).join('');
    expect(detector.check({ type: LlmEventType.Content, value: prose })).toBe(
      false,
    );

    const codeBlock =
      '```ts\n' +
      'const sharedLine = computeValue(inputA, inputB, inputC);\n'.repeat(12) +
      '```\n';
    expect(
      detector.check({ type: LlmEventType.Content, value: codeBlock }),
    ).toBe(false);
    expect(detector.getDetectedLoopType()).toBeNull();
  });

  it('still catches runaway chanting inside a fenced code block', () => {
    const detector = new StreamChantingDetector();
    const runaway =
      '```ts\n' +
      'const stuckLine = computeValue(inputA, inputB, inputC);\n'.repeat(30) +
      '```\n';
    expect(detector.check({ type: LlmEventType.Content, value: runaway })).toBe(
      true,
    );
    expect(detector.getDetectedLoopType()).toBe(
      LoopType.CHANTING_IDENTICAL_SENTENCES,
    );
  });

  it('resets state on Retry and ModelFallback events', () => {
    const detector = new StreamChantingDetector();
    const phrase =
      'Wait, let me double check the exact path before proceeding. ';
    for (let i = 0; i < 8; i++) {
      expect(
        detector.check({
          type: LlmEventType.Thought,
          value: { subject: '', description: phrase },
        }),
      ).toBe(false);
    }
    expect(detector.check({ type: LlmEventType.Retry })).toBe(false);
    for (let i = 0; i < 8; i++) {
      expect(
        detector.check({
          type: LlmEventType.Thought,
          value: { subject: '', description: phrase },
        }),
      ).toBe(false);
    }
    expect(detector.getDetectedLoopType()).toBeNull();
  });

  it('respects QWEN_DISABLE_CHANTING_GUARD=1 escape hatch', () => {
    process.env['QWEN_DISABLE_CHANTING_GUARD'] = '1';
    const detector = new StreamChantingDetector();
    const chanting = 'Wait, let me re-check that exact line again. '.repeat(30);
    expect(
      detector.check({
        type: LlmEventType.Thought,
        value: { subject: '', description: chanting },
      }),
    ).toBe(false);
  });
});
