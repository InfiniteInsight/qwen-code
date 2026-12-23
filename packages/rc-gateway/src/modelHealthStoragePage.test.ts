/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(here, '..', 'public', 'index.html'), 'utf8');
const diagStorageModuleJs = readFileSync(
  join(here, '..', 'public', 'modules', 'panel-diag-storage.js'),
  'utf8',
);
const statusControlsModuleJs = readFileSync(
  join(here, '..', 'public', 'modules', 'core-status-controls.js'),
  'utf8',
);

function extract(name: string): string {
  const modStart = statusControlsModuleJs.search(
    new RegExp(`\\n {2}(async )?function ${name}\\(`),
  );
  if (modStart > -1) {
    const modEnd = statusControlsModuleJs.indexOf('\n  }\n', modStart);
    expect(modEnd).toBeGreaterThan(modStart);
    return statusControlsModuleJs.slice(modStart, modEnd + '\n  }\n'.length);
  }
  const start = html.search(new RegExp(`\\n {6}(async )?function ${name}\\(`));
  expect(start, `function ${name} in index.html or core-status-controls.js`).toBeGreaterThan(-1);
  const end = html.indexOf('\n      }\n', start);
  expect(end).toBeGreaterThan(start);
  return html.slice(start, end + '\n      }\n'.length);
}

function extractStorage(name: string): string {
  const start = diagStorageModuleJs.search(
    new RegExp(`\\n {2}(async )?function ${name}\\(`),
  );
  expect(start, `function ${name} in panel-diag-storage.js`).toBeGreaterThan(
    -1,
  );
  const end = diagStorageModuleJs.indexOf('\n  }\n', start);
  expect(end).toBeGreaterThan(start);
  return diagStorageModuleJs.slice(start, end + '\n  }\n'.length);
}

describe('public/index.html model health & storage cleanup UI (#319)', () => {
  it('has valid JavaScript syntax in inline <script> blocks', () => {
    const scriptMatches = [
      ...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi),
    ];
    expect(scriptMatches.length).toBeGreaterThan(0);
    for (const match of scriptMatches) {
      const code = match[1] ?? '';
      if (!code.trim()) continue;
      expect(() => new vm.Script(code)).not.toThrow();
    }
    expect(() => new vm.Script(diagStorageModuleJs)).not.toThrow();
    expect(() => new vm.Script(statusControlsModuleJs)).not.toThrow();
    expect(html).toContain('/ui/modules/panel-diag-storage.js');
    expect(html).toContain('/ui/modules/core-status-controls.js');
  });

  it('matches model health routes and renders health + residency pills safely', () => {
    const dom = new JSDOM(`<!doctype html><html><body>
      <dialog id="model-picker-dialog">
        <input id="model-picker-filter" />
        <div id="model-picker-rows"></div>
      </dialog>
    </body></html>`);
    const doc = dom.window.document;
    const $ = (id: string) => doc.getElementById(id);

    const fns = [
      'findModelHealthRoute',
      'formatModelHealthBadge',
      'findLlamaSwapResidency',
      'renderModelPickerRows',
    ];
    const sandbox: Record<string, unknown> = {
      document: doc,
      $,
      ctxInfo: {
        currentModelId: 'qwen3-coder',
        availableModels: [
          { modelId: 'qwen3-coder', name: 'Qwen3 Coder', authType: 'openai' },
          { modelId: 'gpt-4o', name: 'GPT-4o', authType: 'openai' },
          { modelId: 'broken-model', name: 'Broken Model', authType: 'openai' },
          { modelId: 'no-health-model', name: 'No Health Model', authType: '' },
        ],
      },
      modelHealthRoutes: [
        {
          modelId: 'qwen3-coder',
          authType: 'openai',
          status: 'healthy',
          outputTokensPerSec: 86.4,
          ttftP50Ms: 240,
        },
        {
          modelId: 'gpt-4o',
          authType: 'openai',
          status: 'degraded',
          ttftP50Ms: 1450,
          errorRate: 0.15,
          note: 'high latency',
        },
        {
          modelId: 'broken-model',
          authType: 'openai',
          status: 'unhealthy',
          errorRate: 0.8,
          note: '<img src=x onerror=alert(1)>',
        },
      ],
      modelLlamaSwapModels: [
        { id: 'qwen3-coder', aliases: ['qwen3'], loaded: true },
      ],
      switchModel: () => {},
    };
    sandbox['ctx'] = new Proxy(sandbox, {
      get(target, prop) {
        return target[prop as string];
      },
      set(target, prop, value) {
        target[prop as string] = value;
        return true;
      },
    });

    vm.runInNewContext(
      fns.map(extract).join('\n') +
        fns.map((n) => `\nthis.${n} = ${n};`).join(''),
      sandbox,
    );

    (sandbox['renderModelPickerRows'] as (q: string) => void)('');
    const rows = doc.querySelectorAll('#model-picker-rows .mp-row');
    expect(rows.length).toBe(4);

    // Row 0: healthy + llama-swap loaded
    expect(rows[0]!.querySelector('.mp-residency-loaded')?.textContent).toBe(
      'loaded',
    );
    expect(rows[0]!.querySelector('.mp-health-healthy')?.textContent).toContain(
      'healthy',
    );
    expect(rows[0]!.querySelector('.mp-health-healthy')?.textContent).toContain(
      '86 tok/s',
    );
    expect(rows[0]!.querySelector('.mp-health-healthy')?.textContent).toContain(
      '240ms TTFT',
    );

    // Row 1: degraded with subline
    expect(
      rows[1]!.querySelector('.mp-health-degraded')?.textContent,
    ).toContain('degraded');
    expect(rows[1]!.querySelector('.mp-subline')?.textContent).toContain(
      '15% error rate',
    );
    expect(rows[1]!.querySelector('.mp-subline')?.textContent).toContain(
      'high latency',
    );

    // Row 2: unhealthy escapes untrusted note via textContent (zero injected <img>)
    expect(
      rows[2]!.querySelector('.mp-health-unhealthy')?.textContent,
    ).toContain('unhealthy');
    expect(rows[2]!.querySelector('img')).toBeNull();
    expect(rows[2]!.querySelector('.mp-subline')?.textContent).toContain(
      '<img src=x onerror=alert(1)>',
    );

    // Row 3: degrades silently when no health or residency entry matches
    expect(rows[3]!.querySelector('.mp-badges')).toBeNull();
  });

  it('renders Diagnostics storage inventory and cleanup results safely', () => {
    const dom = new JSDOM(`<!doctype html><html><body>
      <section id="daemon-storage" hidden>
        <div id="daemon-storage-summary"></div>
        <div id="daemon-storage-dirs"></div>
        <div id="daemon-storage-meta"></div>
        <div id="daemon-cleanup-result"></div>
      </section>
    </body></html>`);
    const doc = dom.window.document;
    const $ = (id: string) => doc.getElementById(id);

    const fns = [
      'canUseDaemonStorageCleanup',
      'syncDaemonStorageCard',
      'formatStorageBytes',
      'formatStorageTimestamp',
      'renderDaemonStorageData',
      'renderDaemonCleanupResult',
    ];
    const capsObj = {
      remoteControl: { daemonStorageCleanup: true, ownerScope: true },
    };
    const sandbox: Record<string, unknown> = {
      document: doc,
      $,
      caps: capsObj,
      ctx: {
        get caps() {
          return capsObj;
        },
      },
    };
    vm.runInNewContext(
      fns.map(extractStorage).join('\n') +
        fns.map((n) => `\nthis.${n} = ${n};`).join(''),
      sandbox,
    );

    (sandbox['syncDaemonStorageCard'] as () => void)();
    expect($('daemon-storage')!.hidden).toBe(false);

    const formatBytes = sandbox['formatStorageBytes'] as (b: number) => string;
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1536)).toBe('1.5 KiB');
    expect(formatBytes(10 * 1024 * 1024)).toBe('10.0 MiB');
    expect(formatBytes(2 * 1024 * 1024 * 1024)).toBe('2.00 GiB');

    (sandbox['renderDaemonStorageData'] as (inv: unknown, st: unknown) => void)(
      {
        truncated: false,
        topLevelDirs: [
          { name: 'projects', exists: true, bytes: 10_485_760, files: 12 },
          { name: 'updates', exists: true, bytes: 2_097_152, files: 3 },
          { name: 'missing', exists: false, bytes: 0, files: 0 },
        ],
        largeTranscripts: [{ path: '/a.jsonl', bytes: 60_000_000, mtimeMs: 1 }],
        reclaimableSummary: {
          topLevelDirsBytes: 12_582_912,
          reclaimableWorktreeBytes: 4_194_304,
          totalWorktreeBytes: 8_388_608,
          worktreeCount: 2,
          inUseWorktreeCount: 1,
          largeTranscriptsBytes: 60_000_000,
          backupBytes: 1_048_576,
        },
      },
      {
        categories: ['tool-results', 'updates', 'agent-worktrees'],
        cleanupStatus: {
          enabled: true,
          running: false,
          intervalMs: 86_400_000,
          lastRun: {
            reason: 'manual',
            startedAt: '2026-12-22T00:00:00.000Z',
            finishedAt: '2026-12-22T00:00:02.000Z',
            durationMs: 2000,
            totalRemoved: 5,
            totalReclaimedBytes: 3_145_728,
            totalErrors: 0,
          },
        },
      },
    );

    expect($('daemon-storage-summary')!.textContent).toContain('12.0 MiB');
    expect($('daemon-storage-summary')!.textContent).toContain('4.0 MiB');
    expect($('daemon-storage-summary')!.textContent).toContain(
      'large transcripts: 1',
    );
    expect(doc.querySelectorAll('.storage-dir-row').length).toBe(2);
    expect($('daemon-storage-meta')!.textContent).toContain('5 removed');
    expect($('daemon-storage-meta')!.textContent).toContain(
      '3.0 MiB reclaimed',
    );

    (sandbox['renderDaemonCleanupResult'] as (r: unknown) => void)({
      cleanup: {
        dryRun: true,
        totalRemoved: 3,
        totalReclaimedBytes: 1_048_576,
        totalErrors: 0,
        categories: [
          {
            category: 'tool-results',
            removed: 3,
            reclaimedBytes: 1_048_576,
            errors: 0,
          },
        ],
      },
    });
    expect($('daemon-cleanup-result')!.textContent).toContain(
      'Dry-run preview: 3 items would be removed, 1.0 MiB reclaimable',
    );
  });
});
