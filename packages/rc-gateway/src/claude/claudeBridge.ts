/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type {
  DaemonApprovalMode,
  DaemonApprovalModeResult,
  DaemonEvent,
  DaemonRestoredSession,
  DaemonSessionConfigOptionResult,
  DaemonSessionContextStatus,
  DaemonSessionSummary,
  DaemonSessionSupportedCommandsStatus,
  PromptRequest,
  PromptResult,
  RestoreSessionRequest,
  SessionMetadataResult,
  SetModelResult,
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

export type ClaudeEffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

const CLAUDE_EFFORT_LEVELS: readonly ClaudeEffortLevel[] = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

export interface ClaudeBridgeOptions {
  /** Path to the `claude` binary (defaults to `/home/evan/.local/bin/claude` or `claude`). */
  claudeBin?: string;
  /** Claude config/data dir (`~/.claude` or `CLAUDE_CONFIG_DIR`). */
  homeDir?: string;
  /** Default workspace directory when a transcript carries none. */
  defaultWorkspaceCwd?: string;
  /** Directory for phone -> WSL tab sync markers (defaults to `~/.qwen/rc/claude-sync`). */
  syncDir?: string;
  /** Idle worker eviction timeout in ms (default 10 minutes). */
  idleWorkerMs?: number;
  /** Laptop -> mobile JSONL watcher poll interval in ms (default 1200ms). */
  syncPollMs?: number;
  /** Optional spawn override for deterministic unit testing. */
  spawnFn?: typeof spawn;
}

export function resolveDefaultClaudeBin(): string {
  const env = process.env['CLAUDE_BIN'];
  if (typeof env === 'string' && env.trim().length > 0) return env.trim();
  const localBin = '/home/evan/.local/bin/claude';
  if (existsSync(localBin)) return localBin;
  return 'claude';
}

export function defaultClaudeSyncDir(): string {
  return join(homedir(), '.qwen', 'rc', 'claude-sync');
}

export interface ClaudeSyncState {
  epoch: number;
  hasActivePrompt: boolean;
  updatedAt: number;
}

export function readClaudeSyncState(
  rcDir: string,
  sessionId: string | undefined,
): ClaudeSyncState | null {
  if (!sessionId) return null;
  try {
    const raw = readFileSync(
      join(rcDir, 'claude-sync', `${sessionId}.json`),
      'utf8',
    );
    const parsed = JSON.parse(raw) as Partial<ClaudeSyncState>;
    if (typeof parsed.epoch !== 'number') return null;
    return {
      epoch: parsed.epoch,
      hasActivePrompt: parsed.hasActivePrompt === true,
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
    };
  } catch {
    return null;
  }
}

interface PendingControlRequest {
  resolve: (response: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ActiveClaudeTurn {
  turnId: string;
  startedAt: number;
  promptText: string;
  resolve: (res: PromptResult) => void;
  reject: (err: Error) => void;
  onTurnFrame?: (frameType: string) => void;
  streamedText: boolean;
  streamedThinking: boolean;
  sawAssistantOutput: boolean;
}

interface ClaudeWorkerProcess {
  child: ChildProcess;
  stdoutBuf: string;
  pendingControls: Map<string, PendingControlRequest>;
  idleTimer?: ReturnType<typeof setTimeout>;
  closed: boolean;
}

interface ClaudeSessionCache {
  sessionId: string;
  createdInMemory?: boolean;
  path?: string;
  mtimeMs?: number;
  size?: number;
  workspaceCwd: string;
  title?: string;
  model?: string;
  permissionMode: string;
  effort: ClaudeEffortLevel;
  updatedAt: string;
  eventEpoch: string;
  events: DaemonEvent[];
  nextEventId: number;
  hasMore: boolean;
  slashCommands: string[];
  skills: string[];
  mcpServers: Array<{ name: string; status?: string }>;
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    totalTokens: number;
  };
  subscribers: Set<(ev: DaemonEvent) => void>;
  worker?: ClaudeWorkerProcess;
  activeTurn?: ActiveClaudeTurn;
  syncEpoch: number;
  diskEventCount: number;
  lastWorkerResultAt?: number;
  diskWatcher?: ReturnType<typeof setInterval>;
}

const CLAUDE_BRIDGE_CACHE_MAX = 32;
const DEFAULT_IDLE_WORKER_MS = 10 * 60 * 1000;
const DEFAULT_SYNC_POLL_MS = 1200;
const CONTROL_TIMEOUT_MS = 15_000;

const KNOWN_CLAUDE_MODELS = [
  { modelId: 'claude-opus-5-5', name: 'Claude Opus' },
  { modelId: 'claude-sonnet-5-5', name: 'Claude Sonnet' },
  { modelId: 'claude-haiku-4-5', name: 'Claude Haiku' },
  { modelId: 'opus', name: 'opus (alias)' },
  { modelId: 'sonnet', name: 'sonnet (alias)' },
  { modelId: 'haiku', name: 'haiku (alias)' },
];

function rcModeToClaudePermissionMode(mode: string): string {
  switch (mode) {
    case 'auto-edit':
    case 'acceptEdits':
      return 'acceptEdits';
    case 'auto':
    case 'yolo':
    case 'bypassPermissions':
      return 'bypassPermissions';
    case 'plan':
      return 'plan';
    default:
      return 'default';
  }
}

function claudePermissionModeToRcMode(mode: string): string {
  switch (mode) {
    case 'acceptEdits':
      return 'auto-edit';
    case 'bypassPermissions':
      return 'auto';
    case 'plan':
      return 'plan';
    default:
      return 'default';
  }
}

function extractPromptText(
  req: PromptRequest | Record<string, unknown>,
): string {
  const raw =
    (req as { prompt?: unknown; text?: unknown }).prompt ??
    (req as { text?: unknown }).text;
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    return raw
      .map((block) => {
        if (typeof block === 'string') return block;
        if (
          block &&
          typeof block === 'object' &&
          typeof (block as { text?: unknown }).text === 'string'
        ) {
          return (block as { text: string }).text;
        }
        return '';
      })
      .filter((s) => s.length > 0)
      .join('\n');
  }
  return '';
}

function formatAskUserQuestionMarkdown(
  input: Record<string, unknown>,
): string | undefined {
  const questions = input['questions'];
  if (!Array.isArray(questions) || questions.length === 0) return undefined;
  const lines: string[] = [];
  questions.forEach((q, idx) => {
    if (!q || typeof q !== 'object') return;
    const qObj = q as {
      question?: unknown;
      options?: unknown;
      multiSelect?: unknown;
    };
    const qText = typeof qObj.question === 'string' ? qObj.question.trim() : '';
    if (!qText) return;
    const multi = qObj.multiSelect === true ? ' *(select all that apply)*' : '';
    lines.push(`**Q${idx + 1}. ${qText}**${multi}`);
    if (Array.isArray(qObj.options)) {
      qObj.options.forEach((opt, optIdx) => {
        if (typeof opt === 'string' && opt.trim()) {
          lines.push(`${optIdx + 1}. ${opt.trim()}`);
        } else if (opt && typeof opt === 'object') {
          const o = opt as { label?: unknown; description?: unknown };
          const label = typeof o.label === 'string' ? o.label.trim() : '';
          const desc =
            typeof o.description === 'string' ? o.description.trim() : '';
          if (label) {
            lines.push(`${optIdx + 1}. ${label}${desc ? ` - ${desc}` : ''}`);
          }
        }
      });
    }
    lines.push('');
  });
  return lines.length > 0 ? lines.join('\n').trim() : undefined;
}

function extractToolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === 'string') return item;
        if (
          item &&
          typeof item === 'object' &&
          (item as { type?: unknown }).type === 'text' &&
          typeof (item as { text?: unknown }).text === 'string'
        ) {
          return (item as { text: string }).text;
        }
        return '';
      })
      .filter((s) => s.length > 0)
      .join('\n');
  }
  return '';
}

interface DiscoveredDiskSkill {
  name: string;
  description: string;
  filePath: string;
}

function discoverDiskSkills(
  workspaceCwd: string,
  claudeHomeDir: string,
): DiscoveredDiskSkill[] {
  const dirs = [
    join(claudeHomeDir, 'skills'),
    join(homedir(), '.qwen', 'skills'),
    join(workspaceCwd, '.claude', 'skills'),
    join(workspaceCwd, '.qwen', 'skills'),
  ];
  const byName = new Map<string, DiscoveredDiskSkill>();
  for (const root of dirs) {
    let entries: string[];
    try {
      entries = readdirSync(root);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const skillFile = join(root, entry, 'SKILL.md');
      if (!existsSync(skillFile)) continue;
      let description = '';
      try {
        const raw = readFileSync(skillFile, 'utf8').slice(0, 2048);
        const match = raw.match(/^\s*description:\s*(.+)$/m);
        if (match && match[1]) {
          description = match[1].trim().replace(/^["']|["']$/g, '');
        }
      } catch {
        // ignore unreadable skill file
      }
      byName.set(entry, { name: entry, description, filePath: skillFile });
    }
  }
  return [...byName.values()];
}

/**
 * Live Claude Code session adapter (`#288` discovery/hydration/lifecycle +
 * `#289` live `claude -p --input-format stream-json --output-format stream-json`
 * worker pool, `control_request` model/mode/interrupt, `/skills`, and
 * bidirectional Laptop <-> Mobile WSL tab sync).
 */
export class ClaudeBridge {
  readonly claudeBin: string;
  readonly homeDir: string;
  readonly defaultWorkspaceCwd: string;
  readonly syncDir: string;
  private readonly idleWorkerMs: number;
  private readonly syncPollMs: number;
  private readonly spawnFn: typeof spawn;
  private readonly cache = new Map<string, ClaudeSessionCache>();

  constructor(opts: ClaudeBridgeOptions = {}) {
    this.claudeBin = opts.claudeBin ?? resolveDefaultClaudeBin();
    this.homeDir = opts.homeDir ?? defaultClaudeHomeDir();
    this.defaultWorkspaceCwd = resolve(
      opts.defaultWorkspaceCwd ?? process.cwd(),
    );
    this.syncDir = opts.syncDir ?? defaultClaudeSyncDir();
    this.idleWorkerMs = opts.idleWorkerMs ?? DEFAULT_IDLE_WORKER_MS;
    this.syncPollMs = opts.syncPollMs ?? DEFAULT_SYNC_POLL_MS;
    this.spawnFn = opts.spawnFn ?? spawn;
  }

  ownsSession(sessionId: string): boolean {
    const cached = this.cache.get(sessionId);
    if (cached) {
      if (
        cached.createdInMemory ||
        cached.worker ||
        isClaudeSessionOnDisk(sessionId, this.homeDir)
      ) {
        return true;
      }
      this.cleanupEntry(sessionId);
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

  private writeSyncMarker(
    entry: ClaudeSessionCache,
    hasActivePrompt: boolean,
  ): void {
    try {
      mkdirSync(this.syncDir, { recursive: true });
      const file = join(this.syncDir, `${entry.sessionId}.json`);
      writeFileSync(
        file,
        JSON.stringify({
          epoch: entry.syncEpoch,
          hasActivePrompt,
          updatedAt: Date.now(),
        }),
        'utf8',
      );
    } catch {
      // Non-fatal: tab hot-reload is best-effort.
    }
  }

  private killWorker(entry: ClaudeSessionCache): void {
    const w = entry.worker;
    if (!w) return;
    entry.worker = undefined;
    w.closed = true;
    if (w.idleTimer) {
      clearTimeout(w.idleTimer);
      w.idleTimer = undefined;
    }
    for (const [, pending] of w.pendingControls) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Claude worker closed'));
    }
    w.pendingControls.clear();
    try {
      w.child.stdin?.end();
    } catch {
      // ignore
    }
    try {
      w.child.kill('SIGTERM');
    } catch {
      // ignore
    }
  }

  private stopDiskWatcher(entry: ClaudeSessionCache): void {
    if (entry.diskWatcher) {
      clearInterval(entry.diskWatcher);
      entry.diskWatcher = undefined;
    }
  }

  private cleanupEntry(sessionId: string): void {
    const entry = this.cache.get(sessionId);
    if (!entry) return;
    this.stopDiskWatcher(entry);
    this.killWorker(entry);
    if (entry.activeTurn) {
      const turn = entry.activeTurn;
      entry.activeTurn = undefined;
      turn.reject(new Error('Claude session closed'));
    }
    this.cache.delete(sessionId);
  }

  evictSession(sessionId: string): void {
    this.cleanupEntry(sessionId);
  }

  async closeSession(sessionId: string): Promise<void> {
    this.cleanupEntry(sessionId);
  }

  async shutdown(): Promise<void> {
    for (const sid of [...this.cache.keys()]) {
      this.cleanupEntry(sid);
    }
  }

  private evictCacheIfFull(): void {
    while (this.cache.size > CLAUDE_BRIDGE_CACHE_MAX) {
      let evicted = false;
      for (const [sid, entry] of this.cache) {
        if (
          !entry.activeTurn &&
          !entry.worker &&
          entry.subscribers.size === 0
        ) {
          this.cleanupEntry(sid);
          evicted = true;
          break;
        }
      }
      if (!evicted) break;
    }
  }

  private emitEvent(
    entry: ClaudeSessionCache,
    type: string,
    data: Record<string, unknown>,
  ): DaemonEvent {
    const ev = {
      id: entry.nextEventId++,
      v: 1,
      type,
      data,
      _meta: { serverTimestamp: Date.now() },
    } as unknown as DaemonEvent;
    entry.events.push(ev);
    entry.updatedAt = new Date().toISOString();
    entry.activeTurn?.onTurnFrame?.(type);
    for (const sub of entry.subscribers) {
      try {
        sub(ev);
      } catch {
        // ignore subscriber errors
      }
    }
    return ev;
  }

  private emitSessionUpdate(
    entry: ClaudeSessionCache,
    update: Record<string, unknown>,
  ): DaemonEvent {
    return this.emitEvent(entry, 'session_update', {
      sessionId: entry.sessionId,
      update,
    });
  }

  private hydrateFromDisk(
    sessionId: string,
    fallbackCwd?: string,
  ): ClaudeSessionCache {
    const existing = this.cache.get(sessionId);
    const loc = findClaudeSessionLocation(sessionId, this.homeDir);
    if (!loc) {
      if (existing && (existing.createdInMemory || existing.worker)) {
        return existing;
      }
      this.cleanupEntry(sessionId);
      throw new UnknownSessionError(sessionId);
    }
    let st;
    try {
      st = statSync(loc.path);
    } catch {
      if (existing && (existing.createdInMemory || existing.worker)) {
        return existing;
      }
      this.cleanupEntry(sessionId);
      throw new UnknownSessionError(sessionId);
    }
    if (
      existing &&
      (existing.activeTurn ||
        (existing.path === loc.path &&
          existing.mtimeMs === st.mtimeMs &&
          existing.size === st.size))
    ) {
      this.cache.delete(sessionId);
      this.cache.set(sessionId, existing);
      return existing;
    }

    const parsed = readClaudeTranscriptEvents(sessionId, this.homeDir, {
      fallbackCwd: fallbackCwd ?? this.defaultWorkspaceCwd,
    });
    if (!parsed) {
      if (existing && (existing.createdInMemory || existing.worker)) {
        return existing;
      }
      this.cleanupEntry(sessionId);
      throw new UnknownSessionError(sessionId);
    }

    if (existing) {
      existing.createdInMemory = false;
      existing.path = parsed.path ?? loc.path;
      existing.mtimeMs = parsed.mtimeMs ?? st.mtimeMs;
      existing.size = parsed.size ?? st.size;
      existing.workspaceCwd = resolve(
        parsed.cwd ??
          existing.workspaceCwd ??
          fallbackCwd ??
          this.defaultWorkspaceCwd,
      );
      if (parsed.title) existing.title = parsed.title;
      if (parsed.model) existing.model = parsed.model;
      existing.updatedAt = parsed.updatedAt;
      existing.events = parsed.events;
      existing.nextEventId = parsed.events.length + 1;
      existing.diskEventCount = parsed.events.length;
      existing.hasMore = parsed.hasMore;
      this.cache.delete(sessionId);
      this.cache.set(sessionId, existing);
      return existing;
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
      permissionMode: 'default',
      effort: 'high',
      updatedAt: parsed.updatedAt,
      eventEpoch: randomUUID(),
      events: parsed.events,
      nextEventId: parsed.events.length + 1,
      hasMore: parsed.hasMore,
      slashCommands: [],
      skills: [],
      mcpServers: [],
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        totalTokens: 0,
      },
      subscribers: new Set(),
      syncEpoch: 0,
      diskEventCount: parsed.events.length,
    };
    this.cache.set(sessionId, entry);
    this.evictCacheIfFull();
    return entry;
  }

  private buildContextState(
    entry: ClaudeSessionCache,
  ): Record<string, unknown> {
    const modelId = entry.model ?? 'claude-opus-5-5';
    const availableModels = KNOWN_CLAUDE_MODELS.some(
      (m) => m.modelId === modelId,
    )
      ? KNOWN_CLAUDE_MODELS
      : [{ modelId, name: modelId }, ...KNOWN_CLAUDE_MODELS];
    return {
      models: {
        currentModelId: modelId,
        availableModels,
      },
      modes: {
        currentModeId: claudePermissionModeToRcMode(entry.permissionMode),
        availableModes: [
          { id: 'default', name: 'Default' },
          { id: 'auto-edit', name: 'Accept edits' },
          { id: 'auto', name: 'Auto' },
          { id: 'plan', name: 'Plan' },
        ],
      },
      configOptions: [
        {
          id: 'reasoning_effort',
          name: 'Effort',
          type: 'select',
          currentValue: entry.effort,
          options: CLAUDE_EFFORT_LEVELS.map((lvl) => ({
            value: lvl,
            name: lvl,
          })),
        },
      ],
    };
  }

  async createOrAttachSession(req: {
    workspaceCwd?: string;
    cwd?: string;
  }): Promise<DaemonRestoredSession> {
    const sessionId = randomUUID();
    const workspaceCwd = resolve(
      req.workspaceCwd ?? req.cwd ?? this.defaultWorkspaceCwd,
    );
    const entry: ClaudeSessionCache = {
      sessionId,
      createdInMemory: true,
      workspaceCwd,
      permissionMode: 'default',
      effort: 'high',
      updatedAt: new Date().toISOString(),
      eventEpoch: randomUUID(),
      events: [],
      nextEventId: 1,
      hasMore: false,
      slashCommands: [],
      skills: [],
      mcpServers: [],
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        totalTokens: 0,
      },
      subscribers: new Set(),
      syncEpoch: 0,
      diskEventCount: 0,
    };
    this.cache.set(sessionId, entry);
    this.evictCacheIfFull();
    return {
      sessionId,
      workspaceCwd,
      attached: true,
      state: this.buildContextState(entry),
      liveJournal: [],
      lastEventId: 0,
      eventEpoch: entry.eventEpoch,
      hasActivePrompt: false,
      historyHasMore: false,
      engine: 'claude',
    } as DaemonRestoredSession;
  }

  private resetIdleTimer(
    entry: ClaudeSessionCache,
    w: ClaudeWorkerProcess,
  ): void {
    if (w.idleTimer) clearTimeout(w.idleTimer);
    if (this.idleWorkerMs <= 0) return;
    w.idleTimer = setTimeout(() => {
      if (entry.worker === w && !entry.activeTurn) {
        this.killWorker(entry);
      }
    }, this.idleWorkerMs);
    w.idleTimer.unref?.();
  }

  private ensureWorker(entry: ClaudeSessionCache): ClaudeWorkerProcess {
    if (entry.worker && !entry.worker.closed) {
      return entry.worker;
    }
    const onDisk = isClaudeSessionOnDisk(entry.sessionId, this.homeDir);
    const args = [
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--dangerously-skip-permissions',
      ...(onDisk
        ? ['--resume', entry.sessionId]
        : ['--session-id', entry.sessionId]),
      ...(entry.model ? ['--model', entry.model] : []),
      ...(entry.permissionMode && entry.permissionMode !== 'default'
        ? ['--permission-mode', entry.permissionMode]
        : []),
      ...(entry.effort ? ['--effort', entry.effort] : []),
    ];

    const child = this.spawnFn(this.claudeBin, args, {
      cwd: entry.workspaceCwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        CLAUDE_CONFIG_DIR: this.homeDir,
      },
    });

    const worker: ClaudeWorkerProcess = {
      child,
      stdoutBuf: '',
      pendingControls: new Map(),
      closed: false,
    };
    entry.worker = worker;

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      worker.stdoutBuf += chunk;
      let nl: number;
      while ((nl = worker.stdoutBuf.indexOf('\n')) >= 0) {
        const line = worker.stdoutBuf.slice(0, nl).trim();
        worker.stdoutBuf = worker.stdoutBuf.slice(nl + 1);
        if (!line) continue;
        this.handleWorkerLine(entry, worker, line);
      }
    });

    let stderrTail = '';
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-2048);
    });

    const onWorkerExit = (reason: string) => {
      if (worker.closed) return;
      worker.closed = true;
      if (entry.worker === worker) entry.worker = undefined;
      if (worker.idleTimer) {
        clearTimeout(worker.idleTimer);
        worker.idleTimer = undefined;
      }
      for (const [, pending] of worker.pendingControls) {
        clearTimeout(pending.timer);
        pending.reject(new Error(reason));
      }
      worker.pendingControls.clear();
      if (entry.activeTurn) {
        const turn = entry.activeTurn;
        entry.activeTurn = undefined;
        this.emitEvent(entry, 'turn_error', {
          sessionId: entry.sessionId,
          turnId: turn.turnId,
          error: reason,
        });
        entry.syncEpoch++;
        this.writeSyncMarker(entry, false);
        turn.reject(new Error(reason));
      }
    };

    child.on('error', (err) => {
      onWorkerExit(`Claude process error: ${err.message}`);
    });
    child.on('close', (code, sig) => {
      const detail = stderrTail.trim();
      onWorkerExit(
        `Claude process exited (${sig ?? code ?? 'unknown'})${detail ? `: ${detail}` : ''}`,
      );
    });

    return worker;
  }

  private handleWorkerLine(
    entry: ClaudeSessionCache,
    worker: ClaudeWorkerProcess,
    line: string,
  ): void {
    let rec: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return;
      }
      rec = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    const type = typeof rec['type'] === 'string' ? rec['type'] : '';

    if (type === 'control_response') {
      const resp = rec['response'] as Record<string, unknown> | undefined;
      const reqId =
        typeof resp?.['request_id'] === 'string'
          ? resp['request_id']
          : typeof rec['request_id'] === 'string'
            ? rec['request_id']
            : '';
      const pending = reqId ? worker.pendingControls.get(reqId) : undefined;
      if (pending) {
        worker.pendingControls.delete(reqId);
        clearTimeout(pending.timer);
        if (resp?.['subtype'] === 'error') {
          pending.reject(
            new Error(
              typeof resp['error'] === 'string'
                ? resp['error']
                : 'Claude control request failed',
            ),
          );
        } else {
          pending.resolve(
            (resp?.['response'] as Record<string, unknown> | undefined) ?? {},
          );
        }
      }
      return;
    }

    if (type === 'system') {
      if (rec['subtype'] === 'init') {
        if (typeof rec['model'] === 'string' && rec['model']) {
          entry.model = rec['model'];
        }
        if (
          typeof rec['permissionMode'] === 'string' &&
          rec['permissionMode']
        ) {
          entry.permissionMode = rec['permissionMode'];
        }
        if (Array.isArray(rec['slash_commands'])) {
          entry.slashCommands = rec['slash_commands'].filter(
            (s): s is string => typeof s === 'string',
          );
        }
        if (Array.isArray(rec['skills'])) {
          entry.skills = rec['skills'].filter(
            (s): s is string => typeof s === 'string',
          );
        }
        if (Array.isArray(rec['mcp_servers'])) {
          entry.mcpServers = rec['mcp_servers']
            .filter(
              (m): m is Record<string, unknown> => !!m && typeof m === 'object',
            )
            .map((m) => ({
              name: typeof m['name'] === 'string' ? m['name'] : 'unknown',
              ...(typeof m['status'] === 'string'
                ? { status: m['status'] }
                : {}),
            }));
        }
      }
      // Filter hook_started / hook_response / status noise.
      return;
    }

    if (type === 'stream_event') {
      const ev = rec['event'] as Record<string, unknown> | undefined;
      if (!ev || ev['type'] !== 'content_block_delta') return;
      const delta = ev['delta'] as Record<string, unknown> | undefined;
      if (!delta) return;
      if (delta['type'] === 'text_delta' && typeof delta['text'] === 'string') {
        if (entry.activeTurn) {
          entry.activeTurn.streamedText = true;
          entry.activeTurn.sawAssistantOutput = true;
        }
        this.emitSessionUpdate(entry, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: delta['text'] },
        });
      } else if (
        delta['type'] === 'thinking_delta' &&
        typeof delta['thinking'] === 'string'
      ) {
        if (entry.activeTurn) {
          entry.activeTurn.streamedThinking = true;
          entry.activeTurn.sawAssistantOutput = true;
        }
        this.emitSessionUpdate(entry, {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: delta['thinking'] },
        });
      }
      return;
    }

    if (type === 'assistant') {
      const msg = rec['message'] as Record<string, unknown> | undefined;
      const content = msg?.['content'];
      if (typeof msg?.['model'] === 'string' && msg['model']) {
        entry.model = msg['model'];
      }
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || typeof block !== 'object' || Array.isArray(block)) {
            continue;
          }
          const b = block as Record<string, unknown>;
          const bt = b['type'];
          if (bt === 'thinking' && typeof b['thinking'] === 'string') {
            if (b['thinking']) {
              if (entry.activeTurn) entry.activeTurn.sawAssistantOutput = true;
              if (!entry.activeTurn?.streamedThinking) {
                this.emitSessionUpdate(entry, {
                  sessionUpdate: 'agent_thought_chunk',
                  content: { type: 'text', text: b['thinking'] },
                });
              }
            }
          } else if (bt === 'text' && typeof b['text'] === 'string') {
            if (b['text']) {
              if (entry.activeTurn) entry.activeTurn.sawAssistantOutput = true;
              if (!entry.activeTurn?.streamedText) {
                this.emitSessionUpdate(entry, {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: b['text'] },
                });
              }
            }
          } else if (bt === 'tool_use') {
            if (entry.activeTurn) entry.activeTurn.sawAssistantOutput = true;
            const toolCallId =
              typeof b['id'] === 'string' ? b['id'] : randomUUID();
            const title = typeof b['name'] === 'string' ? b['name'] : 'tool';
            const rawInput =
              b['input'] && typeof b['input'] === 'object'
                ? (b['input'] as Record<string, unknown>)
                : {};
            this.emitSessionUpdate(entry, {
              sessionUpdate: 'tool_call',
              toolCallId,
              title,
              status: 'in_progress',
              rawInput,
            });
            if (title === 'AskUserQuestion') {
              const md = formatAskUserQuestionMarkdown(rawInput);
              if (md) {
                this.emitSessionUpdate(entry, {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: md },
                });
              }
            }
          }
        }
      }
      if (entry.activeTurn) {
        entry.activeTurn.streamedText = false;
        entry.activeTurn.streamedThinking = false;
      }
      return;
    }

    if (type === 'user') {
      const msg = rec['message'] as Record<string, unknown> | undefined;
      const content = msg?.['content'];
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || typeof block !== 'object' || Array.isArray(block)) {
            continue;
          }
          const b = block as Record<string, unknown>;
          if (b['type'] === 'tool_result') {
            const toolCallId =
              typeof b['tool_use_id'] === 'string' ? b['tool_use_id'] : '';
            if (!toolCallId) continue;
            const isErr = b['is_error'] === true;
            const text = extractToolResultText(b['content']);
            this.emitSessionUpdate(entry, {
              sessionUpdate: 'tool_call_update',
              toolCallId,
              status: isErr ? 'failed' : 'completed',
              content: text
                ? [{ type: 'content', content: { type: 'text', text } }]
                : [],
            });
          }
        }
      }
      return;
    }

    if (type === 'result') {
      const queuedTurnCount =
        typeof rec['queued_turn_count'] === 'number'
          ? rec['queued_turn_count']
          : 0;
      const isError = rec['is_error'] === true;
      const resultText =
        typeof rec['result'] === 'string' ? rec['result'] : undefined;
      const numTurns =
        typeof rec['num_turns'] === 'number' ? rec['num_turns'] : undefined;
      // On `--resume`, Claude may flush a stale queued `<task-notification>`
      // before processing the user's pending prompt, emitting an intermediate
      // `result` with `queued_turn_count > 0` or an empty 0-turn synthetic
      // result before any assistant output has arrived. Never prematurely
      // complete the user's turn on those frames.
      if (queuedTurnCount > 0) {
        return;
      }
      if (
        entry.activeTurn &&
        !entry.activeTurn.sawAssistantOutput &&
        !isError &&
        (!resultText || resultText.trim().length === 0) &&
        (numTurns === 0 || rec['stop_reason'] == null)
      ) {
        return;
      }

      const usage = rec['usage'] as Record<string, unknown> | undefined;
      if (usage) {
        const inputTokens =
          typeof usage['input_tokens'] === 'number' ? usage['input_tokens'] : 0;
        const outputTokens =
          typeof usage['output_tokens'] === 'number'
            ? usage['output_tokens']
            : 0;
        const cacheReadTokens =
          typeof usage['cache_read_input_tokens'] === 'number'
            ? usage['cache_read_input_tokens']
            : 0;
        entry.usage = {
          inputTokens,
          outputTokens,
          cacheReadTokens,
          totalTokens: inputTokens + outputTokens + cacheReadTokens,
        };
      }
      // Refresh disk stat + diskEventCount watermark so the external watcher
      // doesn't re-emit our own turn or kill our live worker during Claude's
      // trailing metadata flush.
      entry.lastWorkerResultAt = Date.now();
      const loc = findClaudeSessionLocation(entry.sessionId, this.homeDir);
      if (loc) {
        try {
          const st = statSync(loc.path);
          entry.path = loc.path;
          entry.mtimeMs = st.mtimeMs;
          entry.size = st.size;
          entry.createdInMemory = false;
          const postParsed = readClaudeTranscriptEvents(
            entry.sessionId,
            this.homeDir,
            { fallbackCwd: entry.workspaceCwd },
          );
          if (postParsed) {
            entry.diskEventCount = postParsed.events.length;
          }
        } catch {
          // ignore
        }
      }
      const turn = entry.activeTurn;
      entry.activeTurn = undefined;
      const stopReason =
        typeof rec['stop_reason'] === 'string'
          ? rec['stop_reason']
          : 'end_turn';

      entry.syncEpoch++;
      this.writeSyncMarker(entry, false);
      this.resetIdleTimer(entry, worker);

      if (isError) {
        const errMsg = resultText || 'Claude turn failed';
        this.emitEvent(entry, 'turn_error', {
          sessionId: entry.sessionId,
          turnId: turn?.turnId,
          error: errMsg,
        });
        turn?.reject(new Error(errMsg));
      } else {
        this.emitEvent(entry, 'turn_complete', {
          sessionId: entry.sessionId,
          turnId: turn?.turnId,
          stopReason,
        });
        turn?.resolve({
          stopReason,
          sessionId: entry.sessionId,
        } as unknown as PromptResult);
      }
    }
  }

  private sendControlRequest(
    worker: ClaudeWorkerProcess,
    request: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return new Promise((resolvePromise, rejectPromise) => {
      if (worker.closed || !worker.child.stdin?.writable) {
        rejectPromise(new Error('Claude worker stdin unavailable'));
        return;
      }
      const requestId = randomUUID();
      const timer = setTimeout(() => {
        worker.pendingControls.delete(requestId);
        rejectPromise(new Error('Claude control_request timed out'));
      }, CONTROL_TIMEOUT_MS);
      timer.unref?.();
      worker.pendingControls.set(requestId, {
        resolve: resolvePromise,
        reject: rejectPromise,
        timer,
      });
      const payload = JSON.stringify({
        type: 'control_request',
        request_id: requestId,
        request,
      });
      worker.child.stdin.write(`${payload}\n`);
    });
  }

  private maybeExpandSkillPrompt(
    entry: ClaudeSessionCache,
    promptText: string,
  ): string {
    const match = promptText.match(/^\/([a-zA-Z0-9._-]+)(?:\s+([\s\S]*))?$/);
    if (!match) return promptText;
    const cmdName = match[1];
    // Native Claude slash commands/skills pass straight through.
    if (
      entry.slashCommands.includes(cmdName) ||
      entry.skills.includes(cmdName)
    ) {
      return promptText;
    }
    const diskSkill = discoverDiskSkills(entry.workspaceCwd, this.homeDir).find(
      (s) => s.name === cmdName,
    );
    if (!diskSkill) return promptText;
    try {
      const skillBody = readFileSync(diskSkill.filePath, 'utf8');
      const userArgs = (match[2] ?? '').trim();
      return [
        `Follow the skill instructions below for /${cmdName}:`,
        '',
        skillBody,
        ...(userArgs ? ['', 'User request:', userArgs] : []),
      ].join('\n');
    } catch {
      return promptText;
    }
  }

  private syncExternalDiskWrites(entry: ClaudeSessionCache): boolean {
    if (entry.activeTurn) return false;
    const loc = findClaudeSessionLocation(entry.sessionId, this.homeDir);
    if (!loc) return false;
    let st;
    try {
      st = statSync(loc.path);
    } catch {
      return false;
    }
    if (
      entry.path === loc.path &&
      entry.mtimeMs === st.mtimeMs &&
      entry.size === st.size
    ) {
      return false;
    }
    const parsed = readClaudeTranscriptEvents(entry.sessionId, this.homeDir, {
      fallbackCwd: entry.workspaceCwd,
    });
    if (!parsed) return false;

    entry.path = parsed.path ?? loc.path;
    entry.mtimeMs = parsed.mtimeMs ?? st.mtimeMs;
    entry.size = parsed.size ?? st.size;
    if (parsed.title) entry.title = parsed.title;
    if (parsed.model) entry.model = parsed.model;
    entry.updatedAt = parsed.updatedAt;

    // Immediately after our own worker completes a turn, Claude may still flush
    // trailing records (`cost-state`, `last-prompt`, `bridge-session`) to disk.
    // Absorb those without killing our worker or re-emitting our own turn.
    if (
      entry.lastWorkerResultAt !== undefined &&
      Date.now() - entry.lastWorkerResultAt < 3000
    ) {
      entry.diskEventCount = parsed.events.length;
      return false;
    }

    const prevDiskCount = entry.diskEventCount;
    entry.diskEventCount = parsed.events.length;

    if (parsed.events.length > prevDiskCount) {
      // Recycle idle worker only when genuinely new external conversation turns
      // appeared on disk (e.g., typed in a laptop WSL tab) so the next mobile
      // prompt spawns fresh with `--resume` and sees them.
      if (entry.worker) {
        this.killWorker(entry);
      }
      const delta = parsed.events.slice(prevDiskCount);
      for (const ev of delta) {
        const data = ev.data as unknown as Record<string, unknown> | undefined;
        const update = data?.['update'] as Record<string, unknown> | undefined;
        if (update) {
          this.emitSessionUpdate(entry, update);
        }
      }
      this.emitEvent(entry, 'turn_complete', {
        sessionId: entry.sessionId,
        stopReason: 'end_turn',
      });
      return true;
    }
    return false;
  }

  private ensureDiskWatcher(entry: ClaudeSessionCache): void {
    if (entry.diskWatcher || this.syncPollMs <= 0) return;
    entry.diskWatcher = setInterval(() => {
      if (entry.subscribers.size === 0) {
        this.stopDiskWatcher(entry);
        return;
      }
      this.syncExternalDiskWrites(entry);
    }, this.syncPollMs);
    entry.diskWatcher.unref?.();
  }

  async prompt(
    sessionId: string,
    req: PromptRequest,
    signal?: AbortSignal,
    _clientId?: string,
    onTurnFrame?: (frameType: string) => void,
    onTurnSubscribed?: () => void,
  ): Promise<PromptResult> {
    const entry = this.hydrateFromDisk(sessionId);
    if (entry.activeTurn) {
      throw new Error('Claude session already has an active prompt');
    }
    // Sync any turns written in a laptop WSL tab before sending the mobile prompt.
    this.syncExternalDiskWrites(entry);

    const rawText = extractPromptText(req).trim();
    if (!rawText) {
      throw new Error('Empty prompt');
    }
    const expandedText = this.maybeExpandSkillPrompt(entry, rawText);
    const worker = this.ensureWorker(entry);
    if (worker.idleTimer) {
      clearTimeout(worker.idleTimer);
      worker.idleTimer = undefined;
    }

    const turnId = randomUUID();
    this.emitSessionUpdate(entry, {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: rawText },
    });
    onTurnSubscribed?.();

    entry.syncEpoch++;
    this.writeSyncMarker(entry, true);

    return new Promise<PromptResult>((resolvePromise, rejectPromise) => {
      entry.activeTurn = {
        turnId,
        startedAt: Date.now(),
        promptText: rawText,
        resolve: resolvePromise,
        reject: rejectPromise,
        onTurnFrame,
        streamedText: false,
        streamedThinking: false,
        sawAssistantOutput: false,
      };

      const onAbort = () => {
        void this.cancel(sessionId);
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
        }
      }

      const payload = JSON.stringify({
        type: 'user',
        message: { role: 'user', content: expandedText },
      });
      if (!worker.child.stdin?.writable) {
        const turn = entry.activeTurn;
        entry.activeTurn = undefined;
        turn?.reject(new Error('Claude worker stdin unavailable'));
        return;
      }
      worker.child.stdin.write(`${payload}\n`);
    });
  }

  async cancel(sessionId: string): Promise<void> {
    const entry = this.cache.get(sessionId);
    if (!entry?.worker) return;
    try {
      await this.sendControlRequest(entry.worker, { subtype: 'interrupt' });
    } catch {
      try {
        entry.worker.child.kill('SIGINT');
      } catch {
        // ignore
      }
    }
  }

  async setSessionModel(
    sessionId: string,
    modelId: string,
  ): Promise<SetModelResult> {
    const entry = this.hydrateFromDisk(sessionId);
    entry.model = modelId;
    if (entry.worker && !entry.worker.closed) {
      const resp = await this.sendControlRequest(entry.worker, {
        subtype: 'set_model',
        model: modelId,
      });
      if (typeof resp['model'] === 'string' && resp['model']) {
        entry.model = resp['model'];
      }
    }
    entry.syncEpoch++;
    this.writeSyncMarker(entry, !!entry.activeTurn);
    return {
      modelId: entry.model ?? modelId,
    } as unknown as SetModelResult;
  }

  async setSessionApprovalMode(
    sessionId: string,
    mode: DaemonApprovalMode,
  ): Promise<DaemonApprovalModeResult> {
    const entry = this.hydrateFromDisk(sessionId);
    const previous = claudePermissionModeToRcMode(
      entry.permissionMode,
    ) as DaemonApprovalMode;
    const claudeMode = rcModeToClaudePermissionMode(mode);
    entry.permissionMode = claudeMode;
    if (entry.worker && !entry.worker.closed) {
      const resp = await this.sendControlRequest(entry.worker, {
        subtype: 'set_permission_mode',
        mode: claudeMode,
      });
      if (typeof resp['mode'] === 'string' && resp['mode']) {
        entry.permissionMode = resp['mode'];
      }
    }
    entry.syncEpoch++;
    this.writeSyncMarker(entry, !!entry.activeTurn);
    return {
      sessionId,
      mode: claudePermissionModeToRcMode(
        entry.permissionMode,
      ) as DaemonApprovalMode,
      previous,
      persisted: false,
    };
  }

  async setSessionConfigOption(
    sessionId: string,
    configId: string,
    value: string,
  ): Promise<DaemonSessionConfigOptionResult> {
    const entry = this.hydrateFromDisk(sessionId);
    if (configId === 'reasoning_effort') {
      if (!CLAUDE_EFFORT_LEVELS.includes(value as ClaudeEffortLevel)) {
        throw new Error(
          `Unsupported Claude effort level "${value}" (expected one of ${CLAUDE_EFFORT_LEVELS.join(', ')})`,
        );
      }
      entry.effort = value as ClaudeEffortLevel;
      // Effort is a CLI flag (--effort), so recycle an idle worker so the next turn picks it up.
      if (entry.worker && !entry.activeTurn) {
        this.killWorker(entry);
      }
    }
    const state = this.buildContextState(entry) as {
      configOptions: DaemonSessionConfigOptionResult['configOptions'];
    };
    return {
      configOptions: state.configOptions,
      persisted: false,
    };
  }

  async resumeSession(
    sessionId: string,
    req: { workspaceCwd?: string; historyPageSize?: number },
  ): Promise<DaemonRestoredSession> {
    const entry = this.hydrateFromDisk(sessionId, req.workspaceCwd);
    const lastEventId =
      entry.events.length > 0
        ? (entry.events[entry.events.length - 1].id ?? entry.events.length)
        : 0;
    return {
      sessionId: entry.sessionId,
      workspaceCwd: entry.workspaceCwd,
      attached: true,
      state: this.buildContextState(entry),
      liveJournal: entry.events.slice(),
      lastEventId,
      eventEpoch: entry.eventEpoch,
      hasActivePrompt: !!entry.activeTurn,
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
    opts?.onEpoch?.(entry.eventEpoch);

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
    const queue: DaemonEvent[] = [];
    let notify: (() => void) | undefined;
    const sub = (ev: DaemonEvent) => {
      queue.push(ev);
      if (notify) {
        const fn = notify;
        notify = undefined;
        fn();
      }
    };
    entry.subscribers.add(sub);
    this.ensureDiskWatcher(entry);

    const onAbort = () => {
      if (notify) {
        const fn = notify;
        notify = undefined;
        fn();
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      while (!signal?.aborted) {
        if (queue.length === 0) {
          await new Promise<void>((r) => {
            notify = r;
          });
        }
        while (queue.length > 0 && !signal?.aborted) {
          yield queue.shift()!;
        }
      }
    } finally {
      entry.subscribers.delete(sub);
      signal?.removeEventListener('abort', onAbort);
      if (entry.subscribers.size === 0) {
        this.stopDiskWatcher(entry);
      }
    }
  }

  async sessionContext(sessionId: string): Promise<DaemonSessionContextStatus> {
    const entry = this.hydrateFromDisk(sessionId);
    return {
      v: 1,
      sessionId: entry.sessionId,
      workspaceCwd: entry.workspaceCwd,
      recovery: { kind: 'clean', canContinue: true },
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
        totalTokens: entry.usage.totalTokens,
        inputTokens: entry.usage.inputTokens,
        outputTokens: entry.usage.outputTokens,
        contextWindowSize: 200_000,
        isEstimated: entry.usage.totalTokens === 0,
      },
    } as unknown as DaemonSessionContextUsageStatus;
  }

  async sessionStatus(sessionId: string): Promise<DaemonSessionSummary> {
    const cached = this.cache.get(sessionId);
    const meta = findClaudeSession(
      sessionId,
      this.homeDir,
      cached?.workspaceCwd ?? this.defaultWorkspaceCwd,
    );
    if (!meta && !cached) {
      throw new UnknownSessionError(sessionId);
    }
    const workspaceCwd = resolve(
      meta?.cwd ?? cached?.workspaceCwd ?? this.defaultWorkspaceCwd,
    );
    const liveOnHost = isClaudeSessionLive(sessionId, this.homeDir);
    const liveRow = liveOnHost
      ? listClaudeLiveSessions(this.homeDir).find(
          (s) => s.sessionId === sessionId && s.alive,
        )
      : undefined;
    const isBusy = !!cached?.activeTurn || liveRow?.status === 'busy';
    const clientCount =
      (liveOnHost ? 1 : 0) + (cached ? cached.subscribers.size : 0);
    return {
      sessionId,
      workspaceCwd,
      cwd: workspaceCwd,
      displayName: meta?.title ?? cached?.title ?? null,
      updatedAt:
        cached?.updatedAt ?? meta?.updatedAt ?? new Date().toISOString(),
      clientCount,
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
    const cached = this.cache.get(sessionId);
    if (cached?.activeTurn) {
      return {
        sessionId,
        turnId: cached.activeTurn.turnId,
        state: 'running',
        startedAt: cached.activeTurn.startedAt,
      } as unknown as DaemonSessionTurnStatus;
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
    const entry = this.cache.get(sessionId);
    const workspaceCwd =
      entry?.workspaceCwd ??
      this.sessionWorkspaceCwd(sessionId) ??
      this.defaultWorkspaceCwd;
    const diskSkills = discoverDiskSkills(workspaceCwd, this.homeDir);
    const cmdMap = new Map<string, { name: string; description: string }>();
    for (const c of entry?.slashCommands ?? []) {
      cmdMap.set(c, { name: c, description: 'Claude Code command' });
    }
    for (const s of entry?.skills ?? []) {
      if (!cmdMap.has(s)) {
        cmdMap.set(s, { name: s, description: 'Claude Code skill' });
      }
    }
    for (const ds of diskSkills) {
      cmdMap.set(ds.name, {
        name: ds.name,
        description: ds.description || 'Skill',
      });
    }
    const availableCommands = [...cmdMap.values()];
    return {
      v: 1,
      sessionId,
      availableCommands,
      availableSkills: availableCommands,
    } as unknown as DaemonSessionSupportedCommandsStatus;
  }

  async sessionResources(
    sessionId: string,
  ): Promise<DaemonSessionResourcesStatus> {
    if (!this.ownsSession(sessionId)) {
      throw new UnknownSessionError(sessionId);
    }
    const entry = this.cache.get(sessionId);
    const workspaceCwd =
      entry?.workspaceCwd ??
      this.sessionWorkspaceCwd(sessionId) ??
      this.defaultWorkspaceCwd;
    const diskSkills = discoverDiskSkills(workspaceCwd, this.homeDir);
    const skillNames = new Set<string>([
      ...(entry?.skills ?? []),
      ...diskSkills.map((s) => s.name),
    ]);
    return {
      v: 1,
      sessionId,
      skills: [...skillNames].map((name) => ({ name })),
      mcpServers: entry?.mcpServers ?? [],
    } as unknown as DaemonSessionResourcesStatus;
  }

  getLiveSessionsForWorkspace(
    workspaceCwd?: string,
  ): Array<Record<string, unknown>> {
    const target = workspaceCwd ? resolve(workspaceCwd) : undefined;
    const out: Array<Record<string, unknown>> = [];
    const seen = new Set<string>();

    // Include sessions actively running in this gateway bridge.
    for (const entry of this.cache.values()) {
      if (!entry.activeTurn && !entry.worker) continue;
      if (target && resolve(entry.workspaceCwd) !== target) continue;
      seen.add(entry.sessionId);
      const isBusy = !!entry.activeTurn;
      out.push({
        sessionId: entry.sessionId,
        cwd: entry.workspaceCwd,
        engine: 'claude',
        clientCount: Math.max(1, entry.subscribers.size),
        hasActivePrompt: isBusy,
        activeWorkState: isBusy ? 'active' : 'idle',
        isWaitingForPermission: false,
        isWaitingForUserQuestion: false,
        hasPendingPermission: false,
        hasRunningBackgroundTasks: false,
        pendingInteractionCount: 0,
        updatedAt: entry.updatedAt,
      });
    }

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
