/**
 * @license
 * Copyright 2025 Qwen Team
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
const agentsModuleJs = readFileSync(
  join(here, '..', 'public', 'modules', 'panel-agents.js'),
  'utf8',
);
const sessionsModuleJs = readFileSync(
  join(here, '..', 'public', 'modules', 'core-sessions.js'),
  'utf8',
);

function extract(name: string): string {
  for (const modJs of [agentsModuleJs, sessionsModuleJs]) {
    const modStart = modJs.search(
      new RegExp(`\\n {2}(async )?function ${name}\\(`),
    );
    if (modStart > -1) {
      const modEnd = modJs.indexOf('\n  }\n', modStart);
      expect(modEnd).toBeGreaterThan(modStart);
      return modJs.slice(modStart, modEnd + '\n  }\n'.length);
    }
  }
  const htmlStart = html.search(
    new RegExp(`\\n {6}(async )?function ${name}\\(`),
  );
  expect(
    htmlStart,
    `function ${name} in index.html, panel-agents.js, or core-sessions.js`,
  ).toBeGreaterThan(-1);
  const end = html.indexOf('\n      }\n', htmlStart);
  expect(end).toBeGreaterThan(htmlStart);
  return html.slice(htmlStart, end + '\n      }\n'.length);
}

function makeSandbox(opts: {
  serverSummary?: Record<string, unknown> | null;
  watchedSessionId?: string | null;
  agentsRows?: unknown[] | null;
  pastConvos?: unknown[];
  filter?: string;
  open?: boolean;
}) {
  const dom = new JSDOM(`<!doctype html><html><body>
    <span id="h1-title-text">Current Chat</span>
    <button id="global-subagents-chip" hidden>
      <span class="dot"></span><span id="global-subagents-chip-text"></span>
    </button>
    <button id="list-subagents-bar" hidden>
      <span id="list-subagents-title"></span>
      <span id="list-subagents-pills"></span>
    </button>
    <button id="more-subagents" hidden>
      <span class="lbl">All subagents</span>
      <span id="more-subagents-val"></span>
    </button>
    <div id="global-subagents-sheet" hidden>
      <strong id="global-subagents-title">Subagents</strong>
      <div id="global-subagents-body"></div>
    </div>
  </body></html>`);

  const doc = dom.window.document;
  const $ = (id: string) => doc.getElementById(id);
  const h1Text = (el: HTMLElement | null, text: string) => {
    if (el && el.textContent !== text) el.textContent = text;
  };
  const strOr = (v: unknown, fb: string) =>
    typeof v === 'string' && v.trim() ? v.trim() : fb;

  const globalSubagentsState = {
    server: opts.serverSummary ?? null,
    open: opts.open ?? false,
    filter: opts.filter ?? 'all',
    timer: null,
    reading: false,
    opener: null,
    err: '',
  };

  const fns = [
    'globalSubagentsSupported',
    'normalizeGlobalSubagentStatus',
    'isThread',
    'computeGlobalSubagentsSummary',
    'globalSubagentsChipState',
    'formatGlobalSubagentsChipLabel',
    'formatGlobalSubagentsAria',
    'formatGlobalSubagentsMoreVal',
    'renderGlobalSubagentsChrome',
    'renderGlobalSubagentsSheet',
  ];

  const sandbox: Record<string, unknown> = {
    document: doc,
    $,
    h1Text,
    strOr,
    caps: { remoteControl: { subagentsSummary: true, ownerScope: true } },
    watchedSessionId: opts.watchedSessionId ?? null,
    curDirPath: '/work/demo',
    agentsState: { rows: opts.agentsRows ?? null },
    pastConvos: opts.pastConvos ?? [],
    globalSubagentsState,
    relativeTime: () => '2 min ago',
  };
  sandbox['ctx'] = {
    get caps() {
      return sandbox['caps'];
    },
    get watchedSessionId() {
      return sandbox['watchedSessionId'];
    },
    get curDirPath() {
      return sandbox['curDirPath'];
    },
    get pastConvos() {
      return sandbox['pastConvos'];
    },
  };

  vm.runInNewContext(
    fns.map(extract).join('\n') +
      fns.map((n) => `\nthis.${n} = ${n};`).join(''),
    sandbox,
  );
  return { dom, doc, $, sandbox, globalSubagentsState };
}

describe('global subagents UI (#315)', () => {
  it('renders global status-line chip, Conversations summary bar, More row, and sheet breakdown across active/paused/completed/failed', () => {
    const { $, sandbox } = makeSandbox({
      watchedSessionId: 'parent-1',
      open: true,
      serverSummary: {
        total: 4,
        counts: { active: 1, paused: 1, completed: 1, failed: 1, cancelled: 0 },
        items: [
          {
            id: 'ag-1',
            source: 'in-process',
            status: 'active',
            name: 'Explore',
            model: 'qwen3-coder',
            sessionId: 'parent-1',
            parentSessionId: 'parent-1',
            parentTitle: 'Main Chat',
            cwd: '/work/demo',
          },
          {
            id: 'ag-2',
            source: 'thread',
            status: 'paused',
            name: 'Waiting Worker',
            sessionId: 'sub-paused',
            parentSessionId: 'parent-2',
            parentTitle: 'Other Chat',
            cwd: '/work/other',
          },
          {
            id: 'ag-3',
            source: 'thread',
            status: 'completed',
            name: 'Done Worker',
            sessionId: 'sub-done',
            parentSessionId: 'parent-2',
            parentTitle: 'Other Chat',
            cwd: '/work/other',
          },
          {
            id: 'ag-4',
            source: 'gateway',
            status: 'failed',
            name: 'Failed Worker',
            sessionId: 'sub-fail',
            parentSessionId: 'parent-1',
            parentTitle: 'Main Chat',
            cwd: '/work/demo',
          },
        ],
      },
    });

    (sandbox.renderGlobalSubagentsChrome as () => void)();

    const chip = $('global-subagents-chip')!;
    expect(chip.hidden).toBe(false);
    expect(chip.dataset.state).toBe('active');
    expect($('global-subagents-chip-text')!.textContent).toBe('1/4 subagents');
    expect(chip.getAttribute('aria-label')).toContain(
      '4 subagents total: 1 active, 1 paused, 1 completed, 1 failed',
    );

    const bar = $('list-subagents-bar')!;
    expect(bar.hidden).toBe(false);
    expect($('list-subagents-title')!.textContent).toBe('Subagents (4)');
    const pillTexts = Array.from(
      $('list-subagents-pills')!.querySelectorAll('.gsb-pill'),
    ).map((p) => p.textContent);
    expect(pillTexts).toEqual([
      '1 active',
      '1 paused',
      '1 completed',
      '1 failed',
    ]);

    expect($('more-subagents')!.hidden).toBe(false);
    expect($('more-subagents-val')!.textContent).toBe(
      '1 active · 1 paused · 1 failed',
    );

    expect($('global-subagents-title')!.textContent).toBe('Subagents (4)');
    const statNumbers = Array.from(
      $('global-subagents-body')!.querySelectorAll('.gs-stat-n'),
    ).map((el) => el.textContent);
    expect(statNumbers).toEqual(['1', '1', '1', '1']);
    expect($('global-subagents-body')!.querySelectorAll('.gs-row').length).toBe(
      4,
    );
  });

  it('merges watched session in-process roster and completed subagent threads from live parents even before server summary arrives', () => {
    const { $, sandbox } = makeSandbox({
      watchedSessionId: 'parent-1',
      serverSummary: null,
      agentsRows: [
        {
          id: 'local-1',
          toolUseId: 'tu-1',
          kind: 'agent',
          status: 'completed',
          subagentType: 'Research',
          model: 'gemini-pro',
        },
      ],
      pastConvos: [
        { sessionId: 'parent-1', title: 'Live Parent', live: true, cwd: '/w' },
        {
          sessionId: 'sub-finished',
          title: 'Finished Subthread',
          spawnedBy: 'parent-1',
          live: false,
          cwd: '/w',
        },
        {
          sessionId: 'sub-old-orphan',
          title: 'Month-old Subthread',
          spawnedBy: 'dead-parent-nov',
          live: false,
          cwd: '/w',
        },
      ],
    });

    (sandbox.renderGlobalSubagentsChrome as () => void)();

    // Includes local-1 + sub-finished (parent-1 is live), excludes sub-old-orphan.
    expect($('global-subagents-chip')!.hidden).toBe(false);
    expect($('global-subagents-chip')!.dataset.state).toBe('completed');
    expect($('global-subagents-chip-text')!.textContent).toBe('2 subagents');
    expect($('list-subagents-title')!.textContent).toBe('Subagents (2)');
  });

  it('hides status-line chip and Conversations bar when global subagent count is 0 and filters sheet rows by selected status', () => {
    const { $, sandbox, globalSubagentsState } = makeSandbox({
      serverSummary: {
        total: 0,
        counts: { active: 0, paused: 0, completed: 0, failed: 0, cancelled: 0 },
        items: [],
      },
    });
    (sandbox.renderGlobalSubagentsChrome as () => void)();
    expect($('global-subagents-chip')!.hidden).toBe(true);
    expect($('list-subagents-bar')!.hidden).toBe(true);

    // Populate failed + completed and filter to 'failed'.
    globalSubagentsState.server = {
      total: 2,
      counts: { active: 0, paused: 0, completed: 1, failed: 1, cancelled: 0 },
      items: [
        {
          id: 'f1',
          source: 'thread',
          status: 'failed',
          name: 'Boom',
          sessionId: 's1',
        },
        {
          id: 'c1',
          source: 'thread',
          status: 'completed',
          name: 'Ok',
          sessionId: 's2',
        },
      ],
    };
    globalSubagentsState.open = true;
    globalSubagentsState.filter = 'failed';
    (sandbox.renderGlobalSubagentsChrome as () => void)();

    expect($('global-subagents-chip')!.dataset.state).toBe('failed');
    expect($('global-subagents-chip-text')!.textContent).toBe('1 failed / 2');
    const rows = $('global-subagents-body')!.querySelectorAll('.gs-row');
    expect(rows.length).toBe(1);
    expect(rows[0]!.querySelector('.gs-name')!.textContent).toBe('Boom');
  });
});
