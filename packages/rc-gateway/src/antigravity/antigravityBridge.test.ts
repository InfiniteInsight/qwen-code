/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import Database from 'better-sqlite3';
import {
  AntigravityBridge,
  createCompositeSessionDaemon,
  readAntigravitySyncState,
  type AcpProcessLike,
} from './antigravityBridge.js';
import type { SessionDaemon } from '../daemonPool.js';

const EXISTING_SID = 'fb2aae06-b77d-4031-b3a1-f4fc2fc228fc';
const CREATED_SID = '774280df-7926-4a95-b274-e7bff6ee0d58';

class FakeAcpProcess extends EventEmitter implements AcpProcessLike {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  extraTurns: Array<{ user: string; agent: string }> = [];
  promptCalls: Array<Record<string, unknown>> = [];

  constructor(extraTurns: Array<{ user: string; agent: string }> = []) {
    super();
    this.extraTurns = extraTurns;
    const rl = createInterface({ input: this.stdin });
    rl.on('line', (line) => {
      const msg = JSON.parse(line) as {
        id: number;
        method: string;
        params?: Record<string, unknown>;
      };
      this.handleRequest(msg);
    });
  }

  private send(obj: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify(obj)}\n`);
  }

  private handleRequest(msg: {
    id: number;
    method: string;
    params?: Record<string, unknown>;
  }): void {
    switch (msg.method) {
      case 'initialize':
        this.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentInfo: { name: 'Antigravity ACP Server', version: '1.5.18' },
          },
        });
        break;
      case 'session/new':
        this.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: CREATED_SID,
            models: {
              currentModelId: 'gemini-4-neon-high',
              availableModels: [
                {
                  modelId: 'gemini-4-neon-high',
                  name: 'Gemini 4 Neon (High)',
                },
              ],
            },
            modes: {
              currentModeId: 'default',
              availableModes: [
                { id: 'default', name: 'Default' },
                { id: 'accept-edits', name: 'Accept edits' },
                { id: 'auto', name: 'Auto' },
                { id: 'plan', name: 'Plan' },
              ],
            },
            configOptions: [
              {
                id: 'thought_level',
                name: 'Thinking Level',
                currentValue: 'high',
                options: [
                  { value: 'low', name: 'Low' },
                  { value: 'medium', name: 'Medium' },
                  { value: 'high', name: 'High' },
                  { value: 'xhigh', name: 'Extra' },
                ],
              },
            ],
          },
        });
        break;
      case 'session/load': {
        const sid = String(msg.params?.['sessionId'] ?? '');
        this.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text: 'Hello Antigravity' },
            },
          },
        });
        this.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Hi from Antigravity!' },
            },
          },
        });
        for (const t of this.extraTurns) {
          this.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: t.user },
              },
            },
          });
          this.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: t.agent },
              },
            },
          });
        }
        this.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: sid,
            models: {
              currentModelId: 'gemini-4-neon-high',
              availableModels: [
                {
                  modelId: 'gemini-4-neon-high',
                  name: 'Gemini 4 Neon (High)',
                },
                { modelId: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
              ],
            },
            modes: {
              currentModeId: 'default',
              availableModes: [
                { id: 'default', name: 'Default' },
                { id: 'accept-edits', name: 'Accept edits' },
                { id: 'auto', name: 'Auto' },
              ],
            },
            configOptions: [
              {
                id: 'thought_level',
                name: 'Thinking Level',
                currentValue: 'high',
                options: [
                  { value: 'low', name: 'Low' },
                  { value: 'high', name: 'High' },
                ],
              },
            ],
          },
        });
        break;
      }
      case 'session/prompt': {
        this.promptCalls.push(msg.params ?? {});
        const sid = String(msg.params?.['sessionId'] ?? '');
        this.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'agent_thought_chunk',
              content: { type: 'text', text: 'Thinking carefully...' },
            },
          },
        });
        this.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Here is my streamed reply.' },
            },
          },
        });
        this.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { stopReason: 'end_turn' },
        });
        break;
      }
      case 'session/set_model':
      case 'session/set_mode':
      case 'session/set_config_option':
      case 'session/cancel':
      case 'session/close':
        this.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {},
        });
        break;
      default:
        this.send({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: `Unknown method ${msg.method}` },
        });
    }
  }

  kill(): boolean {
    this.emit('exit', 0, null);
    return true;
  }
}

describe('AntigravityBridge & createCompositeSessionDaemon', () => {
  let appDataDir: string;
  let rcDir: string;
  let bridge: AntigravityBridge;
  let extraTurnsOnDisk: Array<{ user: string; agent: string }>;
  let spawnedCount: number;

  beforeEach(() => {
    appDataDir = mkdtempSync(join(tmpdir(), 'rc-agy-bridge-'));
    rcDir = mkdtempSync(join(tmpdir(), 'rc-agy-rcdir-'));
    extraTurnsOnDisk = [];
    spawnedCount = 0;
    mkdirSync(join(appDataDir, 'conversations'), { recursive: true });
    writeFileSync(
      join(appDataDir, 'conversations', `${EXISTING_SID}.db`),
      'sqlite',
    );
    const db = new Database(join(appDataDir, 'conversation_summaries.db'));
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        preview TEXT NOT NULL DEFAULT '',
        step_count INTEGER NOT NULL DEFAULT 0,
        last_modified_time TIMESTAMP NOT NULL,
        workspace_uris TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT '',
        agent_name TEXT NOT NULL DEFAULT '',
        parent_conversation_id TEXT NOT NULL DEFAULT ''
      );
    `);
    db.prepare(
      `INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time, workspace_uris
      ) VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      EXISTING_SID,
      'Existing Antigravity Chat',
      'Hello Antigravity',
      4,
      '2026-11-27 21:29:05.000+00:00',
      JSON.stringify(['file:///home/evan/projects/Claude-Remote-Rescue']),
    );
    db.close();

    bridge = new AntigravityBridge({
      agyBin: '/home/evan/.local/bin/agy',
      appDataDir,
      rcDir,
      diskWatchPollMs: 40,
      defaultWorkspaceCwd: '/home/evan/projects/Claude-Remote-Rescue',
      spawnProcess: () => {
        spawnedCount++;
        return new FakeAcpProcess([...extraTurnsOnDisk]);
      },
    });
  });

  afterEach(async () => {
    await bridge.stop();
    rmSync(appDataDir, { recursive: true, force: true });
    rmSync(rcDir, { recursive: true, force: true });
  });

  it('resumes an existing Antigravity session and replays history into liveJournal', async () => {
    const restored = await bridge.resumeSession(EXISTING_SID, {
      workspaceCwd: '/home/evan/projects/Claude-Remote-Rescue',
    });
    expect(restored.sessionId).toBe(EXISTING_SID);
    expect(restored.liveJournal).toHaveLength(2);
    expect(restored.lastEventId).toBe(2);
    expect(restored.liveJournal?.[0]).toMatchObject({
      id: 1,
      type: 'session_update',
      data: {
        sessionId: EXISTING_SID,
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'Hello Antigravity' },
        },
      },
    });

    const ctx = (await bridge.sessionContext(EXISTING_SID)) as unknown as {
      state: {
        models: { currentModelId: string };
        modes: { availableModes: Array<{ id: string }> };
        configOptions: Array<{ id: string }>;
      };
    };
    expect(ctx.state.models.currentModelId).toBe('gemini-4-neon-high');
    // accept-edits mapped to auto-edit for Qwen RC UI compatibility
    expect(ctx.state.modes.availableModes.map((m) => m.id)).toContain(
      'auto-edit',
    );
    // reasoning_effort alias synthesized from thought_level
    expect(ctx.state.configOptions.map((c) => c.id)).toContain(
      'reasoning_effort',
    );
  });

  it('leaves a session ended on purpose ended: reads do not load it, a resume does (#294)', async () => {
    const cwd = '/home/evan/projects/Claude-Remote-Rescue';
    await bridge.resumeSession(EXISTING_SID, { workspaceCwd: cwd });
    await bridge.closeSession(EXISTING_SID);
    const spawnsAfterClose = spawnedCount;

    // A status poll or a context read used to load it straight back.
    await expect(bridge.sessionStatus(EXISTING_SID)).rejects.toMatchObject({
      name: 'UnknownSessionError',
    });
    await expect(bridge.sessionContext(EXISTING_SID)).rejects.toMatchObject({
      name: 'UnknownSessionError',
    });
    const stream = bridge.subscribeEvents(EXISTING_SID);
    await expect(stream.next()).rejects.toMatchObject({
      name: 'UnknownSessionError',
    });
    expect(spawnedCount).toBe(spawnsAfterClose);

    // The resume the gateway lets through (a tap) brings it back.
    await bridge.resumeSession(EXISTING_SID, { workspaceCwd: cwd });
    await expect(bridge.sessionStatus(EXISTING_SID)).resolves.toMatchObject({
      sessionId: EXISTING_SID,
    });
  });

  it('after a gateway restart, takes the ended record from the gateway (#294)', async () => {
    await bridge.stop();
    const ended = new Set([EXISTING_SID]);
    bridge = new AntigravityBridge({
      agyBin: '/home/evan/.local/bin/agy',
      appDataDir,
      rcDir,
      diskWatchPollMs: 40,
      defaultWorkspaceCwd: '/home/evan/projects/Claude-Remote-Rescue',
      spawnProcess: () => {
        spawnedCount++;
        return new FakeAcpProcess([...extraTurnsOnDisk]);
      },
      endedSessions: { has: (id) => ended.has(id) },
    });
    await expect(bridge.sessionStatus(EXISTING_SID)).rejects.toMatchObject({
      name: 'UnknownSessionError',
    });
    // Loaded again by a resume, it reads normally even before the gateway
    // forgets the end (the route clears it only once the resume answered).
    await bridge.resumeSession(EXISTING_SID, {
      workspaceCwd: '/home/evan/projects/Claude-Remote-Rescue',
    });
    await expect(bridge.sessionStatus(EXISTING_SID)).resolves.toMatchObject({
      sessionId: EXISTING_SID,
    });
  });

  it('creates a new Antigravity session, streams prompt updates, and switches model/mode/thinking level', async () => {
    const qwenFallback = {
      async createOrAttachSession() {
        return {
          sessionId: 'qwen-1',
          workspaceCwd: '/tmp',
          attached: false,
        };
      },
    } as unknown as SessionDaemon;
    const composite = createCompositeSessionDaemon(qwenFallback, bridge);

    // Engine=qwen routes to qwenDaemon
    const qwenSession = await composite.createOrAttachSession({ cwd: '/tmp' });
    expect(qwenSession.sessionId).toBe('qwen-1');

    // Engine=antigravity routes to AntigravityBridge
    const agySession = await composite.createOrAttachSession({
      cwd: '/home/evan/projects/Claude-Remote-Rescue',
      engine: 'antigravity',
    } as Parameters<SessionDaemon['createOrAttachSession']>[0]);
    expect(agySession.sessionId).toBe(CREATED_SID);
    expect(bridge.ownsSession(CREATED_SID)).toBe(true);

    // Subscribe from event 0 and run a prompt
    const abort = new AbortController();
    const gen = composite.subscribeEvents(CREATED_SID, {
      fromEventId: 0,
      signal: abort.signal,
    });

    const firstFrame = await gen.next();
    expect(firstFrame.value).toMatchObject({
      type: 'replay_complete',
      data: { replayedCount: 0 },
    });

    const framesSeen: string[] = [];
    const promptRes = await composite.prompt(
      CREATED_SID,
      { prompt: [{ type: 'text', text: 'Test prompt' }] },
      undefined,
      undefined,
      (t) => framesSeen.push(t),
    );
    expect(promptRes.stopReason).toBe('end_turn');
    expect(framesSeen).toContain('session_update');

    const userEcho = await gen.next();
    const thoughtFrame = await gen.next();
    const replyFrame = await gen.next();
    const turnComplete = await gen.next();
    expect(userEcho.value?.type).toBe('session_update');
    expect(thoughtFrame.value?.type).toBe('session_update');
    expect(replyFrame.value?.type).toBe('session_update');
    expect(turnComplete.value?.type).toBe('turn_complete');

    // Model, approval mode, and reasoning effort updates
    await composite.setSessionModel(CREATED_SID, 'claude-opus-5-5');
    await composite.setSessionApprovalMode(CREATED_SID, 'auto-edit');
    await composite.setSessionConfigOption?.(
      CREATED_SID,
      'reasoning_effort',
      'low',
    );
    abort.abort();

    // Host attach argv for "Open in WSL tab"
    expect(bridge.planHostAttachArgv(CREATED_SID)).toEqual({
      sessionId: CREATED_SID,
      workspaceCwd: '/home/evan/projects/Claude-Remote-Rescue',
      linuxArgv: [
        '/home/evan/.local/bin/agy',
        '--dangerously-skip-permissions',
        '--resume',
        CREATED_SID,
      ],
    });

    // Supported commands include Antigravity built-in slash commands and skills
    const cmds = (await composite.sessionSupportedCommands(
      CREATED_SID,
    )) as unknown as {
      availableCommands: Array<{ name: string }>;
      availableSkills: Array<{ name: string }>;
    };
    expect(cmds.availableCommands.map((c) => c.name)).toEqual(
      expect.arrayContaining(['goal', 'compact', 'plan', 'boost']),
    );

    // Sync state marker was written for host-terminal hot-reload and carries turnId
    const syncState = readAntigravitySyncState(rcDir, CREATED_SID);
    expect(syncState).toBeDefined();
    expect(syncState?.sessionId).toBe(CREATED_SID);
    expect(syncState?.epoch).toBeGreaterThanOrEqual(2);
    expect(syncState?.hasActivePrompt).toBe(false);
    expect(typeof syncState?.turnId).toBe('string');

    const turnStatus = await composite.getCurrentSessionTurn(CREATED_SID);
    expect(turnStatus.promptId).toBe(syncState?.turnId);
    expect(
      (turnComplete.value?.data as { turnId?: string } | undefined)?.turnId,
    ).toBe(syncState?.turnId);
  });

  it('tracks pending permissions, pending questions, and live-state waiting/clientCount flags', async () => {
    let latestProc: FakeAcpProcess | undefined;
    const permBridge = new AntigravityBridge({
      agyBin: '/home/evan/.local/bin/agy',
      appDataDir,
      rcDir,
      defaultWorkspaceCwd: '/home/evan/projects/Claude-Remote-Rescue',
      spawnProcess: () => {
        latestProc = new FakeAcpProcess();
        return latestProc;
      },
    });
    const qwenFallback = {} as unknown as SessionDaemon;
    const composite = createCompositeSessionDaemon(qwenFallback, permBridge);

    try {
      await composite.resumeSession(EXISTING_SID, {
        workspaceCwd: '/home/evan/projects/Claude-Remote-Rescue',
      });

      // Emit an inbound ACP `session/request_permission` request and an unanswered `ask_question`
      latestProc!.stdout.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 99,
          method: 'session/request_permission',
          params: {
            sessionId: EXISTING_SID,
            toolCall: {
              toolCallId: 'perm-call-1',
              kind: 'execute',
              title: 'Run shell command',
            },
            options: [
              {
                optionId: 'allow_once',
                name: 'Allow once',
                kind: 'allow_once',
              },
            ],
          },
        })}\n`,
      );
      latestProc!.stdout.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: EXISTING_SID,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'ask-call-1',
              name: 'ask_question',
              args: {
                questions: [
                  {
                    question: 'Which port?',
                    options: ['8080', '8443'],
                    is_multi_select: false,
                  },
                ],
              },
            },
          },
        })}\n`,
      );
      await new Promise<void>((r) => setTimeout(r, 20));

      const status = (await composite.sessionStatus(
        EXISTING_SID,
      )) as unknown as Record<string, unknown>;
      expect(status['isWaitingForPermission']).toBe(true);
      expect(status['isWaitingForUserQuestion']).toBe(true);
      expect(status['hasPendingPermission']).toBe(true);
      expect(status['pendingInteractionCount']).toBe(2);
      expect(status['clientCount']).toBe(1);
      expect(
        Array.isArray(status['pendingPermissions']) &&
          status['pendingPermissions'].length,
      ).toBe(1);
      expect(
        Array.isArray(status['pendingQuestions']) &&
          status['pendingQuestions'].length,
      ).toBe(1);

      const liveRows = permBridge.getLiveSessionsForWorkspace(
        '/home/evan/projects/Claude-Remote-Rescue',
      );
      expect(liveRows).toHaveLength(1);
      expect(liveRows[0]).toMatchObject({
        sessionId: EXISTING_SID,
        clientCount: 1,
        isWaitingForPermission: true,
        isWaitingForUserQuestion: true,
        hasPendingPermission: true,
        pendingInteractionCount: 2,
        activeWorkState: 'active',
      });

      const resolvedPerm = await composite.respondToSessionPermission(
        EXISTING_SID,
        'perm-call-1',
        { outcome: { outcome: 'selected', optionId: 'allow_once' } },
      );
      expect(resolvedPerm).toBe(true);

      const resolvedQ = await composite.respondToSessionPermission(
        EXISTING_SID,
        'ask-call-1',
        { outcome: { outcome: 'cancelled' } },
      );
      expect(resolvedQ).toBe(true);

      const afterStatus = (await composite.sessionStatus(
        EXISTING_SID,
      )) as unknown as Record<string, unknown>;
      expect(afterStatus['isWaitingForPermission']).toBe(false);
      expect(afterStatus['isWaitingForUserQuestion']).toBe(false);
      expect(afterStatus['hasPendingPermission']).toBe(false);
      expect(afterStatus['pendingInteractionCount']).toBe(0);

      // Emit a `usage_update` frame and verify `sessionContextUsage` reflects it
      latestProc!.stdout.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: EXISTING_SID,
            update: {
              sessionUpdate: 'usage_update',
              used: 19_344,
              size: 1_048_576,
            },
          },
        })}\n`,
      );
      await new Promise<void>((r) => setTimeout(r, 20));
      const usageRes = (await composite.sessionContextUsage(
        EXISTING_SID,
      )) as unknown as {
        usage: {
          totalTokens: number;
          contextWindowSize: number;
          isEstimated: boolean;
        };
      };
      expect(usageRes.usage).toEqual({
        totalTokens: 19_344,
        contextWindowSize: 1_048_576,
        isEstimated: false,
      });

      // Verify `listSessionArtifacts` reads `<appDataDir>/brain/<sessionId>`
      const brainDir = join(appDataDir, 'brain', EXISTING_SID);
      mkdirSync(brainDir, { recursive: true });
      writeFileSync(join(brainDir, 'plan.md'), '# Plan\n');
      writeFileSync(join(brainDir, 'plan.md.metadata.json'), '{}');
      const artifactsRes = await composite.listSessionArtifacts(EXISTING_SID);
      expect(artifactsRes.artifacts).toHaveLength(1);
      expect(artifactsRes.artifacts[0]).toMatchObject({ name: 'plan.md' });

      // Verify `deleteSessionsData` evicts in-memory session record so `ownsSession` becomes false
      const delRes = await composite.deleteSessionsData([EXISTING_SID]);
      expect(delRes.removed).toEqual([EXISTING_SID]);
      expect(permBridge.ownsSession(EXISTING_SID)).toBe(false);
    } finally {
      await permBridge.stop();
    }
  });

  it('detects external SQLite writes from a WSL tab and streams new turns to phone subscribers', async () => {
    const restored = await bridge.resumeSession(EXISTING_SID, {
      workspaceCwd: '/home/evan/projects/Claude-Remote-Rescue',
    });
    expect(restored.liveJournal).toHaveLength(2);
    expect(spawnedCount).toBe(1);

    const abort = new AbortController();
    const gen = bridge.subscribeEvents(EXISTING_SID, {
      lastEventId: restored.lastEventId,
      signal: abort.signal,
    });
    const replayDone = await gen.next();
    expect(replayDone.value?.type).toBe('replay_complete');

    // Simulate a turn typed in the WSL tab (`agy --resume <id>` writing to `<id>.db-wal`)
    extraTurnsOnDisk.push({
      user: 'Typed from WSL terminal tab',
      agent: 'Reply generated in WSL terminal tab',
    });
    writeFileSync(
      join(appDataDir, 'conversations', `${EXISTING_SID}.db-wal`),
      'wal-commit-from-wsl-tab',
    );

    const userEv = await gen.next();
    const agentEv = await gen.next();
    const completeEv = await gen.next();
    abort.abort();

    // Bridge restarted `agy acp` so CascadeManager read fresh SQLite state
    expect(spawnedCount).toBe(2);
    expect(userEv.value).toMatchObject({
      type: 'session_update',
      data: {
        sessionId: EXISTING_SID,
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'Typed from WSL terminal tab' },
        },
      },
    });
    expect(agentEv.value).toMatchObject({
      type: 'session_update',
      data: {
        sessionId: EXISTING_SID,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'Reply generated in WSL terminal tab',
          },
        },
      },
    });
    expect(completeEv.value).toMatchObject({
      type: 'turn_complete',
      data: {
        sessionId: EXISTING_SID,
        stopReason: 'end_turn',
      },
    });
  });

  it('renders ask_question tool calls as agent messages and restores user answers from SQLite step_type=132 rows', async () => {
    const convDbPath = join(appDataDir, 'conversations', `${EXISTING_SID}.db`);
    rmSync(convDbPath, { force: true });
    const convDb = new Database(convDbPath);
    convDb.exec(`
      CREATE TABLE steps (
        idx INTEGER PRIMARY KEY,
        step_type INTEGER NOT NULL DEFAULT 0,
        status INTEGER NOT NULL DEFAULT 0,
        step_payload BLOB
      );
    `);
    const answerBlock =
      'Created At: 2026-11-28T00:46:51-05:00\n' +
      'Completed At: 2026-11-28T00:51:52-05:00\n\n' +
      'A1: Option 2 (Live player + MP4 export)\n' +
      'A2: Option 2 (Live player + MP4 export)';
    const answerBuf = Buffer.from(answerBlock, 'utf8');
    // Encode protobuf varint length prefix before `Created At: `
    const varint: number[] = [];
    let len = answerBuf.length;
    while (len >= 0x80) {
      varint.push((len & 0x7f) | 0x80);
      len >>= 7;
    }
    varint.push(len);
    const payload = Buffer.concat([
      Buffer.from('call_3220899136318824025\0ask_question\0', 'utf8'),
      Buffer.from(varint),
      answerBuf,
    ]);
    convDb
      .prepare(
        `INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)`,
      )
      .run(2, 132, 3, payload);
    convDb.close();

    const customBridge = new AntigravityBridge({
      agyBin: '/home/evan/.local/bin/agy',
      appDataDir,
      rcDir,
      defaultWorkspaceCwd: '/home/evan/projects/Claude-Remote-Rescue',
      spawnProcess: () => {
        const proc = new FakeAcpProcess();
        const origEmit = proc.stdout.write.bind(proc.stdout);
        proc.stdout.write = ((chunk: unknown) => {
          const line = String(chunk);
          if (line.includes('"Hi from Antigravity!"')) {
            origEmit(chunk as string);
            origEmit(
              `${JSON.stringify({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: EXISTING_SID,
                  update: {
                    sessionUpdate: 'tool_call',
                    toolCallId: 'call_3220899136318824025',
                    name: 'ask_question',
                    args: {
                      questions: [
                        {
                          question: 'Live player or MP4 video?',
                          options: ['Live player', 'Both live player and MP4'],
                          is_multi_select: false,
                        },
                      ],
                    },
                  },
                },
              })}\n`,
            );
            return true;
          }
          return origEmit(chunk as string);
        }) as typeof proc.stdout.write;
        return proc;
      },
    });

    try {
      const restored = await customBridge.resumeSession(EXISTING_SID, {
        workspaceCwd: '/home/evan/projects/Claude-Remote-Rescue',
      });
      const updates = (restored.liveJournal ?? []).map(
        (ev) => (ev.data as { update?: Record<string, unknown> }).update,
      );
      // Should contain the synthesized agent_message_chunk with formatted Q1 + options
      expect(
        updates.some(
          (u) =>
            u?.['sessionUpdate'] === 'agent_message_chunk' &&
            String((u['content'] as { text?: string })?.text ?? '').includes(
              '**Q1. Live player or MP4 video?**',
            ),
        ),
      ).toBe(true);
      // Should contain the restored user_message_chunk from SQLite step_type=132
      expect(
        updates.some(
          (u) =>
            u?.['sessionUpdate'] === 'user_message_chunk' &&
            (u['content'] as { text?: string })?.text ===
              'Option 2 (Live player + MP4 export)',
        ),
      ).toBe(true);
    } finally {
      await customBridge.stop();
    }
  });

  it('keeps open Antigravity sessions in live-state after agy acp exits and across gateway restarts', async () => {
    const cwd = '/home/evan/projects/Claude-Remote-Rescue';
    let currentProc: FakeAcpProcess | undefined;
    const b1 = new AntigravityBridge({
      agyBin: '/home/evan/.local/bin/agy',
      appDataDir,
      rcDir,
      defaultWorkspaceCwd: cwd,
      spawnProcess: () => {
        currentProc = new FakeAcpProcess();
        return currentProc;
      },
    });
    try {
      await b1.resumeSession(EXISTING_SID, { workspaceCwd: cwd });
      expect(
        b1.getLiveSessionsForWorkspace(cwd).map((s) => s['sessionId']),
      ).toEqual([EXISTING_SID]);

      // Simulate `agy acp` exiting on its own after extended idle.
      currentProc!.emit('exit', 0, null);
      expect(
        b1.getLiveSessionsForWorkspace(cwd).map((s) => s['sessionId']),
      ).toEqual([EXISTING_SID]);
    } finally {
      await b1.stop();
    }

    // Simulate a gateway restart with a fresh AntigravityBridge instance:
    // the persisted open session stays visible without spawning `agy acp`.
    let spawnsOnRestart = 0;
    const b2 = new AntigravityBridge({
      agyBin: '/home/evan/.local/bin/agy',
      appDataDir,
      rcDir,
      defaultWorkspaceCwd: cwd,
      spawnProcess: () => {
        spawnsOnRestart++;
        return new FakeAcpProcess();
      },
    });
    try {
      expect(
        b2.getLiveSessionsForWorkspace(cwd).map((s) => s['sessionId']),
      ).toEqual([EXISTING_SID]);
      expect(spawnsOnRestart).toBe(0);

      // Explicitly ending the session removes it even when unloaded.
      await b2.closeSession(EXISTING_SID);
      expect(b2.getLiveSessionsForWorkspace(cwd)).toEqual([]);
      expect(spawnsOnRestart).toBe(0);
    } finally {
      await b2.stop();
    }
  });

  it('seeds live Antigravity sessions from hostTabs and reports external CASCADE_RUN_STATUS_RUNNING', async () => {
    const otherCwd = '/home/evan/projects/Claude-Remote-Rescue';
    let spawns = 0;
    const b = new AntigravityBridge({
      agyBin: '/home/evan/.local/bin/agy',
      appDataDir,
      rcDir,
      defaultWorkspaceCwd: '/home/evan/projects/other',
      spawnProcess: () => {
        spawns++;
        return new FakeAcpProcess();
      },
      hostTabs: {
        list: async () => [
          { sessionId: EXISTING_SID, cwd: otherCwd, state: 'live' },
        ],
      },
    });
    try {
      // Mark the conversation as actively running in SQLite (as a WSL `agy` tab does).
      const db = new Database(join(appDataDir, 'conversation_summaries.db'));
      db.prepare(
        `UPDATE conversation_summaries SET status = ? WHERE conversation_id = ?`,
      ).run('CASCADE_RUN_STATUS_RUNNING', EXISTING_SID);
      db.close();

      const qwenStub = {
        async getSessionLiveState() {
          return { sessions: [] };
        },
        async peekSessionLiveState() {
          return undefined;
        },
      } as unknown as SessionDaemon;
      const composite = createCompositeSessionDaemon(qwenStub, b);

      // Querying a different workspace with `includeAllAntigravity: true`
      // surfaces the live Antigravity host-tab session with active run status
      // and zero `agy acp` spawns.
      const snap = (await composite.peekSessionLiveState?.(
        '/home/evan/projects/unrelated',
        { includeAllAntigravity: true },
      )) as { sessions: Array<Record<string, unknown>> };
      expect(spawns).toBe(0);
      expect(snap.sessions).toHaveLength(1);
      expect(snap.sessions[0]).toMatchObject({
        sessionId: EXISTING_SID,
        cwd: otherCwd,
        engine: 'antigravity',
        hasActivePrompt: true,
        activeWorkState: 'active',
      });
    } finally {
      await b.stop();
    }
  });

  it('does not let replayed in_progress tools or superseded ask_question calls stick status dots', async () => {
    const cwd = '/home/evan/projects/Claude-Remote-Rescue';
    const b = new AntigravityBridge({
      agyBin: '/home/evan/.local/bin/agy',
      appDataDir,
      rcDir,
      defaultWorkspaceCwd: cwd,
      spawnProcess: () => {
        const proc = new FakeAcpProcess();
        const origEmit = proc.stdout.write.bind(proc.stdout);
        proc.stdout.write = ((chunk: unknown) => {
          const line = String(chunk);
          if (line.includes('"Hi from Antigravity!"')) {
            origEmit(chunk as string);
            // Replay an unclosed historical tool call and an earlier ask_question
            // followed by a later user message.
            origEmit(
              `${JSON.stringify({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: EXISTING_SID,
                  update: {
                    sessionUpdate: 'tool_call',
                    toolCallId: 'call_stale_tool',
                    name: 'run_command',
                    status: 'in_progress',
                  },
                },
              })}\n`,
            );
            origEmit(
              `${JSON.stringify({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: EXISTING_SID,
                  update: {
                    sessionUpdate: 'tool_call',
                    toolCallId: 'call_old_ask',
                    name: 'ask_question',
                    args: { questions: [{ question: 'Proceed?' }] },
                  },
                },
              })}\n`,
            );
            origEmit(
              `${JSON.stringify({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: EXISTING_SID,
                  update: {
                    sessionUpdate: 'user_message_chunk',
                    content: { type: 'text', text: 'Yes, continue' },
                  },
                },
              })}\n`,
            );
            return true;
          }
          return origEmit(chunk as string);
        }) as typeof proc.stdout.write;
        return proc;
      },
    });
    try {
      await b.resumeSession(EXISTING_SID, { workspaceCwd: cwd });
      const live = b.getLiveSessionsForWorkspace(cwd);
      expect(live).toHaveLength(1);
      expect(live[0]).toMatchObject({
        sessionId: EXISTING_SID,
        hasActivePrompt: false,
        hasRunningBackgroundTasks: false,
        isWaitingForUserQuestion: false,
        isWaitingForPermission: false,
        activeWorkState: 'idle',
      });
    } finally {
      await b.stop();
    }
  });

  it('defers synthetic turn_complete while SQLite status is still RUNNING during external disk sync (#304)', async () => {
    const cwd = '/home/evan/projects/Claude-Remote-Rescue';
    const restored = await bridge.resumeSession(EXISTING_SID, {
      workspaceCwd: cwd,
    });
    const abort = new AbortController();
    const gen = bridge.subscribeEvents(EXISTING_SID, {
      lastEventId: restored.lastEventId,
      signal: abort.signal,
    });
    await gen.next(); // replay_complete

    // Mark conversation RUNNING in SQLite as an external WSL `agy` turn does.
    const db = new Database(join(appDataDir, 'conversation_summaries.db'));
    db.prepare(
      `UPDATE conversation_summaries SET status = ? WHERE conversation_id = ?`,
    ).run('CASCADE_RUN_STATUS_RUNNING', EXISTING_SID);
    db.close();

    extraTurnsOnDisk.push({
      user: 'External turn in progress',
      agent: 'Partial output',
    });
    writeFileSync(
      join(appDataDir, 'conversations', `${EXISTING_SID}.db-wal`),
      'mid-turn-wal-flush',
    );

    const userEv = await gen.next();
    const agentEv = await gen.next();
    expect(userEv.value?.type).toBe('session_update');
    expect(agentEv.value?.type).toBe('session_update');

    // No synthetic turn_complete should arrive while SQLite is still RUNNING.
    const nextEvPromise = gen.next();
    const raced = await Promise.race([
      nextEvPromise.then((r) => ({ kind: 'event' as const, r })),
      new Promise<{ kind: 'timeout' }>((resolve) =>
        setTimeout(() => resolve({ kind: 'timeout' }), 120),
      ),
    ]);
    expect(raced.kind).toBe('timeout');

    // Once SQLite flips to IDLE, the watcher emits the real turn_complete.
    const db2 = new Database(join(appDataDir, 'conversation_summaries.db'));
    db2
      .prepare(
        `UPDATE conversation_summaries SET status = ? WHERE conversation_id = ?`,
      )
      .run('CASCADE_RUN_STATUS_IDLE', EXISTING_SID);
    db2.close();

    const completeEv = await nextEvPromise;
    abort.abort();
    expect(completeEv.value).toMatchObject({
      type: 'turn_complete',
      data: { sessionId: EXISTING_SID, stopReason: 'end_turn' },
    });
  });

  it('recognizes BUSY/CANCELING statuses, pending SQLite ask_question, and standalone active CLI agy sessions (#304)', async () => {
    const cwd = '/home/evan/projects/Claude-Remote-Rescue';
    const standaloneSid = '33333333-4444-4555-8666-777777777777';
    const staleSid = '44444444-5555-4666-8777-888888888888';

    // Put a real SQLite steps table on EXISTING_SID with a pending ask_question at latest idx.
    const convDbPath = join(appDataDir, 'conversations', `${EXISTING_SID}.db`);
    rmSync(convDbPath, { force: true });
    const convDb = new Database(convDbPath);
    convDb.exec(`
      CREATE TABLE steps (
        idx INTEGER PRIMARY KEY,
        step_type INTEGER NOT NULL DEFAULT 0,
        status INTEGER NOT NULL DEFAULT 0,
        step_payload BLOB
      );
    `);
    convDb
      .prepare(
        `INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)`,
      )
      .run(
        5,
        132,
        2,
        Buffer.from('call_999 ask_question {"questions":[{"question":"Go?"}]}'),
      );
    convDb.close();

    writeFileSync(
      join(appDataDir, 'conversations', `${standaloneSid}.db`),
      'sqlite',
    );
    writeFileSync(
      join(appDataDir, 'conversations', `${staleSid}.db`),
      'sqlite',
    );

    const db = new Database(join(appDataDir, 'conversation_summaries.db'));
    db.prepare(
      `UPDATE conversation_summaries SET status = ? WHERE conversation_id = ?`,
    ).run('CASCADE_RUN_STATUS_BUSY', EXISTING_SID);
    db.prepare(
      `INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      standaloneSid,
      'Standalone CLI Agy',
      'Running directly in terminal',
      2,
      new Date().toISOString(),
      JSON.stringify([`file://${cwd}`]),
      'CASCADE_RUN_STATUS_CANCELING',
    );
    db.prepare(
      `INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      staleSid,
      'Old Crashed Agy',
      'Crashed hours ago',
      2,
      new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      JSON.stringify([`file://${cwd}`]),
      'CASCADE_RUN_STATUS_RUNNING',
    );
    db.close();

    await bridge.resumeSession(EXISTING_SID, { workspaceCwd: cwd });
    const live = bridge.getLiveSessionsForWorkspace(cwd);
    const existingRow = live.find((r) => r['sessionId'] === EXISTING_SID);
    const standaloneRow = live.find((r) => r['sessionId'] === standaloneSid);
    const staleRow = live.find((r) => r['sessionId'] === staleSid);

    expect(existingRow).toMatchObject({
      hasActivePrompt: true,
      isWaitingForUserQuestion: true,
      hasPendingPermission: true,
      activeWorkState: 'active',
    });
    expect(standaloneRow).toMatchObject({
      sessionId: standaloneSid,
      displayName: 'Standalone CLI Agy',
      hasActivePrompt: true,
      activeWorkState: 'active',
    });
    expect(staleRow).toBeUndefined();
  });

  it('writes ended sync marker on closeSession, avoids promoting passive reads, and auto-closes rec.open when WSL tab quits (#305)', async () => {
    const cwd = '/home/evan/projects/Claude-Remote-Rescue';
    let tabState = 'live';
    let tabEndedAt: number | undefined;
    const b = new AntigravityBridge({
      agyBin: '/home/evan/.local/bin/agy',
      appDataDir,
      rcDir,
      defaultWorkspaceCwd: cwd,
      spawnProcess: () => new FakeAcpProcess(),
      hostTabs: {
        list: async () => [
          {
            sessionId: EXISTING_SID,
            cwd,
            state: tabState,
            ...(tabEndedAt !== undefined ? { endedAt: tabEndedAt } : {}),
          },
        ],
      },
    });
    try {
      // Passive read (`sessionStatus`) loads in ACP but must not persist `open: true`.
      await b.sessionStatus(EXISTING_SID);
      await b.syncFromHostTabs(true);
      expect(
        b.getLiveSessionsForWorkspace(cwd).map((s) => s['sessionId']),
      ).toEqual([EXISTING_SID]);

      // Explicit resume opens the session; when the tracked WSL tab quits with
      // 0 web subscribers, syncFromHostTabs clears `rec.open`.
      await b.resumeSession(EXISTING_SID, { workspaceCwd: cwd });
      tabState = 'quit';
      tabEndedAt = Date.now() + 100;
      await b.syncFromHostTabs(true);
      expect(b.getLiveSessionsForWorkspace(cwd)).toEqual([]);

      // Re-open, then call closeSession: sync marker gets `ended: true`.
      await b.resumeSession(EXISTING_SID, { workspaceCwd: cwd });
      await b.closeSession(EXISTING_SID);
      const endedSync = readAntigravitySyncState(rcDir, EXISTING_SID);
      expect(endedSync?.ended).toBe(true);
      expect(endedSync?.hasActivePrompt).toBe(false);

      // Resuming clears the `ended: true` sync marker.
      await b.resumeSession(EXISTING_SID, { workspaceCwd: cwd });
      const clearedSync = readAntigravitySyncState(rcDir, EXISTING_SID);
      expect(clearedSync?.ended).toBeUndefined();
    } finally {
      await b.stop();
    }
  });

  it('preserves manual renames against disk summary overwrites and session_info_update (#307)', async () => {
    const cwd = '/home/evan/projects/Claude-Remote-Rescue';
    const b = new AntigravityBridge({
      agyBin: '/home/evan/.local/bin/agy',
      appDataDir,
      rcDir,
      defaultWorkspaceCwd: cwd,
      spawnProcess: () => new FakeAcpProcess(),
    });
    const ac = new AbortController();
    try {
      await b.resumeSession(EXISTING_SID, { workspaceCwd: cwd });
      const res = await b.updateSessionMetadata(EXISTING_SID, {
        displayName: 'Durable Chip Name',
      });
      expect(res).toMatchObject({
        sessionId: EXISTING_SID,
        displayName: 'Durable Chip Name',
        titleSource: 'manual',
      });

      const events: Array<{ type: string; data: unknown }> = [];
      const gen = b.subscribeEvents(EXISTING_SID, {
        lastEventId: 0,
        signal: ac.signal,
      });
      for await (const ev of gen) {
        events.push({ type: ev.type, data: ev.data });
        if (ev.type === 'session_metadata_updated') {
          ac.abort();
          break;
        }
      }
      expect(
        events.some(
          (e) =>
            e.type === 'session_metadata_updated' &&
            (e.data as { displayName?: string })?.displayName ===
              'Durable Chip Name',
        ),
      ).toBe(true);

      // Simulate agy language server overwriting conversation_summaries.db back to auto title
      const db = new Database(join(appDataDir, 'conversation_summaries.db'));
      db.prepare(
        `UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?`,
      ).run('Reverted Auto Title', EXISTING_SID);
      db.close();

      // Simulate an incoming ACP session_info_update carrying an auto title
      (
        b as unknown as {
          handleIncomingLine: (line: string) => void;
        }
      ).handleIncomingLine(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: EXISTING_SID,
            update: {
              sessionUpdate: 'session_info_update',
              title: 'ACP Auto Title',
            },
          },
        }),
      );

      const live = b.getLiveSessionsForWorkspace(cwd);
      expect(live.find((s) => s['sessionId'] === EXISTING_SID)).toMatchObject({
        displayName: 'Durable Chip Name',
      });
    } finally {
      ac.abort();
      await b.stop();
    }
  });

  it('includes lastEventId in sessionStatus and streams external laptop SQLite turns via isolated reader even while another session has an active prompt (#311)', async () => {
    const cwd = '/home/evan/projects/Claude-Remote-Rescue';
    let isolatedSpawns = 0;
    const b = new AntigravityBridge({
      agyBin: '/home/evan/.local/bin/agy',
      appDataDir,
      rcDir,
      defaultWorkspaceCwd: cwd,
      diskWatchPollMs: 40,
      spawnProcess: () => {
        isolatedSpawns++;
        return new FakeAcpProcess([...extraTurnsOnDisk]);
      },
    });
    const abort = new AbortController();
    try {
      const restored = await b.resumeSession(EXISTING_SID, {
        workspaceCwd: cwd,
      });
      const status = (await b.sessionStatus(EXISTING_SID)) as unknown as Record<
        string,
        unknown
      >;
      expect(status['engine']).toBe('antigravity');
      expect(status['lastEventId']).toBe(restored.lastEventId);

      // Simulate another Antigravity session currently running an active RC prompt
      const other = await b.createOrAttachSession({ workspaceCwd: cwd });
      const sessionsMap = (
        b as unknown as {
          sessions: Map<string, { hasActivePrompt: boolean }>;
        }
      ).sessions;
      sessionsMap.get(other.sessionId)!.hasActivePrompt = true;

      const gen = b.subscribeEvents(EXISTING_SID, {
        lastEventId: restored.lastEventId,
        signal: abort.signal,
      });
      const replayDone = await gen.next();
      expect(replayDone.value?.type).toBe('replay_complete');

      // Laptop/WSL tab writes a new turn to EXISTING_SID while `other` has an active prompt
      extraTurnsOnDisk.push({
        user: 'Laptop turn while other prompt active',
        agent: 'Streamed via isolated reader',
      });
      writeFileSync(
        join(appDataDir, 'conversations', `${EXISTING_SID}.db-wal`),
        'wal-commit-isolated-reader',
      );

      const userEv = await gen.next();
      const agentEv = await gen.next();
      abort.abort();

      expect(isolatedSpawns).toBeGreaterThanOrEqual(2);
      // The active prompt on `other` was NOT cleared/killed by restartProcess()
      expect(sessionsMap.get(other.sessionId)!.hasActivePrompt).toBe(true);
      expect(userEv.value).toMatchObject({
        type: 'session_update',
        data: {
          sessionId: EXISTING_SID,
          update: {
            sessionUpdate: 'user_message_chunk',
            content: {
              type: 'text',
              text: 'Laptop turn while other prompt active',
            },
          },
        },
      });
      expect(agentEv.value).toMatchObject({
        type: 'session_update',
        data: {
          sessionId: EXISTING_SID,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'Streamed via isolated reader',
            },
          },
        },
      });
    } finally {
      abort.abort();
      await b.stop();
    }
  });

  it('emits parentSessionId on live-state entries for tracked and externally active Antigravity subagents', () => {
    const SUB_EXT = 'aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb';
    const SUB_TRACKED = 'cccccccc-1111-4222-8333-dddddddddddd';
    const cwd = '/home/evan/projects/Claude-Remote-Rescue';
    writeFileSync(join(appDataDir, 'conversations', `${SUB_EXT}.db`), 'sqlite');
    writeFileSync(
      join(appDataDir, 'conversations', `${SUB_TRACKED}.db`),
      'sqlite',
    );
    const nowIso = new Date().toISOString();
    const db = new Database(join(appDataDir, 'conversation_summaries.db'));
    db.prepare(
      `INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time,
        workspace_uris, status, agent_name, parent_conversation_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      SUB_EXT,
      '',
      '',
      1,
      nowIso,
      JSON.stringify([`file://${cwd}`]),
      'CASCADE_RUN_STATUS_RUNNING',
      'self',
      EXISTING_SID,
    );
    db.prepare(
      `INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time,
        workspace_uris, status, agent_name, parent_conversation_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      SUB_TRACKED,
      '',
      '',
      1,
      nowIso,
      JSON.stringify([`file://${cwd}`]),
      'CASCADE_RUN_STATUS_IDLE',
      'research',
      '',
    );
    db.close();

    // Mark SUB_TRACKED as tracked/open in the bridge's in-memory session table
    const sessionsMap = (
      bridge as unknown as {
        sessions: Map<string, Record<string, unknown>>;
      }
    ).sessions;
    sessionsMap.set(SUB_TRACKED, {
      sessionId: SUB_TRACKED,
      workspaceCwd: cwd,
      workspaceCwds: [cwd],
      open: true,
      loaded: false,
      subscribers: new Set(),
      pendingPermissions: new Map(),
      pendingQuestions: new Map(),
      runningToolCallIds: new Set(),
      hasActivePrompt: false,
      updatedAt: nowIso,
    });

    const live = bridge.getLiveSessionsForWorkspace(cwd);
    expect(live.find((s) => s['sessionId'] === SUB_EXT)).toMatchObject({
      sessionId: SUB_EXT,
      parentSessionId: EXISTING_SID,
    });
    expect(live.find((s) => s['sessionId'] === SUB_TRACKED)).toMatchObject({
      sessionId: SUB_TRACKED,
      parentSessionId: 'agent:research',
    });
  });

  it('returns 0-based turnId entries with start/limit slicing and recordId metadata on user_message_chunk (#318)', async () => {
    const cwd = '/home/evan/projects/Claude-Remote-Rescue';
    extraTurnsOnDisk.push(
      { user: 'Second prompt', agent: 'Second reply' },
      { user: 'Third prompt', agent: 'Third reply' },
    );
    await bridge.resumeSession(EXISTING_SID, { workspaceCwd: cwd });

    const page = (await bridge.getSessionTurnIndexPage(
      EXISTING_SID,
    )) as unknown as {
      v: number;
      sessionId: string;
      totalTurns: number;
      start: number;
      hasMore: boolean;
      turns: Array<Record<string, unknown>>;
    };
    expect(page.v).toBe(1);
    expect(page.sessionId).toBe(EXISTING_SID);
    expect(page.totalTurns).toBe(3);
    expect(page.start).toBe(0);
    expect(page.hasMore).toBe(false);
    expect(page.turns).toHaveLength(3);
    expect(page.turns.map((t) => t['ordinal'])).toEqual([0, 1, 2]);
    expect(page.turns.map((t) => t['kind'])).toEqual([
      'prompt',
      'prompt',
      'prompt',
    ]);
    expect(page.turns.map((t) => t['label'])).toEqual([
      'Hello Antigravity',
      'Second prompt',
      'Third prompt',
    ]);
    for (const t of page.turns) {
      expect(typeof t['turnId']).toBe('string');
      expect(String(t['turnId'])).toMatch(/^ev-\d+$/);
    }

    // Verify transcript user_message_chunk frames carry matching qwen.session.recordId
    const transcript = (await bridge.getSessionTranscriptPage(
      EXISTING_SID,
    )) as unknown as {
      events: Array<{
        id: number;
        type: string;
        data?: { update?: Record<string, unknown> };
      }>;
    };
    const userRecordIds = transcript.events
      .filter(
        (ev) =>
          ev.type === 'session_update' &&
          ev.data?.update?.['sessionUpdate'] === 'user_message_chunk',
      )
      .map(
        (ev) =>
          (ev.data?.update?.['_meta'] as Record<string, unknown> | undefined)?.[
            'qwen.session.recordId'
          ],
      );
    expect(userRecordIds).toEqual(page.turns.map((t) => t['turnId']));

    // Verify start/limit slicing (including string params relayed by Express route)
    const slice1 = (await bridge.getSessionTurnIndexPage(EXISTING_SID, {
      start: '1' as unknown as number,
      limit: '1' as unknown as number,
    })) as unknown as {
      totalTurns: number;
      start: number;
      hasMore: boolean;
      turns: Array<Record<string, unknown>>;
    };
    expect(slice1.totalTurns).toBe(3);
    expect(slice1.start).toBe(1);
    expect(slice1.hasMore).toBe(true);
    expect(slice1.turns).toHaveLength(1);
    expect(slice1.turns[0]).toMatchObject({
      ordinal: 1,
      kind: 'prompt',
      label: 'Second prompt',
    });

    const slice2 = (await bridge.getSessionTurnIndexPage(EXISTING_SID, {
      start: 2,
      limit: 5,
    })) as unknown as {
      start: number;
      hasMore: boolean;
      turns: Array<Record<string, unknown>>;
    };
    expect(slice2.start).toBe(2);
    expect(slice2.hasMore).toBe(false);
    expect(slice2.turns).toHaveLength(1);
    expect(slice2.turns[0]?.['ordinal']).toBe(2);

    await expect(
      bridge.getSessionTurnIndexPage(EXISTING_SID, { start: -1 }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      bridge.getSessionTurnIndexPage(EXISTING_SID, { limit: 0 }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('reads Antigravity brain artifacts via composite daemon and blocks traversal/symlinks/missing/oversized (#318)', async () => {
    const cwd = '/home/evan/projects/Claude-Remote-Rescue';
    const brainDir = join(appDataDir, 'brain', EXISTING_SID);
    mkdirSync(join(brainDir, 'scratch'), { recursive: true });
    writeFileSync(join(brainDir, 'plan.md'), '# Plan\n\nShip parity fixes.\n');
    writeFileSync(join(brainDir, '.hidden.md'), 'secret');
    writeFileSync(join(brainDir, 'plan.md.resolved'), 'resolved');
    writeFileSync(join(brainDir, 'plan.md.metadata.json'), '{}');
    const outsideFile = join(appDataDir, 'outside-secret.txt');
    writeFileSync(outsideFile, 'outside-secret');
    symlinkSync(outsideFile, join(brainDir, 'escape.md'));
    // Oversized file (> 5 MiB)
    writeFileSync(
      join(brainDir, 'huge.md'),
      Buffer.alloc(5 * 1024 * 1024 + 16, 0x61),
    );

    const qwenReadArtifact = vi.fn(async () => 'from-qwen');
    const qwenStub = {
      readSessionArtifactContent: qwenReadArtifact,
    } as unknown as SessionDaemon;
    const composite = createCompositeSessionDaemon(qwenStub, bridge);

    await composite.resumeSession(EXISTING_SID, { workspaceCwd: cwd });
    const listed = await composite.listSessionArtifacts(EXISTING_SID);
    const ids = (listed as { artifacts: Array<{ id: string }> }).artifacts.map(
      (a) => a.id,
    );
    expect(ids).toContain('plan.md');
    expect(ids).not.toContain('.hidden.md');
    expect(ids).not.toContain('plan.md.resolved');
    expect(ids).not.toContain('plan.md.metadata.json');

    const content = await composite.readSessionArtifactContent(
      EXISTING_SID,
      'plan.md',
    );
    expect(content).toBe('# Plan\n\nShip parity fixes.\n');
    expect(qwenReadArtifact).not.toHaveBeenCalled();

    // Missing, traversal, hidden/excluded, directory, and escaping symlink -> clean 404
    for (const badId of [
      'missing.md',
      '../outside-secret.txt',
      'scratch/file.md',
      'scratch',
      '.hidden.md',
      'plan.md.resolved',
      'plan.md.metadata.json',
      'escape.md',
    ]) {
      await expect(
        composite.readSessionArtifactContent(EXISTING_SID, badId),
      ).rejects.toMatchObject({
        status: 404,
        body: {
          error: 'artifact_snapshot_unavailable',
          message: 'Artifact is missing or has changed.',
        },
      });
    }

    // Oversized artifact -> 413
    await expect(
      composite.readSessionArtifactContent(EXISTING_SID, 'huge.md'),
    ).rejects.toMatchObject({ status: 413 });

    // Non-Antigravity session delegates to qwenDaemon
    const qwenSid = '99999999-9999-4999-8999-999999999999';
    expect(await composite.readSessionArtifactContent(qwenSid, 'art-1')).toBe(
      'from-qwen',
    );
    expect(qwenReadArtifact).toHaveBeenCalledWith(qwenSid, 'art-1', undefined);
  });

  it('throws status 404 when composite setSessionConfigOption falls back to qwenDaemon lacking it (#318)', async () => {
    const qwenStub = {} as unknown as SessionDaemon;
    const composite = createCompositeSessionDaemon(qwenStub, bridge);

    // Antigravity session maps max -> xhigh consistently
    const cwd = '/home/evan/projects/Claude-Remote-Rescue';
    await composite.resumeSession(EXISTING_SID, { workspaceCwd: cwd });
    const agyRes = (await composite.setSessionConfigOption!(
      EXISTING_SID,
      'reasoning_effort',
      'max',
    )) as unknown as {
      value: string;
      configOptions: Array<{ id: string; currentValue: string }>;
    };
    expect(agyRes.value).toBe('xhigh');
    expect(agyRes.configOptions[0]?.currentValue).toBe('xhigh');

    // Non-Antigravity session when qwenDaemon lacks setSessionConfigOption -> status 404
    const qwenSid = '88888888-8888-4888-8888-888888888888';
    await expect(
      composite.setSessionConfigOption!(qwenSid, 'reasoning_effort', 'high'),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('isolates transient Qwen errors in composite peekSessionLiveState when Antigravity sessions are live (#318)', async () => {
    const cwd = '/home/evan/projects/Claude-Remote-Rescue';
    const qwenStub = {
      peekSessionLiveState: vi.fn(async () => {
        throw new Error('qwen daemon transient outage');
      }),
    } as unknown as SessionDaemon;
    const composite = createCompositeSessionDaemon(qwenStub, bridge);

    // When no Antigravity sessions are live, error propagates
    await expect(composite.peekSessionLiveState!(cwd)).rejects.toThrow(
      'qwen daemon transient outage',
    );

    // When an Antigravity session is open, transient Qwen failure still returns agyLive
    await composite.resumeSession(EXISTING_SID, { workspaceCwd: cwd });
    const peeked = (await composite.peekSessionLiveState!(cwd)) as {
      sessions: Array<Record<string, unknown>>;
      pooled: boolean;
    };
    expect(peeked.pooled).toBe(true);
    expect(peeked.sessions).toEqual([
      expect.objectContaining({
        sessionId: EXISTING_SID,
        engine: 'antigravity',
      }),
    ]);
  });

  it('populates per-session sessionAgents for Antigravity parent sessions from child conversations (#318)', async () => {
    const cwd = '/home/evan/projects/Claude-Remote-Rescue';
    const SUB_RUN = '11111111-aaaa-4111-8111-111111111111';
    const SUB_DONE = '22222222-bbbb-4222-8222-222222222222';
    const SUB_FAIL = '33333333-cccc-4333-8333-333333333333';
    const SUB_CANCEL = '44444444-dddd-4444-8444-444444444444';
    for (const sid of [SUB_RUN, SUB_DONE, SUB_FAIL, SUB_CANCEL]) {
      writeFileSync(join(appDataDir, 'conversations', `${sid}.db`), 'sqlite');
    }
    const db = new Database(join(appDataDir, 'conversation_summaries.db'));
    const insert = db.prepare(
      `INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time,
        workspace_uris, status, agent_name, parent_conversation_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insert.run(
      SUB_RUN,
      'Deep Dive',
      'Investigating auth flow',
      5,
      '2026-12-20T16:05:00.000Z',
      JSON.stringify([`file://${cwd}`]),
      'CASCADE_RUN_STATUS_RUNNING',
      'researcher',
      EXISTING_SID,
    );
    insert.run(
      SUB_DONE,
      'Finished Audit',
      'All checks green',
      8,
      '2026-12-20T16:04:00.000Z',
      JSON.stringify([`file://${cwd}`]),
      'CASCADE_RUN_STATUS_IDLE',
      '',
      EXISTING_SID,
    );
    insert.run(
      SUB_FAIL,
      'Build Runner',
      'Compilation failed',
      2,
      '2026-12-20T16:03:00.000Z',
      JSON.stringify([`file://${cwd}`]),
      'CASCADE_RUN_STATUS_FAILED',
      'builder',
      EXISTING_SID,
    );
    insert.run(
      SUB_CANCEL,
      'Cancelled Task',
      'User stopped',
      1,
      '2026-12-20T16:02:00.000Z',
      JSON.stringify([`file://${cwd}`]),
      'CASCADE_RUN_STATUS_CANCELLED',
      'worker',
      EXISTING_SID,
    );
    db.close();

    const qwenAgents = vi.fn();
    const qwenStub = {
      sessionAgents: qwenAgents,
    } as unknown as SessionDaemon;
    const composite = createCompositeSessionDaemon(qwenStub, bridge);

    const roster = await composite.sessionAgents(EXISTING_SID);
    expect(qwenAgents).not.toHaveBeenCalled();
    expect(roster.v).toBe(1);
    expect(roster.sessionId).toBe(EXISTING_SID);
    expect(typeof roster.now).toBe('number');
    expect(roster.tasks).toHaveLength(4);

    const byId = new Map(roster.tasks.map((t) => [t.id, t]));
    expect(byId.get(SUB_RUN)).toMatchObject({
      kind: 'agent',
      id: SUB_RUN,
      label: 'Deep Dive',
      description: 'Investigating auth flow',
      prompt: 'Investigating auth flow',
      subagentType: 'researcher',
      status: 'running',
      isBackgrounded: false,
    });
    expect(byId.get(SUB_RUN)?.endTime).toBeUndefined();

    expect(byId.get(SUB_DONE)).toMatchObject({
      kind: 'agent',
      id: SUB_DONE,
      label: 'Finished Audit',
      description: 'All checks green',
      subagentType: 'Finished Audit',
      status: 'completed',
      endTime: Date.parse('2026-12-20T16:04:00.000Z'),
    });
    expect(byId.get(SUB_FAIL)).toMatchObject({
      kind: 'agent',
      id: SUB_FAIL,
      status: 'failed',
      subagentType: 'builder',
    });
    expect(byId.get(SUB_CANCEL)).toMatchObject({
      kind: 'agent',
      id: SUB_CANCEL,
      status: 'cancelled',
      subagentType: 'worker',
    });
  });

  it('supports upload, list, read, ACP image/resource prompt forwarding, and removal of session attachments (#337)', async () => {
    const fakeProc = new FakeAcpProcess();
    const attachBridge = new AntigravityBridge({
      agyBin: '/home/evan/.local/bin/agy',
      appDataDir,
      rcDir,
      defaultWorkspaceCwd: '/home/evan/projects',
      spawnProcess: () => fakeProc,
    });
    const qwenUpload = vi.fn().mockResolvedValue({ attachmentId: 'qwen-att' });
    const qwenList = vi.fn().mockResolvedValue([]);
    const qwenRead = vi
      .fn()
      .mockResolvedValue({ data: '', mimeType: 'text/plain' });
    const qwenRemove = vi.fn().mockResolvedValue(true);
    const qwenStub = {
      uploadSessionAttachment: qwenUpload,
      listSessionAttachments: qwenList,
      readSessionAttachment: qwenRead,
      removeSessionAttachment: qwenRemove,
    } as unknown as SessionDaemon;
    const composite = createCompositeSessionDaemon(qwenStub, attachBridge);

    try {
      await composite.resumeSession(EXISTING_SID, {
        workspaceCwd: '/home/evan/projects',
      });

      const pngBytes = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      ]);
      const imgRef = (await composite.uploadSessionAttachment(
        EXISTING_SID,
        new Blob([pngBytes], { type: 'image/png' }),
        'screenshot.png',
        'image/png',
      )) as {
        type: string;
        attachmentId: string;
        mimeType: string;
        size: number;
      };

      expect(qwenUpload).not.toHaveBeenCalled();
      expect(imgRef.type).toBe('image');
      expect(imgRef.mimeType).toBe('image/png');
      expect(imgRef.size).toBe(pngBytes.byteLength);
      expect(imgRef.attachmentId).toMatch(/^[a-f0-9]{8}-screenshot\.png$/);

      const txtRef = (await composite.uploadSessionAttachment(
        EXISTING_SID,
        new Blob(['hello log'], { type: 'text/plain' }),
        'notes.txt',
        'text/plain',
      )) as {
        type: string;
        attachmentId: string;
        mimeType: string;
        size: number;
      };
      expect(txtRef.type).toBe('resource');

      const listed = (await composite.listSessionAttachments(
        EXISTING_SID,
      )) as Array<{ attachmentId: string }>;
      expect(qwenList).not.toHaveBeenCalled();
      expect(listed).toHaveLength(2);
      expect(new Set(listed.map((a) => a.attachmentId))).toEqual(
        new Set([imgRef.attachmentId, txtRef.attachmentId]),
      );

      const readBack = (await composite.readSessionAttachment(
        EXISTING_SID,
        imgRef.attachmentId,
      )) as { data: string; mimeType: string };
      expect(qwenRead).not.toHaveBeenCalled();
      expect(readBack.mimeType).toBe('image/png');
      expect(Buffer.from(readBack.data, 'base64').equals(pngBytes)).toBe(true);

      // Sending a prompt with attachment references resolves image -> ACP image block and text -> ACP resource block
      await composite.prompt(EXISTING_SID, {
        prompt: [
          { type: 'text', text: 'Check this screenshot' },
          imgRef,
          txtRef,
        ],
      });
      expect(fakeProc.promptCalls).toHaveLength(1);
      const sentBlocks = fakeProc.promptCalls[0]?.['prompt'] as Array<
        Record<string, unknown>
      >;
      expect(sentBlocks[0]).toEqual({
        type: 'text',
        text: 'Check this screenshot',
      });
      expect(sentBlocks[1]).toEqual({
        type: 'image',
        data: pngBytes.toString('base64'),
        mimeType: 'image/png',
      });
      expect(sentBlocks[2]).toMatchObject({
        type: 'resource',
        resource: {
          mimeType: 'text/plain',
          text: 'hello log',
        },
      });

      // Traversal IDs are rejected with 404
      await expect(
        composite.readSessionAttachment(EXISTING_SID, '../secret.txt'),
      ).rejects.toMatchObject({ status: 404 });

      // Removal deletes file + metadata
      expect(
        await composite.removeSessionAttachment(
          EXISTING_SID,
          imgRef.attachmentId,
        ),
      ).toBe(true);
      expect(qwenRemove).not.toHaveBeenCalled();
      await expect(
        composite.readSessionAttachment(EXISTING_SID, imgRef.attachmentId),
      ).rejects.toMatchObject({ status: 404 });

      // Non-Antigravity Qwen sessions still route to qwenDaemon
      await composite.uploadSessionAttachment(
        'qwen-only-session-123',
        new Blob(['x'], { type: 'text/plain' }),
        'a.txt',
        'text/plain',
      );
      expect(qwenUpload).toHaveBeenCalledTimes(1);
    } finally {
      await attachBridge.stop();
    }
  });
});
