/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { isValidSessionId } from '../sessions/chatsPath.js';
import type { SessionListItem } from '../sessions/sessionList.js';

export interface AntigravitySessionSummary {
  sessionId: string;
  title?: string;
  titleSource?: 'manual' | 'auto';
  preview?: string;
  stepCount: number;
  updatedAt: string;
  cwd?: string;
  workspaceCwds: string[];
  status?: string;
  agentName?: string;
  spawnedBy?: string;
  archived?: boolean;
}

interface SummaryRow {
  conversation_id: string;
  title: string | null;
  preview: string | null;
  step_count: number | null;
  last_modified_time: string | null;
  workspace_uris: string | null;
  status: string | null;
  agent_name: string | null;
  parent_conversation_id: string | null;
}

/**
 * Resolve the Antigravity CLI app data directory (`~/.gemini/antigravity-cli`
 * by default, or `ANTIGRAVITY_APP_DATA_DIR` when set for tests/overrides).
 */
export function defaultAntigravityAppDataDir(home = homedir()): string {
  const env = process.env['ANTIGRAVITY_APP_DATA_DIR'];
  if (typeof env === 'string' && env.trim().length > 0) {
    return resolve(env.trim());
  }
  return join(home, '.gemini', 'antigravity-cli');
}

export function antigravityConversationsDir(
  appDataDir = defaultAntigravityAppDataDir(),
): string {
  return join(appDataDir, 'conversations');
}

export function antigravityArchivedConversationsDir(
  appDataDir = defaultAntigravityAppDataDir(),
): string {
  return join(appDataDir, 'conversations-archived');
}

export function antigravitySummariesDbPath(
  appDataDir = defaultAntigravityAppDataDir(),
): string {
  return join(appDataDir, 'conversation_summaries.db');
}

export function antigravityAnnotationsDir(
  appDataDir = defaultAntigravityAppDataDir(),
): string {
  return join(appDataDir, 'annotations');
}

export function antigravityCustomTitlesPath(
  appDataDir = defaultAntigravityAppDataDir(),
): string {
  return join(appDataDir, 'rc-custom-titles.json');
}

/**
 * Read gateway-persisted manual titles for Antigravity conversations.
 * `conversation_summaries.db` is a derived cache that `agy`'s language server
 * regenerates from its in-memory state/annotations, so durable user renames
 * are also persisted here and take precedence over auto-generated summaries.
 */
export function readAntigravityCustomTitles(
  appDataDir = defaultAntigravityAppDataDir(),
): Record<string, string> {
  const filePath = antigravityCustomTitlesPath(appDataDir);
  if (!existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (isValidSessionId(k) && typeof v === 'string' && v.trim().length > 0) {
        out[k] = v.trim();
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeAntigravityCustomTitlesMap(
  map: Record<string, string>,
  appDataDir: string,
): boolean {
  const filePath = antigravityCustomTitlesPath(appDataDir);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    mkdirSync(appDataDir, { recursive: true });
    writeFileSync(tmpPath, JSON.stringify(map, null, 2) + '\n', 'utf8');
    renameSync(tmpPath, filePath);
    return true;
  } catch {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // ignore
    }
    return false;
  }
}

function writeAntigravityCustomTitle(
  sessionId: string,
  displayName: string,
  appDataDir: string,
): boolean {
  if (!isValidSessionId(sessionId)) return false;
  const trimmed = displayName.trim();
  const map = readAntigravityCustomTitles(appDataDir);
  if (trimmed) {
    map[sessionId] = trimmed;
  } else {
    delete map[sessionId];
  }
  return writeAntigravityCustomTitlesMap(map, appDataDir);
}

function removeAntigravityCustomTitle(
  sessionId: string,
  appDataDir: string,
): void {
  if (!isValidSessionId(sessionId)) return;
  const map = readAntigravityCustomTitles(appDataDir);
  if (!(sessionId in map)) return;
  delete map[sessionId];
  writeAntigravityCustomTitlesMap(map, appDataDir);
}

function escapePbtxtString(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t');
}

function writeAntigravityAnnotationTitle(
  sessionId: string,
  displayName: string,
  appDataDir: string,
): boolean {
  if (!isValidSessionId(sessionId)) return false;
  const trimmed = displayName.trim();
  if (!trimmed) return false;
  const dir = antigravityAnnotationsDir(appDataDir);
  const filePath = join(dir, `${sessionId}.pbtxt`);
  const hasFile = existsSync(filePath);
  if (!hasFile && !existsSync(dir)) return false;

  const titleField = `title:"${escapePbtxtString(trimmed)}"`;
  let nextContent = titleField;
  if (hasFile) {
    try {
      const existing = readFileSync(filePath, 'utf8');
      if (/\btitle\s*:\s*"(?:\\.|[^"\\])*"/.test(existing)) {
        nextContent = existing.replace(
          /\btitle\s*:\s*"(?:\\.|[^"\\])*"/,
          () => titleField,
        );
      } else if (existing.trim().length > 0) {
        nextContent = `${titleField} ${existing}`;
      }
    } catch {
      nextContent = titleField;
    }
  }

  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmpPath, nextContent, 'utf8');
    renameSync(tmpPath, filePath);
    return true;
  } catch {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // ignore
    }
    return false;
  }
}

/**
 * Parse `workspace_uris` JSON array (e.g. `["file:///home/evan/projects/foo"]`)
 * into deduplicated, normalized filesystem paths.
 */
export function parseWorkspaceUris(raw: string | null | undefined): string[] {
  if (typeof raw !== 'string' || raw.trim().length === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: string[] = [];
  for (const item of parsed) {
    if (typeof item !== 'string' || item.trim().length === 0) continue;
    const trimmed = item.trim();
    let p: string | undefined;
    if (trimmed.startsWith('file://')) {
      try {
        p = resolve(fileURLToPath(trimmed));
      } catch {
        continue;
      }
    } else if (trimmed.startsWith('/')) {
      p = resolve(trimmed);
    }
    if (p && !out.includes(p)) out.push(p);
  }
  return out;
}

/**
 * Convert SQLite/Go timestamp strings like `'2026-11-27 21:29:05.772533867+00:00'`
 * into a standard ISO-8601 string.
 */
export function normalizeAntigravityTimestamp(
  raw: string | null | undefined,
  fallbackMs = Date.now(),
): string {
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const normalized = raw
      .trim()
      .replace(' ', 'T')
      .replace(/(\.\d{3})\d+/, '$1');
    const ms = Date.parse(normalized);
    if (Number.isFinite(ms)) {
      return new Date(ms).toISOString();
    }
  }
  return new Date(fallbackMs).toISOString();
}

/**
 * True when `sessionId` has an Antigravity conversation `.db` file on disk
 * (active or archived).
 */
export function isAntigravitySessionOnDisk(
  sessionId: string,
  appDataDir = defaultAntigravityAppDataDir(),
): boolean {
  if (!isValidSessionId(sessionId)) return false;
  return (
    existsSync(
      join(antigravityConversationsDir(appDataDir), `${sessionId}.db`),
    ) ||
    existsSync(
      join(antigravityArchivedConversationsDir(appDataDir), `${sessionId}.db`),
    )
  );
}

function rowToSummary(
  row: SummaryRow,
  appDataDir: string,
  fallbackCwd?: string,
  customTitles?: Record<string, string>,
): AntigravitySessionSummary | undefined {
  const sessionId = row.conversation_id;
  if (!isValidSessionId(sessionId)) return undefined;
  const activePath = join(
    antigravityConversationsDir(appDataDir),
    `${sessionId}.db`,
  );
  const archivedPath = join(
    antigravityArchivedConversationsDir(appDataDir),
    `${sessionId}.db`,
  );
  const isActive = existsSync(activePath);
  const isArchived = !isActive && existsSync(archivedPath);
  if (!isActive && !isArchived) return undefined;

  const workspaceCwds = parseWorkspaceUris(row.workspace_uris);
  const cwd =
    workspaceCwds[0] ?? (fallbackCwd ? resolve(fallbackCwd) : undefined);
  const manualTitle = customTitles?.[sessionId];
  const dbTitle =
    typeof row.title === 'string' && row.title.trim().length > 0
      ? row.title.trim()
      : undefined;
  const title = manualTitle || dbTitle;
  const titleSource: 'manual' | 'auto' | undefined = manualTitle
    ? 'manual'
    : dbTitle
      ? 'auto'
      : undefined;
  const rawPreview =
    typeof row.preview === 'string' && row.preview.trim().length > 0
      ? row.preview.trim()
      : undefined;
  const preview =
    rawPreview && rawPreview !== title && rawPreview !== dbTitle
      ? rawPreview.replace(/\s+/g, ' ').slice(0, 140)
      : undefined;
  const spawnedBy = deriveAntigravitySpawnedBy(
    row.parent_conversation_id,
    row.agent_name,
    title,
  );

  let fallbackMtime = Date.now();
  try {
    fallbackMtime = statSync(isActive ? activePath : archivedPath).mtimeMs;
  } catch {
    // keep Date.now()
  }

  return {
    sessionId,
    ...(title ? { title } : {}),
    ...(title && titleSource ? { titleSource } : {}),
    ...(preview ? { preview } : {}),
    stepCount: typeof row.step_count === 'number' ? row.step_count : 0,
    updatedAt: normalizeAntigravityTimestamp(
      row.last_modified_time,
      fallbackMtime,
    ),
    ...(cwd ? { cwd } : {}),
    workspaceCwds,
    ...(typeof row.status === 'string' && row.status
      ? { status: row.status }
      : {}),
    ...(spawnedBy ? { spawnedBy } : {}),
    ...(isArchived ? { archived: true } : {}),
  };
}

function deriveAntigravitySpawnedBy(
  parentConversationId: string | null | undefined,
  agentName: string | null | undefined,
  effectiveTitle: string | undefined,
): string | undefined {
  const parentId =
    typeof parentConversationId === 'string' &&
    parentConversationId.trim().length > 0
      ? parentConversationId.trim()
      : undefined;
  if (parentId) return parentId;
  const agent =
    typeof agentName === 'string' && agentName.trim().length > 0
      ? agentName.trim()
      : undefined;
  return agent && !effectiveTitle ? `agent:${agent}` : undefined;
}

export interface AntigravitySessionDiskStatus {
  sessionId: string;
  activeOnDisk: boolean;
  status?: string;
  title?: string;
  titleSource?: 'manual' | 'auto';
  updatedAt?: string;
  workspaceCwds: string[];
  /** Non-empty when this row is a subagent thread (parent conversation id or `agent:<name>`). */
  spawnedBy?: string;
}

const ANTIGRAVITY_ACTIVE_DISK_STATUSES = new Set([
  'CASCADE_RUN_STATUS_RUNNING',
  'CASCADE_RUN_STATUS_BUSY',
  'CASCADE_RUN_STATUS_CANCELING',
]);

/**
 * True when an Antigravity `conversation_summaries.status` string represents an
 * active run (running, busy, or canceling).
 */
export function isAntigravityDiskStatusActive(
  status: string | null | undefined,
): boolean {
  return (
    typeof status === 'string' &&
    ANTIGRAVITY_ACTIVE_DISK_STATUSES.has(status.trim())
  );
}

/**
 * True when the latest step in `<sessionId>.db` is an in-flight `ask_question`
 * (`step_type = 132`, non-terminal status `1` / `2` / `9` without a
 * `Completed At:` marker), meaning an external CLI/WSL turn is parked waiting
 * for user input. Never throws.
 */
export function hasPendingAntigravityAskQuestionOnDisk(
  sessionId: string,
  appDataDir = defaultAntigravityAppDataDir(),
): boolean {
  if (!isValidSessionId(sessionId)) return false;
  const dbPath = join(
    antigravityConversationsDir(appDataDir),
    `${sessionId}.db`,
  );
  if (!existsSync(dbPath)) return false;
  let db: Database.Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const row = db
      .prepare(
        `SELECT step_type, status, step_payload
           FROM steps
          ORDER BY idx DESC
          LIMIT 1`,
      )
      .get() as
      | {
          step_type: number | null;
          status: number | null;
          step_payload: Buffer | null;
        }
      | undefined;
    if (!row || row.step_type !== 132) return false;
    if (row.status !== 1 && row.status !== 2 && row.status !== 9) return false;
    const buf = row.step_payload;
    if (!Buffer.isBuffer(buf) || buf.length === 0) return false;
    const text = buf.toString('utf8');
    return text.includes('ask_question') && !text.includes('Completed At:');
  } catch {
    return false;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }
}

/**
 * Default staleness cutoff when discovering untracked standalone CLI `agy`
 * conversations that report an active status in `conversation_summaries.db`.
 * Bounds out crashed/SIGKILLed historical rows without suppressing real runs.
 */
export const ANTIGRAVITY_EXTERNAL_ACTIVE_MAX_AGE_MS = 15 * 60 * 1000;

/**
 * Discover Antigravity conversations actively running in standalone `agy` CLI
 * processes (outside `qwen-rc attach`) by querying `conversation_summaries.db`
 * for active `CASCADE_RUN_STATUS_*` rows modified within `maxAgeMs`.
 */
export function listExternallyActiveAntigravitySessions(
  appDataDir = defaultAntigravityAppDataDir(),
  maxAgeMs = ANTIGRAVITY_EXTERNAL_ACTIVE_MAX_AGE_MS,
  nowMs = Date.now(),
): AntigravitySessionDiskStatus[] {
  const dbPath = antigravitySummariesDbPath(appDataDir);
  if (!existsSync(dbPath)) return [];
  const convDir = antigravityConversationsDir(appDataDir);
  const customTitles = readAntigravityCustomTitles(appDataDir);
  let db: Database.Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const rows = db
      .prepare(
        `SELECT conversation_id, title, last_modified_time, workspace_uris, status,
                agent_name, parent_conversation_id
           FROM conversation_summaries
          WHERE status IN (
            'CASCADE_RUN_STATUS_RUNNING',
            'CASCADE_RUN_STATUS_BUSY',
            'CASCADE_RUN_STATUS_CANCELING'
          )`,
      )
      .all() as Array<{
      conversation_id: string;
      title: string | null;
      last_modified_time: string | null;
      workspace_uris: string | null;
      status: string | null;
      agent_name: string | null;
      parent_conversation_id: string | null;
    }>;
    const out: AntigravitySessionDiskStatus[] = [];
    for (const row of rows) {
      const sid = row.conversation_id;
      if (!isValidSessionId(sid)) continue;
      if (!existsSync(join(convDir, `${sid}.db`))) continue;
      const updatedAt = normalizeAntigravityTimestamp(row.last_modified_time);
      const updatedMs = Date.parse(updatedAt);
      if (
        Number.isFinite(maxAgeMs) &&
        maxAgeMs >= 0 &&
        (!Number.isFinite(updatedMs) || nowMs - updatedMs > maxAgeMs)
      ) {
        continue;
      }
      const manualTitle = customTitles[sid];
      const dbTitle =
        typeof row.title === 'string' && row.title.trim()
          ? row.title.trim()
          : undefined;
      const effectiveTitle = manualTitle || dbTitle;
      const titleSource: 'manual' | 'auto' | undefined = manualTitle
        ? 'manual'
        : dbTitle
          ? 'auto'
          : undefined;
      const spawnedBy = deriveAntigravitySpawnedBy(
        row.parent_conversation_id,
        row.agent_name,
        effectiveTitle,
      );
      out.push({
        sessionId: sid,
        activeOnDisk: true,
        ...(typeof row.status === 'string' && row.status.trim()
          ? { status: row.status.trim() }
          : {}),
        ...(effectiveTitle ? { title: effectiveTitle } : {}),
        ...(effectiveTitle && titleSource ? { titleSource } : {}),
        updatedAt,
        workspaceCwds: parseWorkspaceUris(row.workspace_uris),
        ...(spawnedBy ? { spawnedBy } : {}),
      });
    }
    return out;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }
}

export function listAntigravitySubagentsForParents(
  parentIds: string[],
  appDataDir = defaultAntigravityAppDataDir(),
): AntigravitySessionSummary[] {
  const validParents = [
    ...new Set(parentIds.filter((id) => isValidSessionId(id))),
  ];
  if (validParents.length === 0) return [];
  const dbPath = antigravitySummariesDbPath(appDataDir);
  if (!existsSync(dbPath)) return [];
  const convDir = antigravityConversationsDir(appDataDir);
  const customTitles = readAntigravityCustomTitles(appDataDir);
  let db: Database.Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const placeholders = validParents.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT conversation_id, title, preview, step_count, last_modified_time,
                workspace_uris, status, agent_name, parent_conversation_id
           FROM conversation_summaries
          WHERE parent_conversation_id IN (${placeholders})`,
      )
      .all(...validParents) as SummaryRow[];
    const out: AntigravitySessionSummary[] = [];
    for (const row of rows) {
      const sid = row.conversation_id;
      if (!isValidSessionId(sid)) continue;
      if (!existsSync(join(convDir, `${sid}.db`))) continue;
      const manualTitle = customTitles[sid];
      const dbTitle =
        typeof row.title === 'string' && row.title.trim()
          ? row.title.trim()
          : undefined;
      const effectiveTitle = manualTitle || dbTitle;
      const titleSource: 'manual' | 'auto' | undefined = manualTitle
        ? 'manual'
        : dbTitle
          ? 'auto'
          : undefined;
      const workspaceCwds = parseWorkspaceUris(row.workspace_uris);
      const spawnedBy =
        typeof row.parent_conversation_id === 'string' &&
        row.parent_conversation_id.trim()
          ? row.parent_conversation_id.trim()
          : undefined;
      out.push({
        sessionId: sid,
        ...(effectiveTitle ? { title: effectiveTitle } : {}),
        ...(effectiveTitle && titleSource ? { titleSource } : {}),
        ...(typeof row.preview === 'string' && row.preview.trim()
          ? { preview: row.preview.trim() }
          : {}),
        stepCount: typeof row.step_count === 'number' ? row.step_count : 0,
        updatedAt: normalizeAntigravityTimestamp(row.last_modified_time),
        ...(workspaceCwds[0] ? { cwd: workspaceCwds[0] } : {}),
        workspaceCwds,
        ...(typeof row.status === 'string' && row.status.trim()
          ? { status: row.status.trim() }
          : {}),
        ...(typeof row.agent_name === 'string' && row.agent_name.trim()
          ? { agentName: row.agent_name.trim() }
          : {}),
        ...(spawnedBy ? { spawnedBy } : {}),
      });
    }
    return out;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }
}

/**
 * Batch-read current summary status, title, workspaces, and active `.db`
 * presence for a set of Antigravity session IDs in a single read-only SQLite
 * query. Used by live-state snapshots so WSL terminal turns
 * (`CASCADE_RUN_STATUS_RUNNING`) and archived/deleted sessions are reflected
 * accurately without spawning `agy acp`.
 */
export function readAntigravitySessionStatuses(
  sessionIds: string[],
  appDataDir = defaultAntigravityAppDataDir(),
): Map<string, AntigravitySessionDiskStatus> {
  const out = new Map<string, AntigravitySessionDiskStatus>();
  const valid = [...new Set(sessionIds.filter((id) => isValidSessionId(id)))];
  if (valid.length === 0) return out;

  const convDir = antigravityConversationsDir(appDataDir);
  const customTitles = readAntigravityCustomTitles(appDataDir);
  for (const id of valid) {
    const manualTitle = customTitles[id];
    out.set(id, {
      sessionId: id,
      activeOnDisk: existsSync(join(convDir, `${id}.db`)),
      ...(manualTitle
        ? { title: manualTitle, titleSource: 'manual' as const }
        : {}),
      workspaceCwds: [],
    });
  }

  const dbPath = antigravitySummariesDbPath(appDataDir);
  if (!existsSync(dbPath)) return out;

  let db: Database.Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const placeholders = valid.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT conversation_id, title, last_modified_time, workspace_uris, status,
                agent_name, parent_conversation_id
           FROM conversation_summaries
          WHERE conversation_id IN (${placeholders})`,
      )
      .all(...valid) as Array<{
      conversation_id: string;
      title: string | null;
      last_modified_time: string | null;
      workspace_uris: string | null;
      status: string | null;
      agent_name: string | null;
      parent_conversation_id: string | null;
    }>;
    for (const row of rows) {
      const entry = out.get(row.conversation_id);
      if (!entry) continue;
      if (typeof row.status === 'string' && row.status.trim().length > 0) {
        entry.status = row.status.trim();
      }
      if (
        entry.titleSource !== 'manual' &&
        typeof row.title === 'string' &&
        row.title.trim().length > 0
      ) {
        entry.title = row.title.trim();
        entry.titleSource = 'auto';
      }
      if (
        typeof row.last_modified_time === 'string' &&
        row.last_modified_time.trim().length > 0
      ) {
        entry.updatedAt = normalizeAntigravityTimestamp(row.last_modified_time);
      }
      entry.workspaceCwds = parseWorkspaceUris(row.workspace_uris);
      const spawnedBy = deriveAntigravitySpawnedBy(
        row.parent_conversation_id,
        row.agent_name,
        entry.title,
      );
      if (spawnedBy) entry.spawnedBy = spawnedBy;
    }
  } catch {
    // best-effort read; keep activeOnDisk checks from stat/existsSync
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }
  return out;
}

/**
 * Look up a single Antigravity session summary by ID.
 */
export function findAntigravitySession(
  sessionId: string,
  appDataDir = defaultAntigravityAppDataDir(),
  fallbackCwd?: string,
): AntigravitySessionSummary | undefined {
  if (!isValidSessionId(sessionId)) return undefined;
  const customTitles = readAntigravityCustomTitles(appDataDir);
  const dbPath = antigravitySummariesDbPath(appDataDir);
  if (existsSync(dbPath)) {
    let db: Database.Database | undefined;
    try {
      db = new Database(dbPath, { readonly: true, fileMustExist: true });
      const row = db
        .prepare(
          `SELECT conversation_id, title, preview, step_count, last_modified_time,
                  workspace_uris, status, agent_name, parent_conversation_id
             FROM conversation_summaries
            WHERE conversation_id = ?`,
        )
        .get(sessionId) as SummaryRow | undefined;
      if (row) {
        const summary = rowToSummary(
          row,
          appDataDir,
          fallbackCwd,
          customTitles,
        );
        if (summary) return summary;
      }
    } catch {
      // fall through to disk stat check
    } finally {
      try {
        db?.close();
      } catch {
        // ignore close errors
      }
    }
  }

  const activePath = join(
    antigravityConversationsDir(appDataDir),
    `${sessionId}.db`,
  );
  const archivedPath = join(
    antigravityArchivedConversationsDir(appDataDir),
    `${sessionId}.db`,
  );
  const isActive = existsSync(activePath);
  const isArchived = !isActive && existsSync(archivedPath);
  if (!isActive && !isArchived) return undefined;
  let mtimeMs = Date.now();
  try {
    mtimeMs = statSync(isActive ? activePath : archivedPath).mtimeMs;
  } catch {
    // ignore
  }
  const resolvedFallback = fallbackCwd ? resolve(fallbackCwd) : undefined;
  const manualTitle = customTitles[sessionId];
  return {
    sessionId,
    ...(manualTitle
      ? { title: manualTitle, titleSource: 'manual' as const }
      : {}),
    stepCount: 0,
    updatedAt: new Date(mtimeMs).toISOString(),
    ...(resolvedFallback ? { cwd: resolvedFallback } : {}),
    workspaceCwds: resolvedFallback ? [resolvedFallback] : [],
    ...(isArchived ? { archived: true } : {}),
  };
}

export interface ListAntigravitySessionsOptions {
  appDataDir?: string;
  /** Filter to sessions associated with these workspaces unless `includeAllWorkspaces` is true. */
  workspaces?: string[];
  /** When true, return all Antigravity sessions across all workspaces with their true `cwd`. */
  includeAllWorkspaces?: boolean;
  /** Filter by archive state ('active' by default). */
  archiveState?: 'active' | 'archived';
  /** Fallback cwd for sessions whose `workspace_uris` is empty. */
  fallbackCwd?: string;
}

/**
 * Read Antigravity sessions from `conversation_summaries.db` and map them to
 * `SessionListItem[]` with `engine: 'antigravity'`.
 */
export async function listAntigravitySessions(
  opts: ListAntigravitySessionsOptions = {},
): Promise<SessionListItem[]> {
  const appDataDir = opts.appDataDir ?? defaultAntigravityAppDataDir();
  const dbPath = antigravitySummariesDbPath(appDataDir);
  if (!existsSync(dbPath)) return [];

  const wantArchived = opts.archiveState === 'archived';
  const targetWorkspaces =
    opts.workspaces && opts.workspaces.length > 0
      ? new Set(opts.workspaces.map((w) => resolve(w)))
      : undefined;

  let rows: SummaryRow[] = [];
  let db: Database.Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    rows = db
      .prepare(
        `SELECT conversation_id, title, preview, step_count, last_modified_time,
                workspace_uris, status, agent_name, parent_conversation_id
           FROM conversation_summaries
          ORDER BY last_modified_time DESC`,
      )
      .all() as SummaryRow[];
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }

  const customTitles = readAntigravityCustomTitles(appDataDir);
  const out: SessionListItem[] = [];
  for (const row of rows) {
    const summary = rowToSummary(
      row,
      appDataDir,
      opts.fallbackCwd,
      customTitles,
    );
    if (!summary) continue;
    if (Boolean(summary.archived) !== wantArchived) continue;

    let effectiveCwd = summary.cwd;
    if (!opts.includeAllWorkspaces && targetWorkspaces) {
      const matched = summary.workspaceCwds.find((w) =>
        targetWorkspaces.has(w),
      );
      if (matched) {
        effectiveCwd = matched;
      } else if (
        summary.workspaceCwds.length === 0 &&
        effectiveCwd &&
        targetWorkspaces.has(effectiveCwd)
      ) {
        // Unscoped session falls under the fallback workspace
      } else {
        continue;
      }
    }

    out.push({
      sessionId: summary.sessionId,
      engine: 'antigravity',
      ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
      ...(summary.title
        ? {
            title: summary.title,
            titleSource: summary.titleSource ?? ('auto' as const),
          }
        : {}),
      ...(summary.preview ? { preview: summary.preview } : {}),
      ...(summary.spawnedBy ? { spawnedBy: summary.spawnedBy } : {}),
      forks: [],
      updatedAt: summary.updatedAt,
      ...(wantArchived ? { archived: true as const } : {}),
    });
  }

  return out;
}

/**
 * Rename an Antigravity conversation durably:
 * 1. Updates `conversation_summaries.db` (best-effort immediate cache sync).
 * 2. Updates `annotations/<sessionId>.pbtxt` when Antigravity annotations exist.
 * 3. Persists the manual title in `rc-custom-titles.json` so a running `agy`
 *    language server regenerating `conversation_summaries.db` cannot revert it.
 */
export function renameAntigravitySessionOnDisk(
  sessionId: string,
  displayName: string,
  appDataDir = defaultAntigravityAppDataDir(),
  opts?: { persistIfMissingOnDisk?: boolean },
): boolean {
  if (!isValidSessionId(sessionId)) return false;
  const trimmed = displayName.trim();
  if (!trimmed) return false;

  let dbUpdated = false;
  const dbPath = antigravitySummariesDbPath(appDataDir);
  if (existsSync(dbPath)) {
    let db: Database.Database | undefined;
    try {
      db = new Database(dbPath, { fileMustExist: true });
      const info = db
        .prepare(
          `UPDATE conversation_summaries
              SET title = ?
            WHERE conversation_id = ?`,
        )
        .run(trimmed, sessionId);
      dbUpdated = info.changes > 0;
    } catch {
      // fall through to durable override persistence
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }

  const knownOnDisk =
    dbUpdated ||
    isAntigravitySessionOnDisk(sessionId, appDataDir) ||
    existsSync(
      join(antigravityAnnotationsDir(appDataDir), `${sessionId}.pbtxt`),
    );

  if (!knownOnDisk && !opts?.persistIfMissingOnDisk) {
    return false;
  }

  writeAntigravityAnnotationTitle(sessionId, trimmed, appDataDir);
  const persisted = writeAntigravityCustomTitle(sessionId, trimmed, appDataDir);
  return dbUpdated || persisted;
}

export function archiveAntigravitySessionOnDisk(
  sessionId: string,
  appDataDir = defaultAntigravityAppDataDir(),
): 'archived' | 'already_archived' | 'not_found' {
  if (!isValidSessionId(sessionId)) return 'not_found';
  const activePath = join(
    antigravityConversationsDir(appDataDir),
    `${sessionId}.db`,
  );
  const archDir = antigravityArchivedConversationsDir(appDataDir);
  const archivedPath = join(archDir, `${sessionId}.db`);
  if (existsSync(activePath)) {
    mkdirSync(archDir, { recursive: true });
    renameSync(activePath, archivedPath);
    return 'archived';
  }
  if (existsSync(archivedPath)) return 'already_archived';
  return 'not_found';
}

export function unarchiveAntigravitySessionOnDisk(
  sessionId: string,
  appDataDir = defaultAntigravityAppDataDir(),
): 'unarchived' | 'already_active' | 'not_found' {
  if (!isValidSessionId(sessionId)) return 'not_found';
  const convDir = antigravityConversationsDir(appDataDir);
  const activePath = join(convDir, `${sessionId}.db`);
  const archivedPath = join(
    antigravityArchivedConversationsDir(appDataDir),
    `${sessionId}.db`,
  );
  if (existsSync(archivedPath)) {
    mkdirSync(convDir, { recursive: true });
    renameSync(archivedPath, activePath);
    return 'unarchived';
  }
  if (existsSync(activePath)) return 'already_active';
  return 'not_found';
}

export function deleteAntigravitySessionOnDisk(
  sessionId: string,
  appDataDir = defaultAntigravityAppDataDir(),
): boolean {
  if (!isValidSessionId(sessionId)) return false;
  const activePath = join(
    antigravityConversationsDir(appDataDir),
    `${sessionId}.db`,
  );
  const archivedPath = join(
    antigravityArchivedConversationsDir(appDataDir),
    `${sessionId}.db`,
  );
  let removed = false;
  if (existsSync(activePath)) {
    rmSync(activePath, { force: true });
    removed = true;
  }
  if (existsSync(archivedPath)) {
    rmSync(archivedPath, { force: true });
    removed = true;
  }
  const dbPath = antigravitySummariesDbPath(appDataDir);
  if (existsSync(dbPath)) {
    let db: Database.Database | undefined;
    try {
      db = new Database(dbPath, { fileMustExist: true });
      db.prepare(
        `DELETE FROM conversation_summaries WHERE conversation_id = ?`,
      ).run(sessionId);
    } catch {
      // ignore
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }
  removeAntigravityCustomTitle(sessionId, appDataDir);
  return removed;
}

/**
 * Compute a content signature of the `steps` table in `<sessionId>.db` so
 * external turns written by an `agy --resume <id>` WSL tab are detected
 * without false-triggering on SQLite WAL open/close checkpoints.
 * Falls back to file stat sizes/mtimes when `<sessionId>.db` is a non-SQLite
 * test stub.
 */
export function getAntigravitySessionStepSignature(
  sessionId: string,
  appDataDir = defaultAntigravityAppDataDir(),
): string {
  if (!isValidSessionId(sessionId)) return 'invalid';
  const dbPath = join(
    antigravityConversationsDir(appDataDir),
    `${sessionId}.db`,
  );
  if (existsSync(dbPath)) {
    let db: Database.Database | undefined;
    try {
      db = new Database(dbPath, { readonly: true, fileMustExist: true });
      const row = db
        .prepare(
          `SELECT COUNT(*) AS cnt,
                  COALESCE(MAX(idx), -1) AS maxIdx,
                  COALESCE(SUM(status), 0) AS statusSum,
                  COALESCE(SUM(LENGTH(step_payload)), 0) AS payloadBytes
           FROM steps`,
        )
        .get() as
        | {
            cnt: number;
            maxIdx: number;
            statusSum: number;
            payloadBytes: number;
          }
        | undefined;
      if (row && typeof row.cnt === 'number') {
        return `steps:${row.cnt}:${row.maxIdx}:${row.statusSum}:${row.payloadBytes}`;
      }
    } catch {
      // Fall through to stat signature (e.g. non-SQLite stub in unit tests)
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }
  const walPath = `${dbPath}-wal`;
  const parts: string[] = [];
  for (const p of [dbPath, walPath]) {
    try {
      const st = statSync(p);
      parts.push(`${st.size}:${Math.floor(st.mtimeMs)}`);
    } catch {
      parts.push('0:0');
    }
  }
  return `stat:${parts.join('|')}`;
}

/**
 * Extract user answers stored inside `step_type = 132` (`ask_question`) rows
 * in `<sessionId>.db`, keyed by `toolCallId` (e.g. `call_3220899136318824025`).
 *
 * When a user answers an `ask_question` in Antigravity (either from the WSL TUI
 * form or via `session/prompt` in `agy acp`), Antigravity records the user's
 * answer inside the `ask_question` step's protobuf payload rather than as a
 * separate `USER_INPUT` step, and `agy acp`'s `session/load` omits it. Reading
 * these answers from SQLite lets `AntigravityBridge` restore the user's
 * messages into the transcript in exact chronological order.
 */
export function readAntigravityAskQuestionAnswers(
  sessionId: string,
  appDataDir = defaultAntigravityAppDataDir(),
): Map<string, string> {
  const out = new Map<string, string>();
  if (!isValidSessionId(sessionId)) return out;
  const dbPath = join(
    antigravityConversationsDir(appDataDir),
    `${sessionId}.db`,
  );
  if (!existsSync(dbPath)) return out;

  let db: Database.Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const rows = db
      .prepare(
        `SELECT step_payload FROM steps WHERE step_type = 132 ORDER BY idx ASC`,
      )
      .all() as Array<{ step_payload: Buffer | null }>;

    const marker = Buffer.from('Created At: ', 'utf8');
    for (const row of rows) {
      const buf = row.step_payload;
      if (!Buffer.isBuffer(buf) || buf.length === 0) continue;
      const fullText = buf.toString('utf8');
      const callMatch = fullText.match(/call_[0-9]+/);
      if (!callMatch?.[0]) continue;
      const toolCallId = callMatch[0];

      const pos = buf.indexOf(marker);
      if (pos <= 0) continue;

      let extracted: string | undefined;
      for (const vlen of [1, 2, 3]) {
        const start = pos - vlen;
        if (start < 0) continue;
        let val = 0;
        let shift = 0;
        let ok = true;
        for (let i = start; i < pos; i++) {
          const byte = buf[i]!;
          val |= (byte & 0x7f) << shift;
          shift += 7;
          if (i < pos - 1 && (byte & 0x80) === 0) ok = false;
          if (i === pos - 1 && (byte & 0x80) !== 0) ok = false;
        }
        if (ok && val > 20 && pos + val <= buf.length) {
          const candidate = buf.subarray(pos, pos + val).toString('utf8');
          if (
            candidate.includes('Completed At:') &&
            candidate.includes('A1:')
          ) {
            extracted = candidate;
            break;
          }
        }
      }
      if (!extracted) continue;

      const body = extracted
        .replace(/^Created At:[^\n]*\nCompleted At:[^\n]*\n+/, '')
        .trim();
      if (!body) continue;

      const parts = body.split(/\n(?=A\d+:\s)/);
      const cleaned = parts
        .map((p) => p.replace(/^A\d+:\s*/, '').trim())
        .filter((p) => p.length > 0);
      if (cleaned.length === 0) continue;

      const unique = new Set(cleaned);
      const userAnswer =
        unique.size === 1
          ? cleaned[0]!
          : cleaned.map((c, idx) => `Q${idx + 1}: ${c}`).join('\n');
      if (userAnswer) {
        out.set(toolCallId, userAnswer);
      }
    }
  } catch {
    // ignore unreadable or non-SQLite stub
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
  return out;
}
