/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  archiveClaudeSessionOnDisk,
  claudeArchivedProjectsDir,
  claudeProjectsDir,
  deleteClaudeSessionOnDisk,
  findClaudeSession,
  isClaudeSessionOnDisk,
  listClaudeLiveSessions,
  listClaudeSessions,
  readClaudeTranscriptEvents,
  renameClaudeSessionOnDisk,
  unarchiveClaudeSessionOnDisk,
} from './claudeSessions.js';

/**
 * Every call passes an explicit `homeDir` into a temp store. The module's own
 * default is the real `~/.claude`, so a fixture that relied on the default
 * would read the operator's actual conversations and the suite would pass for
 * the wrong reason (and could mutate a real store if a write path is added).
 */

const ID_A = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ID_B = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';

let home = '';
afterEach(async () => {
  if (home) await rm(home, { recursive: true, force: true });
  home = '';
});

async function store(): Promise<string> {
  home = await mkdtemp(join(tmpdir(), 'rc-claude-'));
  await mkdir(claudeProjectsDir(home), { recursive: true });
  return home;
}

/** Writes one transcript at projects/<segment>/<id>.jsonl. */
async function transcript(
  base: string,
  segment: string,
  id: string,
  lines: string[],
): Promise<string> {
  const dir = join(claudeProjectsDir(base), segment);
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${id}.jsonl`);
  await writeFile(path, lines.join('\n'), 'utf8');
  return path;
}

function rec(o: Record<string, unknown>): string {
  return JSON.stringify(o);
}

/** A minimal but realistic transcript. */
function conversation(opts: {
  cwd: string;
  titles?: string[];
  firstPrompt?: string;
  ts?: string;
  sidechainPrompt?: string;
}): string[] {
  const lines = [
    rec({
      type: 'user',
      sessionId: 'sid',
      cwd: opts.cwd,
      timestamp: opts.ts ?? '2026-11-01T10:00:00.000Z',
      isSidechain: false,
      message: { role: 'user', content: opts.firstPrompt ?? 'open the gate' },
    }),
  ];
  if (opts.sidechainPrompt) {
    lines.push(
      rec({
        type: 'user',
        sessionId: 'sid',
        cwd: '/tmp/elsewhere',
        timestamp: '2026-11-01T10:01:00.000Z',
        isSidechain: true,
        message: { role: 'user', content: opts.sidechainPrompt },
      }),
    );
  }
  for (const t of opts.titles ?? []) {
    lines.push(rec({ type: 'ai-title', aiTitle: t, sessionId: 'sid' }));
  }
  lines.push(
    rec({
      type: 'assistant',
      sessionId: 'sid',
      cwd: opts.cwd,
      timestamp: '2026-11-01T10:02:00.000Z',
      isSidechain: false,
      message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
    }),
  );
  return lines;
}

describe('listClaudeSessions', () => {
  it('reads title, cwd and preview off the records', async () => {
    const base = await store();
    await transcript(
      base,
      '-home-evan-proj-a',
      ID_A,
      conversation({
        cwd: '/home/evan/proj/a',
        titles: ['First title', 'Renamed title'],
        firstPrompt: 'fix the egress guard',
      }),
    );

    const rows = await listClaudeSessions({ homeDir: base });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      engine: 'claude',
      sessionId: ID_A,
      cwd: '/home/evan/proj/a',
      title: 'Renamed title',
      titleSource: 'auto',
      preview: 'fix the egress guard',
      forks: [],
    });
    expect(rows[0].updatedAt).toBe('2026-11-01T10:02:00.000Z');
  });

  it('skips nested subagent and tool-result files, root files and memory', async () => {
    const base = await store();
    const dir = join(claudeProjectsDir(base), '-home-evan-proj-a');
    await mkdir(dir, { recursive: true });
    await transcript(
      base,
      '-home-evan-proj-a',
      ID_A,
      conversation({
        cwd: '/home/evan/proj/a',
      }),
    );
    // A transcript's own subdirectory, holding subagent + tool-result files.
    await mkdir(join(dir, ID_A, 'subagents'), { recursive: true });
    await mkdir(join(dir, ID_A, 'tool-results'), { recursive: true });
    await writeFile(
      join(dir, ID_A, 'subagents', 'agent-a1b2c3.jsonl'),
      conversation({
        cwd: '/tmp/nested',
        titles: ['should never appear'],
      }).join('\n'),
    );
    await writeFile(join(dir, ID_A, 'tool-results', 'call_1.txt'), 'blob');
    // Root-level sidecars directly under projects/, and a memory dir.
    await writeFile(
      join(claudeProjectsDir(base), 'agent-z9y8.jsonl'),
      '{"type":"user"}',
    );
    await mkdir(join(claudeProjectsDir(base), 'memory'), { recursive: true });
    await writeFile(join(claudeProjectsDir(base), 'memory', 'notes.md'), 'x');

    const rows = await listClaudeSessions({ homeDir: base });
    expect(rows.map((r) => r.sessionId)).toEqual([ID_A]);
    expect(rows[0].title).toBeUndefined();
  });

  it('reaches a title past the head window without reading the whole file', async () => {
    const base = await store();
    // One oversized first record, like a real hook or api-request-blob row,
    // followed by the records a real transcript keeps appending after it.
    const fat = rec({
      type: 'user',
      cwd: '/home/evan/proj/fat',
      timestamp: '2026-11-02T09:00:00.000Z',
      isSidechain: false,
      message: { role: 'user', content: 'x'.repeat(200 * 1024) },
    });
    await transcript(base, '-home-evan-proj-fat', ID_A, [
      fat,
      rec({ type: 'ai-title', aiTitle: 'Tail title', sessionId: 'sid' }),
      rec({
        type: 'assistant',
        cwd: '/home/evan/proj/fat',
        timestamp: '2026-11-02T09:05:00.000Z',
        isSidechain: false,
        message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
      }),
    ]);

    const rows = await listClaudeSessions({ homeDir: base });
    expect(rows).toHaveLength(1);
    expect(rows[0].title).toBe('Tail title');
    expect(rows[0].cwd).toBe('/home/evan/proj/fat');
    // The prompt itself lives inside the unread oversized record.
    expect(rows[0].preview).toBeUndefined();
    expect(rows[0].updatedAt).toBe('2026-11-02T09:05:00.000Z');
  });

  it('drops metadata carried only by a record larger than the window', async () => {
    const base = await store();
    // The bound, stated rather than hidden: a record larger than the read
    // window is never parsed, so a field that appears ONLY inside it is
    // unreachable, and fallbackCwd is what that row reports.
    const fat = rec({
      type: 'user',
      cwd: '/home/evan/proj/unreachable',
      timestamp: '2026-11-02T09:00:00.000Z',
      message: { role: 'user', content: 'y'.repeat(200 * 1024) },
    });
    await transcript(base, '-home-evan-proj-un', ID_A, [
      fat,
      rec({ type: 'ai-title', aiTitle: 'Only a title', sessionId: 'sid' }),
    ]);

    const rows = await listClaudeSessions({
      homeDir: base,
      fallbackCwd: '/fallback',
    });
    expect(rows[0].title).toBe('Only a title');
    expect(rows[0].cwd).toBe('/fallback');
    expect(rows[0].preview).toBeUndefined();
    expect(rows[0].updatedAt).not.toBe('2026-11-02T09:00:00.000Z');
  });

  it('keeps the last record when the transcript has no trailing newline', async () => {
    const base = await store();
    const path = await transcript(base, '-home-evan-proj-nl', ID_A, [
      rec({
        type: 'user',
        cwd: '/home/evan/proj/nl',
        timestamp: '2026-11-03T08:00:00.000Z',
        message: { role: 'user', content: 'hi' },
      }),
      rec({
        type: 'ai-title',
        aiTitle: 'No trailing newline',
        sessionId: 'sid',
      }),
    ]);
    // transcript() joins without a trailing newline; assert the tail record
    // still yields its title rather than being dropped as a partial line.
    expect(path).toBeTruthy();
    const rows = await listClaudeSessions({ homeDir: base });
    expect(rows[0].title).toBe('No trailing newline');
  });

  it('falls back to file mtime when no record timestamp is readable', async () => {
    const base = await store();
    await transcript(base, '-home-evan-proj-mt', ID_A, [
      rec({
        type: 'ai-title',
        aiTitle: 'titleless of timestamps',
        sessionId: 'sid',
      }),
      rec({ type: 'cost-state', sessionId: 'sid', totalCostUSD: 1 }),
    ]);
    const stamp = new Date('2026-11-04T07:06:05.000Z');
    const path = join(
      claudeProjectsDir(base),
      '-home-evan-proj-mt',
      `${ID_A}.jsonl`,
    );
    await utimes(path, stamp, stamp);

    const rows = await listClaudeSessions({ homeDir: base });
    expect(rows[0].updatedAt).toBe('2026-11-04T07:06:05.000Z');
  });

  it('never lets a sidechain row set title, cwd or preview', async () => {
    const base = await store();
    await transcript(
      base,
      '-home-evan-proj-sc',
      ID_A,
      conversation({
        cwd: '/home/evan/proj/sc',
        firstPrompt: 'the real ask',
        sidechainPrompt: 'subagent ask',
        titles: ['Parent title'],
      }),
    );
    const rows = await listClaudeSessions({ homeDir: base });
    expect(rows[0].cwd).toBe('/home/evan/proj/sc');
    expect(rows[0].preview).toBe('the real ask');
  });

  it('emits one row per session id, newest transcript winning', async () => {
    const base = await store();
    await transcript(
      base,
      '-home-evan-old',
      ID_A,
      conversation({
        cwd: '/home/evan/old',
        titles: ['Old copy'],
        ts: '2026-01-01T00:00:00.000Z',
      }),
    );
    await transcript(
      base,
      '-home-evan-new',
      ID_A,
      conversation({
        cwd: '/home/evan/new',
        titles: ['New copy'],
        ts: '2026-11-05T00:00:00.000Z',
      }),
    );
    const rows = await listClaudeSessions({ homeDir: base });
    expect(rows).toHaveLength(1);
    expect(rows[0].title).toBe('New copy');
  });

  it('filters by workspace unless includeAllWorkspaces is set', async () => {
    const base = await store();
    await transcript(base, '-a', ID_A, conversation({ cwd: '/a' }));
    await transcript(base, '-b', ID_B, conversation({ cwd: '/b' }));

    const one = await listClaudeSessions({ homeDir: base, workspaces: ['/a'] });
    expect(one.map((r) => r.sessionId)).toEqual([ID_A]);

    const all = await listClaudeSessions({
      homeDir: base,
      workspaces: ['/a'],
      includeAllWorkspaces: true,
    });
    expect(all.map((r) => r.sessionId).sort()).toEqual([ID_A, ID_B].sort());
  });

  it('uses fallbackCwd only when a transcript carries no cwd', async () => {
    const base = await store();
    await transcript(base, '-nocwd', ID_A, [
      rec({ type: 'ai-title', aiTitle: 'cwdless', sessionId: 'sid' }),
      rec({ type: 'user', message: { role: 'user', content: 'ask' } }),
    ]);
    const rows = await listClaudeSessions({
      homeDir: base,
      fallbackCwd: '/home/evan/fallback',
    });
    expect(rows[0].cwd).toBe('/home/evan/fallback');
  });

  it('honours the listing cap and tolerates an absent store', async () => {
    const base = await store();
    await transcript(base, '-a', ID_A, conversation({ cwd: '/a' }));
    await transcript(base, '-b', ID_B, conversation({ cwd: '/b' }));
    const rows = await listClaudeSessions({ homeDir: base, limit: 1 });
    expect(rows).toHaveLength(1);

    await rm(claudeProjectsDir(base), { recursive: true, force: true });
    expect(await listClaudeSessions({ homeDir: base })).toEqual([]);
  });

  it('excludes .claude-mem observer directories and cwds', async () => {
    const base = await store();
    await transcript(
      base,
      '-home-evan-proj-real',
      ID_A,
      conversation({ cwd: '/home/evan/proj/real', titles: ['Real chat'] }),
    );
    await transcript(
      base,
      '-home-evan--claude-mem-observer-sessions--170710',
      ID_B,
      conversation({
        cwd: '/home/evan/.claude-mem/observer-sessions/170710',
        titles: ['Observer noise'],
      }),
    );
    const rows = await listClaudeSessions({ homeDir: base });
    expect(rows.map((r) => r.sessionId)).toEqual([ID_A]);
  });
});

describe('isClaudeSessionOnDisk', () => {
  it('finds a depth-2 transcript and rejects foreign paths', async () => {
    const base = await store();
    await transcript(base, '-home-evan-x', ID_A, conversation({ cwd: '/x' }));
    expect(isClaudeSessionOnDisk(ID_A, base)).toBe(true);
    expect(isClaudeSessionOnDisk(ID_B, base)).toBe(false);
    // A traversal attempt must never be path-joined.
    expect(isClaudeSessionOnDisk('../../etc/passwd', base)).toBe(false);
    expect(isClaudeSessionOnDisk(ID_A, join(base, 'nope'))).toBe(false);
  });
});

describe('listClaudeLiveSessions', () => {
  it('reads the pid registry and reports liveness from /proc', async () => {
    home = await mkdtemp(join(tmpdir(), 'rc-claude-reg-'));
    const dir = join(home, 'sessions');
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, `${process.pid}.json`),
      rec({
        pid: process.pid,
        sessionId: ID_A,
        cwd: '/home/evan/live',
        kind: 'interactive',
        status: 'idle',
        startedAt: 1795802546400,
      }),
    );
    await writeFile(
      join(dir, '999999.json'),
      rec({ pid: 999999, sessionId: ID_B, cwd: '/home/evan/dead' }),
    );
    // Not a registry row: an unreadable/garbage file must be skipped.
    await writeFile(join(dir, 'junk.json'), 'not json');
    await writeFile(join(dir, 'other.key'), 'not json either');

    const rows = listClaudeLiveSessions(home);
    expect(rows).toHaveLength(2);
    const live = rows.find((r) => r.sessionId === ID_A);
    expect(live?.alive).toBe(true);
    expect(live?.cwd).toBe('/home/evan/live');
    expect(live?.kind).toBe('interactive');
    const dead = rows.find((r) => r.sessionId === ID_B);
    expect(dead?.alive).toBe(false);
    expect(listClaudeLiveSessions(join(home, 'missing'))).toEqual([]);
  });
});

describe('Claude disk lifecycle (rename, archive, unarchive, delete)', () => {
  it('appends custom-title on rename and sets titleSource to manual', async () => {
    const base = await store();
    await transcript(
      base,
      '-home-evan-proj-r',
      ID_A,
      conversation({ cwd: '/home/evan/proj/r', titles: ['Auto title'] }),
    );

    const renamed = renameClaudeSessionOnDisk(ID_A, 'Manual title', base);
    expect(renamed).toBe(true);

    const found = findClaudeSession(ID_A, base);
    expect(found?.title).toBe('Manual title');
    expect(found?.titleSource).toBe('manual');
  });

  it('moves session between active and archived stores and deletes cleanly', async () => {
    const base = await store();
    await transcript(
      base,
      '-home-evan-proj-arc',
      ID_A,
      conversation({ cwd: '/home/evan/proj/arc', titles: ['Archive me'] }),
    );
    // Also place a companion subdir next to the transcript.
    const companionDir = join(
      claudeProjectsDir(base),
      '-home-evan-proj-arc',
      ID_A,
    );
    await mkdir(join(companionDir, 'subagents'), { recursive: true });
    await writeFile(join(companionDir, 'subagents', 'agent-1.jsonl'), '{}');

    expect(archiveClaudeSessionOnDisk(ID_A, base)).toBe('archived');
    expect(archiveClaudeSessionOnDisk(ID_A, base)).toBe('already_archived');
    expect(findClaudeSession(ID_A, base)?.archived).toBe(true);
    expect(await listClaudeSessions({ homeDir: base })).toEqual([]);

    const archived = await listClaudeSessions({
      homeDir: base,
      archiveState: 'archived',
    });
    expect(archived).toHaveLength(1);
    expect(archived[0].sessionId).toBe(ID_A);
    expect(archived[0].title).toBe('Archive me');
    expect(claudeArchivedProjectsDir(base)).toContain('projects-archived');

    expect(unarchiveClaudeSessionOnDisk(ID_A, base)).toBe('unarchived');
    expect(unarchiveClaudeSessionOnDisk(ID_A, base)).toBe('already_active');
    expect(isClaudeSessionOnDisk(ID_A, base)).toBe(true);
    expect(
      await listClaudeSessions({ homeDir: base, archiveState: 'archived' }),
    ).toEqual([]);

    expect(deleteClaudeSessionOnDisk(ID_A, base)).toBe(true);
    expect(isClaudeSessionOnDisk(ID_A, base)).toBe(false);
    expect(deleteClaudeSessionOnDisk(ID_A, base)).toBe(false);
  });
});

describe('readClaudeTranscriptEvents', () => {
  it('maps user text, thinking, assistant text, tool calls, tool results, and AskUserQuestion', async () => {
    const base = await store();
    await transcript(base, '-home-evan-proj-tr', ID_A, [
      rec({
        type: 'user',
        sessionId: ID_A,
        cwd: '/home/evan/proj/tr',
        timestamp: '2026-11-10T10:00:00.000Z',
        isSidechain: false,
        message: { role: 'user', content: 'Run tests please' },
      }),
      rec({
        type: 'assistant',
        sessionId: ID_A,
        cwd: '/home/evan/proj/tr',
        timestamp: '2026-11-10T10:00:01.000Z',
        isSidechain: false,
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'Checking vitest...' },
            { type: 'text', text: 'Running the test suite.' },
            {
              type: 'tool_use',
              id: 'toolu_1',
              name: 'Bash',
              input: { command: 'npm test' },
            },
          ],
        },
      }),
      rec({
        type: 'user',
        sessionId: ID_A,
        cwd: '/home/evan/proj/tr',
        timestamp: '2026-11-10T10:00:02.000Z',
        isSidechain: false,
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_1',
              content: '3 passed',
              is_error: false,
            },
          ],
        },
      }),
      rec({
        type: 'assistant',
        sessionId: ID_A,
        cwd: '/home/evan/proj/tr',
        timestamp: '2026-11-10T10:00:03.000Z',
        isSidechain: false,
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'toolu_q',
              name: 'AskUserQuestion',
              input: {
                questions: [
                  {
                    question: 'Ship to staging?',
                    options: [
                      { label: 'Yes', description: 'Deploy now' },
                      { label: 'No' },
                    ],
                  },
                ],
              },
            },
          ],
        },
      }),
    ]);

    const parsed = readClaudeTranscriptEvents(ID_A, base);
    expect(parsed).toBeDefined();
    expect(parsed!.hasMore).toBe(false);
    const updates = parsed!.events.map(
      (e) => (e.data as { update: Record<string, unknown> }).update,
    );
    expect(updates.map((u) => u['sessionUpdate'])).toEqual([
      'user_message_chunk',
      'agent_thought_chunk',
      'agent_message_chunk',
      'tool_call',
      'tool_call_update',
      'tool_call',
      'agent_message_chunk',
    ]);
    expect(updates[0]).toMatchObject({
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'Run tests please' },
    });
    expect(updates[3]).toMatchObject({
      sessionUpdate: 'tool_call',
      toolCallId: 'toolu_1',
      title: 'Bash',
    });
    expect(updates[4]).toMatchObject({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'toolu_1',
      status: 'completed',
    });
    expect((updates[6]['content'] as { text: string }).text).toContain(
      'Ship to staging?',
    );
  });

  it('bounds huge transcripts to maxBytes and sets hasMore', async () => {
    const base = await store();
    const lines = [
      rec({
        type: 'user',
        sessionId: ID_A,
        cwd: '/x',
        timestamp: '2026-11-10T10:00:00.000Z',
        message: { role: 'user', content: 'A'.repeat(2048) },
      }),
      rec({
        type: 'assistant',
        sessionId: ID_A,
        cwd: '/x',
        timestamp: '2026-11-10T10:00:01.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'recent tail reply' }],
        },
      }),
    ];
    await transcript(base, '-x', ID_A, lines);

    const res = readClaudeTranscriptEvents(ID_A, base, { maxBytes: 512 });
    expect(res).toBeDefined();
    expect(res!.hasMore).toBe(true);
    expect(res!.events).toHaveLength(1);
    expect(
      (res!.events[0].data as { update: Record<string, unknown> }).update,
    ).toMatchObject({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'recent tail reply' },
    });
  });
});

describe('Claude metadata cache and single-flight scan (#293)', () => {
  it('coalesces parallel workspace scans and invalidates on rename/archive/unarchive/delete', async () => {
    const base = await store();
    await transcript(
      base,
      '-home-evan-a',
      ID_A,
      conversation({ cwd: '/home/evan/a', titles: ['Initial A'] }),
    );
    await transcript(
      base,
      '-home-evan-b',
      ID_B,
      conversation({ cwd: '/home/evan/b', titles: ['Initial B'] }),
    );

    const [rowsA, rowsB, rowsAll] = await Promise.all([
      listClaudeSessions({ homeDir: base, workspaces: ['/home/evan/a'] }),
      listClaudeSessions({ homeDir: base, workspaces: ['/home/evan/b'] }),
      listClaudeSessions({ homeDir: base, includeAllWorkspaces: true }),
    ]);
    expect(rowsA.map((r) => r.sessionId)).toEqual([ID_A]);
    expect(rowsB.map((r) => r.sessionId)).toEqual([ID_B]);
    expect(rowsAll).toHaveLength(2);

    // Rename updates size/mtime and invalidates metadata cache immediately.
    expect(renameClaudeSessionOnDisk(ID_A, 'Renamed A', base)).toBe(true);
    expect(findClaudeSession(ID_A, base)?.title).toBe('Renamed A');
    const afterRename = await listClaudeSessions({
      homeDir: base,
      workspaces: ['/home/evan/a'],
    });
    expect(afterRename[0]?.title).toBe('Renamed A');

    // Archive + unarchive + delete keep active/archived listings consistent.
    expect(archiveClaudeSessionOnDisk(ID_A, base)).toBe('archived');
    expect(
      await listClaudeSessions({ homeDir: base, workspaces: ['/home/evan/a'] }),
    ).toEqual([]);
    const archivedRows = await listClaudeSessions({
      homeDir: base,
      archiveState: 'archived',
      workspaces: ['/home/evan/a'],
    });
    expect(archivedRows.map((r) => r.sessionId)).toEqual([ID_A]);
    expect(archivedRows[0]?.title).toBe('Renamed A');

    expect(unarchiveClaudeSessionOnDisk(ID_A, base)).toBe('unarchived');
    expect(
      (
        await listClaudeSessions({
          homeDir: base,
          workspaces: ['/home/evan/a'],
        })
      ).map((r) => r.sessionId),
    ).toEqual([ID_A]);

    expect(deleteClaudeSessionOnDisk(ID_A, base)).toBe(true);
    expect(findClaudeSession(ID_A, base)).toBeUndefined();
    expect(
      await listClaudeSessions({ homeDir: base, workspaces: ['/home/evan/a'] }),
    ).toEqual([]);
  });
});
