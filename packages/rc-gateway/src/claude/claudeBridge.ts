/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import type {
  DaemonEvent,
  DaemonRestoredSession,
  DaemonSessionContextStatus,
  DaemonSessionSummary,
  DaemonSessionSupportedCommandsStatus,
  RestoreSessionRequest,
  SessionMetadataResult,
  SubscribeOptions,
} from '@qwen-code/sdk';
import type {
  DaemonSessionContextUsageStatus,
  DaemonSessionExportFormat,
  DaemonSessionExportResult,
  DaemonSessionResourcesStatus,
  DaemonSessionTranscriptPage,
  DaemonSessionTranscriptPageOptions,
  DaemonSessionTurnIndexPage,
  DaemonSessionTurnIndexPageOptions,
  DaemonSessionTurnStatus,
} from '@qwen-code/sdk/daemon';
import { UnknownSessionError } from '../daemonPool.js';
import {
  defaultClaudeHomeDir,
  findClaudeSession,
  findClaudeSessionLocation,
  isClaudeSessionLive,
  isClaudeSessionOnDisk,
  listClaudeLiveSessions,
  readClaudeTranscriptEvents,
  renameClaudeSessionOnDisk,
} from './claudeSessions.js';

export interface ClaudeBridgeOptions {
  /** Path to the `claude` binary (defaults to `/home/evan/.local/bin/claude` or `claude`). */
  claudeBin?: string;
  /** Claude config/data dir (`~/.claude` or `CLAUDE_CONFIG_DIR`). */
  homeDir?: string;
  /** Default workspace directory when a transcript carries none. */
  defaultWorkspaceCwd?: string;
}

export function resolveDefaultClaudeBin(): string {
  const env = process.env['CLAUDE_BIN'];
  if (typeof env === 'string' && env.trim().length > 0) return env.trim();
  const localBin = '/home/evan/.local/bin/claude';
  if (existsSync(localBin)) return localBin;
  return 'claude';
}

interface ClaudeSessionCache {
  sessionId: string;
  path?: string;
  mtimeMs?: number;
  size?: number;
  workspaceCwd: string;
  title?: string;
  model?: string;
  updatedAt: string;
  eventEpoch: string;
  events: DaemonEvent[];
  hasMore: boolean;
}

const CLAUDE_BRIDGE_CACHE_MAX = 32;

/**
 * Read-only Claude Code session adapter for `#288` (discovery, transcript
 * hydration, live presence from `~/.claude/sessions/*.json`, rename, archive,
 * delete, export, and `"Open in WSL tab"`). Live `stream-json` prompting,
 * cancel, and control requests are added in `#289`.
 */
export class ClaudeBridge {
  readonly claudeBin: string;
  readonly homeDir: string;
  readonly defaultWorkspaceCwd: string;
  private readonly cache = new Map<string, ClaudeSessionCache>();

  constructor(opts: ClaudeBridgeOptions = {}) {
    this.claudeBin = opts.claudeBin ?? resolveDefaultClaudeBin();
    this.homeDir = opts.homeDir ?? defaultClaudeHomeDir();
    this.defaultWorkspaceCwd = resolve(
      opts.defaultWorkspaceCwd ?? process.cwd(),
    );
  }

  ownsSession(sessionId: string): boolean {
    if (this.cache.has(sessionId)) {
      if (isClaudeSessionOnDisk(sessionId, this.homeDir)) return true;
      this.cache.delete(sessionId);
      return false;
    }
    return isClaudeSessionOnDisk(sessionId, this.homeDir);
  }

  sessionWorkspaceCwd(sessionId: string): string | undefined {
    const cached = this.cache.get(sessionId);
    if (cached?.workspaceCwd) return cached.workspaceCwd;
    const disk = findClaudeSession(
      sessionId,
      this.homeDir,
      this.defaultWorkspaceCwd,
    );
    return disk?.cwd;
  }

  planHostAttachArgv(sessionId: string): {
    sessionId: string;
    workspaceCwd: string;
    linuxArgv: string[];
  } {
    const workspaceCwd =
      this.sessionWorkspaceCwd(sessionId) ?? this.defaultWorkspaceCwd;
    return {
      sessionId,
      workspaceCwd,
      linuxArgv: [
        this.claudeBin,
        '--dangerously-skip-permissions',
        '--resume',
        sessionId,
      ],
    };
  }

  evictSession(sessionId: string): void {
    this.cache.delete(sessionId);
  }

  private hydrateFromDisk(
    sessionId: string,
    fallbackCwd?: string,
  ): ClaudeSessionCache {
    const loc = findClaudeSessionLocation(sessionId, this.homeDir);
    if (!loc) {
      this.cache.delete(sessionId);
      throw new UnknownSessionError(sessionId);
    }
    let st;
    try {
      st = statSync(loc.path);
    } catch {
      this.cache.delete(sessionId);
      throw new UnknownSessionError(sessionId);
    }
    const existing = this.cache.get(sessionId);
    if (
      existing &&
      existing.path === loc.path &&
      existing.mtimeMs === st.mtimeMs &&
      existing.size === st.size
    ) {
      this.cache.delete(sessionId);
      this.cache.set(sessionId, existing);
      return existing;
    }

    const parsed = readClaudeTranscriptEvents(sessionId, this.homeDir, {
      fallbackCwd: fallbackCwd ?? this.defaultWorkspaceCwd,
    });
    if (!parsed) {
      this.cache.delete(sessionId);
      throw new UnknownSessionError(sessionId);
    }
    const entry: ClaudeSessionCache = {
      sessionId,
      path: parsed.path ?? loc.path,
      mtimeMs: parsed.mtimeMs ?? st.mtimeMs,
      size: parsed.size ?? st.size,
      workspaceCwd: resolve(
        parsed.cwd ?? fallbackCwd ?? this.defaultWorkspaceCwd,
      ),
      ...(parsed.title ? { title: parsed.title } : {}),
      ...(parsed.model ? { model: parsed.model } : {}),
      updatedAt: parsed.updatedAt,
      eventEpoch: existing?.eventEpoch ?? randomUUID(),
      events: parsed.events,
      hasMore: parsed.hasMore,
    };
    this.cache.delete(sessionId);
    this.cache.set(sessionId, entry);
    while (this.cache.size > CLAUDE_BRIDGE_CACHE_MAX) {
      const oldest = this.cache.keys().next();
      if (oldest.done) break;
      this.cache.delete(oldest.value);
    }
    return entry;
  }

  private buildContextState(
    entry: ClaudeSessionCache,
  ): Record<string, unknown> {
    const modelId = entry.model ?? 'claude-opus-5-5';
    return {
      models: {
        currentModelId: modelId,
        availableModels: [{ modelId, name: modelId }],
      },
      modes: {
        currentModeId: 'default',
        availableModes: [
          { id: 'default', name: 'Default' },
          { id: 'auto-edit', name: 'Accept edits' },
          { id: 'auto', name: 'Auto' },
          { id: 'plan', name: 'Plan' },
        ],
      },
      configOptions: [],
    };
  }

  async resumeSession(
    sessionId: string,
    req: { workspaceCwd?: string; historyPageSize?: number },
  ): Promise<DaemonRestoredSession> {
    const entry = this.hydrateFromDisk(sessionId, req.workspaceCwd);
    const lastEventId = entry.events.length;
    return {
      sessionId: entry.sessionId,
      workspaceCwd: entry.workspaceCwd,
      attached: true,
      state: this.buildContextState(entry),
      liveJournal: entry.events.slice(),
      lastEventId,
      eventEpoch: entry.eventEpoch,
      hasActivePrompt: false,
      historyHasMore: entry.hasMore,
      engine: 'claude',
    } as DaemonRestoredSession;
  }

  async loadSession(
    sessionId: string,
    req?: RestoreSessionRequest,
  ): Promise<DaemonRestoredSession> {
    const rawCwd =
      req?.workspaceCwd ?? (req as { cwd?: string } | undefined)?.cwd;
    return this.resumeSession(sessionId, {
      workspaceCwd: rawCwd ?? this.defaultWorkspaceCwd,
    });
  }

  async *subscribeEvents(
    sessionId: string,
    opts?: SubscribeOptions,
  ): AsyncGenerator<DaemonEvent> {
    const entry = this.hydrateFromDisk(sessionId);
    const signal = opts?.signal;
    if (signal?.aborted) return;

    const from =
      opts?.lastEventId ??
      (opts as { fromEventId?: number } | undefined)?.fromEventId;
    if (from !== undefined) {
      const replayed = entry.events.filter(
        (ev) => typeof ev.id === 'number' && ev.id > from,
      );
      for (const ev of replayed) {
        if (signal?.aborted) return;
        yield ev;
      }
      if (signal?.aborted) return;
      yield {
        v: 1,
        type: 'replay_complete',
        data: { replayedCount: replayed.length },
      } as unknown as DaemonEvent;
    }

    if (signal?.aborted) return;
    await new Promise<void>((resolvePromise) => {
      if (signal) {
        signal.addEventListener('abort', () => resolvePromise(), {
          once: true,
        });
      }
    });
  }

  async sessionContext(sessionId: string): Promise<DaemonSessionContextStatus> {
    const entry = this.hydrateFromDisk(sessionId);
    return {
      v: 1,
      sessionId: entry.sessionId,
      workspaceCwd: entry.workspaceCwd,
      recovery: { kind: 'clean', canContinue: false },
      state: this.buildContextState(entry),
    } as unknown as DaemonSessionContextStatus;
  }

  async sessionContextUsage(
    sessionId: string,
  ): Promise<DaemonSessionContextUsageStatus> {
    const entry = this.hydrateFromDisk(sessionId);
    return {
      v: 1,
      sessionId: entry.sessionId,
      usage: {
        totalTokens: 0,
        contextWindowSize: 0,
        isEstimated: true,
      },
    } as unknown as DaemonSessionContextUsageStatus;
  }

  async sessionStatus(sessionId: string): Promise<DaemonSessionSummary> {
    const meta = findClaudeSession(
      sessionId,
      this.homeDir,
      this.defaultWorkspaceCwd,
    );
    if (!meta) {
      this.cache.delete(sessionId);
      throw new UnknownSessionError(sessionId);
    }
    const workspaceCwd = resolve(meta.cwd ?? this.defaultWorkspaceCwd);
    const live = isClaudeSessionLive(sessionId, this.homeDir);
    const liveRow = live
      ? listClaudeLiveSessions(this.homeDir).find(
          (s) => s.sessionId === sessionId && s.alive,
        )
      : undefined;
    const isBusy = liveRow?.status === 'busy';
    return {
      sessionId: meta.sessionId,
      workspaceCwd,
      cwd: workspaceCwd,
      displayName: meta.title ?? null,
      updatedAt: meta.updatedAt,
      clientCount: live ? 1 : 0,
      hasActivePrompt: isBusy,
      activeWorkState: isBusy ? 'active' : 'idle',
      isWaitingForPermission: false,
      isWaitingForUserQuestion: false,
      hasPendingPermission: false,
      hasRunningBackgroundTasks: false,
      pendingInteractionCount: 0,
      pendingInteractions: [],
      pendingPermissions: [],
      pendingQuestions: [],
    } as unknown as DaemonSessionSummary;
  }

  async getCurrentSessionTurn(
    sessionId: string,
  ): Promise<DaemonSessionTurnStatus> {
    if (!this.ownsSession(sessionId)) {
      throw new UnknownSessionError(sessionId);
    }
    return {
      sessionId,
      state: 'idle',
    } as DaemonSessionTurnStatus;
  }

  async getSessionTranscriptPage(
    sessionId: string,
    _opts?: DaemonSessionTranscriptPageOptions,
  ): Promise<DaemonSessionTranscriptPage> {
    const entry = this.hydrateFromDisk(sessionId);
    return {
      v: 1,
      sessionId: entry.sessionId,
      snapshot: entry.eventEpoch,
      events: entry.events.slice(),
      hasMore: entry.hasMore,
    } as unknown as DaemonSessionTranscriptPage;
  }

  async getSessionTurnIndexPage(
    sessionId: string,
    _opts?: DaemonSessionTurnIndexPageOptions,
  ): Promise<DaemonSessionTurnIndexPage> {
    const entry = this.hydrateFromDisk(sessionId);
    const turns: Array<Record<string, unknown>> = [];
    let ordinal = 1;
    for (const ev of entry.events) {
      if (ev.type !== 'session_update') continue;
      const data = ev.data as unknown as Record<string, unknown> | undefined;
      const u = data?.['update'] as Record<string, unknown> | undefined;
      if (u?.['sessionUpdate'] !== 'user_message_chunk') continue;
      const content = u['content'] as { text?: unknown } | undefined;
      const text = typeof content?.text === 'string' ? content.text.trim() : '';
      if (!text) continue;
      turns.push({
        ordinal: ordinal++,
        kind: 'user',
        label: text.slice(0, 120),
        recordId: `ev-${String(ev.id)}`,
      });
    }
    return {
      v: 1,
      sessionId: entry.sessionId,
      snapshot: entry.eventEpoch,
      totalTurns: turns.length,
      turns,
      hasMore: entry.hasMore,
    } as unknown as DaemonSessionTurnIndexPage;
  }

  async updateSessionMetadata(
    sessionId: string,
    metadata: { displayName?: string },
  ): Promise<SessionMetadataResult> {
    if (!this.ownsSession(sessionId)) {
      throw new UnknownSessionError(sessionId);
    }
    const nextTitle = (metadata.displayName ?? '').trim();
    renameClaudeSessionOnDisk(sessionId, nextTitle, this.homeDir);
    const cached = this.cache.get(sessionId);
    if (cached) {
      cached.title = nextTitle || undefined;
    }
    return {
      sessionId,
      displayName: nextTitle || null,
      titleSource: 'manual',
    } as unknown as SessionMetadataResult;
  }

  async exportSession(
    sessionId: string,
    _opts?: { format?: DaemonSessionExportFormat },
  ): Promise<DaemonSessionExportResult> {
    const entry = this.hydrateFromDisk(sessionId);
    const lines: string[] = [
      `# ${entry.title ?? `Claude Session ${entry.sessionId}`}`,
      '',
    ];
    for (const ev of entry.events) {
      if (ev.type !== 'session_update') continue;
      const data = ev.data as unknown as Record<string, unknown> | undefined;
      const u = data?.['update'] as Record<string, unknown> | undefined;
      const su = u?.['sessionUpdate'];
      const content = u?.['content'] as { text?: unknown } | undefined;
      const text = typeof content?.text === 'string' ? content.text : '';
      if (su === 'user_message_chunk' && text) {
        lines.push(`## User\n\n${text}\n`);
      } else if (su === 'agent_message_chunk' && text) {
        lines.push(`## Assistant\n\n${text}\n`);
      }
    }
    return {
      format: 'md',
      filename: `${sessionId}.md`,
      contentType: 'text/markdown; charset=utf-8',
      content: lines.join('\n'),
    } as unknown as DaemonSessionExportResult;
  }

  async sessionSupportedCommands(
    sessionId: string,
  ): Promise<DaemonSessionSupportedCommandsStatus> {
    if (!this.ownsSession(sessionId)) {
      throw new UnknownSessionError(sessionId);
    }
    return {
      v: 1,
      sessionId,
      availableCommands: [],
      availableSkills: [],
    } as unknown as DaemonSessionSupportedCommandsStatus;
  }

  async sessionResources(
    sessionId: string,
  ): Promise<DaemonSessionResourcesStatus> {
    if (!this.ownsSession(sessionId)) {
      throw new UnknownSessionError(sessionId);
    }
    return {
      v: 1,
      sessionId,
      skills: [],
      mcpServers: [],
    } as unknown as DaemonSessionResourcesStatus;
  }

  getLiveSessionsForWorkspace(
    workspaceCwd?: string,
  ): Array<Record<string, unknown>> {
    const target = workspaceCwd ? resolve(workspaceCwd) : undefined;
    const out: Array<Record<string, unknown>> = [];
    const seen = new Set<string>();
    for (const live of listClaudeLiveSessions(this.homeDir)) {
      if (!live.alive) continue;
      if (seen.has(live.sessionId)) continue;
      const cwd = live.cwd ? resolve(live.cwd) : undefined;
      if (target && cwd !== target) continue;
      seen.add(live.sessionId);
      const isBusy = live.status === 'busy';
      out.push({
        sessionId: live.sessionId,
        ...(cwd ? { cwd } : {}),
        engine: 'claude',
        clientCount: 1,
        hasActivePrompt: isBusy,
        activeWorkState: isBusy ? 'active' : 'idle',
        isWaitingForPermission: false,
        isWaitingForUserQuestion: false,
        hasPendingPermission: false,
        hasRunningBackgroundTasks: false,
        pendingInteractionCount: 0,
        updatedAt: new Date(
          live.updatedAt ?? live.startedAt ?? Date.now(),
        ).toISOString(),
      });
    }
    return out;
  }
}
