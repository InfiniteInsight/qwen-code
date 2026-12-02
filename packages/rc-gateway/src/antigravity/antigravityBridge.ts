/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type {
  CreateSessionRequest,
  DaemonAgentTrace,
  DaemonApprovalMode,
  DaemonApprovalModeResult,
  DaemonEvent,
  DaemonRestoredSession,
  DaemonSession,
  DaemonSessionAgentsStatus,
  DaemonSessionCatalogRequest,
  DaemonSessionCatalogResult,
  DaemonSessionConfigOptionResult,
  DaemonSessionContextStatus,
  DaemonSessionSavedWorkflowStatus,
  DaemonSessionSummary,
  DaemonSessionSupportedCommandsStatus,
  DaemonSessionTaskOutputStatus,
  DaemonSessionTasksStatus,
  DaemonSessionWorkflowTasksStatus,
  PermissionResponse,
  PromptContentBlock,
  PromptRequest,
  PromptResult,
  ReasoningSelection,
  RestoreSessionRequest,
  SessionMetadataResult,
  SessionSourcesResult,
  SetModelResult,
  SubscribeOptions,
} from '@qwen-code/sdk';
import type {
  DaemonArchiveSessionsResult,
  DaemonSessionBtwResult,
  DaemonSessionContextUsageStatus,
  DaemonSessionExportFormat,
  DaemonSessionExportResult,
  DaemonSessionHooksStatus,
  DaemonSessionRecapResult,
  DaemonSessionResourcesStatus,
  DaemonSessionStatsStatus,
  DaemonSessionTranscriptPage,
  DaemonSessionTranscriptPageOptions,
  DaemonSessionTurnIndexPage,
  DaemonSessionTurnIndexPageOptions,
  DaemonSessionTurnStatus,
  DaemonUnarchiveSessionsResult,
} from '@qwen-code/sdk/daemon';
import {
  UnknownSessionError,
  type DaemonDeleteSessionsResult,
  type SessionDaemon,
} from '../daemonPool.js';
import {
  archiveAntigravitySessionOnDisk,
  defaultAntigravityAppDataDir,
  deleteAntigravitySessionOnDisk,
  findAntigravitySession,
  getAntigravitySessionStepSignature,
  isAntigravitySessionOnDisk,
  listAntigravitySessions,
  readAntigravityAskQuestionAnswers,
  renameAntigravitySessionOnDisk,
  unarchiveAntigravitySessionOnDisk,
} from './antigravitySessions.js';
import type { ClaudeBridge } from '../claude/claudeBridge.js';
import {
  archiveClaudeSessionOnDisk,
  deleteClaudeSessionOnDisk,
  unarchiveClaudeSessionOnDisk,
} from '../claude/claudeSessions.js';

export interface AcpProcessLike {
  stdin: Writable;
  stdout: Readable;
  stderr?: Readable;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: 'exit' | 'error', listener: (...args: unknown[]) => void): this;
}

export interface AntigravityBridgeOptions {
  /** Path to the `agy` binary (defaults to `/home/evan/.local/bin/agy` or `agy`). */
  agyBin?: string;
  /** Antigravity app data dir (`~/.gemini/antigravity-cli`). */
  appDataDir?: string;
  /** Gateway RC state dir (`~/.qwen/rc`) used for host-terminal sync markers. */
  rcDir?: string;
  /** Poll interval (ms) for external SQLite changes from a WSL terminal tab. */
  diskWatchPollMs?: number;
  /** Default workspace directory when a request omits `cwd`. */
  defaultWorkspaceCwd?: string;
  /** Injectable process spawner for tests. */
  spawnProcess?: (command: string, args: string[]) => AcpProcessLike;
}

export const AGY_SYNC_DIRNAME = 'agy-sync';

export interface AntigravitySyncState {
  sessionId: string;
  epoch: number;
  updatedAt: number;
  hasActivePrompt: boolean;
  turnId?: string;
}

export function antigravitySyncFilePath(
  rcDir: string,
  sessionId: string,
): string {
  const safeId = sessionId.replace(/[^a-zA-Z0-9._-]/g, '_');
  return join(rcDir, AGY_SYNC_DIRNAME, `${safeId}.json`);
}

export function readAntigravitySyncState(
  rcDir: string,
  sessionId: string,
): AntigravitySyncState | undefined {
  try {
    const raw = readFileSync(antigravitySyncFilePath(rcDir, sessionId), 'utf8');
    const parsed = JSON.parse(raw) as Partial<AntigravitySyncState>;
    if (
      parsed &&
      typeof parsed.sessionId === 'string' &&
      typeof parsed.epoch === 'number' &&
      typeof parsed.updatedAt === 'number' &&
      typeof parsed.hasActivePrompt === 'boolean'
    ) {
      return parsed as AntigravitySyncState;
    }
  } catch {
    // missing or unreadable
  }
  return undefined;
}

export function writeAntigravitySyncState(
  rcDir: string,
  state: AntigravitySyncState,
): void {
  try {
    const dir = join(rcDir, AGY_SYNC_DIRNAME);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = antigravitySyncFilePath(rcDir, state.sessionId);
    const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
    renameSync(tmp, file);
  } catch {
    // best-effort sync state marker for host terminal attach
  }
}

interface AcpModelOption {
  modelId: string;
  name: string;
  description?: string;
}

interface AcpModeOption {
  id: string;
  name: string;
  description?: string;
}

interface AcpConfigOption {
  id: string;
  name?: string;
  category?: string;
  type?: string;
  currentValue?: string;
  options?: Array<{ value: string; name?: string; description?: string }>;
}

export interface AcpAvailableCommand {
  name: string;
  description?: string;
  _meta?: {
    sourceLabel?: string;
    skillFilePath?: string;
  };
}

const DEFAULT_ANTIGRAVITY_BUILTIN_COMMANDS: readonly AcpAvailableCommand[] = [
  {
    name: 'goal',
    description: 'Run until the specified goal is completely finished.',
    _meta: { sourceLabel: 'Antigravity Built-in' },
  },
  {
    name: 'compact',
    description:
      'Compact the conversation now (summarize history to free up the context window).',
    _meta: { sourceLabel: 'Antigravity Built-in' },
  },
  {
    name: 'schedule',
    description:
      'Run an instruction on a recurring schedule or as a one-time timer.',
    _meta: { sourceLabel: 'Antigravity Built-in' },
  },
  {
    name: 'browser',
    description: 'Invoke a browser agent for web tasks.',
    _meta: { sourceLabel: 'Antigravity Built-in' },
  },
  {
    name: 'plan',
    description: 'Plan carefully before executing a task.',
    _meta: { sourceLabel: 'Antigravity Built-in' },
  },
  {
    name: 'grill-me',
    description: 'Interview me to align on a plan.',
    _meta: { sourceLabel: 'Antigravity Built-in' },
  },
  {
    name: 'teamwork',
    description:
      'Invoke a team of agents to autonomously tackle large projects.',
    _meta: { sourceLabel: 'Antigravity Built-in' },
  },
  {
    name: 'learn',
    description:
      'Reflect on recent successes or corrections to capture reusable skills or rules.',
    _meta: { sourceLabel: 'Antigravity Built-in' },
  },
  {
    name: 'boost',
    description: 'Invoke the Boost multi-agent orchestrator for complex tasks.',
    _meta: { sourceLabel: 'Antigravity Built-in' },
  },
];

const BUILTIN_COMMAND_NAMES = new Set(
  DEFAULT_ANTIGRAVITY_BUILTIN_COMMANDS.map((c) => c.name),
);

function parseSkillFrontmatterDescription(skillMdPath: string): string {
  try {
    const raw = readFileSync(skillMdPath, 'utf8').slice(0, 4096);
    const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (match?.[1]) {
      const descLine = match[1].match(/^description:\s*(.+)$/m);
      if (descLine?.[1]) {
        return descLine[1].trim().replace(/^['"]|['"]$/g, '');
      }
    }
  } catch {
    // ignore unreadable SKILL.md
  }
  return '';
}

function scanSkillDirs(
  dirs: Array<{ dir: string; sourceLabel: string }>,
): AcpAvailableCommand[] {
  const out: AcpAvailableCommand[] = [];
  const seen = new Set<string>();
  for (const { dir, sourceLabel } of dirs) {
    if (!existsSync(dir)) continue;
    let entries: string[] = [];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries.sort()) {
      if (seen.has(entry)) continue;
      const skillFile = join(dir, entry, 'SKILL.md');
      if (!existsSync(skillFile)) continue;
      seen.add(entry);
      const description =
        parseSkillFrontmatterDescription(skillFile) ||
        `Skill from ${sourceLabel}`;
      out.push({
        name: entry,
        description,
        _meta: {
          sourceLabel,
          skillFilePath: skillFile,
        },
      });
    }
  }
  return out;
}

export interface AntigravityPendingPermission {
  rpcId: number | string;
  requestId: string;
  kind: 'permission';
  createdAt: string;
  action: {
    type?: string;
    title?: string;
    content?: unknown;
    locations?: unknown;
    input?: unknown;
  };
  options: Array<{ optionId: string; label?: string; kind?: string }>;
}

export interface AntigravityPendingQuestion {
  requestId: string;
  kind: 'user_question';
  createdAt: string;
  title?: string;
  questions: Array<{
    answerKey: string;
    header?: string;
    question?: string;
    options?: Array<{ label?: string; description?: string }>;
    multiSelect?: boolean;
  }>;
  options: Array<{ optionId: string; label?: string; kind?: string }>;
}

interface AntigravitySessionRecord {
  sessionId: string;
  workspaceCwd: string;
  title?: string;
  loaded: boolean;
  loadingPromise?: Promise<void>;
  replayingLoad: boolean;
  events: DaemonEvent[];
  nextEventId: number;
  eventEpoch: string;
  subscribers: Set<(ev: DaemonEvent) => void>;
  turnFrameListeners: Set<(frameType: string) => void>;
  hasActivePrompt: boolean;
  currentTurnId?: string;
  currentTurn: DaemonSessionTurnStatus;
  updatedAt: string;
  syncEpoch: number;
  lastSyncWriteAt: number;
  lastDiskSignature: string;
  pendingDiskSignature?: string;
  askQuestionAnswers?: Map<string, string>;
  pendingPermissions: Map<string, AntigravityPendingPermission>;
  pendingQuestions: Map<string, AntigravityPendingQuestion>;
  runningToolCallIds: Set<string>;
  contextUsage: {
    totalTokens: number;
    contextWindowSize: number;
    isEstimated: boolean;
  };
  models: {
    currentModelId: string;
    availableModels: AcpModelOption[];
  };
  modes: {
    currentModeId: string;
    availableModes: AcpModeOption[];
  };
  configOptions: AcpConfigOption[];
  availableCommands: AcpAvailableCommand[];
}

function isTranscriptContentEvent(ev: DaemonEvent): boolean {
  if (ev.type !== 'session_update') return false;
  const data = ev.data as unknown as Record<string, unknown> | undefined;
  const u = data?.['update'] as Record<string, unknown> | undefined;
  const su = u?.['sessionUpdate'];
  return (
    su === 'user_message_chunk' ||
    su === 'agent_message_chunk' ||
    su === 'agent_thought_chunk' ||
    su === 'tool_call' ||
    su === 'tool_call_update'
  );
}

interface CoalescedTranscriptBlock {
  kind: string;
  data: Record<string, unknown>;
}

/**
 * Coalesce consecutive streaming `agent_thought_chunk` or `agent_message_chunk`
 * events into logical step blocks so comparing a live-streamed turn (many small
 * chunks) against a `session/load` replay (one chunk per step) aligns 1-to-1.
 */
function coalesceTranscriptBlocks(
  events: DaemonEvent[],
): CoalescedTranscriptBlock[] {
  const blocks: CoalescedTranscriptBlock[] = [];
  for (const ev of events) {
    if (!isTranscriptContentEvent(ev)) continue;
    const data = ev.data as unknown as Record<string, unknown>;
    const u = data['update'] as Record<string, unknown>;
    const su = String(u['sessionUpdate'] ?? '');
    const content = u['content'] as
      | { type?: unknown; text?: unknown }
      | undefined;
    const text = typeof content?.text === 'string' ? content.text : '';

    if (
      (su === 'agent_thought_chunk' || su === 'agent_message_chunk') &&
      blocks.length > 0 &&
      blocks[blocks.length - 1]!.kind === su
    ) {
      const prev = blocks[blocks.length - 1]!;
      const prevUpdate = prev.data['update'] as Record<string, unknown>;
      const prevContent = prevUpdate['content'] as { text?: string };
      const mergedText = `${prevContent?.text ?? ''}${text}`;
      prev.data = {
        ...prev.data,
        update: {
          ...prevUpdate,
          content: { type: 'text', text: mergedText },
        },
      };
      continue;
    }

    blocks.push({
      kind: su,
      data: JSON.parse(JSON.stringify(data)) as Record<string, unknown>,
    });
  }
  return blocks;
}

function formatAskQuestionMarkdown(
  update: Record<string, unknown>,
): string | undefined {
  if (
    update['sessionUpdate'] !== 'tool_call' ||
    update['name'] !== 'ask_question'
  ) {
    return undefined;
  }
  const args =
    (update['args'] as { questions?: unknown } | undefined) ??
    (update['rawInput'] as { questions?: unknown } | undefined);
  const questions = args?.questions;
  if (!Array.isArray(questions) || questions.length === 0) return undefined;

  const lines: string[] = [];
  questions.forEach((q, idx) => {
    if (!q || typeof q !== 'object') return;
    const qObj = q as {
      question?: unknown;
      options?: unknown;
      is_multi_select?: unknown;
    };
    const qText = typeof qObj.question === 'string' ? qObj.question.trim() : '';
    if (!qText) return;
    const multi =
      qObj.is_multi_select === true ? ' *(select all that apply)*' : '';
    lines.push(`**Q${idx + 1}. ${qText}**${multi}`);
    if (Array.isArray(qObj.options)) {
      qObj.options.forEach((opt, optIdx) => {
        if (typeof opt === 'string' && opt.trim()) {
          lines.push(`${optIdx + 1}. ${opt.trim()}`);
        }
      });
    }
    lines.push('');
  });
  return lines.length > 0 ? lines.join('\n').trim() : undefined;
}

interface PendingRpc {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
}

export function resolveDefaultAgyBin(): string {
  const env = process.env['AGY_BIN'];
  if (typeof env === 'string' && env.trim().length > 0) return env.trim();
  const localBin = '/home/evan/.local/bin/agy';
  if (existsSync(localBin)) return localBin;
  return 'agy';
}

function normalizeConfigOptionsForUi(raw: unknown): AcpConfigOption[] {
  if (!Array.isArray(raw)) return [];
  const list = raw.filter(
    (item): item is AcpConfigOption =>
      Boolean(item) &&
      typeof item === 'object' &&
      typeof (item as { id?: unknown }).id === 'string',
  );
  // Qwen RC UI reads `id === 'reasoning_effort'` for the thinking-level selector,
  // while `agy acp` reports `id === 'thought_level'`. Provide `reasoning_effort`
  // alongside `thought_level` so the UI selector works out of the box.
  const thoughtOpt = list.find((o) => o.id === 'thought_level');
  const hasReasoning = list.some((o) => o.id === 'reasoning_effort');
  if (thoughtOpt && !hasReasoning) {
    return [
      ...list,
      {
        ...thoughtOpt,
        id: 'reasoning_effort',
        name: thoughtOpt.name ?? 'Thinking Level',
      },
    ];
  }
  return list;
}

function normalizeModesForUi(raw: unknown): {
  currentModeId: string;
  availableModes: AcpModeOption[];
} {
  const obj =
    raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const rawCurrent =
    typeof obj['currentModeId'] === 'string' ? obj['currentModeId'] : 'default';
  const currentModeId =
    rawCurrent === 'accept-edits' ? 'auto-edit' : rawCurrent;
  const rawList = Array.isArray(obj['availableModes'])
    ? obj['availableModes']
    : [];
  const availableModes: AcpModeOption[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const m = item as Record<string, unknown>;
    if (typeof m['id'] !== 'string') continue;
    const id = m['id'] === 'accept-edits' ? 'auto-edit' : m['id'];
    const name = typeof m['name'] === 'string' && m['name'] ? m['name'] : id;
    const description =
      typeof m['description'] === 'string' ? m['description'] : undefined;
    if (!availableModes.some((x) => x.id === id)) {
      availableModes.push({
        id,
        name,
        ...(description ? { description } : {}),
      });
    }
  }
  if (availableModes.length === 0) {
    availableModes.push(
      { id: 'default', name: 'Default' },
      { id: 'auto-edit', name: 'Accept edits' },
      { id: 'auto', name: 'Auto' },
      { id: 'plan', name: 'Plan' },
    );
  }
  return { currentModeId, availableModes };
}

function normalizeModelsForUi(raw: unknown): {
  currentModelId: string;
  availableModels: AcpModelOption[];
} {
  const obj =
    raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const currentModelId =
    typeof obj['currentModelId'] === 'string' ? obj['currentModelId'] : '';
  const rawList = Array.isArray(obj['availableModels'])
    ? obj['availableModels']
    : [];
  const availableModels: AcpModelOption[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const m = item as Record<string, unknown>;
    if (typeof m['modelId'] !== 'string' || !m['modelId']) continue;
    availableModels.push({
      modelId: m['modelId'],
      name:
        typeof m['name'] === 'string' && m['name'] ? m['name'] : m['modelId'],
      ...(typeof m['description'] === 'string'
        ? { description: m['description'] }
        : {}),
    });
  }
  return { currentModelId, availableModels };
}

function extractPromptText(blocks: PromptContentBlock[]): string {
  return blocks
    .map((b) =>
      b &&
      typeof b === 'object' &&
      b.type === 'text' &&
      typeof b.text === 'string'
        ? b.text
        : '',
    )
    .filter((t) => t.length > 0)
    .join('\n');
}

/**
 * Bridge between Qwen RC Gateway (`SessionDaemon`) and Antigravity's
 * `agy acp --dangerously-skip-permissions` JSON-RPC 2.0 server.
 */
export class AntigravityBridge {
  readonly agyBin: string;
  readonly appDataDir: string;
  readonly rcDir: string;
  readonly diskWatchPollMs: number;
  readonly defaultWorkspaceCwd: string;
  private readonly spawnProcess: (
    command: string,
    args: string[],
  ) => AcpProcessLike;

  private proc: AcpProcessLike | null = null;
  private initPromise: Promise<void> | null = null;
  private nextRpcId = 1;
  private readonly pendingRpcs = new Map<number, PendingRpc>();
  private readonly sessions = new Map<string, AntigravitySessionRecord>();
  private diskWatchTimer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: AntigravityBridgeOptions = {}) {
    this.agyBin = opts.agyBin ?? resolveDefaultAgyBin();
    this.appDataDir = opts.appDataDir ?? defaultAntigravityAppDataDir();
    this.rcDir = opts.rcDir ?? join(homedir(), '.qwen', 'rc');
    this.diskWatchPollMs = opts.diskWatchPollMs ?? 1_500;
    this.defaultWorkspaceCwd = resolve(
      opts.defaultWorkspaceCwd ?? process.cwd(),
    );
    this.spawnProcess =
      opts.spawnProcess ??
      ((cmd, args) =>
        spawn(cmd, args, {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env },
        }) as ChildProcessWithoutNullStreams);
  }

  private getSessionDiskSignature(sessionId: string): string {
    return getAntigravitySessionStepSignature(sessionId, this.appDataDir);
  }

  private hasAnyActivePrompt(): boolean {
    for (const [, rec] of this.sessions) {
      if (rec.hasActivePrompt) return true;
    }
    return false;
  }

  private bumpSyncState(rec: AntigravitySessionRecord, force = false): void {
    const now = Date.now();
    rec.lastDiskSignature = this.getSessionDiskSignature(rec.sessionId);
    rec.pendingDiskSignature = undefined;
    if (!force && now - rec.lastSyncWriteAt < 400) {
      return;
    }
    rec.syncEpoch++;
    rec.lastSyncWriteAt = now;
    writeAntigravitySyncState(this.rcDir, {
      sessionId: rec.sessionId,
      epoch: rec.syncEpoch,
      updatedAt: now,
      hasActivePrompt: rec.hasActivePrompt,
      ...(rec.currentTurnId ? { turnId: rec.currentTurnId } : {}),
    });
  }

  private ensureDiskWatcher(): void {
    const hasSubscribers = Array.from(this.sessions.values()).some(
      (r) => r.subscribers.size > 0,
    );
    if (!hasSubscribers) {
      if (this.diskWatchTimer) {
        clearInterval(this.diskWatchTimer);
        this.diskWatchTimer = null;
      }
      return;
    }
    if (this.diskWatchTimer) return;
    this.diskWatchTimer = setInterval(() => {
      void this.pollExternalDiskUpdates();
    }, this.diskWatchPollMs);
    this.diskWatchTimer.unref?.();
  }

  private async pollExternalDiskUpdates(): Promise<void> {
    if (this.hasAnyActivePrompt()) return;
    for (const [, rec] of this.sessions) {
      if (
        rec.subscribers.size === 0 ||
        rec.hasActivePrompt ||
        rec.loadingPromise
      ) {
        continue;
      }
      const sig = this.getSessionDiskSignature(rec.sessionId);
      if (sig === rec.lastDiskSignature) {
        rec.pendingDiskSignature = undefined;
        continue;
      }
      if (rec.pendingDiskSignature !== sig) {
        rec.pendingDiskSignature = sig;
        continue;
      }
      rec.pendingDiskSignature = undefined;
      try {
        await this.reloadSessionFromAcp(rec, {
          forceFreshProcess: true,
          emitDeltaToSubscribers: true,
        });
      } catch {
        // best-effort external disk sync
      }
    }
  }

  /**
   * True when `sessionId` is an Antigravity conversation (either currently
   * tracked in memory or present as `<sessionId>.db` in Antigravity's store).
   */
  ownsSession(sessionId: string): boolean {
    if (this.sessions.has(sessionId)) return true;
    return isAntigravitySessionOnDisk(sessionId, this.appDataDir);
  }

  /**
   * Build the host terminal argv (`agy --dangerously-skip-permissions --resume <id>`)
   * for opening an Antigravity session in a WSL terminal tab.
   */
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
        this.agyBin,
        '--dangerously-skip-permissions',
        '--resume',
        sessionId,
      ],
    };
  }

  sessionWorkspaceCwd(sessionId: string): string | undefined {
    const rec = this.sessions.get(sessionId);
    if (rec?.workspaceCwd) return rec.workspaceCwd;
    const disk = findAntigravitySession(
      sessionId,
      this.appDataDir,
      this.defaultWorkspaceCwd,
    );
    return disk?.cwd;
  }

  private getOrCreateRecord(
    sessionId: string,
    workspaceCwd?: string,
  ): AntigravitySessionRecord {
    const existing = this.sessions.get(sessionId);
    if (existing) {
      if (workspaceCwd) existing.workspaceCwd = resolve(workspaceCwd);
      return existing;
    }
    const disk = findAntigravitySession(
      sessionId,
      this.appDataDir,
      workspaceCwd ?? this.defaultWorkspaceCwd,
    );
    const resolvedCwd = resolve(
      workspaceCwd ?? disk?.cwd ?? this.defaultWorkspaceCwd,
    );
    const existingSync = readAntigravitySyncState(this.rcDir, sessionId);
    const rec: AntigravitySessionRecord = {
      sessionId,
      workspaceCwd: resolvedCwd,
      ...(disk?.title ? { title: disk.title } : {}),
      loaded: false,
      replayingLoad: false,
      events: [],
      nextEventId: 1,
      eventEpoch: randomUUID(),
      subscribers: new Set(),
      turnFrameListeners: new Set(),
      hasActivePrompt: false,
      currentTurn: {
        sessionId,
        state: 'idle',
      } as DaemonSessionTurnStatus,
      updatedAt: disk?.updatedAt ?? new Date().toISOString(),
      syncEpoch: existingSync?.epoch ?? 0,
      lastSyncWriteAt: 0,
      lastDiskSignature: this.getSessionDiskSignature(sessionId),
      pendingPermissions: new Map(),
      pendingQuestions: new Map(),
      runningToolCallIds: new Set(),
      contextUsage: {
        totalTokens: 0,
        contextWindowSize: 0,
        isEstimated: true,
      },
      models: { currentModelId: '', availableModels: [] },
      modes: normalizeModesForUi(undefined),
      configOptions: [],
      availableCommands: [...DEFAULT_ANTIGRAVITY_BUILTIN_COMMANDS],
    };
    this.sessions.set(sessionId, rec);
    return rec;
  }

  private appendEvent(
    rec: AntigravitySessionRecord,
    type: DaemonEvent['type'],
    data: Record<string, unknown>,
  ): DaemonEvent {
    const ev: DaemonEvent = {
      id: rec.nextEventId++,
      v: 1,
      type,
      data: data as DaemonEvent['data'],
      _meta: {
        serverTimestamp: Date.now(),
      },
    } as DaemonEvent;
    rec.events.push(ev);
    rec.updatedAt = new Date().toISOString();
    if (!rec.replayingLoad) {
      for (const sub of [...rec.subscribers]) {
        try {
          sub(ev);
        } catch {
          // ignore subscriber errors
        }
      }
      for (const listener of [...rec.turnFrameListeners]) {
        try {
          listener(type);
        } catch {
          // ignore observer errors
        }
      }
    }
    return ev;
  }

  private applySessionStatePayload(
    rec: AntigravitySessionRecord,
    payload: Record<string, unknown>,
  ): void {
    if (payload['models']) {
      rec.models = normalizeModelsForUi(payload['models']);
    }
    if (payload['modes']) {
      rec.modes = normalizeModesForUi(payload['modes']);
    }
    if (payload['configOptions']) {
      rec.configOptions = normalizeConfigOptionsForUi(payload['configOptions']);
    }
  }

  private handleIncomingLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    // 1. JSON-RPC notification (method === 'session/update', no id)
    if (msg['method'] === 'session/update' && msg['id'] === undefined) {
      const params =
        msg['params'] && typeof msg['params'] === 'object'
          ? (msg['params'] as Record<string, unknown>)
          : undefined;
      const sessionId =
        typeof params?.['sessionId'] === 'string'
          ? params['sessionId']
          : undefined;
      const update =
        params?.['update'] && typeof params['update'] === 'object'
          ? { ...(params['update'] as Record<string, unknown>) }
          : undefined;
      if (!sessionId || !update) return;
      const rec = this.getOrCreateRecord(sessionId);

      // Normalize config_option_update -> config_options_update with reasoning_effort alias
      if (
        update['sessionUpdate'] === 'config_option_update' ||
        update['sessionUpdate'] === 'config_options_update'
      ) {
        const normalized = normalizeConfigOptionsForUi(update['configOptions']);
        rec.configOptions = normalized;
        update['sessionUpdate'] = 'config_options_update';
        update['configOptions'] = normalized;
      }

      if (
        update['sessionUpdate'] === 'session_info_update' &&
        typeof update['title'] === 'string' &&
        update['title'].trim()
      ) {
        rec.title = update['title'].trim();
      }

      if (update['sessionUpdate'] === 'usage_update') {
        const used =
          typeof update['used'] === 'number' && Number.isFinite(update['used'])
            ? update['used']
            : rec.contextUsage.totalTokens;
        const size =
          typeof update['size'] === 'number' && Number.isFinite(update['size'])
            ? update['size']
            : rec.contextUsage.contextWindowSize;
        rec.contextUsage = {
          totalTokens: used,
          contextWindowSize: size,
          isEstimated: false,
        };
      }

      if (
        update['sessionUpdate'] === 'available_commands_update' &&
        Array.isArray(update['availableCommands'])
      ) {
        const parsed: AcpAvailableCommand[] = [];
        for (const item of update['availableCommands']) {
          if (!item || typeof item !== 'object') continue;
          const cmd = item as { name?: unknown; description?: unknown };
          if (typeof cmd.name !== 'string' || !cmd.name.trim()) continue;
          const name = cmd.name.trim();
          parsed.push({
            name,
            ...(typeof cmd.description === 'string'
              ? { description: cmd.description }
              : {}),
            _meta: {
              sourceLabel: BUILTIN_COMMAND_NAMES.has(name)
                ? 'Antigravity Built-in'
                : 'Antigravity Skill',
            },
          });
        }
        if (parsed.length > 0) {
          rec.availableCommands = parsed;
        }
      }

      this.appendEvent(rec, 'session_update', {
        sessionId,
        update,
      });

      const su = update['sessionUpdate'];
      const toolCallId =
        typeof update['toolCallId'] === 'string' && update['toolCallId']
          ? update['toolCallId']
          : undefined;
      if (
        (su === 'tool_call' || su === 'tool_call_update') &&
        toolCallId &&
        update['name'] !== 'ask_question'
      ) {
        const status = update['status'];
        if (status === 'in_progress' || status === 'pending') {
          rec.runningToolCallIds.add(toolCallId);
        } else if (
          status === 'completed' ||
          status === 'failed' ||
          status === 'cancelled'
        ) {
          rec.runningToolCallIds.delete(toolCallId);
        }
      }

      const askQuestionMd = formatAskQuestionMarkdown(update);
      if (askQuestionMd) {
        this.appendEvent(rec, 'session_update', {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: `\n\n${askQuestionMd}`,
            },
          },
        });
      }

      if (su === 'tool_call' && update['name'] === 'ask_question') {
        const userAnswer = toolCallId
          ? rec.askQuestionAnswers?.get(toolCallId)
          : undefined;
        if (rec.replayingLoad && userAnswer) {
          this.appendEvent(rec, 'session_update', {
            sessionId,
            update: {
              sessionUpdate: 'user_message_chunk',
              content: {
                type: 'text',
                text: userAnswer,
              },
            },
          });
        } else if (!userAnswer) {
          const args =
            (update['args'] as { questions?: unknown } | undefined) ??
            (update['rawInput'] as { questions?: unknown } | undefined);
          const rawQuestions = Array.isArray(args?.questions)
            ? args.questions
            : [];
          const mappedQuestions = rawQuestions
            .filter(
              (q): q is Record<string, unknown> =>
                Boolean(q) && typeof q === 'object',
            )
            .map((q, idx) => ({
              answerKey: String(idx),
              header: `Q${idx + 1}`,
              question: typeof q['question'] === 'string' ? q['question'] : '',
              options: Array.isArray(q['options'])
                ? q['options']
                    .filter((o): o is string => typeof o === 'string')
                    .map((label) => ({ label }))
                : [],
              multiSelect: q['is_multi_select'] === true,
            }));
          const qRequestId = toolCallId ?? `ask-${randomUUID()}`;
          rec.pendingQuestions.set(qRequestId, {
            requestId: qRequestId,
            kind: 'user_question',
            createdAt: new Date().toISOString(),
            title:
              typeof update['title'] === 'string'
                ? update['title']
                : 'Clarifying questions',
            questions: mappedQuestions,
            options: [
              { optionId: 'allow_once', label: 'Submit', kind: 'allow_once' },
              { optionId: 'cancelled', label: 'Cancel', kind: 'cancelled' },
            ],
          });
        }
      }
      return;
    }

    // 2. Server-to-client JSON-RPC request (both method and id present)
    if (typeof msg['method'] === 'string' && msg['id'] !== undefined) {
      if (msg['method'] === 'session/request_permission') {
        const params =
          msg['params'] && typeof msg['params'] === 'object'
            ? (msg['params'] as Record<string, unknown>)
            : {};
        const sessionId =
          typeof params['sessionId'] === 'string' ? params['sessionId'] : '';
        if (sessionId) {
          const rec = this.getOrCreateRecord(sessionId);
          const toolCall =
            params['toolCall'] && typeof params['toolCall'] === 'object'
              ? (params['toolCall'] as Record<string, unknown>)
              : {};
          const requestId =
            typeof toolCall['toolCallId'] === 'string' && toolCall['toolCallId']
              ? toolCall['toolCallId']
              : `perm-${String(msg['id'])}`;
          const rawOptions = Array.isArray(params['options'])
            ? params['options']
            : [];
          const options = rawOptions
            .filter(
              (o): o is Record<string, unknown> =>
                Boolean(o) && typeof o === 'object',
            )
            .map((o, idx) => ({
              optionId:
                typeof o['optionId'] === 'string'
                  ? o['optionId']
                  : `opt-${idx}`,
              label:
                typeof o['name'] === 'string'
                  ? o['name']
                  : typeof o['label'] === 'string'
                    ? o['label']
                    : undefined,
              kind: typeof o['kind'] === 'string' ? o['kind'] : undefined,
            }));
          rec.pendingPermissions.set(requestId, {
            rpcId: msg['id'] as number | string,
            requestId,
            kind: 'permission',
            createdAt: new Date().toISOString(),
            action: {
              type:
                typeof toolCall['kind'] === 'string'
                  ? toolCall['kind']
                  : undefined,
              title:
                typeof toolCall['title'] === 'string'
                  ? toolCall['title']
                  : undefined,
              content: toolCall['content'],
              locations: toolCall['locations'],
              input: toolCall['rawInput'] ?? toolCall['args'],
            },
            options,
          });
          this.appendEvent(rec, 'permission_request', {
            sessionId,
            requestId,
            toolCall,
            options,
          });
          return;
        }
      }
      // Auto-acknowledge any other unexpected server request
      this.writeJson({
        jsonrpc: '2.0',
        id: msg['id'],
        result: {},
      });
      return;
    }

    // 3. JSON-RPC response to our request
    if (typeof msg['id'] === 'number') {
      const pending = this.pendingRpcs.get(msg['id']);
      if (!pending) return;
      this.pendingRpcs.delete(msg['id']);
      if (msg['error'] && typeof msg['error'] === 'object') {
        const errObj = msg['error'] as { code?: unknown; message?: unknown };
        const message =
          typeof errObj.message === 'string'
            ? errObj.message
            : 'Antigravity ACP error';
        const err = Object.assign(new Error(message), {
          acpCode: errObj.code,
        });
        pending.reject(err);
      } else {
        pending.resolve(msg['result']);
      }
    }
  }

  private writeJson(payload: Record<string, unknown>): void {
    if (!this.proc) {
      throw new Error('Antigravity ACP process is not running');
    }
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private sendRpcRaw(
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const id = this.nextRpcId++;
    return new Promise((resolvePromise, rejectPromise) => {
      this.pendingRpcs.set(id, {
        resolve: resolvePromise,
        reject: rejectPromise,
      });
      try {
        this.writeJson({
          jsonrpc: '2.0',
          id,
          method,
          params,
        });
      } catch (err) {
        this.pendingRpcs.delete(id);
        rejectPromise(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private async ensureProcess(): Promise<void> {
    if (this.proc && this.initPromise) {
      return this.initPromise;
    }
    const child = this.spawnProcess(this.agyBin, [
      'acp',
      '--dangerously-skip-permissions',
    ]);
    this.proc = child;
    const rl = createInterface({ input: child.stdout });
    rl.on('line', (line) => this.handleIncomingLine(line));

    const handleDeath = (reason: string) => {
      if (this.proc !== child) return;
      this.proc = null;
      this.initPromise = null;
      rl.close();
      for (const [, pending] of this.pendingRpcs) {
        pending.reject(new Error(`Antigravity ACP exited (${reason})`));
      }
      this.pendingRpcs.clear();
      for (const [, rec] of this.sessions) {
        rec.loaded = false;
        rec.hasActivePrompt = false;
      }
    };

    child.on('exit', (code, signal) => {
      handleDeath(`code=${String(code)} signal=${String(signal)}`);
    });
    child.on('error', (err) => {
      handleDeath(err instanceof Error ? err.message : String(err));
    });

    this.initPromise = (async () => {
      await this.sendRpcRaw('initialize', {
        protocolVersion: 1,
        clientCapabilities: {},
      });
    })();

    return this.initPromise;
  }

  private async rpc(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    await this.ensureProcess();
    const res = await this.sendRpcRaw(method, params);
    return res && typeof res === 'object'
      ? (res as Record<string, unknown>)
      : {};
  }

  private async ensureSessionLoaded(
    sessionId: string,
    workspaceCwd?: string,
  ): Promise<AntigravitySessionRecord> {
    if (!this.ownsSession(sessionId)) {
      throw new UnknownSessionError(sessionId);
    }
    const rec = this.getOrCreateRecord(sessionId, workspaceCwd);
    if (rec.loaded) return rec;
    if (rec.loadingPromise) {
      await rec.loadingPromise;
      return rec;
    }
    await this.reloadSessionFromAcp(rec);
    return rec;
  }

  private async restartProcess(): Promise<void> {
    if (this.proc) {
      try {
        this.proc.kill('SIGTERM');
      } catch {
        // ignore
      }
      this.proc = null;
      this.initPromise = null;
    }
    await this.ensureProcess();
  }

  private async reloadSessionFromAcp(
    rec: AntigravitySessionRecord,
    opts?: {
      forceFreshProcess?: boolean;
      emitDeltaToSubscribers?: boolean;
    },
  ): Promise<void> {
    if (rec.loadingPromise) {
      return rec.loadingPromise;
    }
    const run = (async () => {
      const prevEvents = rec.events.slice();
      const prevNextEventId = rec.nextEventId;
      const prevBlocks = coalesceTranscriptBlocks(prevEvents);

      if (opts?.forceFreshProcess && this.proc && !this.hasAnyActivePrompt()) {
        await this.restartProcess();
      }

      rec.askQuestionAnswers = readAntigravityAskQuestionAnswers(
        rec.sessionId,
        this.appDataDir,
      );
      rec.pendingQuestions.clear();
      rec.runningToolCallIds.clear();
      rec.replayingLoad = true;
      rec.events = [];
      rec.nextEventId = 1;
      try {
        const result = await this.rpc('session/load', {
          sessionId: rec.sessionId,
          cwd: rec.workspaceCwd,
          mcpServers: [],
        });
        this.applySessionStatePayload(rec, result);
        rec.loaded = true;
        rec.lastDiskSignature = this.getSessionDiskSignature(rec.sessionId);
        rec.pendingDiskSignature = undefined;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (
          message.includes('Session not found') ||
          (err as { acpCode?: unknown }).acpCode === -32002
        ) {
          throw new UnknownSessionError(rec.sessionId);
        }
        throw err;
      } finally {
        rec.replayingLoad = false;
      }

      if (opts?.emitDeltaToSubscribers && rec.subscribers.size > 0) {
        const replayedBlocks = coalesceTranscriptBlocks(rec.events);
        const deltaBlocks = replayedBlocks.slice(prevBlocks.length);
        rec.events = prevEvents;
        rec.nextEventId = prevNextEventId;
        for (const block of deltaBlocks) {
          this.appendEvent(rec, 'session_update', block.data);
        }
        if (deltaBlocks.length > 0) {
          this.appendEvent(rec, 'turn_complete', {
            sessionId: rec.sessionId,
            stopReason: 'end_turn',
          });
        }
      }
    })();
    rec.loadingPromise = run;
    try {
      await run;
    } finally {
      if (rec.loadingPromise === run) {
        rec.loadingPromise = undefined;
      }
    }
  }

  private buildContextState(
    rec: AntigravitySessionRecord,
  ): Record<string, unknown> {
    return {
      models: rec.models,
      modes: rec.modes,
      configOptions: rec.configOptions,
    };
  }

  async createOrAttachSession(
    req: CreateSessionRequest,
  ): Promise<DaemonSession> {
    const rawCwd = req.workspaceCwd ?? (req as { cwd?: unknown }).cwd;
    const workspaceCwd = resolve(
      typeof rawCwd === 'string' && rawCwd.trim().length > 0
        ? rawCwd.trim()
        : this.defaultWorkspaceCwd,
    );
    const result = await this.rpc('session/new', {
      cwd: workspaceCwd,
      mcpServers: [],
    });
    const sessionId =
      typeof result['sessionId'] === 'string' && result['sessionId']
        ? result['sessionId']
        : randomUUID();
    const rec = this.getOrCreateRecord(sessionId, workspaceCwd);
    rec.loaded = true;
    rec.lastDiskSignature = this.getSessionDiskSignature(sessionId);
    this.applySessionStatePayload(rec, result);
    return {
      sessionId,
      workspaceCwd,
      attached: false,
      engine: 'antigravity',
    } as DaemonSession;
  }

  async resumeSession(
    sessionId: string,
    req: { workspaceCwd: string; historyPageSize?: number },
  ): Promise<DaemonRestoredSession> {
    if (!this.ownsSession(sessionId)) {
      throw new UnknownSessionError(sessionId);
    }
    const disk = findAntigravitySession(
      sessionId,
      this.appDataDir,
      req.workspaceCwd,
    );
    const effectiveCwd = resolve(
      disk?.cwd ?? req.workspaceCwd ?? this.defaultWorkspaceCwd,
    );
    const rec = this.getOrCreateRecord(sessionId, effectiveCwd);

    // Reload from ACP unless a turn is currently streaming in memory.
    // If the SQLite file on disk changed externally (e.g., from a WSL terminal tab),
    // force a fresh `agy acp` process so CascadeManager drops its stale in-memory cache.
    if (!rec.hasActivePrompt) {
      const currentSig = this.getSessionDiskSignature(sessionId);
      const diskChangedExternally =
        rec.loaded && currentSig !== rec.lastDiskSignature;
      await this.reloadSessionFromAcp(rec, {
        forceFreshProcess: diskChangedExternally,
      });
    }

    const lastEventId = rec.nextEventId - 1;
    return {
      sessionId: rec.sessionId,
      workspaceCwd: rec.workspaceCwd,
      attached: true,
      state: this.buildContextState(rec),
      liveJournal: rec.events.slice(),
      lastEventId,
      eventEpoch: rec.eventEpoch,
      hasActivePrompt: rec.hasActivePrompt,
      historyHasMore: false,
      engine: 'antigravity',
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
    const rec = await this.ensureSessionLoaded(sessionId);
    const queue: DaemonEvent[] = [];
    let notify: (() => void) | null = null;
    let done = false;

    const push = (ev: DaemonEvent) => {
      queue.push(ev);
      if (notify) {
        const wake = notify;
        notify = null;
        wake();
      }
    };

    const signal = opts?.signal;
    const onAbort = () => {
      done = true;
      if (notify) {
        const wake = notify;
        notify = null;
        wake();
      }
    };

    if (signal?.aborted) return;
    signal?.addEventListener('abort', onAbort, { once: true });
    rec.subscribers.add(push);
    this.ensureDiskWatcher();

    try {
      const from =
        opts?.lastEventId ??
        (opts as { fromEventId?: number } | undefined)?.fromEventId;
      if (from !== undefined) {
        const replayed = rec.events.filter(
          (ev) => typeof ev.id === 'number' && ev.id > from,
        );
        for (const ev of replayed) {
          if (done) return;
          yield ev;
        }
        if (done) return;
        yield {
          v: 1,
          type: 'replay_complete',
          data: { replayedCount: replayed.length },
        } as unknown as DaemonEvent;
      }

      while (!done) {
        while (queue.length > 0 && !done) {
          yield queue.shift()!;
        }
        if (done) break;
        await new Promise<void>((r) => {
          notify = r;
        });
      }
    } finally {
      rec.subscribers.delete(push);
      this.ensureDiskWatcher();
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async prompt(
    sessionId: string,
    req: PromptRequest,
    signal?: AbortSignal,
    _clientId?: string,
    onTurnFrame?: (frameType: string) => void,
    onTurnSubscribed?: () => void,
  ): Promise<PromptResult> {
    const rec = await this.ensureSessionLoaded(sessionId);
    // If the user ran a turn on the laptop (WSL tab) before sending this mobile
    // prompt, sync the latest SQLite steps into `agy acp` first.
    if (
      rec.loaded &&
      !rec.hasActivePrompt &&
      this.getSessionDiskSignature(sessionId) !== rec.lastDiskSignature
    ) {
      await this.reloadSessionFromAcp(rec, {
        forceFreshProcess: true,
        emitDeltaToSubscribers: true,
      });
    }
    const blocks: PromptContentBlock[] = Array.isArray(req.prompt)
      ? req.prompt
      : typeof req.prompt === 'string'
        ? [{ type: 'text', text: req.prompt }]
        : [];
    const promptText = extractPromptText(blocks);
    const turnId = randomUUID();
    const startedAt = Date.now();

    // Answering via prompt clears any pending clarifying-question interaction
    rec.pendingQuestions.clear();
    rec.hasActivePrompt = true;
    rec.currentTurnId = turnId;
    rec.currentTurn = {
      sessionId,
      state: 'running',
      promptId: turnId,
      startedAt,
      promptText,
    } as DaemonSessionTurnStatus;
    this.bumpSyncState(rec, true);

    if (promptText) {
      this.appendEvent(rec, 'session_update', {
        sessionId,
        turnId,
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: promptText },
        },
      });
    }

    onTurnSubscribed?.();
    if (onTurnFrame) {
      rec.turnFrameListeners.add(onTurnFrame);
    }

    const onAbort = () => {
      void this.cancel(sessionId).catch(() => {});
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const expandedPromptText = this.expandQwenSkillSlashCommand(
        rec,
        promptText,
      );
      const acpBlocks = blocks.map((b, idx) => {
        if (b && typeof b === 'object' && b.type === 'text') {
          if (idx === 0 && expandedPromptText !== promptText) {
            return { type: 'text', text: expandedPromptText };
          }
          return { type: 'text', text: b.text };
        }
        return b;
      });
      const result = await this.rpc('session/prompt', {
        sessionId,
        prompt: acpBlocks,
      });
      const stopReason =
        typeof result['stopReason'] === 'string' && result['stopReason']
          ? result['stopReason']
          : 'end_turn';
      rec.hasActivePrompt = false;
      rec.runningToolCallIds.clear();
      rec.currentTurn = {
        sessionId,
        state: 'completed',
        promptId: turnId,
        startedAt,
        endedAt: Date.now(),
        promptText,
        stopReason,
      } as DaemonSessionTurnStatus;
      this.appendEvent(rec, 'turn_complete', {
        sessionId,
        turnId,
        stopReason,
      });
      this.bumpSyncState(rec, true);
      return { stopReason } as PromptResult;
    } catch (err) {
      rec.hasActivePrompt = false;
      rec.runningToolCallIds.clear();
      const message = err instanceof Error ? err.message : String(err);
      rec.currentTurn = {
        sessionId,
        state: 'error',
        promptId: turnId,
        startedAt,
        endedAt: Date.now(),
        promptText,
        stopReason: 'error',
        error: { message },
      } as DaemonSessionTurnStatus;
      this.appendEvent(rec, 'turn_error', {
        sessionId,
        turnId,
        message,
      });
      this.bumpSyncState(rec, true);
      throw err;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      if (onTurnFrame) {
        rec.turnFrameListeners.delete(onTurnFrame);
      }
    }
  }

  async cancel(sessionId: string): Promise<void> {
    if (!this.ownsSession(sessionId)) {
      throw new UnknownSessionError(sessionId);
    }
    await this.rpc('session/cancel', { sessionId });
  }

  async closeSession(sessionId: string): Promise<void> {
    if (!this.ownsSession(sessionId)) {
      throw new UnknownSessionError(sessionId);
    }
    const rec = this.sessions.get(sessionId);
    if (rec?.loaded) {
      try {
        await this.rpc('session/close', { sessionId });
      } catch {
        // best-effort close
      }
      rec.loaded = false;
      rec.hasActivePrompt = false;
      rec.pendingPermissions.clear();
      rec.pendingQuestions.clear();
      rec.runningToolCallIds.clear();
      this.appendEvent(rec, 'session_died', {
        sessionId,
        reason: 'ended_by_client',
      });
    }
  }

  /**
   * Evict in-memory session state and sync file when a session is archived or
   * deleted on disk so `ownsSession(id)` reflects disk truth.
   */
  async evictSession(sessionId: string): Promise<void> {
    if (this.sessions.has(sessionId)) {
      await this.closeSession(sessionId).catch(() => {});
      this.sessions.delete(sessionId);
      this.ensureDiskWatcher();
    }
    try {
      rmSync(antigravitySyncFilePath(this.rcDir, sessionId), { force: true });
    } catch {
      // ignore
    }
  }

  async sessionContext(sessionId: string): Promise<DaemonSessionContextStatus> {
    const rec = await this.ensureSessionLoaded(sessionId);
    return {
      v: 1,
      sessionId: rec.sessionId,
      workspaceCwd: rec.workspaceCwd,
      recovery: { kind: 'clean', canContinue: false },
      state: this.buildContextState(rec),
    } as unknown as DaemonSessionContextStatus;
  }

  async sessionContextUsage(
    sessionId: string,
  ): Promise<DaemonSessionContextUsageStatus> {
    const rec = await this.ensureSessionLoaded(sessionId);
    return {
      v: 1,
      sessionId: rec.sessionId,
      usage: { ...rec.contextUsage },
    } as unknown as DaemonSessionContextUsageStatus;
  }

  async respondToSessionPermission(
    sessionId: string,
    requestId: string,
    response: PermissionResponse,
  ): Promise<boolean> {
    const rec = await this.ensureSessionLoaded(sessionId);
    const perm = rec.pendingPermissions.get(requestId);
    if (perm) {
      rec.pendingPermissions.delete(requestId);
      try {
        this.writeJson({
          jsonrpc: '2.0',
          id: perm.rpcId,
          result: { outcome: response.outcome },
        });
      } catch {
        return false;
      }
      this.appendEvent(rec, 'permission_resolved' as DaemonEvent['type'], {
        sessionId,
        requestId,
        outcome: response.outcome,
      });
      this.bumpSyncState(rec, true);
      return true;
    }

    const question = rec.pendingQuestions.get(requestId);
    if (question) {
      rec.pendingQuestions.delete(requestId);
      const outcomeKind = (response.outcome as { outcome?: unknown })?.outcome;
      if (outcomeKind !== 'cancelled') {
        const answers = (response as { answers?: Record<string, string> })
          .answers;
        const formatted =
          answers && Object.keys(answers).length > 0
            ? Object.entries(answers)
                .sort(([a], [b]) => Number(a) - Number(b))
                .map(([k, v]) => `Q${Number(k) + 1}: ${v}`)
                .join('\n')
            : 'Proceed with the recommended options.';
        void this.prompt(sessionId, {
          prompt: [{ type: 'text', text: formatted }],
        }).catch(() => {});
      }
      this.bumpSyncState(rec, true);
      return true;
    }

    return false;
  }

  async sessionStatus(sessionId: string): Promise<DaemonSessionSummary> {
    const rec = await this.ensureSessionLoaded(sessionId);
    const pendingPermissions = [...rec.pendingPermissions.values()];
    const pendingQuestions = [...rec.pendingQuestions.values()];
    const pendingInteractions = [...pendingPermissions, ...pendingQuestions];
    const isWaitingForPermission = pendingPermissions.length > 0;
    const isWaitingForUserQuestion = pendingQuestions.length > 0;
    const hasPendingPermission =
      isWaitingForPermission || isWaitingForUserQuestion;
    const hasRunningBackgroundTasks =
      !rec.hasActivePrompt && rec.runningToolCallIds.size > 0;
    const activeWorkState =
      rec.hasActivePrompt || hasPendingPermission || hasRunningBackgroundTasks
        ? 'active'
        : 'idle';
    return {
      sessionId: rec.sessionId,
      workspaceCwd: rec.workspaceCwd,
      cwd: rec.workspaceCwd,
      displayName: rec.title ?? null,
      updatedAt: rec.updatedAt,
      clientCount: Math.max(1, rec.subscribers.size),
      hasActivePrompt: rec.hasActivePrompt,
      activeWorkState,
      isWaitingForPermission,
      isWaitingForUserQuestion,
      hasPendingPermission,
      hasRunningBackgroundTasks,
      pendingInteractionCount: pendingInteractions.length,
      pendingInteractions,
      pendingPermissions,
      pendingQuestions,
    } as unknown as DaemonSessionSummary;
  }

  async getCurrentSessionTurn(
    sessionId: string,
  ): Promise<DaemonSessionTurnStatus> {
    const rec = await this.ensureSessionLoaded(sessionId);
    return rec.currentTurn;
  }

  async getSessionTranscriptPage(
    sessionId: string,
    _opts?: DaemonSessionTranscriptPageOptions,
  ): Promise<DaemonSessionTranscriptPage> {
    const rec = await this.ensureSessionLoaded(sessionId);
    return {
      v: 1,
      sessionId: rec.sessionId,
      snapshot: rec.eventEpoch,
      events: rec.events.slice(),
      hasMore: false,
    } as unknown as DaemonSessionTranscriptPage;
  }

  async getSessionTurnIndexPage(
    sessionId: string,
    _opts?: DaemonSessionTurnIndexPageOptions,
  ): Promise<DaemonSessionTurnIndexPage> {
    const rec = await this.ensureSessionLoaded(sessionId);
    const turns: Array<Record<string, unknown>> = [];
    let ordinal = 1;
    for (const ev of rec.events) {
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
      sessionId: rec.sessionId,
      snapshot: rec.eventEpoch,
      totalTurns: turns.length,
      turns,
      hasMore: false,
    } as unknown as DaemonSessionTurnIndexPage;
  }

  async setSessionModel(
    sessionId: string,
    modelId: string,
  ): Promise<SetModelResult> {
    const rec = await this.ensureSessionLoaded(sessionId);
    await this.rpc('session/set_model', { sessionId, modelId });
    rec.models.currentModelId = modelId;
    this.appendEvent(rec, 'model_switched', {
      sessionId,
      modelId,
    });
    this.bumpSyncState(rec, true);
    return { modelId } as unknown as SetModelResult;
  }

  async setSessionApprovalMode(
    sessionId: string,
    mode: DaemonApprovalMode,
  ): Promise<DaemonApprovalModeResult> {
    const rec = await this.ensureSessionLoaded(sessionId);
    const previous = (rec.modes.currentModeId ||
      'default') as DaemonApprovalMode;
    const acpModeId =
      mode === 'auto-edit' ? 'accept-edits' : mode === 'yolo' ? 'auto' : mode;
    await this.rpc('session/set_mode', {
      sessionId,
      modeId: acpModeId,
    });
    rec.modes.currentModeId = mode;
    this.appendEvent(rec, 'approval_mode_changed', {
      sessionId,
      previous,
      next: mode,
      persisted: false,
    });
    this.bumpSyncState(rec, true);
    return {
      sessionId,
      mode,
      previous,
      persisted: false,
      planExitedOutOfBand: false,
    } as DaemonApprovalModeResult;
  }

  async setSessionConfigOption(
    sessionId: string,
    configId: 'reasoning_effort',
    value: ReasoningSelection,
  ): Promise<DaemonSessionConfigOptionResult> {
    const rec = await this.ensureSessionLoaded(sessionId);
    const opt = rec.configOptions.find(
      (o) => o.id === 'reasoning_effort' || o.id === 'thought_level',
    );
    const previous = (opt?.currentValue ?? 'high') as ReasoningSelection;
    const acpValue =
      value === 'max'
        ? 'xhigh'
        : value === 'none' || value === 'default'
          ? 'medium'
          : value;
    const res = await this.rpc('session/set_config_option', {
      sessionId,
      configId: 'thought_level',
      value: acpValue,
    });
    if (res['configOptions']) {
      rec.configOptions = normalizeConfigOptionsForUi(res['configOptions']);
    } else {
      for (const item of rec.configOptions) {
        if (item.id === 'thought_level' || item.id === 'reasoning_effort') {
          item.currentValue = acpValue;
        }
      }
    }
    this.appendEvent(rec, 'session_update', {
      sessionId,
      update: {
        sessionUpdate: 'config_options_update',
        configOptions: rec.configOptions,
      },
    });
    this.bumpSyncState(rec, true);
    return {
      configId,
      value: acpValue as ReasoningSelection,
      previous,
      persisted: false,
      configOptions: rec.configOptions,
    } as unknown as DaemonSessionConfigOptionResult;
  }

  async updateSessionMetadata(
    sessionId: string,
    metadata: { displayName?: string },
  ): Promise<SessionMetadataResult> {
    if (!this.ownsSession(sessionId)) {
      throw new UnknownSessionError(sessionId);
    }
    const rec = this.getOrCreateRecord(sessionId);
    const nextTitle = (metadata.displayName ?? '').trim();
    renameAntigravitySessionOnDisk(sessionId, nextTitle, this.appDataDir);
    rec.title = nextTitle || undefined;
    this.bumpSyncState(rec, true);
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
    const rec = await this.ensureSessionLoaded(sessionId);
    const lines: string[] = [
      `# ${rec.title ?? `Antigravity Session ${rec.sessionId}`}`,
      '',
    ];
    for (const ev of rec.events) {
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

  private collectMergedCommands(
    rec: AntigravitySessionRecord,
  ): AcpAvailableCommand[] {
    const merged: AcpAvailableCommand[] = [];
    const seen = new Set<string>();
    for (const cmd of rec.availableCommands) {
      if (!seen.has(cmd.name)) {
        seen.add(cmd.name);
        merged.push(cmd);
      }
    }
    for (const cmd of DEFAULT_ANTIGRAVITY_BUILTIN_COMMANDS) {
      if (!seen.has(cmd.name)) {
        seen.add(cmd.name);
        merged.push(cmd);
      }
    }
    const home = homedir();
    const extraSkills = scanSkillDirs([
      {
        dir: join(rec.workspaceCwd, '.gemini', 'skills'),
        sourceLabel: 'Workspace Skill',
      },
      {
        dir: join(rec.workspaceCwd, '.agents', 'skills'),
        sourceLabel: 'Workspace Skill',
      },
      {
        dir: join(rec.workspaceCwd, '.qwen', 'skills'),
        sourceLabel: 'Workspace Skill (Qwen)',
      },
      {
        dir: join(home, '.gemini', 'skills'),
        sourceLabel: 'Antigravity Skill',
      },
      {
        dir: join(home, '.agents', 'skills'),
        sourceLabel: 'Agent Skill',
      },
      {
        dir: join(this.appDataDir, 'builtin', 'skills'),
        sourceLabel: 'Antigravity Built-in Skill',
      },
      {
        dir: join(home, '.qwen', 'skills'),
        sourceLabel: 'Skill (Qwen)',
      },
    ]);
    for (const skill of extraSkills) {
      if (!seen.has(skill.name)) {
        seen.add(skill.name);
        merged.push(skill);
      }
    }
    return merged;
  }

  private expandQwenSkillSlashCommand(
    rec: AntigravitySessionRecord,
    promptText: string,
  ): string {
    const trimmed = promptText.trim();
    if (!trimmed.startsWith('/')) return promptText;
    const match = trimmed.match(/^\/([a-zA-Z0-9._-]+)(?:\s+([\s\S]*))?$/);
    if (!match?.[1]) return promptText;
    const cmdName = match[1];
    const rest = match[2]?.trim() ?? '';

    // Native Antigravity commands/skills are already expanded by `agy acp` itself.
    if (rec.availableCommands.some((c) => c.name === cmdName)) {
      return promptText;
    }

    const all = this.collectMergedCommands(rec);
    const hit = all.find((c) => c.name === cmdName && c._meta?.skillFilePath);
    if (!hit?._meta?.skillFilePath) return promptText;

    return (
      `Use the "${cmdName}" skill by first reading its instructions at ` +
      `${hit._meta.skillFilePath} and following them.` +
      (rest ? `\n\nUser request: ${rest}` : '')
    );
  }

  async sessionSupportedCommands(
    sessionId: string,
  ): Promise<DaemonSessionSupportedCommandsStatus> {
    const rec = await this.ensureSessionLoaded(sessionId);
    const availableCommands = this.collectMergedCommands(rec);
    const availableSkills = availableCommands
      .filter((c) => !BUILTIN_COMMAND_NAMES.has(c.name))
      .map((c) => ({
        name: c.name,
        description: c.description ?? '',
      }));
    return {
      v: 1,
      sessionId: rec.sessionId,
      availableCommands,
      availableSkills,
    } as unknown as DaemonSessionSupportedCommandsStatus;
  }

  async sessionResources(
    sessionId: string,
  ): Promise<DaemonSessionResourcesStatus> {
    const rec = await this.ensureSessionLoaded(sessionId);
    const skills = this.collectMergedCommands(rec)
      .filter((c) => !BUILTIN_COMMAND_NAMES.has(c.name))
      .map((c) => ({
        name: c.name,
        description: c.description ?? '',
        source: c._meta?.sourceLabel ?? 'Antigravity Skill',
        ...(c._meta?.skillFilePath ? { path: c._meta.skillFilePath } : {}),
      }));
    return {
      v: 1,
      sessionId: rec.sessionId,
      skills,
      mcpServers: [],
    } as unknown as DaemonSessionResourcesStatus;
  }

  async listSessionArtifacts(sessionId: string): Promise<{
    v: 1;
    sessionId: string;
    artifacts: Array<Record<string, unknown>>;
  }> {
    await this.ensureSessionLoaded(sessionId);
    const brainDir = join(this.appDataDir, 'brain', sessionId);
    const artifacts: Array<Record<string, unknown>> = [];
    if (existsSync(brainDir)) {
      try {
        for (const entry of readdirSync(brainDir).sort()) {
          if (
            entry.startsWith('.') ||
            entry === 'scratch' ||
            entry.endsWith('.resolved') ||
            entry.includes('.resolved.') ||
            entry.endsWith('.metadata.json')
          ) {
            continue;
          }
          const fullPath = join(brainDir, entry);
          const st = statSync(fullPath);
          if (!st.isFile()) continue;
          artifacts.push({
            id: entry,
            name: entry,
            path: fullPath,
            sizeBytes: st.size,
            updatedAt: new Date(st.mtimeMs).toISOString(),
          });
        }
      } catch {
        // ignore unreadable brain dir
      }
    }
    return { v: 1, sessionId, artifacts };
  }

  getLiveSessionsForWorkspace(
    workspaceCwd?: string,
  ): Array<Record<string, unknown>> {
    const target = workspaceCwd ? resolve(workspaceCwd) : undefined;
    const out: Array<Record<string, unknown>> = [];
    for (const [, rec] of this.sessions) {
      if (!rec.loaded) continue;
      if (target && rec.workspaceCwd !== target) continue;
      const isWaitingForPermission = rec.pendingPermissions.size > 0;
      const isWaitingForUserQuestion = rec.pendingQuestions.size > 0;
      const hasPendingPermission =
        isWaitingForPermission || isWaitingForUserQuestion;
      const hasRunningBackgroundTasks =
        !rec.hasActivePrompt && rec.runningToolCallIds.size > 0;
      const pendingInteractionCount =
        rec.pendingPermissions.size + rec.pendingQuestions.size;
      const activeWorkState =
        rec.hasActivePrompt || hasPendingPermission || hasRunningBackgroundTasks
          ? 'active'
          : 'idle';
      out.push({
        sessionId: rec.sessionId,
        cwd: rec.workspaceCwd,
        engine: 'antigravity',
        clientCount: Math.max(1, rec.subscribers.size),
        hasActivePrompt: rec.hasActivePrompt,
        activeWorkState,
        isWaitingForPermission,
        isWaitingForUserQuestion,
        hasPendingPermission,
        hasRunningBackgroundTasks,
        pendingInteractionCount,
        updatedAt: rec.updatedAt,
      });
    }
    return out;
  }

  async stop(): Promise<void> {
    if (this.diskWatchTimer) {
      clearInterval(this.diskWatchTimer);
      this.diskWatchTimer = null;
    }
    if (this.proc) {
      try {
        this.proc.kill('SIGTERM');
      } catch {
        // ignore
      }
      this.proc = null;
      this.initPromise = null;
    }
  }
}

/**
 * Wrap a Qwen `SessionDaemon` (such as `DaemonPool`), an `AntigravityBridge`,
 * and an optional `ClaudeBridge` into a single `SessionDaemon` that routes
 * Antigravity conversations to `agy acp`, Claude conversations to
 * `ClaudeBridge`, and Qwen conversations to `qwenDaemon`.
 */
export function createCompositeSessionDaemon(
  qwenDaemon: SessionDaemon,
  antigravity: AntigravityBridge,
  claude?: ClaudeBridge,
): SessionDaemon & {
  antigravity: AntigravityBridge;
  claude?: ClaudeBridge;
} {
  const emptyStatus = <T>(val: T) => Promise.resolve(val);
  const ownsClaude = (sessionId: string): boolean =>
    Boolean(claude?.ownsSession(sessionId));

  const overrides: Partial<SessionDaemon> & {
    antigravity: AntigravityBridge;
    claude?: ClaudeBridge;
  } = {
    antigravity,
    ...(claude ? { claude } : {}),

    async createOrAttachSession(req, clientId) {
      const engine = (req as { engine?: unknown }).engine;
      if (engine === 'antigravity') {
        return antigravity.createOrAttachSession(req);
      }
      if (engine === 'claude') {
        if (!claude) {
          throw new Error('Claude Code bridge is not configured');
        }
        return claude.createOrAttachSession(
          req as { workspaceCwd?: string; cwd?: string },
        );
      }
      return qwenDaemon.createOrAttachSession(req, clientId);
    },

    async resumeSession(sessionId, req) {
      if (antigravity.ownsSession(sessionId)) {
        return antigravity.resumeSession(sessionId, req);
      }
      if (ownsClaude(sessionId)) {
        return claude!.resumeSession(sessionId, req);
      }
      return qwenDaemon.resumeSession(sessionId, req);
    },

    async loadSession(sessionId, req, clientId) {
      if (antigravity.ownsSession(sessionId)) {
        return antigravity.loadSession(sessionId, req);
      }
      if (ownsClaude(sessionId)) {
        return claude!.loadSession(sessionId, req);
      }
      return qwenDaemon.loadSession(sessionId, req, clientId);
    },

    subscribeEvents(sessionId, opts) {
      if (antigravity.ownsSession(sessionId)) {
        return antigravity.subscribeEvents(sessionId, opts);
      }
      if (ownsClaude(sessionId)) {
        return claude!.subscribeEvents(sessionId, opts);
      }
      return qwenDaemon.subscribeEvents(sessionId, opts);
    },

    async prompt(
      sessionId,
      req,
      signal,
      clientId,
      onTurnFrame,
      onTurnSubscribed,
    ) {
      if (antigravity.ownsSession(sessionId)) {
        return antigravity.prompt(
          sessionId,
          req,
          signal,
          clientId,
          onTurnFrame,
          onTurnSubscribed,
        );
      }
      if (ownsClaude(sessionId)) {
        return claude!.prompt(
          sessionId,
          req,
          signal,
          clientId,
          onTurnFrame,
          onTurnSubscribed,
        );
      }
      return qwenDaemon.prompt(
        sessionId,
        req,
        signal,
        clientId,
        onTurnFrame,
        onTurnSubscribed,
      );
    },

    async cancel(sessionId, clientId) {
      if (antigravity.ownsSession(sessionId)) {
        return antigravity.cancel(sessionId);
      }
      if (ownsClaude(sessionId)) {
        return claude!.cancel(sessionId);
      }
      return qwenDaemon.cancel(sessionId, clientId);
    },

    async respondToSessionPermission(sessionId, requestId, response) {
      if (antigravity.ownsSession(sessionId)) {
        return antigravity.respondToSessionPermission(
          sessionId,
          requestId,
          response,
        );
      }
      if (ownsClaude(sessionId)) {
        return false;
      }
      return qwenDaemon.respondToSessionPermission(
        sessionId,
        requestId,
        response,
      );
    },

    async closeSession(sessionId, clientId) {
      if (antigravity.ownsSession(sessionId)) {
        return antigravity.closeSession(sessionId);
      }
      if (ownsClaude(sessionId)) {
        claude!.evictSession(sessionId);
        return;
      }
      return qwenDaemon.closeSession(sessionId, clientId);
    },

    async detachSession(sessionId, clientId) {
      if (antigravity.ownsSession(sessionId) || ownsClaude(sessionId)) {
        return;
      }
      return qwenDaemon.detachSession(sessionId, clientId);
    },

    async sessionContext(sessionId, clientId) {
      if (antigravity.ownsSession(sessionId)) {
        return antigravity.sessionContext(sessionId);
      }
      if (ownsClaude(sessionId)) {
        return claude!.sessionContext(sessionId);
      }
      return qwenDaemon.sessionContext(sessionId, clientId);
    },

    async sessionContextUsage(sessionId, opts, clientId) {
      if (antigravity.ownsSession(sessionId)) {
        return antigravity.sessionContextUsage(sessionId);
      }
      if (ownsClaude(sessionId)) {
        return claude!.sessionContextUsage(sessionId);
      }
      return qwenDaemon.sessionContextUsage(sessionId, opts, clientId);
    },

    async sessionStatus(sessionId, clientId) {
      if (antigravity.ownsSession(sessionId)) {
        return antigravity.sessionStatus(sessionId);
      }
      if (ownsClaude(sessionId)) {
        return claude!.sessionStatus(sessionId);
      }
      return qwenDaemon.sessionStatus(sessionId, clientId);
    },

    async getCurrentSessionTurn(sessionId, opts) {
      if (antigravity.ownsSession(sessionId)) {
        return antigravity.getCurrentSessionTurn(sessionId);
      }
      if (ownsClaude(sessionId)) {
        return claude!.getCurrentSessionTurn(sessionId);
      }
      return qwenDaemon.getCurrentSessionTurn(sessionId, opts);
    },

    async getSessionTranscriptPage(sessionId, opts) {
      if (antigravity.ownsSession(sessionId)) {
        return antigravity.getSessionTranscriptPage(sessionId, opts);
      }
      if (ownsClaude(sessionId)) {
        return claude!.getSessionTranscriptPage(sessionId, opts);
      }
      return qwenDaemon.getSessionTranscriptPage(sessionId, opts);
    },

    async getSessionTurnIndexPage(sessionId, opts) {
      if (antigravity.ownsSession(sessionId)) {
        return antigravity.getSessionTurnIndexPage(sessionId, opts);
      }
      if (ownsClaude(sessionId)) {
        return claude!.getSessionTurnIndexPage(sessionId, opts);
      }
      return qwenDaemon.getSessionTurnIndexPage(sessionId, opts);
    },

    async setSessionModel(sessionId, modelId, clientId) {
      if (antigravity.ownsSession(sessionId)) {
        return antigravity.setSessionModel(sessionId, modelId);
      }
      if (ownsClaude(sessionId)) {
        return claude!.setSessionModel(sessionId, modelId);
      }
      return qwenDaemon.setSessionModel(sessionId, modelId, clientId);
    },

    async setSessionApprovalMode(sessionId, mode, opts) {
      if (antigravity.ownsSession(sessionId)) {
        return antigravity.setSessionApprovalMode(sessionId, mode);
      }
      if (ownsClaude(sessionId)) {
        return claude!.setSessionApprovalMode(sessionId, mode);
      }
      return qwenDaemon.setSessionApprovalMode(sessionId, mode, opts);
    },

    async setSessionConfigOption(sessionId, configId, value, clientOrOptions) {
      if (antigravity.ownsSession(sessionId)) {
        return antigravity.setSessionConfigOption(sessionId, configId, value);
      }
      if (ownsClaude(sessionId)) {
        return claude!.setSessionConfigOption(sessionId, configId, value);
      }
      if (typeof qwenDaemon.setSessionConfigOption === 'function') {
        return qwenDaemon.setSessionConfigOption(
          sessionId,
          configId,
          value,
          clientOrOptions,
        );
      }
      throw new Error('Config option unsupported');
    },

    async updateSessionMetadata(sessionId, metadata, clientId) {
      if (antigravity.ownsSession(sessionId)) {
        return antigravity.updateSessionMetadata(sessionId, metadata);
      }
      if (ownsClaude(sessionId)) {
        return claude!.updateSessionMetadata(sessionId, metadata);
      }
      return qwenDaemon.updateSessionMetadata(sessionId, metadata, clientId);
    },

    async exportSession(sessionId, opts) {
      if (antigravity.ownsSession(sessionId)) {
        return antigravity.exportSession(sessionId, opts);
      }
      if (ownsClaude(sessionId)) {
        return claude!.exportSession(sessionId, opts);
      }
      return qwenDaemon.exportSession(sessionId, opts);
    },

    sessionWorkspaceCwd(sessionId) {
      if (antigravity.ownsSession(sessionId)) {
        return antigravity.sessionWorkspaceCwd(sessionId);
      }
      if (ownsClaude(sessionId)) {
        return claude!.sessionWorkspaceCwd(sessionId);
      }
      return qwenDaemon.sessionWorkspaceCwd?.(sessionId);
    },

    daemonEndpointForSession(sessionId) {
      if (antigravity.ownsSession(sessionId)) {
        const workspaceCwd =
          antigravity.sessionWorkspaceCwd(sessionId) ??
          antigravity.defaultWorkspaceCwd;
        return {
          url: 'antigravity://acp',
          token: 'antigravity-local',
          workspaceCwd,
        };
      }
      if (ownsClaude(sessionId)) {
        const workspaceCwd =
          claude!.sessionWorkspaceCwd(sessionId) ?? claude!.defaultWorkspaceCwd;
        return {
          url: 'claude://local',
          token: 'claude-local',
          workspaceCwd,
        };
      }
      return qwenDaemon.daemonEndpointForSession?.(sessionId);
    },

    // Auxiliary read endpoints polled by the chat UI for active sessions:
    async sessionAgents(sessionId, clientId) {
      if (antigravity.ownsSession(sessionId) || ownsClaude(sessionId)) {
        return emptyStatus({
          v: 1,
          sessionId,
          now: Date.now(),
          tasks: [],
        } as unknown as DaemonSessionAgentsStatus);
      }
      return qwenDaemon.sessionAgents(sessionId, clientId);
    },

    async sessionAgentTrace(sessionId, opts) {
      if (antigravity.ownsSession(sessionId) || ownsClaude(sessionId)) {
        return emptyStatus({
          v: 1,
          sessionId,
          nodes: [],
        } as unknown as DaemonAgentTrace);
      }
      return qwenDaemon.sessionAgentTrace(sessionId, opts);
    },

    async sessionTasks(sessionId, clientId) {
      if (antigravity.ownsSession(sessionId) || ownsClaude(sessionId)) {
        return emptyStatus({
          v: 1,
          sessionId,
          tasks: [],
        } as unknown as DaemonSessionTasksStatus);
      }
      return qwenDaemon.sessionTasks(sessionId, clientId);
    },

    async sessionWorkflowTasks(sessionId, clientId) {
      if (antigravity.ownsSession(sessionId) || ownsClaude(sessionId)) {
        return emptyStatus({
          v: 1,
          sessionId,
          tasks: [],
        } as unknown as DaemonSessionWorkflowTasksStatus);
      }
      return qwenDaemon.sessionWorkflowTasks(sessionId, clientId);
    },

    async sessionTaskOutput(sessionId, taskId, opts) {
      if (antigravity.ownsSession(sessionId) || ownsClaude(sessionId)) {
        return emptyStatus({
          v: 1,
          sessionId,
          taskId,
          output: '',
        } as unknown as DaemonSessionTaskOutputStatus);
      }
      return qwenDaemon.sessionTaskOutput(sessionId, taskId, opts);
    },

    async sessionStats(sessionId, clientId) {
      if (antigravity.ownsSession(sessionId) || ownsClaude(sessionId)) {
        return emptyStatus({
          v: 1,
          sessionId,
          stats: {},
        } as unknown as DaemonSessionStatsStatus);
      }
      return qwenDaemon.sessionStats(sessionId, clientId);
    },

    async sessionResources(sessionId, clientId) {
      if (antigravity.ownsSession(sessionId)) {
        return antigravity.sessionResources(sessionId);
      }
      if (ownsClaude(sessionId)) {
        return claude!.sessionResources(sessionId);
      }
      return qwenDaemon.sessionResources(sessionId, clientId);
    },

    async sessionSupportedCommands(sessionId, clientId) {
      if (antigravity.ownsSession(sessionId)) {
        return antigravity.sessionSupportedCommands(sessionId);
      }
      if (ownsClaude(sessionId)) {
        return claude!.sessionSupportedCommands(sessionId);
      }
      return qwenDaemon.sessionSupportedCommands(sessionId, clientId);
    },

    async listSessionArtifacts(sessionId, clientId) {
      if (antigravity.ownsSession(sessionId)) {
        return antigravity.listSessionArtifacts(sessionId);
      }
      if (ownsClaude(sessionId)) {
        return { v: 1, sessionId, artifacts: [] };
      }
      return qwenDaemon.listSessionArtifacts(sessionId, clientId);
    },

    async listSessionSources(sessionId, clientId) {
      if (antigravity.ownsSession(sessionId) || ownsClaude(sessionId)) {
        return emptyStatus({
          v: 1,
          sessionId,
          sources: [],
        } as unknown as SessionSourcesResult);
      }
      return qwenDaemon.listSessionSources(sessionId, clientId);
    },

    async sessionGoal(sessionId, clientId) {
      if (antigravity.ownsSession(sessionId) || ownsClaude(sessionId)) {
        return emptyStatus({
          v: 1,
          sessionId,
          goal: null,
        } as unknown as Awaited<ReturnType<SessionDaemon['sessionGoal']>>);
      }
      return qwenDaemon.sessionGoal(sessionId, clientId);
    },

    async sessionHooks(sessionId) {
      if (antigravity.ownsSession(sessionId) || ownsClaude(sessionId)) {
        return emptyStatus({
          v: 1,
          sessionId,
          hooks: [],
        } as unknown as DaemonSessionHooksStatus);
      }
      return qwenDaemon.sessionHooks(sessionId);
    },

    async getPendingPrompts(sessionId, opts) {
      if (antigravity.ownsSession(sessionId) || ownsClaude(sessionId)) {
        return { v: 1, sessionId, prompts: [] };
      }
      return qwenDaemon.getPendingPrompts(sessionId, opts);
    },

    async getMidTurnMessages(sessionId, opts) {
      if (antigravity.ownsSession(sessionId) || ownsClaude(sessionId)) {
        return { v: 1, sessionId, messages: [] };
      }
      return qwenDaemon.getMidTurnMessages(sessionId, opts);
    },

    async recapSession(sessionId, opts) {
      if (antigravity.ownsSession(sessionId) || ownsClaude(sessionId)) {
        return emptyStatus({
          v: 1,
          sessionId,
          recap: null,
        } as unknown as DaemonSessionRecapResult);
      }
      return qwenDaemon.recapSession(sessionId, opts);
    },

    async btwSession(sessionId, question, opts) {
      if (antigravity.ownsSession(sessionId) || ownsClaude(sessionId)) {
        return emptyStatus({
          v: 1,
          sessionId,
          answer: '',
        } as unknown as DaemonSessionBtwResult);
      }
      return qwenDaemon.btwSession(sessionId, question, opts);
    },

    async sessionSavedWorkflow(sessionId, name, clientId) {
      if (antigravity.ownsSession(sessionId) || ownsClaude(sessionId)) {
        return emptyStatus({
          v: 1,
          sessionId,
          workflow: null,
        } as unknown as DaemonSessionSavedWorkflowStatus);
      }
      return qwenDaemon.sessionSavedWorkflow(sessionId, name, clientId);
    },

    async getSessionLiveState(workspaceCwd) {
      const extraLive = [
        ...antigravity.getLiveSessionsForWorkspace(workspaceCwd),
        ...(claude?.getLiveSessionsForWorkspace(workspaceCwd) ?? []),
      ];
      try {
        const base = (await qwenDaemon.getSessionLiveState(workspaceCwd)) as
          | Record<string, unknown>
          | undefined;
        if (
          base &&
          typeof base === 'object' &&
          Array.isArray(base['sessions'])
        ) {
          return {
            ...base,
            sessions: [...(base['sessions'] as unknown[]), ...extraLive],
          };
        }
        return base;
      } catch (err) {
        if (extraLive.length > 0) {
          return { sessions: extraLive };
        }
        throw err;
      }
    },

    async peekSessionLiveState(workspaceCwd) {
      const extraLive = [
        ...antigravity.getLiveSessionsForWorkspace(workspaceCwd),
        ...(claude?.getLiveSessionsForWorkspace(workspaceCwd) ?? []),
      ];
      const base = (await qwenDaemon.peekSessionLiveState?.(workspaceCwd)) as
        | Record<string, unknown>
        | undefined;
      if (base && typeof base === 'object' && Array.isArray(base['sessions'])) {
        return {
          ...base,
          sessions: [...(base['sessions'] as unknown[]), ...extraLive],
        };
      }
      if (extraLive.length > 0) {
        return { sessions: extraLive, pooled: true };
      }
      return base;
    },

    async archiveSessionsData(sessionIds, clientId, workspaceCwd) {
      const agyIds = sessionIds.filter((id) => antigravity.ownsSession(id));
      const claudeIds = sessionIds.filter(
        (id) => !antigravity.ownsSession(id) && ownsClaude(id),
      );
      const qwenIds = sessionIds.filter(
        (id) => !antigravity.ownsSession(id) && !ownsClaude(id),
      );
      const archived: string[] = [];
      const alreadyArchived: string[] = [];
      const notFound: string[] = [];
      const errors: Array<{ sessionId: string; error: string }> = [];

      for (const id of agyIds) {
        await antigravity.evictSession(id);
        const outcome = archiveAntigravitySessionOnDisk(
          id,
          antigravity.appDataDir,
        );
        if (outcome === 'archived') archived.push(id);
        else if (outcome === 'already_archived') alreadyArchived.push(id);
        else notFound.push(id);
      }

      for (const id of claudeIds) {
        claude!.evictSession(id);
        const outcome = archiveClaudeSessionOnDisk(id, claude!.homeDir);
        if (outcome === 'archived') archived.push(id);
        else if (outcome === 'already_archived') alreadyArchived.push(id);
        else notFound.push(id);
      }

      if (qwenIds.length > 0) {
        const qwenRes = await qwenDaemon.archiveSessionsData(
          qwenIds,
          clientId,
          workspaceCwd,
        );
        archived.push(...(qwenRes.archived ?? []));
        alreadyArchived.push(...(qwenRes.alreadyArchived ?? []));
        notFound.push(...(qwenRes.notFound ?? []));
        errors.push(...(qwenRes.errors ?? []));
      }

      return {
        archived,
        alreadyArchived,
        notFound,
        errors,
      } as DaemonArchiveSessionsResult;
    },

    async unarchiveSessionsData(sessionIds, clientId, workspaceCwd) {
      const agyIds = sessionIds.filter((id) => antigravity.ownsSession(id));
      const claudeIds = sessionIds.filter(
        (id) => !antigravity.ownsSession(id) && ownsClaude(id),
      );
      const qwenIds = sessionIds.filter(
        (id) => !antigravity.ownsSession(id) && !ownsClaude(id),
      );
      const unarchived: string[] = [];
      const alreadyActive: string[] = [];
      const notFound: string[] = [];
      const errors: Array<{ sessionId: string; error: string }> = [];

      for (const id of agyIds) {
        const outcome = unarchiveAntigravitySessionOnDisk(
          id,
          antigravity.appDataDir,
        );
        if (outcome === 'unarchived') unarchived.push(id);
        else if (outcome === 'already_active') alreadyActive.push(id);
        else notFound.push(id);
      }

      for (const id of claudeIds) {
        const outcome = unarchiveClaudeSessionOnDisk(id, claude!.homeDir);
        if (outcome === 'unarchived') unarchived.push(id);
        else if (outcome === 'already_active') alreadyActive.push(id);
        else notFound.push(id);
      }

      if (qwenIds.length > 0) {
        const qwenRes = await qwenDaemon.unarchiveSessionsData(
          qwenIds,
          clientId,
          workspaceCwd,
        );
        unarchived.push(...(qwenRes.unarchived ?? []));
        alreadyActive.push(...(qwenRes.alreadyActive ?? []));
        notFound.push(...(qwenRes.notFound ?? []));
        errors.push(...(qwenRes.errors ?? []));
      }

      return {
        unarchived,
        alreadyActive,
        notFound,
        errors,
      } as DaemonUnarchiveSessionsResult;
    },

    async deleteSessionsData(sessionIds, clientId, workspaceCwd) {
      const agyIds = sessionIds.filter((id) => antigravity.ownsSession(id));
      const claudeIds = sessionIds.filter(
        (id) => !antigravity.ownsSession(id) && ownsClaude(id),
      );
      const qwenIds = sessionIds.filter(
        (id) => !antigravity.ownsSession(id) && !ownsClaude(id),
      );
      const removed: string[] = [];
      const notFound: string[] = [];
      const errors: Array<{ sessionId: string; error: string }> = [];

      for (const id of agyIds) {
        await antigravity.evictSession(id);
        const ok = deleteAntigravitySessionOnDisk(id, antigravity.appDataDir);
        if (ok) removed.push(id);
        else notFound.push(id);
      }

      for (const id of claudeIds) {
        claude!.evictSession(id);
        const ok = deleteClaudeSessionOnDisk(id, claude!.homeDir);
        if (ok) removed.push(id);
        else notFound.push(id);
      }

      if (qwenIds.length > 0) {
        const qwenRes = await qwenDaemon.deleteSessionsData(
          qwenIds,
          clientId,
          workspaceCwd,
        );
        removed.push(...(qwenRes.removed ?? []));
        notFound.push(...(qwenRes.notFound ?? []));
        errors.push(...(qwenRes.errors ?? []));
      }

      return {
        removed,
        notFound,
        errors,
      } as DaemonDeleteSessionsResult;
    },

    async listSessionsCatalog(
      request: DaemonSessionCatalogRequest,
      opts?: { signal?: AbortSignal; timeoutMs?: number },
    ): Promise<DaemonSessionCatalogResult> {
      return qwenDaemon.listSessionsCatalog(request, opts);
    },
  };

  return new Proxy(
    qwenDaemon as SessionDaemon & {
      antigravity: AntigravityBridge;
      claude?: ClaudeBridge;
    },
    {
      get(target, prop, receiver) {
        if (prop in overrides) {
          const val = (overrides as Record<string | symbol, unknown>)[prop];
          return typeof val === 'function' ? val.bind(overrides) : val;
        }
        const orig = Reflect.get(target, prop, receiver);
        return typeof orig === 'function' ? orig.bind(target) : orig;
      },
    },
  );
}

export { listAntigravitySessions };
