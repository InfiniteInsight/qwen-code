/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  formatIndexEntry,
  MAX_INDEX_CHARS,
  MAX_INDEX_LINES,
  parseIndexEntry,
  trimIndexToBudget,
  trimIndexToBudgetDetailed,
} from './index-budget.js';

describe('index entry format', () => {
  it.each([
    { link: '- [Topic](notes/topic.md)', description: 'hook', suffix: '' },
    {
      link: '- [Topic — title](notes/a%28b%29.md)',
      description: undefined,
      suffix: '',
    },
    {
      link: '- [Topic](notes/topic.md)',
      description: 'hook',
      suffix: ' (also: notes/other.md)',
    },
    {
      link: '- [Topic](notes/topic.md)',
      description: undefined,
      suffix: ' (also: notes/other.md, notes/third.md)',
    },
  ])('round-trips the writer shape %j', (entry) => {
    expect(parseIndexEntry(formatIndexEntry(entry))).toEqual(entry);
  });

  it.each([
    '- **[Topic](notes/topic.md)** — hook',
    '- [Topic](notes/a(b).md) — hook',
    '- [Topic](notes/topic.md): hook',
    '- [Topic](notes/topic.md) — h (also: x.md) note',
  ])('does not certify an unknown shape: %s', (entry) =>
    expect(parseIndexEntry(entry)).toBeUndefined(),
  );
});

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

describe('trimIndexToBudgetDetailed', () => {
  it('reports nothing dropped when the index fits the budget', () => {
    const lines = ['- [One](notes/one.md)', '- [Two](notes/two.md)'];
    expect(trimIndexToBudgetDetailed(lines)).toEqual({
      content: lines.join('\n'),
      dropped: [],
    });
  });

  it('reports the entries removed by the line cap, in index order', () => {
    const lines = Array.from(
      { length: MAX_INDEX_LINES + 3 },
      (_, i) => `- [Note ${i}](notes/${i}.md)`,
    );
    const result = trimIndexToBudgetDetailed(lines);
    expect(result.content).toBe(lines.slice(0, MAX_INDEX_LINES).join('\n'));
    expect(result.dropped).toEqual(lines.slice(MAX_INDEX_LINES));
  });

  // The backfill pass keeps later short entries after an earlier long one is
  // refused, so a caller must not infer the drop set from the tail.
  it('reports a non-tail drop when backfill keeps a later short entry', () => {
    const long = 'a'.repeat(24_600);
    const middle = 'b'.repeat(300);
    const short = 'c'.repeat(150);
    const result = trimIndexToBudgetDetailed([long, middle, short]);
    expect(result.content).toBe(`${long}\n${short}`);
    expect(result.dropped).toEqual([middle]);
  });

  it('preserves native entries ahead of imports and reports the dropped imports', () => {
    const native = 'n'.repeat(24_600);
    const imports = ['a', 'b', 'c', 'd'].map((value) => value.repeat(150));
    const lines = [native, ...imports];
    const result = trimIndexToBudgetDetailed(lines, 1);

    expect(result.content).toBe([native, ...imports.slice(0, 2)].join('\n'));
    expect(result.dropped).toEqual(imports.slice(2));
    expect(trimIndexToBudget(lines, 1)).toBe(result.content);
  });

  it('leaves trimIndexToBudget as the content-only projection', () => {
    const lines = Array.from(
      { length: MAX_INDEX_LINES + 1 },
      (_, i) => `- [Note ${i}](notes/${i}.md)`,
    );
    expect(trimIndexToBudget(lines)).toBe(
      trimIndexToBudgetDetailed(lines).content,
    );
  });
});
