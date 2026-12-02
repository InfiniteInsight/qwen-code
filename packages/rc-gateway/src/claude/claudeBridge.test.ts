/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  appendFile,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Script } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionDaemon } from '../routes/sessionCreate.js';
import {
  AntigravityBridge,
  createCompositeSessionDaemon,
} from '../antigravity/antigravityBridge.js';
import {
  CONVERSATION_ENGINES,
  isConversationEngine,
  normalizeConversationEngine,
} from '../sessions/sessionList.js';
import { ClaudeBridge } from './claudeBridge.js';
import { claudeProjectsDir, isClaudeSessionOnDisk } from './claudeSessions.js';

const CLAUDE_ID = '11111111-2222-4333-8444-555555555555';
const QWEN_ID = '22222222-3333-4444-8555-666666666666';

let home = '';
afterEach(async () => {
  if (home) await rm(home, { recursive: true, force: true });
  home = '';
});

async function makeClaudeStore(): Promise<string> {
  home = await mkdtemp(join(tmpdir(), 'rc-claude-bridge-'));
  const projDir = join(claudeProjectsDir(home), '-home-evan-work');
  await mkdir(projDir, { recursive: true });
  const lines = [
    JSON.stringify({
      type: 'user',
      sessionId: CLAUDE_ID,
      cwd: '/home/evan/work',
      timestamp: '2026-11-20T12:00:00.000Z',
      isSidechain: false,
      message: { role: 'user', content: 'Inspect the gateway' },
    }),
    JSON.stringify({
      type: 'assistant',
      sessionId: CLAUDE_ID,
      cwd: '/home/evan/work',
      timestamp: '2026-11-20T12:00:02.000Z',
      isSidechain: false,
      message: {
        role: 'assistant',
        model: 'claude-opus-5-5',
        content: [
          { type: 'thinking', thinking: 'Reading routes...' },
          { type: 'text', text: 'Gateway looks clean.' },
        ],
      },
    }),
    JSON.stringify({
      type: 'ai-title',
      aiTitle: 'Gateway inspection',
      sessionId: CLAUDE_ID,
    }),
  ];
  await writeFile(
    join(projDir, `${CLAUDE_ID}.jsonl`),
    lines.join('\n'),
    'utf8',
  );
  return home;
}

describe('ClaudeBridge', () => {
  it('hydrates transcript, context, turn index, export, rename, and host attach argv', async () => {
    const base = await makeClaudeStore();
    const bridge = new ClaudeBridge({
      homeDir: base,
      claudeBin: '/usr/local/bin/claude',
      defaultWorkspaceCwd: '/fallback',
    });

    expect(bridge.ownsSession(CLAUDE_ID)).toBe(true);
    expect(bridge.ownsSession(QWEN_ID)).toBe(false);
    expect(bridge.sessionWorkspaceCwd(CLAUDE_ID)).toBe('/home/evan/work');

    const attach = bridge.planHostAttachArgv(CLAUDE_ID);
    expect(attach).toEqual({
      sessionId: CLAUDE_ID,
      workspaceCwd: '/home/evan/work',
      linuxArgv: [
        '/usr/local/bin/claude',
        '--dangerously-skip-permissions',
        '--resume',
        CLAUDE_ID,
      ],
    });

    const restored = await bridge.resumeSession(CLAUDE_ID, {});
    expect(restored.sessionId).toBe(CLAUDE_ID);
    expect(restored.workspaceCwd).toBe('/home/evan/work');
    expect(restored.liveJournal).toHaveLength(3);
    expect((restored as unknown as { engine: string }).engine).toBe('claude');

    const page = await bridge.getSessionTranscriptPage(CLAUDE_ID, {
      limit: 10,
    });
    expect(page.events).toHaveLength(3);
    expect(page.hasMore).toBe(false);

    const turns = await bridge.getSessionTurnIndexPage(CLAUDE_ID, {
      limit: 10,
    });
    expect(turns.turns).toHaveLength(1);
    expect((turns.turns[0] as unknown as { label: string }).label).toContain(
      'Inspect the gateway',
    );

    const ctx = await bridge.sessionContext(CLAUDE_ID);
    expect(ctx.state).toMatchObject({
      models: { currentModelId: 'claude-opus-5-5' },
    });

    const md = await bridge.exportSession(CLAUDE_ID, 'markdown');
    expect(md.content).toContain('Inspect the gateway');
    expect(md.content).toContain('Gateway looks clean.');

    const renamed = await bridge.updateSessionMetadata(CLAUDE_ID, {
      displayName: 'Renamed via RC',
    });
    expect(renamed.displayName).toBe('Renamed via RC');

    bridge.evictSession(CLAUDE_ID);
    const reloaded = await bridge.sessionStatus(CLAUDE_ID);
    expect(reloaded.sessionId).toBe(CLAUDE_ID);
  });

  it('reports live sessions from ~/.claude/sessions/<pid>.json', async () => {
    const base = await makeClaudeStore();
    const sessDir = join(base, 'sessions');
    await mkdir(sessDir, { recursive: true });
    await writeFile(
      join(sessDir, `${process.pid}.json`),
      JSON.stringify({
        pid: process.pid,
        sessionId: CLAUDE_ID,
        cwd: '/home/evan/work',
        kind: 'interactive',
        status: 'busy',
        updatedAt: Date.now(),
      }),
      'utf8',
    );

    const bridge = new ClaudeBridge({ homeDir: base });
    const live = await bridge.getLiveSessionsForWorkspace('/home/evan/work');
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({
      sessionId: CLAUDE_ID,
      hasActivePrompt: true,
      activeWorkState: 'active',
    });
  });
});

describe('3-engine composite SessionDaemon routing', () => {
  it('routes Claude sessions to ClaudeBridge and Qwen sessions to qwenDaemon', async () => {
    const base = await makeClaudeStore();
    const claude = new ClaudeBridge({
      homeDir: base,
      defaultWorkspaceCwd: '/home/evan/work',
    });
    const agy = new AntigravityBridge({
      agyBin: '/bin/false',
      defaultWorkspaceCwd: '/home/evan/work',
    });

    const qwenResume = vi.fn(async (sid: string) => ({
      sessionId: sid,
      workspaceCwd: '/home/evan/work',
      attached: true,
      state: {},
      liveJournal: [],
      lastEventId: 0,
      eventEpoch: 'q-epoch',
      hasActivePrompt: false,
    }));
    const qwenArchive = vi.fn(async () => ({
      archived: [QWEN_ID],
      alreadyArchived: [],
      notFound: [],
      refused: [],
    }));
    const qwenDaemon = {
      resumeSession: qwenResume,
      archiveSessionsData: qwenArchive,
      unarchiveSessionsData: vi.fn(async () => ({
        unarchived: [],
        alreadyActive: [],
        notFound: [],
        refused: [],
      })),
      deleteSessionsData: vi.fn(async () => ({
        deleted: [],
        notFound: [],
        refused: [],
      })),
      daemonEndpointForSession: vi.fn(() => undefined),
    } as unknown as SessionDaemon;

    const composite = createCompositeSessionDaemon(qwenDaemon, agy, claude);

    const cRes = await composite.resumeSession(CLAUDE_ID, {});
    expect(cRes.sessionId).toBe(CLAUDE_ID);
    expect(qwenResume).not.toHaveBeenCalled();

    const qRes = await composite.resumeSession(QWEN_ID, {});
    expect(qRes.sessionId).toBe(QWEN_ID);
    expect(qwenResume).toHaveBeenCalledWith(QWEN_ID, {});

    const ep = composite.daemonEndpointForSession?.(CLAUDE_ID);
    expect(ep?.workspaceCwd).toBe('/home/evan/work');

    const arc = await composite.archiveSessionsData?.(
      [CLAUDE_ID, QWEN_ID],
      'test-client',
    );
    expect(arc?.archived).toEqual(expect.arrayContaining([CLAUDE_ID, QWEN_ID]));

    const unarc = await composite.unarchiveSessionsData?.(
      [CLAUDE_ID],
      'test-client',
    );
    expect(unarc?.unarchived).toEqual([CLAUDE_ID]);
    expect(isClaudeSessionOnDisk(CLAUDE_ID, base)).toBe(true);

    const del = await composite.deleteSessionsData?.(
      [CLAUDE_ID],
      'test-client',
    );
    expect(del?.removed).toEqual([CLAUDE_ID]);
    expect(isClaudeSessionOnDisk(CLAUDE_ID, base)).toBe(false);
  });
});

describe('ConversationEngine registry and UI script check', () => {
  it('round-trips all three engines through registry helpers', () => {
    expect([...CONVERSATION_ENGINES]).toEqual([
      'qwen',
      'antigravity',
      'claude',
    ]);
    for (const eng of CONVERSATION_ENGINES) {
      expect(isConversationEngine(eng)).toBe(true);
      expect(normalizeConversationEngine(eng)).toBe(eng);
    }
    expect(isConversationEngine('unknown')).toBe(false);
    expect(normalizeConversationEngine('unknown')).toBe('qwen');
    expect(normalizeConversationEngine(undefined)).toBe('qwen');
  });

  it('serves valid JavaScript in public/index.html with all three engines registered', async () => {
    const htmlPath = resolve(import.meta.dirname, '../../public/index.html');
    const html = await readFile(htmlPath, 'utf8');
    expect(html).toContain("new Set(['qwen', 'antigravity', 'claude'])");
    expect(html).toContain('data-engine="claude"');

    const scriptRegex = /<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi;
    let count = 0;
    for (const match of html.matchAll(scriptRegex)) {
      const body = match[1] ?? '';
      if (!body.trim()) continue;
      count++;
      expect(() => new Script(body)).not.toThrow();
    }
    expect(count).toBeGreaterThan(0);
  });

  it('reuses cached Claude transcripts until the on-disk jsonl changes (#293)', async () => {
    const base = await makeClaudeStore();
    const bridge = new ClaudeBridge({
      homeDir: base,
      defaultWorkspaceCwd: '/home/evan/work',
    });

    const first = await bridge.getSessionTranscriptPage(CLAUDE_ID, {
      limit: 10,
    });
    const second = await bridge.getSessionTranscriptPage(CLAUDE_ID, {
      limit: 10,
    });
    expect(second.snapshot).toBe(first.snapshot);
    expect(second.events).toHaveLength(3);

    const file = join(
      claudeProjectsDir(base),
      '-home-evan-work',
      `${CLAUDE_ID}.jsonl`,
    );
    await appendFile(
      file,
      `\n${JSON.stringify({
        type: 'assistant',
        sessionId: CLAUDE_ID,
        cwd: '/home/evan/work',
        timestamp: '2026-11-20T12:00:09.000Z',
        isSidechain: false,
        message: {
          role: 'assistant',
          model: 'claude-opus-5-5',
          content: [{ type: 'text', text: 'Appended reply.' }],
        },
      })}`,
      'utf8',
    );

    const third = await bridge.getSessionTranscriptPage(CLAUDE_ID, {
      limit: 10,
    });
    expect(third.snapshot).toBe(first.snapshot);
    expect(third.events).toHaveLength(4);
  });

  it('guards warm-stream resync watermarks and clears stale daemon-dead dots in public/index.html (#293)', async () => {
    const htmlPath = resolve(import.meta.dirname, '../../public/index.html');
    const html = await readFile(htmlPath, 'utf8');
    expect(html).toContain('!slot.needsResync &&');
    expect(html).toContain('slot.bgResyncCount');
    expect(html).toContain(
      'if (daemonSessionDead.has(id)) {\n            clearSessionError(id);\n          }',
    );
    expect(html).toContain('daemonSessionDead.has(s.sessionId)');
  });
});
