/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  MAX_INDEX_CHARS,
  MAX_INDEX_LINES,
  trimIndexToBudget,
} from './index-budget.js';

describe('index budget', () => {
  it('honours a per-install override read before the module is evaluated', async () => {
    // The budgets are read once at module evaluation, so an override only lands
    // when it is already in process.env. `.env` files are loaded from inside
    // loadSettings(), which can run after core is imported: an exported shell
    // variable is the reliable way to raise the budget.
    const originalLines = process.env['QWEN_MEMORY_INDEX_MAX_LINES'];
    const originalChars = process.env['QWEN_MEMORY_INDEX_MAX_CHARS'];
    process.env['QWEN_MEMORY_INDEX_MAX_LINES'] = '300';
    process.env['QWEN_MEMORY_INDEX_MAX_CHARS'] = '40000';
    try {
      vi.resetModules();
      const reloaded = await import('./index-budget.js');
      expect(reloaded.MAX_INDEX_LINES).toBe(300);
      expect(reloaded.MAX_INDEX_CHARS).toBe(40_000);
    } finally {
      if (originalLines === undefined) {
        delete process.env['QWEN_MEMORY_INDEX_MAX_LINES'];
      } else {
        process.env['QWEN_MEMORY_INDEX_MAX_LINES'] = originalLines;
      }
      if (originalChars === undefined) {
        delete process.env['QWEN_MEMORY_INDEX_MAX_CHARS'];
      } else {
        process.env['QWEN_MEMORY_INDEX_MAX_CHARS'] = originalChars;
      }
      vi.resetModules();
    }
  });

  it('keeps the default budget for a value below it or not a number', async () => {
    const original = process.env['QWEN_MEMORY_INDEX_MAX_CHARS'];
    process.env['QWEN_MEMORY_INDEX_MAX_CHARS'] = '1000000000';
    try {
      vi.resetModules();
      const reloaded = await import('./index-budget.js');
      // Out of range falls back instead of accepting an unbounded prompt budget.
      expect(reloaded.MAX_INDEX_CHARS).toBe(MAX_INDEX_CHARS);
    } finally {
      if (original === undefined) {
        delete process.env['QWEN_MEMORY_INDEX_MAX_CHARS'];
      } else {
        process.env['QWEN_MEMORY_INDEX_MAX_CHARS'] = original;
      }
      vi.resetModules();
    }
  });
});

describe('trimIndexToBudget', () => {
  it('keeps empty and within-budget content unchanged', () => {
    expect(trimIndexToBudget([])).toBe('');
    const lines = ['- [One](notes/one.md)', '', '- [Two](notes/two.md)'];
    expect(trimIndexToBudget(lines)).toBe(lines.join('\n'));
  });

  it('keeps exactly 200 lines and excludes later entries', () => {
    const lines = Array.from(
      { length: MAX_INDEX_LINES + 1 },
      (_, i) => `- [Note ${i}](notes/${i}.md)`,
    );
    expect(trimIndexToBudget(lines)).toBe(
      lines.slice(0, MAX_INDEX_LINES).join('\n'),
    );
  });

  it('retains a complete entry at the character limit and drops one over it', () => {
    const entry = `- [Boundary](notes/${'a'.repeat(MAX_INDEX_CHARS - 23)}.md)`;
    expect(entry).toHaveLength(MAX_INDEX_CHARS);
    expect(trimIndexToBudget([entry])).toBe(entry);
    expect(trimIndexToBudget([`${entry}x`])).toBe('');
  });

  it('counts newline separators in the budget', () => {
    const first = 'a'.repeat(MAX_INDEX_CHARS / 2);
    const second = 'b'.repeat(MAX_INDEX_CHARS / 2 - 1);
    expect(`${first}\n${second}`).toHaveLength(MAX_INDEX_CHARS);
    expect(trimIndexToBudget([first, second])).toBe(`${first}\n${second}`);
    expect(trimIndexToBudget([first, `${second}b`])).toBe(first);
  });

  it('drops an oversized first entry without cutting its percent-encoded target', () => {
    const oversized = `- [Oversized](notes/${'%28'.repeat(MAX_INDEX_CHARS / 2)}.md)`;
    const kept = '- [Kept](notes/kept%28note%29.md)';
    expect(trimIndexToBudget([oversized, kept])).toBe(kept);
  });

  it('reserves space for ordinary entries and preserves the retained order', () => {
    const first = `- [First](notes/${'a'.repeat(MAX_INDEX_CHARS / 2)}.md)`;
    const second = `- [Second](notes/${'b'.repeat(MAX_INDEX_CHARS * 0.6)}.md)`;
    const ordinary = '- [Ordinary](notes/ordinary.md)';
    expect(trimIndexToBudget([first, second, ordinary])).toBe(
      `${first}\n${ordinary}`,
    );
  });

  it('does not replace the existing code-unit limit with UTF-8 bytes', () => {
    const entry = '😀'.repeat(MAX_INDEX_CHARS / 2);
    expect(trimIndexToBudget([entry])).toBe(entry);
    expect(trimIndexToBudget([`${entry}😀`])).toBe('');
  });
});
