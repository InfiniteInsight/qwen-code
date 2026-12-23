/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The live strip's chip state must not freeze on the wrong side when the two
 * state sources disagree: the 1 s live-state poll (the daemon's in-memory
 * truth) and the SSE-driven h1 status line. The functions are taken out of
 * public/index.html and run in a sandbox whose globals stand in for the rest
 * of the page, the way endSessionPage.test.ts checks its functions.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(here, '..', 'public', 'index.html'), 'utf8');
const moduleSources = [
  readFileSync(join(here, '..', 'public', 'modules', 'panel-agents.js'), 'utf8'),
  readFileSync(
    join(here, '..', 'public', 'modules', 'panel-runs-diag.js'),
    'utf8',
  ),
  readFileSync(
    join(here, '..', 'public', 'modules', 'core-sessions.js'),
    'utf8',
  ),
  readFileSync(
    join(here, '..', 'public', 'modules', 'core-stream.js'),
    'utf8',
  ),
  readFileSync(
    join(here, '..', 'public', 'modules', 'core-transcript.js'),
    'utf8',
  ),
  readFileSync(
    join(here, '..', 'public', 'modules', 'core-status-controls.js'),
    'utf8',
  ),
];

/** A top-level function of the page's script or extracted module, through its closing brace. */
function extract(name: string): string {
  for (const modJs of moduleSources) {
    const modStart = modJs.search(
      new RegExp(`\\n {2}(async )?function ${name}\\(`),
    );
    if (modStart > -1) {
      const end = modJs.indexOf('\n  }\n', modStart);
      expect(end).toBeGreaterThan(modStart);
      return modJs.slice(modStart, end + '\n  }\n'.length);
    }
  }
  const htmlStart = html.search(
    new RegExp(`\\n {6}(async )?function ${name}\\(`),
  );
  if (htmlStart > -1) {
    const end = html.indexOf('\n      }\n', htmlStart);
    expect(end).toBeGreaterThan(htmlStart);
    return html.slice(htmlStart, end + '\n      }\n'.length);
  }
  expect.unreachable(`function ${name} in index.html or extracted modules`);
}

/** Run the named functions in a sandbox and hand back the sandbox. */
function load(
  names: string[],
  globals: Record<string, unknown>,
): Record<string, unknown> {
  const sandbox = { ...globals } as Record<string, unknown>;
  if (!('ctx' in sandbox)) {
    sandbox['ctx'] = new Proxy(sandbox, {
      get(target, prop) {
        return target[prop as string];
      },
      set(target, prop, value) {
        target[prop as string] = value;
        return true;
      },
    });
  }
  vm.runInNewContext(
    names.map(extract).join('\n') +
      names.map((n) => `\nthis.${n} = ${n};`).join(''),
    sandbox,
  );
  return sandbox;
}

const SID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

const RANK = { off: 5, wait: 4, paused: 4, run: 3, bg: 2, idle: 1, warm: 0 };

function liveState(over: Record<string, unknown> = {}) {
  return {
    hasActivePrompt: false,
    activeWorkState: 'idle',
    isWaitingForPermission: false,
    isWaitingForUserQuestion: false,
    hasRunningBackgroundTasks: false,
    ...over,
  };
}

/**
 * A sandbox with one live session and, optionally, one warm slot for it.
 * `barState` is what the SSE-driven h1 status line claims.
 */
function sandbox(opts: {
  watched: string | null;
  barState?: string;
  liveState?: Record<string, unknown> | null;
  slot?: Record<string, unknown> | null;
}) {
  const row =
    opts.liveState === null
      ? { sessionId: SID, title: 'T', cwd: '/w', live: true }
      : {
          sessionId: SID,
          title: 'T',
          cwd: '/w',
          live: true,
          liveState: liveState(opts.liveState ?? {}),
        };
  const warmSessions = new Map();
  if (opts.slot) warmSessions.set(SID, opts.slot);
  const sb = load(
    [
      'collectStripEntries',
      'liveDotState',
      'rowStripDotState',
      'dropSessionErrorQuiet',
    ],
    {
      pastConvos: [row],
      warmSessions,
      watchedSessionId: opts.watched,
      sessionErrors: new Set<string>(),
      daemonSessionDead: new Set<string>(),
      liveStripOrder: [],
      turnOpen: false,
      daemonTurnActive: false,
      watchStreamAlive: true,
      watchedSessionTitle: '',
      watchedSessionCwd: '',
      STRIP_STATE_RANK: RANK,
      $: (id: string) =>
        id === 'h1-status' ? { dataset: { state: opts.barState } } : null,
      strOr: (v: unknown, d: string) => (typeof v === 'string' && v ? v : d),
      rowFolder: (s: { cwd?: string }) => s.cwd ?? '',
      isSessionLiveInList: () => true,
    },
  );
  return {
    sb,
    warmSessions,
    entries: sb['collectStripEntries'] as () => Array<{
      sessionId: string;
      state: string;
    }>,
  };
}

describe('the watched chip follows the poll, not a stale status line', () => {
  it('shows idle when the poll says so and the status line is stuck on run', () => {
    const { entries } = sandbox({ watched: SID, barState: 'run' });
    expect(entries().map((e) => e.state)).toEqual(['idle']);
  });

  it('shows run when the poll says so and the status line is stuck on idle', () => {
    const { entries } = sandbox({
      watched: SID,
      barState: 'idle',
      liveState: { hasActivePrompt: true },
    });
    expect(entries().map((e) => e.state)).toEqual(['run']);
  });

  it('shows wait when the poll says a permission is pending', () => {
    const { entries } = sandbox({
      watched: SID,
      barState: 'idle',
      liveState: { isWaitingForPermission: true },
    });
    expect(entries().map((e) => e.state)).toEqual(['wait']);
  });

  it('keeps paused, which only the agent sheet knows', () => {
    const { entries } = sandbox({ watched: SID, barState: 'paused' });
    expect(entries().map((e) => e.state)).toEqual(['paused']);
  });

  it('falls back to the status line when the poll has no live state', () => {
    const { entries } = sandbox({
      watched: SID,
      barState: 'run',
      liveState: null,
    });
    expect(entries().map((e) => e.state)).toEqual(['run']);
  });
});

describe('liveDotState ranks background work under an open turn', () => {
  const sb = load(['liveDotState'], {});
  const liveDotState = sb['liveDotState'] as (
    st: Record<string, unknown>,
  ) => string;

  it('keeps the combinations the verifier already pinned', () => {
    expect(
      liveDotState({ isWaitingForUserQuestion: true, hasActivePrompt: true }),
    ).toBe('wait');
    expect(
      liveDotState({
        isWaitingForPermission: true,
        hasRunningBackgroundTasks: true,
      }),
    ).toBe('wait');
    expect(liveDotState({ activeWorkState: 'active' })).toBe('run');
    expect(
      liveDotState({ hasActivePrompt: true, hasRunningBackgroundTasks: true }),
    ).toBe('run');
    expect(liveDotState({ hasRunningBackgroundTasks: true })).toBe('bg');
    expect(
      liveDotState({
        hasActivePrompt: false,
        activeWorkState: 'idle',
        hasRunningBackgroundTasks: false,
      }),
    ).toBe('idle');
    expect(liveDotState({})).toBe('idle');
  });

  it('reads purple when background tasks run with no turn open, even though activeWorkState says active', () => {
    // The daemon marks activeWorkState 'active' for holds too, so this
    // combination used to out-rank the background flag and paint blue.
    expect(
      liveDotState({
        hasActivePrompt: false,
        activeWorkState: 'active',
        hasRunningBackgroundTasks: true,
      }),
    ).toBe('bg');
  });
});

describe('a warm slot with a parked stream is reconciled by the poll too', () => {
  it('clears a stuck turnOpen even when the slot has a bgStream', () => {
    const { entries, warmSessions } = sandbox({
      watched: null,
      slot: {
        turnOpen: true,
        daemonTurnActive: true,
        bgStream: { alive: true },
        title: 'W',
        cwd: '/w',
        everConnected: true,
      },
    });
    expect(entries().map((e) => e.state)).toEqual(['idle']);
    expect((warmSessions.get(SID) as { turnOpen: boolean }).turnOpen).toBe(
      false,
    );
  });

  it('leaves a genuinely running slot alone', () => {
    const { entries } = sandbox({
      watched: null,
      liveState: { hasActivePrompt: true },
      slot: {
        turnOpen: true,
        daemonTurnActive: true,
        bgStream: { alive: true },
        title: 'W',
        cwd: '/w',
        everConnected: true,
      },
    });
    expect(entries().map((e) => e.state)).toEqual(['run']);
  });

  it('clears stuck hasPendingPermission and bgHasBgTasks when the poll says idle', () => {
    const { entries, warmSessions } = sandbox({
      watched: null,
      liveState: {
        hasActivePrompt: false,
        activeWorkState: 'idle',
        isWaitingForPermission: false,
        isWaitingForUserQuestion: false,
        hasRunningBackgroundTasks: false,
      },
      slot: {
        turnOpen: false,
        daemonTurnActive: false,
        hasPendingPermission: true,
        bgHasBgTasks: true,
        bgStream: { alive: true },
        title: 'W',
        cwd: '/w',
        everConnected: true,
      },
    });
    expect(entries().map((e) => e.state)).toEqual(['idle']);
    const slot = warmSessions.get(SID) as {
      hasPendingPermission: boolean;
      bgHasBgTasks: boolean;
    };
    expect(slot.hasPendingPermission).toBe(false);
    expect(slot.bgHasBgTasks).toBe(false);
  });
});

describe('mergeFolderRows preserves live-state for cross-workspace Antigravity rows', () => {
  it('marks an Antigravity session listed under curDirPath with liveState from its own folder', () => {
    const agyId = '11111111-2222-4333-8444-555555555555';
    const folderRows = new Map<string, unknown>([
      [
        '/w/a',
        {
          raw: [
            {
              sessionId: agyId,
              engine: 'antigravity',
              cwd: '/w/b',
              title: 'Agy Chat',
              updatedAt: '2026-12-18T10:00:00.000Z',
            },
          ],
          live: new Map(),
        },
      ],
      [
        '/w/b',
        {
          raw: [
            {
              sessionId: agyId,
              engine: 'antigravity',
              cwd: '/w/b',
              title: 'Agy Chat',
              updatedAt: '2026-12-18T10:00:00.000Z',
            },
          ],
          live: new Map([
            [
              agyId,
              {
                sessionId: agyId,
                cwd: '/w/b',
                hasActivePrompt: true,
                activeWorkState: 'active',
              },
            ],
          ]),
        },
      ],
    ]);
    const sb = load(['mergeFolderRows', 'mergeLiveSessions', 'newestFirst'], {
      folderRows,
    });
    const mergeFolderRows = sb['mergeFolderRows'] as (
      folders: string[],
    ) => Array<{
      sessionId: string;
      live?: boolean;
      liveState?: Record<string, unknown>;
    }>;
    const merged = mergeFolderRows(['/w/a', '/w/b']);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.live).toBe(true);
    expect(merged[0]?.liveState?.['hasActivePrompt']).toBe(true);
  });
});

describe('liveTickWanted keeps polling on narrow screens while the live strip is visible', () => {
  it('runs when the list is closed if the live strip or its chip is visible, and stops when neither is shown', () => {
    let stripHidden = false;
    let chipHidden = true;
    const sb = load(['liveStripVisible', 'liveTickWanted'], {
      document: { hidden: false },
      listShown: () => false,
      liveStateNoSpawn: () => true,
      token: () => 'tok',
      $: (id: string) =>
        id === 'live-strip'
          ? { hidden: stripHidden }
          : id === 'live-strip-chip'
            ? { hidden: chipHidden }
            : null,
    });
    const liveTickWanted = sb['liveTickWanted'] as () => boolean;
    expect(liveTickWanted()).toBe(true);
    stripHidden = true;
    chipHidden = false;
    expect(liveTickWanted()).toBe(true);
    chipHidden = true;
    expect(liveTickWanted()).toBe(false);
  });
});

describe('live strip and dropdown stay in sync (#304)', () => {
  it('excludes cold non-live warm sessions from collectStripEntries so they do not render gray or stale red chips', () => {
    const coldSid = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
    const warmSessions = new Map<string, unknown>([
      [
        coldSid,
        {
          turnOpen: false,
          daemonTurnActive: false,
          bgStream: { alive: true },
          title: 'Cold Chat',
          cwd: '/w',
          everConnected: true,
        },
      ],
    ]);
    const sb = load(
      [
        'collectStripEntries',
        'liveDotState',
        'rowStripDotState',
        'dropSessionErrorQuiet',
      ],
      {
        pastConvos: [
          {
            sessionId: SID,
            title: 'Live',
            cwd: '/w',
            live: true,
            liveState: liveState(),
          },
        ],
        warmSessions,
        watchedSessionId: null,
        sessionErrors: new Set([coldSid]),
        daemonSessionDead: new Set<string>(),
        liveStripOrder: [],
        turnOpen: false,
        daemonTurnActive: false,
        watchStreamAlive: false,
        watchedSessionTitle: '',
        watchedSessionCwd: '',
        STRIP_STATE_RANK: RANK,
        $: () => null,
        strOr: (v: unknown, d: string) => (typeof v === 'string' && v ? v : d),
        rowFolder: (s: { cwd?: string }) => s.cwd ?? '',
        isSessionLiveInList: (id: string) => id === SID,
      },
    );
    const entries = (
      sb['collectStripEntries'] as () => Array<{
        sessionId: string;
        state: string;
      }>
    )();
    expect(entries.map((e) => e.sessionId)).toEqual([SID]);
  });

  it('mergeFolderRows prefers the folder with the highest liveSeq instead of first-folder-wins', () => {
    const agyId = '11111111-2222-4333-8444-555555555555';
    const folderRows = new Map<string, unknown>([
      [
        '/w/a',
        {
          raw: [
            {
              sessionId: agyId,
              engine: 'antigravity',
              cwd: '/w/b',
              title: 'Agy',
              updatedAt: '2026-12-18T10:00:00.000Z',
            },
          ],
          live: new Map([
            [
              agyId,
              {
                sessionId: agyId,
                cwd: '/w/b',
                hasActivePrompt: true,
                activeWorkState: 'active',
              },
            ],
          ]),
          liveSeq: 10,
        },
      ],
      [
        '/w/b',
        {
          raw: [
            {
              sessionId: agyId,
              engine: 'antigravity',
              cwd: '/w/b',
              title: 'Agy',
              updatedAt: '2026-12-18T10:00:00.000Z',
            },
          ],
          live: new Map([
            [
              agyId,
              {
                sessionId: agyId,
                cwd: '/w/b',
                hasActivePrompt: false,
                activeWorkState: 'idle',
              },
            ],
          ]),
          liveSeq: 12,
        },
      ],
    ]);
    const sb = load(['mergeFolderRows', 'mergeLiveSessions', 'newestFirst'], {
      folderRows,
    });
    const merged = (
      sb['mergeFolderRows'] as (
        folders: string[],
      ) => Array<{ sessionId: string; liveState?: Record<string, unknown> }>
    )(['/w/a', '/w/b']);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.liveState?.['hasActivePrompt']).toBe(false);
    expect(merged[0]?.liveState?.['activeWorkState']).toBe('idle');
  });

  it('paintLiveDot matches #live-strip for watched paused/off states and patchRowLiveState repaints dropdown marks', () => {
    let paintCalls = 0;
    const dot = {
      dataset: {} as Record<string, string>,
      title: '',
      attrs: {} as Record<string, string>,
      setAttribute(k: string, v: string) {
        this.attrs[k] = v;
      },
    };
    let barState = 'paused';
    const sb = load(
      [
        'paintLiveDot',
        'liveDotState',
        'dropSessionErrorQuiet',
        'patchRowLiveState',
      ],
      {
        LIVE_DOT_WORDS: {
          wait: 'waiting on you',
          paused: 'paused',
          run: 'working',
          bg: 'background work',
          idle: 'open',
        },
        watchedSessionId: SID,
        turnOpen: false,
        daemonTurnActive: false,
        sessionErrors: new Set<string>(),
        daemonSessionDead: new Set<string>(),
        warmSessions: new Map(),
        pastConvos: [{ sessionId: SID, live: true, liveState: liveState() }],
        folderRows: new Map(),
        liveSeqNext: 1,
        paintRowMarks: () => void paintCalls++,
        $: (id: string) =>
          id === 'h1-status' ? { dataset: { state: barState } } : null,
      },
    );
    const paintLiveDot = sb['paintLiveDot'] as (
      d: typeof dot,
      s: Record<string, unknown>,
    ) => void;
    const patchRowLiveState = sb['patchRowLiveState'] as (
      sid: string,
      patch: Record<string, unknown>,
    ) => void;

    paintLiveDot(dot, { sessionId: SID, live: true, liveState: liveState() });
    expect(dot.dataset['state']).toBe('paused');

    barState = 'off';
    paintLiveDot(dot, { sessionId: SID, live: true, liveState: liveState() });
    expect(dot.dataset['state']).toBe('off');

    patchRowLiveState(SID, {
      hasActivePrompt: true,
      activeWorkState: 'active',
    });
    expect(paintCalls).toBe(1);
  });
});

describe('live chip rename persistence in UI state (#307)', () => {
  it('mergeLiveSessions prefers liveState.displayName over stale on-disk title from /rc/sessions', () => {
    const sb = load(['mergeLiveSessions'], {});
    const mergeLiveSessions = sb['mergeLiveSessions'] as (
      sessions: Array<Record<string, unknown>>,
      live: Map<string, Record<string, unknown>>,
      allLive: Map<string, Record<string, unknown>>,
    ) => Array<Record<string, unknown>>;

    const liveMap = new Map<string, Record<string, unknown>>([
      [
        SID,
        {
          sessionId: SID,
          displayName: 'Fresh Rename',
          activeWorkState: 'idle',
        },
      ],
    ]);
    const merged = mergeLiveSessions(
      [{ sessionId: SID, title: 'Stale Disk Title', cwd: '/w' }],
      liveMap,
      liveMap,
    );
    expect(merged[0]?.['title']).toBe('Fresh Rename');
  });

  it('applyRenamedTitle updates live.displayName, catalogState, bumps liveSeq, and persists watchedSessionTitle', () => {
    const liveEntry: Record<string, unknown> = {
      sessionId: SID,
      displayName: 'Old Name',
    };
    const folderEntry = {
      raw: [{ sessionId: SID, title: 'Old Name', cwd: '/w' }],
      live: new Map([[SID, liveEntry]]),
      liveSeq: 5,
    };
    const folderRows = new Map([['/w', folderEntry]]);
    const catalogRows = new Map([
      [SID, { sessionId: SID, displayName: 'Old Name', titleSource: 'auto' }],
    ]);
    const warmSessions = new Map([[SID, { title: 'Old Name' }]]);
    const pastConvos = [
      { sessionId: SID, title: 'Old Name', live: true, liveState: liveEntry },
    ];
    let persistCalls = 0;
    let shownTitle: string | null = null;
    let stripRenders = 0;

    const sb = load(['applyRenamedTitle'], {
      warmSessions,
      pastConvos,
      folderRows,
      catalogState: { rows: catalogRows },
      liveSeqNext: 10,
      watchedSessionId: SID,
      watchedSessionTitle: 'Old Name',
      persistWatch: () => void persistCalls++,
      showSessionTitle: (t: string) => {
        shownTitle = t;
      },
      renderList: () => {},
      renderLiveStrip: () => void stripRenders++,
    });

    (sb['applyRenamedTitle'] as (id: string, stored: string) => void)(
      SID,
      'New Chip Title',
    );

    expect(liveEntry['displayName']).toBe('New Chip Title');
    expect(folderEntry.liveSeq).toBe(11);
    expect(catalogRows.get(SID)).toMatchObject({
      displayName: 'New Chip Title',
      titleSource: 'manual',
    });
    expect(warmSessions.get(SID)?.title).toBe('New Chip Title');
    expect(sb['watchedSessionTitle']).toBe('New Chip Title');
    expect(persistCalls).toBe(1);
    expect(shownTitle).toBe('New Chip Title');
    expect(stripRenders).toBe(1);
  });

  it('handles session_metadata_updated in applyBackgroundFrame and updates live strip title', () => {
    const renamed: Array<[string, string]> = [];
    const sb = load(['applyBackgroundFrame'], {
      TranscriptModel: { frameStamp: () => 0 },
      applyRenamedTitle: (id: string, name: string) => {
        renamed.push([id, name]);
      },
    });
    const applyBackgroundFrame = sb['applyBackgroundFrame'] as (
      slot: Record<string, unknown>,
      ev: Record<string, unknown>,
      eventId: number,
    ) => void;
    applyBackgroundFrame(
      { sessionId: SID },
      {
        type: 'session_metadata_updated',
        data: { sessionId: SID, displayName: 'Remote Rename' },
      },
      42,
    );
    expect(renamed).toEqual([[SID, 'Remote Rename']]);
  });
});

describe('subagents sheet model rendering (#308)', () => {
  it('renders .ag-model via agentModelEl separately from agentLine1 so inline actions cannot crush it to 0px', () => {
    const mkEl = (tag: string, cls: string | null, text?: string) => {
      const children: Array<Record<string, unknown>> = [];
      return {
        tag,
        className: cls ?? '',
        textContent: text ?? '',
        dataset: {} as Record<string, string>,
        children,
        appendChild(c: Record<string, unknown>) {
          children.push(c);
          return c;
        },
      };
    };
    const sb = load(['agentLine1', 'agentModelEl'], {
      agentEl: mkEl,
      agentStateWord: () => 'running',
      agentClock: () => mkEl('span', 'ag-clock', '12s'),
      strOr: (v: unknown, d: string) => (typeof v === 'string' && v ? v : d),
    });
    const agentLine1 = sb['agentLine1'] as (v: Record<string, unknown>) => {
      children: Array<{ className: string; textContent: string }>;
    };
    const agentModelEl = sb['agentModelEl'] as (
      v: Record<string, unknown>,
    ) => { className: string; textContent: string } | null;

    const view = {
      name: 'general-purpose',
      state: 'running',
      row: { model: 'qwen3.8-flash-next-auto-fast' },
    };
    const l1 = agentLine1(view);
    expect(l1.children.some((c) => c.className === 'ag-model')).toBe(false);
    const m = agentModelEl(view);
    expect(m).toMatchObject({
      className: 'ag-model',
      textContent: 'qwen3.8-flash-next-auto-fast',
    });
    expect(
      agentModelEl({ name: 'general-purpose', state: 'running', row: {} }),
    ).toBeNull();
  });
});

describe('live strip chip order stability (#309)', () => {
  const SID_1 = '11111111-1111-4111-8111-111111111111';
  const SID_2 = '22222222-2222-4222-8222-222222222222';
  const SID_3 = '33333333-3333-4333-8333-333333333333';

  it('keeps chip order intact across warm-cache eviction, transient poll gaps, and watched switches', () => {
    const liveStripOrder: string[] = [];
    const persisted: string[][] = [];
    const warmSessions = new Map<string, Record<string, unknown>>([
      [
        SID_1,
        {
          turnOpen: false,
          daemonTurnActive: false,
          title: 'First',
          cwd: '/w',
          everConnected: true,
        },
      ],
    ]);
    const initialConvos = [
      {
        sessionId: SID_1,
        title: 'First',
        cwd: '/w',
        live: true,
        liveState: liveState(),
      },
      {
        sessionId: SID_2,
        title: 'Second',
        cwd: '/w',
        live: true,
        liveState: liveState(),
      },
      {
        sessionId: SID_3,
        title: 'Third',
        cwd: '/w',
        live: true,
        liveState: liveState(),
      },
    ];
    const sb = load(
      [
        'collectStripEntries',
        'liveDotState',
        'rowStripDotState',
        'dropSessionErrorQuiet',
        'evictWarmSession',
        'purgeRemovedSessionFromClientState',
      ],
      {
        pastConvos: initialConvos,
        warmSessions,
        warmHistory: [SID_1],
        liveStripOrder,
        LIVE_STRIP_ORDER_CAP: 120,
        persistLiveStripOrder: () => persisted.push([...liveStripOrder]),
        watchedSessionId: SID_1,
        sessionErrors: new Set<string>(),
        daemonSessionDead: new Set<string>(),
        prewarmedIds: new Set<string>(),
        folderRows: new Map(),
        catalogState: { rows: new Map() },
        rosterCounts: new Map(),
        liveSeqNext: 1,
        turnOpen: false,
        daemonTurnActive: false,
        watchStreamAlive: true,
        watchedSessionTitle: 'First',
        watchedSessionCwd: '/w',
        STRIP_STATE_RANK: RANK,
        $: () => null,
        strOr: (v: unknown, d: string) => (typeof v === 'string' && v ? v : d),
        rowFolder: (s: { cwd?: string }) => s.cwd ?? '',
        isSessionLiveInList: (id: string) =>
          (
            sb['pastConvos'] as Array<{ sessionId: string; live?: boolean }>
          ).some((c) => c.sessionId === id && c.live),
        stopBgStream: () => {},
        renderLiveStrip: () => {},
      },
    );
    const collect = sb['collectStripEntries'] as () => Array<{
      sessionId: string;
    }>;
    const evict = sb['evictWarmSession'] as (sid: string) => void;
    const purge = sb['purgeRemovedSessionFromClientState'] as (
      sid: string,
    ) => void;

    // Initial order established
    expect(collect().map((e) => e.sessionId)).toEqual([SID_1, SID_2, SID_3]);
    expect(persisted.at(-1)).toEqual([SID_1, SID_2, SID_3]);

    // Switching watched session to SID_3 and LRU-evicting SID_1 from warmSessions
    // must NOT move SID_1 to the end.
    sb['watchedSessionId'] = SID_3;
    sb['watchedSessionTitle'] = 'Third';
    evict(SID_1);
    expect(collect().map((e) => e.sessionId)).toEqual([SID_1, SID_2, SID_3]);

    // Transient poll absence of SID_2 followed by reappearance keeps SID_2 in slot 2.
    sb['pastConvos'] = initialConvos.filter((c) => c.sessionId !== SID_2);
    expect(collect().map((e) => e.sessionId)).toEqual([SID_1, SID_3]);
    sb['pastConvos'] = [initialConvos[2], initialConvos[1], initialConvos[0]];
    expect(collect().map((e) => e.sessionId)).toEqual([SID_1, SID_2, SID_3]);

    // Explicit purge (End/Archive/Delete) removes SID_2 from liveStripOrder.
    purge(SID_2);
    expect(liveStripOrder).toEqual([SID_1, SID_3]);
    expect(collect().map((e) => e.sessionId)).toEqual([SID_1, SID_3]);
  });
});

describe('continuous background live streaming & protocol-aware limits (#311)', () => {
  const SID_COLD = '44444444-4444-4444-8444-444444444444';
  const SID_LIVE = '55555555-5555-4555-8555-555555555555';

  it('uses 32 background streams over HTTPS and 3 over cleartext HTTP, and evicts cold warm slots before live strip slots', () => {
    const sbHttps = load(['maxBgStreams'], {
      location: { protocol: 'https:' },
    });
    const sbHttp = load(['maxBgStreams'], {
      location: { protocol: 'http:' },
    });
    expect((sbHttps['maxBgStreams'] as () => number)()).toBe(32);
    expect((sbHttp['maxBgStreams'] as () => number)()).toBe(3);

    const evicted: string[] = [];
    const warmSessions = new Map<string, unknown>([
      [SID_LIVE, { title: 'Live' }],
      [SID_COLD, { title: 'Cold' }],
    ]);
    const sbEvict = load(['evictOldestWarmVictim'], {
      warmSessions,
      watchedSessionId: SID,
      isSessionLiveInList: (id: string) => id === SID_LIVE,
      evictWarmSession: (id: string) => {
        evicted.push(id);
        warmSessions.delete(id);
      },
    });
    expect(
      (sbEvict['evictOldestWarmVictim'] as (ex: string) => boolean)(SID),
    ).toBe(true);
    expect(evicted).toEqual([SID_COLD]);
  });

  it('hydrates an actively running Qwen turn from Last-Event-ID: 0 instead of skipping in-flight liveJournal chunks', async () => {
    let transcriptFetched = false;
    const slot: Record<string, unknown> = {
      sessionId: SID_LIVE,
      cwd: '/w',
      model: null,
      runningToolIds: new Set<string>(),
      asstFiles: new Map(),
      needsResync: false,
      resyncing: false,
    };
    const sb = load(['resyncWarmSlotInBackground'], {
      token: () => 'tok',
      watchedSessionId: SID,
      endedOnPurpose: new Set<string>(),
      TranscriptModel: {
        createTranscriptModel: () => ({ items: [] }),
      },
      rcCall: async () => ({
        ok: true,
        status: 200,
        body: {
          sessionId: SID_LIVE,
          hasActivePrompt: true,
          lastEventId: 450,
        },
      }),
      fetch: async () => {
        transcriptFetched = true;
        return { ok: true, json: async () => ({ events: [] }) };
      },
      clearSessionError: () => {},
    });
    const ok = await (
      sb['resyncWarmSlotInBackground'] as (
        s: Record<string, unknown>,
      ) => Promise<boolean>
    )(slot);
    expect(ok).toBe(true);
    expect(transcriptFetched).toBe(false);
    expect(slot['lastSeenEventId']).toBe(0);
    expect(slot['turnOpen']).toBe(true);
    expect(slot['daemonTurnActive']).toBe(true);
  });
});

describe('subagent threads never appear in the live chip strip or prewarm cache', () => {
  const ROOT_A = '11111111-1111-4111-8111-111111111111';
  const ROOT_B = '22222222-2222-4222-8222-222222222222';
  const SUB_SPAWNED = '33333333-3333-4333-8333-333333333333';
  const SUB_LIVE_ONLY = '44444444-4444-4444-8444-444444444444';
  const SUB_WARM_ONLY = '55555555-5555-4555-8555-555555555555';
  const FORK_OF_SUB = '66666666-6666-4666-8666-666666666666';

  it('excludes subagents (by spawnedBy, liveState.parentSessionId, warmSessions, and watched) from collectStripEntries', () => {
    const folderRows = new Map<string, unknown>([
      [
        '/w',
        {
          raw: [],
          live: new Map<string, unknown>([
            [
              SUB_WARM_ONLY,
              {
                sessionId: SUB_WARM_ONLY,
                cwd: '/w',
                parentSessionId: ROOT_A,
                hasActivePrompt: true,
                activeWorkState: 'active',
              },
            ],
          ]),
        },
      ],
    ]);
    const warmSessions = new Map<string, unknown>([
      [
        SUB_SPAWNED,
        {
          turnOpen: true,
          daemonTurnActive: true,
          title: 'Subagent disk',
          cwd: '/w',
          everConnected: true,
        },
      ],
      [
        SUB_WARM_ONLY,
        {
          turnOpen: true,
          daemonTurnActive: true,
          title: 'Subagent live-only',
          cwd: '/w',
          everConnected: true,
        },
      ],
    ]);
    const pastConvos = [
      {
        sessionId: ROOT_A,
        title: 'Root A',
        cwd: '/w',
        live: true,
        liveState: liveState({
          hasActivePrompt: true,
          activeWorkState: 'active',
        }),
      },
      {
        sessionId: ROOT_B,
        title: 'Root B',
        cwd: '/w',
        live: true,
        liveState: liveState(),
      },
      {
        sessionId: SUB_SPAWNED,
        title: 'Subagent disk',
        cwd: '/w',
        spawnedBy: ROOT_A,
        live: true,
        liveState: liveState({
          hasActivePrompt: true,
          activeWorkState: 'active',
        }),
      },
      {
        sessionId: SUB_LIVE_ONLY,
        title: 'Subagent liveState',
        cwd: '/w',
        live: true,
        liveOnly: true,
        liveState: liveState({
          parentSessionId: ROOT_A,
          hasActivePrompt: true,
          activeWorkState: 'active',
        }),
      },
    ];

    const sb = load(
      [
        'isThread',
        'liveRowMeta',
        'collectStripEntries',
        'liveDotState',
        'rowStripDotState',
        'dropSessionErrorQuiet',
      ],
      {
        pastConvos,
        folderRows,
        warmSessions,
        watchedSessionId: SUB_SPAWNED,
        sessionErrors: new Set<string>(),
        daemonSessionDead: new Set<string>(),
        liveStripOrder: [SUB_SPAWNED, ROOT_A, SUB_LIVE_ONLY, ROOT_B],
        turnOpen: true,
        daemonTurnActive: true,
        watchStreamAlive: true,
        watchedSessionTitle: 'Subagent disk',
        watchedSessionCwd: '/w',
        STRIP_STATE_RANK: RANK,
        $: () => null,
        strOr: (v: unknown, d: string) => (typeof v === 'string' && v ? v : d),
        rowFolder: (s: { cwd?: string }) => s.cwd ?? '',
        isSessionLiveInList: () => true,
      },
    );

    const entries = (
      sb['collectStripEntries'] as () => Array<{ sessionId: string }>
    )();
    expect(entries.map((e) => e.sessionId)).toEqual([ROOT_A, ROOT_B]);
  });

  it('still shows a watched fork (even a fork of a subagent carrying spawnedBy)', () => {
    const sb = load(
      [
        'isThread',
        'liveRowMeta',
        'collectStripEntries',
        'liveDotState',
        'rowStripDotState',
        'dropSessionErrorQuiet',
      ],
      {
        pastConvos: [
          {
            sessionId: ROOT_A,
            title: 'Root A',
            cwd: '/w',
            live: true,
            liveState: liveState(),
          },
          {
            sessionId: FORK_OF_SUB,
            title: 'Fork of subagent',
            cwd: '/w',
            parentSessionId: SUB_SPAWNED,
            spawnedBy: ROOT_A,
            live: true,
            liveState: liveState(),
          },
        ],
        folderRows: new Map(),
        warmSessions: new Map(),
        watchedSessionId: FORK_OF_SUB,
        sessionErrors: new Set<string>(),
        daemonSessionDead: new Set<string>(),
        liveStripOrder: [],
        turnOpen: false,
        daemonTurnActive: false,
        watchStreamAlive: true,
        watchedSessionTitle: 'Fork of subagent',
        watchedSessionCwd: '/w',
        STRIP_STATE_RANK: RANK,
        $: () => null,
        strOr: (v: unknown, d: string) => (typeof v === 'string' && v ? v : d),
        rowFolder: (s: { cwd?: string }) => s.cwd ?? '',
        isSessionLiveInList: () => true,
      },
    );
    const entries = (
      sb['collectStripEntries'] as () => Array<{ sessionId: string }>
    )();
    expect(entries.map((e) => e.sessionId)).toEqual([ROOT_A, FORK_OF_SUB]);
  });

  it('skips subagent threads in prewarmLiveStripSessions', () => {
    const warmSessions = new Map<string, unknown>();
    const prewarmedIds = new Set<string>();
    const sb = load(['isThread', 'prewarmLiveStripSessions'], {
      watchedSessionId: ROOT_A,
      token: () => 'tok',
      pastConvos: [
        { sessionId: ROOT_A, title: 'Root A', cwd: '/w', live: true },
        { sessionId: ROOT_B, title: 'Root B', cwd: '/w', live: true },
        {
          sessionId: SUB_SPAWNED,
          title: 'Sub disk',
          cwd: '/w',
          spawnedBy: ROOT_A,
          live: true,
        },
        {
          sessionId: SUB_LIVE_ONLY,
          title: 'Sub live',
          cwd: '/w',
          live: true,
          liveState: liveState({ parentSessionId: ROOT_A }),
        },
      ],
      warmSessions,
      prewarmedIds,
      WARM_SESSION_CAP: 8,
      evictOldestWarmVictim: () => false,
      TranscriptModel: { createTranscriptModel: () => ({ items: [] }) },
      strOr: (v: unknown, d: string) => (typeof v === 'string' && v ? v : d),
      rowFolder: (s: { cwd?: string }) => s.cwd ?? '',
      startBackgroundWarmStream: () => {},
      resyncWarmSlotInBackground: () => Promise.resolve(true),
    });

    (sb['prewarmLiveStripSessions'] as () => void)();
    expect([...warmSessions.keys()]).toEqual([ROOT_B]);
    expect([...prewarmedIds]).toEqual([ROOT_B]);
  });
});
