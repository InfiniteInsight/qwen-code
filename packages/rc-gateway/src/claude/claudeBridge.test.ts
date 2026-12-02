/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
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
import { PassThrough } from 'node:stream';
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
import { ClaudeBridge, readClaudeSyncState } from './claudeBridge.js';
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

function createFakeClaudeProcess() {
  const proc = new EventEmitter() as unknown as ChildProcess & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    killed: boolean;
    kill: ReturnType<typeof vi.fn>;
  };
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.killed = false;
  proc.kill = vi.fn(() => {
    proc.killed = true;
    return true;
  });
  const receivedLines: Array<Record<string, unknown>> = [];
  let buf = '';
  proc.stdin.setEncoding('utf8');
  proc.stdin.on('data', (chunk: string) => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) {
        try {
          receivedLines.push(JSON.parse(line) as Record<string, unknown>);
        } catch {
          // ignore
        }
      }
    }
  });
  const sendOut = (obj: Record<string, unknown>) => {
    proc.stdout.write(`${JSON.stringify(obj)}\n`);
  };
  return { proc, receivedLines, sendOut };
}

describe('Live ClaudeBridge stream-json (#289)', () => {
  it('creates a new Claude session, streams deltas/tools, updates usage, and writes sync marker', async () => {
    const base = await makeClaudeStore();
    const rcDir = join(base, 'rc');
    const syncDir = join(rcDir, 'claude-sync');
    const fake = createFakeClaudeProcess();
    const spawnCalls: string[][] = [];

    const bridge = new ClaudeBridge({
      homeDir: base,
      claudeBin: '/usr/local/bin/claude',
      defaultWorkspaceCwd: '/home/evan/work',
      syncDir,
      idleWorkerMs: 0,
      syncPollMs: 0,
      spawnFn: ((_cmd: string, args: string[]) => {
        spawnCalls.push(args);
        return fake.proc;
      }) as unknown as typeof import('node:child_process').spawn,
    });

    const created = await bridge.createOrAttachSession({
      workspaceCwd: '/home/evan/work',
    });
    expect(bridge.ownsSession(created.sessionId)).toBe(true);

    const streamed: Array<{ type: string; data: Record<string, unknown> }> = [];
    const ac = new AbortController();
    const subDone = (async () => {
      for await (const ev of bridge.subscribeEvents(created.sessionId, {
        signal: ac.signal,
      })) {
        streamed.push({
          type: ev.type,
          data: ev.data as unknown as Record<string, unknown>,
        });
        if (ev.type === 'turn_complete') {
          ac.abort();
        }
      }
    })();

    // Give subscribeEvents a tick to register its subscriber before prompting.
    await new Promise((r) => setTimeout(r, 10));

    const promptPromise = bridge.prompt(created.sessionId, {
      prompt: 'Say hello',
    });

    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]).toContain('--session-id');
    expect(spawnCalls[0]).toContain(created.sessionId);

    fake.sendOut({
      type: 'system',
      subtype: 'hook_started',
      session_id: created.sessionId,
    });
    fake.sendOut({
      type: 'system',
      subtype: 'init',
      session_id: created.sessionId,
      model: 'claude-opus-5-5',
      permissionMode: 'default',
      slash_commands: ['compact', 'review'],
      skills: ['review'],
      mcp_servers: [{ name: 'rea', status: 'connected' }],
    });
    fake.sendOut({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        delta: { type: 'thinking_delta', thinking: 'Thinking...' },
      },
    });
    fake.sendOut({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        delta: { type: 'text_delta', text: 'Hello!' },
      },
    });
    fake.sendOut({
      type: 'assistant',
      message: {
        model: 'claude-opus-5-5',
        content: [
          { type: 'thinking', thinking: 'Thinking...' },
          { type: 'text', text: 'Hello!' },
          {
            type: 'tool_use',
            id: 't1',
            name: 'Bash',
            input: { command: 'echo hi' },
          },
        ],
      },
    });
    fake.sendOut({
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 't1',
            content: 'hi',
            is_error: false,
          },
        ],
      },
    });
    fake.sendOut({
      type: 'result',
      subtype: 'success',
      is_error: false,
      stop_reason: 'end_turn',
      usage: {
        input_tokens: 120,
        output_tokens: 30,
        cache_read_input_tokens: 50,
      },
    });

    const resp = await promptPromise;
    await subDone;

    expect((resp as unknown as { stopReason: string }).stopReason).toBe(
      'end_turn',
    );
    const updates = streamed
      .filter((e) => e.type === 'session_update')
      .map(
        (e) => (e.data['update'] as Record<string, unknown>)['sessionUpdate'],
      );
    // Thinking & text were streamed via stream_event and NOT duplicated by assistant.
    expect(updates).toEqual([
      'user_message_chunk',
      'agent_thought_chunk',
      'agent_message_chunk',
      'tool_call',
      'tool_call_update',
    ]);
    expect(streamed.some((e) => e.type === 'turn_complete')).toBe(true);

    const usage = await bridge.sessionContextUsage(created.sessionId);
    expect(
      (usage as unknown as { usage: { totalTokens: number } }).usage
        .totalTokens,
    ).toBe(200);

    const cmds = await bridge.sessionSupportedCommands(created.sessionId);
    expect(
      (
        cmds as unknown as { availableCommands: Array<{ name: string }> }
      ).availableCommands.map((c) => c.name),
    ).toEqual(expect.arrayContaining(['compact', 'review']));

    const sync = readClaudeSyncState(rcDir, created.sessionId);
    expect(sync).not.toBeNull();
    expect(sync!.hasActivePrompt).toBe(false);
    expect(sync!.epoch).toBeGreaterThanOrEqual(2);

    await bridge.shutdown();
  });

  it('treats result.is_error=true as turn_error even when subtype=success', async () => {
    const base = await makeClaudeStore();
    const fake = createFakeClaudeProcess();
    const bridge = new ClaudeBridge({
      homeDir: base,
      defaultWorkspaceCwd: '/home/evan/work',
      syncDir: join(base, 'sync'),
      idleWorkerMs: 0,
      syncPollMs: 0,
      spawnFn: (() =>
        fake.proc) as unknown as typeof import('node:child_process').spawn,
    });

    const p = bridge.prompt(CLAUDE_ID, { prompt: 'hi' });
    fake.sendOut({
      type: 'result',
      subtype: 'success',
      is_error: true,
      result: 'Weekly limit reached',
    });

    await expect(p).rejects.toThrow('Weekly limit reached');
    await bridge.shutdown();
  });

  it('sends control_request for set_model, set_permission_mode, and interrupt', async () => {
    const base = await makeClaudeStore();
    const fake = createFakeClaudeProcess();
    fake.proc.stdin.on('data', () => {
      // Respond to any control_request automatically.
      const last = fake.receivedLines[fake.receivedLines.length - 1];
      if (last && last['type'] === 'control_request') {
        const req = last['request'] as Record<string, unknown>;
        fake.sendOut({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: last['request_id'],
            response:
              req['subtype'] === 'set_model'
                ? { model: 'claude-sonnet-5-5' }
                : req['subtype'] === 'set_permission_mode'
                  ? { mode: req['mode'] }
                  : {},
          },
        });
      }
    });

    const bridge = new ClaudeBridge({
      homeDir: base,
      defaultWorkspaceCwd: '/home/evan/work',
      syncDir: join(base, 'sync'),
      idleWorkerMs: 0,
      syncPollMs: 0,
      spawnFn: (() =>
        fake.proc) as unknown as typeof import('node:child_process').spawn,
    });

    // Spawn worker via a turn first.
    const turn = bridge.prompt(CLAUDE_ID, { prompt: 'init' });
    fake.sendOut({
      type: 'result',
      subtype: 'success',
      is_error: false,
      num_turns: 1,
      stop_reason: 'end_turn',
      result: 'ready',
    });
    await turn;

    const mRes = await bridge.setSessionModel(CLAUDE_ID, 'sonnet');
    expect((mRes as unknown as { modelId: string }).modelId).toBe(
      'claude-sonnet-5-5',
    );

    const pRes = await bridge.setSessionApprovalMode(CLAUDE_ID, 'auto-edit');
    expect(pRes.mode).toBe('auto-edit');

    const eRes = await bridge.setSessionConfigOption(
      CLAUDE_ID,
      'reasoning_effort',
      'max',
    );
    expect(eRes.configOptions[0].currentValue).toBe('max');

    await bridge.shutdown();
  });

  it('streams externally appended laptop turns to mobile subscribers', async () => {
    const base = await makeClaudeStore();
    const bridge = new ClaudeBridge({
      homeDir: base,
      defaultWorkspaceCwd: '/home/evan/work',
      syncDir: join(base, 'sync'),
      idleWorkerMs: 0,
      syncPollMs: 50,
    });

    const received: Array<{ type: string; data: Record<string, unknown> }> = [];
    const ac = new AbortController();
    const subDone = (async () => {
      for await (const ev of bridge.subscribeEvents(CLAUDE_ID, {
        signal: ac.signal,
      })) {
        received.push({
          type: ev.type,
          data: ev.data as unknown as Record<string, unknown>,
        });
        if (ev.type === 'turn_complete') {
          ac.abort();
        }
      }
    })();

    await new Promise((r) => setTimeout(r, 30));
    const file = join(
      claudeProjectsDir(base),
      '-home-evan-work',
      `${CLAUDE_ID}.jsonl`,
    );
    await appendFile(
      file,
      `\n${JSON.stringify({
        type: 'user',
        sessionId: CLAUDE_ID,
        cwd: '/home/evan/work',
        timestamp: '2026-11-20T12:05:00.000Z',
        isSidechain: false,
        message: { role: 'user', content: 'Typed on laptop' },
      })}\n${JSON.stringify({
        type: 'assistant',
        sessionId: CLAUDE_ID,
        cwd: '/home/evan/work',
        timestamp: '2026-11-20T12:05:02.000Z',
        isSidechain: false,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Replied on laptop' }],
        },
      })}`,
      'utf8',
    );

    await subDone;
    const texts = received
      .filter((e) => e.type === 'session_update')
      .map(
        (e) =>
          (
            (e.data['update'] as Record<string, unknown>)['content'] as {
              text?: string;
            }
          )?.text,
      );
    expect(texts).toEqual(['Typed on laptop', 'Replied on laptop']);
    await bridge.shutdown();
  });

  it('ignores premature queued/empty result frames and waits for the real assistant reply', async () => {
    const base = await makeClaudeStore();
    const fake = createFakeClaudeProcess();
    const bridge = new ClaudeBridge({
      homeDir: base,
      defaultWorkspaceCwd: '/home/evan/work',
      syncDir: join(base, 'sync'),
      idleWorkerMs: 0,
      syncPollMs: 0,
      spawnFn: (() =>
        fake.proc) as unknown as typeof import('node:child_process').spawn,
    });

    const streamed: string[] = [];
    const ac = new AbortController();
    const subDone = (async () => {
      for await (const ev of bridge.subscribeEvents(CLAUDE_ID, {
        signal: ac.signal,
      })) {
        if (ev.type === 'session_update') {
          const u = (ev.data as unknown as { update: Record<string, unknown> })
            .update;
          if (u['sessionUpdate'] === 'agent_message_chunk') {
            streamed.push((u['content'] as { text: string }).text);
          }
        }
        if (ev.type === 'turn_complete') {
          ac.abort();
        }
      }
    })();
    await new Promise((r) => setTimeout(r, 10));

    const promptPromise = bridge.prompt(CLAUDE_ID, { prompt: 'Real ask' });

    // 1. Stale queued task-notification flushes with queued_turn_count: 1
    fake.sendOut({
      type: 'result',
      subtype: 'success',
      is_error: false,
      queued_turn_count: 1,
      num_turns: 0,
      result: '',
    });
    // 2. Empty 0-turn synthetic result before any assistant output
    fake.sendOut({
      type: 'result',
      subtype: 'success',
      is_error: false,
      queued_turn_count: 0,
      num_turns: 0,
      stop_reason: null,
      result: '',
    });
    // 3. Actual assistant response + final result
    fake.sendOut({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        delta: { type: 'text_delta', text: 'Real reply!' },
      },
    });
    fake.sendOut({
      type: 'result',
      subtype: 'success',
      is_error: false,
      queued_turn_count: 0,
      num_turns: 1,
      stop_reason: 'end_turn',
      result: 'Real reply!',
    });

    const res = await promptPromise;
    await subDone;
    expect((res as unknown as { stopReason: string }).stopReason).toBe(
      'end_turn',
    );
    expect(streamed).toEqual(['Real reply!']);
    expect(fake.proc.kill).not.toHaveBeenCalled();
    await bridge.shutdown();
  });

  it('does not kill the live worker on trailing metadata writes after a turn', async () => {
    const base = await makeClaudeStore();
    const fake = createFakeClaudeProcess();
    const bridge = new ClaudeBridge({
      homeDir: base,
      defaultWorkspaceCwd: '/home/evan/work',
      syncDir: join(base, 'sync'),
      idleWorkerMs: 0,
      syncPollMs: 40,
      spawnFn: (() =>
        fake.proc) as unknown as typeof import('node:child_process').spawn,
    });

    const ac = new AbortController();
    const subIter = bridge.subscribeEvents(CLAUDE_ID, { signal: ac.signal });
    const drain = (async () => {
      for await (const _ev of subIter) {
        // keep subscriber alive so diskWatcher runs
      }
    })();
    await new Promise((r) => setTimeout(r, 15));

    const turn = bridge.prompt(CLAUDE_ID, { prompt: 'hello' });
    fake.sendOut({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        delta: { type: 'text_delta', text: 'hi' },
      },
    });
    fake.sendOut({
      type: 'result',
      subtype: 'success',
      is_error: false,
      queued_turn_count: 0,
      num_turns: 1,
      stop_reason: 'end_turn',
      result: 'hi',
    });
    await turn;

    // Simulate Claude's trailing cost-state metadata flush right after result.
    const file = join(
      claudeProjectsDir(base),
      '-home-evan-work',
      `${CLAUDE_ID}.jsonl`,
    );
    await appendFile(
      file,
      `\n${JSON.stringify({ type: 'cost-state', sessionId: CLAUDE_ID, totalCostUSD: 1 })}`,
      'utf8',
    );
    await new Promise((r) => setTimeout(r, 100));

    expect(fake.proc.kill).not.toHaveBeenCalled();
    ac.abort();
    await drain;
    await bridge.shutdown();
  });
});
