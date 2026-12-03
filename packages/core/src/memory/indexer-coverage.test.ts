/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// No mocks here on purpose: the index build is exercised against the real
// filesystem, and the index budget is read at module evaluation, so each case
// re-imports the indexer under its own environment.

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearAutoMemoryRootCache,
  getAutoMemoryIndexPath,
  getAutoMemoryRoot,
  getUserAutoMemoryRoot,
} from './paths.js';
import { ensureAutoMemoryScaffold } from './store.js';
import { MAX_SCANNED_MEMORY_FILES } from './structured-scan.js';
import {
  INDEX_SCAN_CAP_NOTICE_START,
  INDEX_TRUNCATION_NOTICE_START,
} from './index-budget.js';

const BUDGET_ENV = {
  lines: 'QWEN_MEMORY_INDEX_MAX_LINES',
  chars: 'QWEN_MEMORY_INDEX_MAX_CHARS',
} as const;
const BASE_DIR_ENV = 'QWEN_CODE_MEMORY_BASE_DIR';

function linkTargets(index: string): Set<string> {
  return new Set(
    [...index.matchAll(/^- \[(?:.*)\]\(([^)]+)\)/gm)].map((m) => m[1]),
  );
}

describe('auto-memory index coverage', () => {
  let tempDir: string;
  let projectRoot: string;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'index-coverage-'));
    projectRoot = path.join(tempDir, 'project');
    await fs.mkdir(projectRoot, { recursive: true });
    await ensureAutoMemoryScaffold(
      projectRoot,
      new Date('2026-04-01T00:00:00.000Z'),
    );
    for (const key of [...Object.values(BUDGET_ENV), BASE_DIR_ENV]) {
      savedEnv[key] = process.env[key];
    }
  });

  afterEach(async () => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    clearAutoMemoryRootCache();
    vi.resetModules();
    await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 3 });
  });

  /**
   * Write `count` topic files under `root` with strictly increasing mtimes, so
   * the scan's newest-first order runs `doc-<count-1>` down to `doc-0000`.
   */
  async function writeDocs(
    count: number,
    root: string,
    type: string,
  ): Promise<void> {
    await fs.mkdir(root, { recursive: true });
    const base = new Date('2026-01-01T00:00:00.000Z').getTime();
    await Promise.all(
      Array.from({ length: count }, async (_, i) => {
        const file = path.join(root, `doc-${String(i).padStart(4, '0')}.md`);
        await fs.writeFile(
          file,
          [
            '---',
            `type: ${type}`,
            `name: Bulk fact ${i}`,
            `description: Description of bulk fact ${i}.`,
            '---',
            '',
            'Body text.',
          ].join('\n'),
          'utf-8',
        );
        const stamp = new Date(base + i * 1000);
        await fs.utimes(file, stamp, stamp);
      }),
    );
  }

  /**
   * Re-import the indexer so the budget constants are evaluated under the
   * requested caps, then rebuild. They are read once at module evaluation, so a
   * live override only lands on a fresh import.
   */
  async function withBudget<T>(
    lines: number,
    chars: number,
    rebuild: (indexer: typeof import('./indexer.js')) => Promise<T>,
  ): Promise<T> {
    process.env[BUDGET_ENV.lines] = String(lines);
    process.env[BUDGET_ENV.chars] = String(chars);
    vi.resetModules();
    clearAutoMemoryRootCache();
    return rebuild(await import('./indexer.js'));
  }

  const count = MAX_SCANNED_MEMORY_FILES + 5;

  it('indexes every project file past the scan file cap when the budget fits them', async () => {
    // The index build used to take the capped scan, which slices the corpus to
    // MAX_SCANNED_MEMORY_FILES before the budget is ever consulted. A store
    // past that cap silently lost its oldest entries: MEMORY.md read as a
    // complete catalog while recall, search and forget enumerated those files
    // uncapped and could surface a memory the index never listed.
    await writeDocs(
      count,
      path.join(getAutoMemoryRoot(projectRoot), 'bulk'),
      'project',
    );

    const content = await withBudget(count + 50, 200_000, (indexer) =>
      indexer.rebuildManagedAutoMemoryIndex(projectRoot),
    );

    const targets = linkTargets(content);
    expect(targets.size).toBe(count);
    // Both ends of the mtime order, so a count slice cannot pass this.
    expect(targets.has('bulk/doc-0000.md')).toBe(true);
    expect(
      targets.has(`bulk/doc-${String(count - 1).padStart(4, '0')}.md`),
    ).toBe(true);
    expect(content).not.toContain(INDEX_TRUNCATION_NOTICE_START.trimStart());
    expect(content).not.toContain(INDEX_SCAN_CAP_NOTICE_START.trimStart());
  });

  it('indexes every user-level file past the scan file cap when the budget fits them', async () => {
    // The user store is the one a long-lived install fills first, and its index
    // is injected into every prompt, so a silently missing entry there is a
    // memory that stops being discoverable in every session.
    process.env[BASE_DIR_ENV] = path.join(tempDir, 'runtime');
    clearAutoMemoryRootCache();
    const userRoot = getUserAutoMemoryRoot();
    await writeDocs(count, path.join(userRoot, 'bulk'), 'user');

    const content = await withBudget(count + 50, 200_000, (indexer) =>
      indexer.rebuildUserAutoMemoryIndex(),
    );

    expect(linkTargets(content).size).toBe(count);
    expect(content).toContain('bulk/doc-0000.md');
    expect(content).not.toContain(INDEX_TRUNCATION_NOTICE_START.trimStart());
    expect(content).not.toContain(INDEX_SCAN_CAP_NOTICE_START.trimStart());
  });

  it('writes the truncation warning when the corpus exceeds the line budget', async () => {
    // Same corpus, line budget left at the 200 lines the file cap used to
    // enforce. Truncating is correct here; staying quiet about it is not. Under
    // the capped scan the entry count never exceeded that number, so neither
    // branch of the budget check tripped and the dropped tail went unreported.
    await writeDocs(
      count,
      path.join(getAutoMemoryRoot(projectRoot), 'bulk'),
      'project',
    );

    const content = await withBudget(
      MAX_SCANNED_MEMORY_FILES,
      200_000,
      (indexer) => indexer.rebuildManagedAutoMemoryIndex(projectRoot),
    );
    const persisted = await fs.readFile(
      getAutoMemoryIndexPath(projectRoot),
      'utf-8',
    );

    expect(persisted).toBe(content);
    expect(persisted).toContain(INDEX_SCAN_CAP_NOTICE_START.trimStart());
    const targets = linkTargets(persisted);
    expect(targets.size).toBe(MAX_SCANNED_MEMORY_FILES);
    expect(targets.has('bulk/doc-0000.md')).toBe(false);
    expect(
      targets.has(`bulk/doc-${String(count - 1).padStart(4, '0')}.md`),
    ).toBe(true);
  });
});
