/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const MAX_INDEX_LINE_CHARS = 150;

const DEFAULT_MAX_INDEX_LINES = 200;
const DEFAULT_MAX_INDEX_CHARS = 25_000;

// UTF-16 code units, not bytes; the writer's warning is appended separately.
// A link-only entry costs 45-140 units that can never be trimmed, so the
// character budget, not the hook prose, decides how many topic files a store can
// index. A store of 219 files measured 30,395 units with every hook dropped, so
// no amount of trimming fits it under the default. The budget is raised per
// install rather than globally because the index is injected into every prompt.
function readIndexBudget(name: string, fallback: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < fallback || parsed > max) {
    return fallback;
  }
  return parsed;
}

// The line budget is taken before the character budget, so a line cap that binds
// first silently drops the tail of the index instead of trimming hooks. It has to
// stay above the entry count the character budget can afford, otherwise raising
// the character budget buys nothing.
export const MAX_INDEX_LINES = readIndexBudget(
  'QWEN_MEMORY_INDEX_MAX_LINES',
  DEFAULT_MAX_INDEX_LINES,
  2_000,
);
export const MAX_INDEX_CHARS = readIndexBudget(
  'QWEN_MEMORY_INDEX_MAX_CHARS',
  DEFAULT_MAX_INDEX_CHARS,
  500_000,
);
export const INDEX_TRUNCATION_WARNING =
  '> WARNING: MEMORY.md is too large; only part of it was written. Keep index entries concise and move detail into topic files.';
export const INDEX_TRUNCATION_NOTICE = `\n\n${INDEX_TRUNCATION_WARNING}`;

export function trimIndexToBudget(lines: readonly string[]): string {
  const entries = lines.slice(0, MAX_INDEX_LINES);
  const raw = entries.join('\n');
  if (raw.length <= MAX_INDEX_CHARS) {
    return raw;
  }

  // Reserve space for ordinary entries before long links, then restore order.
  const kept = new Set<number>();
  let size = 0;
  for (const limit of [MAX_INDEX_LINE_CHARS, MAX_INDEX_CHARS]) {
    for (const [index, line] of entries.entries()) {
      if (kept.has(index) || line.length > limit) {
        continue;
      }
      const next = size + (kept.size > 0 ? 1 : 0) + line.length;
      if (next > MAX_INDEX_CHARS) {
        continue;
      }
      size = next;
      kept.add(index);
    }
  }
  return entries.filter((_, index) => kept.has(index)).join('\n');
}
