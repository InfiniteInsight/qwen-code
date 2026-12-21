/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { RequestHandler } from 'express';
import type { SessionDaemon } from '../daemonPool.js';
import type { AgentRecord, AgentRegistry } from '../agents/agentRegistry.js';
import {
  hasPendingAntigravityAskQuestionOnDisk,
  listAntigravitySubagentsForParents,
  type AntigravitySessionSummary,
} from '../antigravity/antigravitySessions.js';

/** Normalized lifecycle bucket for the global subagents summary (#315). */
export type SubagentSummaryStatus =
  | 'active'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface SubagentSummaryItem {
  id: string;
  source: 'in-process' | 'thread' | 'gateway';
  status: SubagentSummaryStatus;
  name: string;
  model?: string;
  description?: string;
  /**
   * Session to open when tapped: for `in-process` subagents this is the parent
   * conversation hosting the subagent (opening its Agents sheet); for `thread`
   * and `gateway` subagents this is the subagent's own session id.
   */
  sessionId: string;
  /** Tool-use / task id when `source === 'in-process'`, for trace jump. */
  agentKey?: string;
  parentSessionId?: string;
  parentTitle?: string;
  cwd?: string;
  engine?: 'qwen' | 'antigravity';
  updatedAt?: string;
}

export interface SubagentSummaryCounts {
  active: number;
  paused: number;
  completed: number;
  failed: number;
  cancelled: number;
}

export interface SubagentSummaryResponse {
  total: number;
  counts: SubagentSummaryCounts;
  items: SubagentSummaryItem[];
  now: number;
}

export interface SubagentsSummaryDeps {
  daemon: Pick<
    SessionDaemon,
    | 'getSessionLiveState'
    | 'peekSessionLiveState'
    | 'peekAllPooledWorkspaces'
    | 'sessionAgents'
  >;
  agentRegistry?: Pick<AgentRegistry, 'list'>;
  /** Optional Antigravity appDataDir override (or reader for tests). */
  antigravityAppDataDir?: string;
  listAntigravitySubagents?: (
    parentIds: string[],
  ) => AntigravitySessionSummary[];
  hasPendingAntigravityQuestion?: (sessionId: string) => boolean;
  /** Short coalescing cache TTL in ms (default 1500; 0 disables cache). */
  cacheTtlMs?: number;
  now?: () => number;
}

const DEFAULT_CACHE_TTL_MS = 1500;
const MAX_PARENT_ROSTER_READS = 32;
const ROSTER_CONCURRENCY = 6;

const STATUS_RANK: Record<SubagentSummaryStatus, number> = {
  active: 0,
  paused: 1,
  failed: 2,
  completed: 3,
  cancelled: 4,
};

function nonEmptyString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
}

/** Normalize an in-process agent task status (`GET /session/:id/agents`). */
export function normalizeTaskAgentStatus(raw: unknown): SubagentSummaryStatus {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s === 'running' || s === 'active' || s === 'in_progress') return 'active';
  if (s === 'paused' || s === 'blocked' || s === 'waiting') return 'paused';
  if (s === 'failed' || s === 'error' || s === 'errored') return 'failed';
  if (
    s === 'cancelled' ||
    s === 'canceled' ||
    s === 'abandoned' ||
    s === 'stopped' ||
    s === 'killed'
  ) {
    return 'cancelled';
  }
  return 'completed';
}

/** Normalize a gateway AgentRegistry status (`GET /rc/agents`). */
export function normalizeGatewayAgentStatus(
  status: AgentRecord['status'],
): SubagentSummaryStatus {
  switch (status) {
    case 'running':
      return 'active';
    case 'blocked':
      return 'paused';
    case 'failed':
    case 'orphaned':
      return 'failed';
    case 'cancelled':
      return 'cancelled';
    case 'completed':
    default:
      return 'completed';
  }
}

interface LiveStateEntry {
  sessionId: string;
  cwd?: string;
  displayName?: string;
  engine?: 'qwen' | 'antigravity';
  parentSessionId?: string;
  spawnedBy?: string;
  hasActivePrompt?: boolean;
  activeWorkState?: string;
  isWaitingForPermission?: boolean;
  isWaitingForUserQuestion?: boolean;
  hasRunningBackgroundTasks?: boolean;
  updatedAt?: string;
}

function classifyLiveThreadStatus(
  entry: LiveStateEntry,
): SubagentSummaryStatus {
  if (entry.isWaitingForPermission || entry.isWaitingForUserQuestion) {
    return 'paused';
  }
  if (
    entry.hasActivePrompt ||
    entry.activeWorkState === 'active' ||
    entry.hasRunningBackgroundTasks
  ) {
    return 'active';
  }
  return 'completed';
}

function classifyAntigravityDiskStatus(
  summary: AntigravitySessionSummary,
  hasPendingQuestion: (sessionId: string) => boolean,
): SubagentSummaryStatus {
  if (hasPendingQuestion(summary.sessionId)) return 'paused';
  const st = (summary.status ?? '').toUpperCase();
  if (st.includes('RUNNING') || st.includes('BUSY')) return 'active';
  if (st.includes('FAIL') || st.includes('ERROR')) return 'failed';
  if (st.includes('CANCEL')) return 'cancelled';
  return 'completed';
}

function extractLiveSessions(
  snapshot: unknown,
  fallbackCwd?: string,
): LiveStateEntry[] {
  if (!snapshot || typeof snapshot !== 'object') return [];
  const rawList = (snapshot as { sessions?: unknown }).sessions;
  if (!Array.isArray(rawList)) return [];
  const out: LiveStateEntry[] = [];
  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    const sessionId = nonEmptyString(r['sessionId']);
    if (!sessionId) continue;
    const engine = r['engine'] === 'antigravity' ? 'antigravity' : 'qwen';
    out.push({
      sessionId,
      cwd: nonEmptyString(r['cwd']) ?? fallbackCwd,
      displayName:
        nonEmptyString(r['displayName']) ?? nonEmptyString(r['title']),
      engine,
      parentSessionId: nonEmptyString(r['parentSessionId']),
      spawnedBy: nonEmptyString(r['spawnedBy']),
      hasActivePrompt: r['hasActivePrompt'] === true,
      activeWorkState: nonEmptyString(r['activeWorkState']),
      isWaitingForPermission: r['isWaitingForPermission'] === true,
      isWaitingForUserQuestion: r['isWaitingForUserQuestion'] === true,
      hasRunningBackgroundTasks: r['hasRunningBackgroundTasks'] === true,
      updatedAt: nonEmptyString(r['updatedAt']),
    });
  }
  return out;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (true) {
        const i = next++;
        if (i >= items.length) return;
        results[i] = await fn(items[i]!);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

/**
 * Compute the global subagents summary across all currently pooled workspace
 * daemons (in-process subagents + live sub-session threads), live Antigravity
 * sessions/subagents, and gateway-managed `AgentRegistry` records (#315).
 * Never spawns new daemons or touches idle-reaper timestamps.
 */
export async function collectSubagentsSummary(
  deps: SubagentsSummaryDeps,
): Promise<SubagentSummaryResponse> {
  const now = (deps.now ?? Date.now)();
  const liveById = new Map<string, LiveStateEntry>();

  // 1. Collect live-state across every currently-pooled workspace (no spawn).
  const pooledCwds = deps.daemon.peekAllPooledWorkspaces?.();
  if (
    Array.isArray(pooledCwds) &&
    pooledCwds.length > 0 &&
    deps.daemon.peekSessionLiveState
  ) {
    await Promise.all(
      pooledCwds.map(async (cwd, idx) => {
        try {
          const snap = await deps.daemon.peekSessionLiveState!(
            cwd,
            idx === 0 ? { includeAllAntigravity: true } : undefined,
          );
          for (const entry of extractLiveSessions(snap, cwd)) {
            if (!liveById.has(entry.sessionId)) {
              liveById.set(entry.sessionId, entry);
            }
          }
        } catch {
          // Ignore one workspace's transient failure; keep the rest.
        }
      }),
    );
  } else if (deps.daemon.peekSessionLiveState) {
    try {
      const snap = await deps.daemon.peekSessionLiveState(undefined, {
        includeAllAntigravity: true,
      });
      for (const entry of extractLiveSessions(snap)) {
        liveById.set(entry.sessionId, entry);
      }
    } catch {
      // Best-effort.
    }
  } else {
    try {
      const snap = await deps.daemon.getSessionLiveState(undefined, {
        includeAllAntigravity: true,
      });
      for (const entry of extractLiveSessions(snap)) {
        liveById.set(entry.sessionId, entry);
      }
    } catch {
      // Best-effort.
    }
  }

  const parentTitles = new Map<string, string>();
  const liveParentSessions: LiveStateEntry[] = [];
  const liveAgyParentIds: string[] = [];

  for (const entry of liveById.values()) {
    const isSubThread = Boolean(entry.parentSessionId || entry.spawnedBy);
    if (!isSubThread) {
      if (entry.displayName)
        parentTitles.set(entry.sessionId, entry.displayName);
      if (entry.engine === 'antigravity') {
        liveAgyParentIds.push(entry.sessionId);
      } else {
        liveParentSessions.push(entry);
      }
    }
  }

  const itemsByKey = new Map<string, SubagentSummaryItem>();
  const threadSessionIds = new Set<string>();

  // 2. Gateway-managed agents (AgentRegistry) take priority for their sessionId
  // because they retain terminal completed/failed/cancelled states after the
  // daemon session goes idle or closes.
  if (deps.agentRegistry) {
    for (const rec of deps.agentRegistry.list()) {
      let status = normalizeGatewayAgentStatus(rec.status);
      const live = liveById.get(rec.sessionId);
      if (
        status === 'active' &&
        live &&
        (live.isWaitingForPermission || live.isWaitingForUserQuestion)
      ) {
        status = 'paused';
      }
      const parentId = nonEmptyString(rec.parentSessionId);
      const taskText = nonEmptyString(rec.task);
      const updatedAt = nonEmptyString(rec.finishedAt) ?? rec.spawnedAt;
      threadSessionIds.add(rec.sessionId);
      itemsByKey.set(`session:${rec.sessionId}`, {
        id: rec.agentId,
        source: 'gateway',
        status,
        name: nonEmptyString(rec.agentType) ?? 'agent',
        ...(taskText ? { description: taskText } : {}),
        sessionId: rec.sessionId,
        ...(parentId
          ? {
              parentSessionId: parentId,
              ...(parentTitles.get(parentId)
                ? { parentTitle: parentTitles.get(parentId) }
                : {}),
            }
          : {}),
        ...(live?.cwd ? { cwd: live.cwd } : {}),
        engine: live?.engine ?? 'qwen',
        updatedAt,
      });
    }
  }

  // 3. Live sub-session threads (Qwen create_sub_session & live Antigravity subagents).
  for (const entry of liveById.values()) {
    const parentId = entry.parentSessionId ?? entry.spawnedBy;
    if (!parentId) continue;
    if (threadSessionIds.has(entry.sessionId)) continue;
    threadSessionIds.add(entry.sessionId);
    itemsByKey.set(`session:${entry.sessionId}`, {
      id: entry.sessionId,
      source: 'thread',
      status: classifyLiveThreadStatus(entry),
      name: entry.displayName ?? `subagent ${entry.sessionId.slice(0, 8)}`,
      sessionId: entry.sessionId,
      parentSessionId: parentId,
      ...(parentTitles.get(parentId)
        ? { parentTitle: parentTitles.get(parentId) }
        : {}),
      ...(entry.cwd ? { cwd: entry.cwd } : {}),
      engine: entry.engine ?? 'qwen',
      ...(entry.updatedAt ? { updatedAt: entry.updatedAt } : {}),
    });
  }

  // 4. Completed/recent Antigravity subagents whose parent conversation is live.
  if (liveAgyParentIds.length > 0) {
    const listAgySubs =
      deps.listAntigravitySubagents ??
      ((ids: string[]) =>
        listAntigravitySubagentsForParents(ids, deps.antigravityAppDataDir));
    const hasPendingQ =
      deps.hasPendingAntigravityQuestion ??
      ((sid: string) =>
        hasPendingAntigravityAskQuestionOnDisk(
          sid,
          deps.antigravityAppDataDir,
        ));
    for (const sub of listAgySubs(liveAgyParentIds)) {
      if (threadSessionIds.has(sub.sessionId)) continue;
      threadSessionIds.add(sub.sessionId);
      const parentId = sub.spawnedBy;
      itemsByKey.set(`session:${sub.sessionId}`, {
        id: sub.sessionId,
        source: 'thread',
        status: classifyAntigravityDiskStatus(sub, hasPendingQ),
        name: sub.title ?? `subagent ${sub.sessionId.slice(0, 8)}`,
        ...(sub.preview ? { description: sub.preview } : {}),
        sessionId: sub.sessionId,
        ...(parentId ? { parentSessionId: parentId } : {}),
        ...(parentId && parentTitles.get(parentId)
          ? { parentTitle: parentTitles.get(parentId) }
          : {}),
        ...(sub.cwd ? { cwd: sub.cwd } : {}),
        engine: 'antigravity',
        updatedAt: sub.updatedAt,
      });
    }
  }

  // 5. In-process subagents (`GET /session/:id/agents`) for live Qwen parents.
  // Prioritize actively working parents first if the cap is exceeded.
  const parentsToQuery = [...liveParentSessions]
    .sort((a, b) => {
      const aBusy =
        a.hasActivePrompt ||
        a.activeWorkState === 'active' ||
        a.hasRunningBackgroundTasks
          ? 0
          : 1;
      const bBusy =
        b.hasActivePrompt ||
        b.activeWorkState === 'active' ||
        b.hasRunningBackgroundTasks
          ? 0
          : 1;
      return aBusy - bBusy;
    })
    .slice(0, MAX_PARENT_ROSTER_READS);

  await mapWithConcurrency(
    parentsToQuery,
    ROSTER_CONCURRENCY,
    async (parent) => {
      try {
        const roster = await deps.daemon.sessionAgents(parent.sessionId);
        const rawTasks = (roster as { tasks?: unknown } | undefined)?.tasks;
        if (!Array.isArray(rawTasks)) return;
        for (const raw of rawTasks) {
          if (!raw || typeof raw !== 'object') continue;
          const t = raw as Record<string, unknown>;
          if (t['kind'] !== 'agent') continue;
          const id = nonEmptyString(t['id']);
          if (!id) continue;
          const toolUseId = nonEmptyString(t['toolUseId']);
          const name =
            nonEmptyString(t['subagentType']) ??
            nonEmptyString(t['agentType']) ??
            nonEmptyString(t['name']) ??
            nonEmptyString(t['description']) ??
            'subagent';
          const description = nonEmptyString(t['description']);
          const model = nonEmptyString(t['model']);
          const updatedMs =
            typeof t['endTime'] === 'number'
              ? t['endTime']
              : typeof t['startTime'] === 'number'
                ? t['startTime']
                : undefined;
          const key = `inproc:${parent.sessionId}:${id}`;
          itemsByKey.set(key, {
            id,
            source: 'in-process',
            status: normalizeTaskAgentStatus(t['status']),
            name,
            ...(model ? { model } : {}),
            ...(description && description !== name ? { description } : {}),
            sessionId: parent.sessionId,
            agentKey: toolUseId ?? id,
            parentSessionId: parent.sessionId,
            ...(parent.displayName ? { parentTitle: parent.displayName } : {}),
            ...(parent.cwd ? { cwd: parent.cwd } : {}),
            engine: 'qwen',
            ...(updatedMs !== undefined && Number.isFinite(updatedMs)
              ? { updatedAt: new Date(updatedMs).toISOString() }
              : parent.updatedAt
                ? { updatedAt: parent.updatedAt }
                : {}),
          });
        }
      } catch {
        // Session dropped or older daemon without /agents: skip silently.
      }
    },
  );

  const items = [...itemsByKey.values()].sort((a, b) => {
    const rankDiff = STATUS_RANK[a.status] - STATUS_RANK[b.status];
    if (rankDiff !== 0) return rankDiff;
    const ta = a.updatedAt ? Date.parse(a.updatedAt) : 0;
    const tb = b.updatedAt ? Date.parse(b.updatedAt) : 0;
    const aMs = Number.isFinite(ta) ? ta : 0;
    const bMs = Number.isFinite(tb) ? tb : 0;
    if (tb !== ta) return bMs - aMs;
    return a.name.localeCompare(b.name);
  });

  const counts: SubagentSummaryCounts = {
    active: 0,
    paused: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
  };
  for (const item of items) {
    counts[item.status] += 1;
  }

  return {
    total: items.length,
    counts,
    items,
    now,
  };
}

/**
 * GET /rc/subagents/summary - global subagent count and status summary across
 * active workspaces, Antigravity subagents, and gateway-managed agents (#315).
 * OWNER-scoped at the mount. Unaudited poll with short coalescing cache.
 */
export function createSubagentsSummaryRoute(
  deps: SubagentsSummaryDeps,
): RequestHandler {
  const ttlMs = deps.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const nowFn = deps.now ?? Date.now;
  let cached: { at: number; body: SubagentSummaryResponse } | undefined;
  let inFlight: Promise<SubagentSummaryResponse> | undefined;

  return async (req, res) => {
    const fresh = req.query['fresh'] === '1';
    try {
      const now = nowFn();
      if (!fresh && ttlMs > 0 && cached && now - cached.at < ttlMs) {
        res.status(200).json(cached.body);
        return;
      }
      if (!inFlight) {
        inFlight = collectSubagentsSummary(deps).finally(() => {
          inFlight = undefined;
        });
      }
      const body = await inFlight;
      if (ttlMs > 0) {
        cached = { at: nowFn(), body };
      }
      res.status(200).json(body);
    } catch {
      if (!res.headersSent) {
        res.status(502).json({
          error: 'Subagents summary unavailable',
          code: 'subagents_summary_failed',
        });
      }
    }
  };
}
