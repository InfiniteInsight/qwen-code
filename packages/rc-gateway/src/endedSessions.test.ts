/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { EndedSessions } from './endedSessions.js';

describe('EndedSessions (#294)', () => {
  it('remembers a marked id until it is cleared', () => {
    const ended = new EndedSessions();
    expect(ended.has('a')).toBe(false);
    ended.mark('a');
    expect(ended.has('a')).toBe(true);
    ended.clear('a');
    expect(ended.has('a')).toBe(false);
  });

  it('drops the oldest end first past its bound, and a re-mark counts as new', () => {
    const ended = new EndedSessions(2);
    ended.mark('a');
    ended.mark('b');
    ended.mark('a'); // a is now the newest
    ended.mark('c');
    expect(ended.has('b')).toBe(false);
    expect(ended.has('a')).toBe(true);
    expect(ended.has('c')).toBe(true);
  });

  it('clearing an id it never held is a no-op', () => {
    const ended = new EndedSessions();
    expect(() => ended.clear('nope')).not.toThrow();
    expect(ended.has('nope')).toBe(false);
  });
});
