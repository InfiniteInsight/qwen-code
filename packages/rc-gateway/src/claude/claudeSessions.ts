/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { DaemonEvent } from '@qwen-code/sdk';
import { isValidSessionId } from '../sessions/chatsPath.js';
import {
  MAX_LIST_SESSIONS,
  type SessionListItem,
} from '../sessions/sessionList.js';

/**
 * Reads Claude Code conversations off disk. Claude Code has no ACP surface
 * (`claude --help` reports no `acp` subcommand), so unlike Antigravity there is
 * no process to talk to for a listing: the store IS the interface, and the live
 * registry is a directory of per-pid files.
 *
 * Store shape, measured on /home/evan/.claude on 2026-11-30:
 * - 6,326 files under `projects/`, of which 4,429 are `.jsonl`.
 * - 2,776 of those sit at depth 2, i.e. `projects/<encoded-cwd>/<id>.jsonl`.
 *   Those are the listable conversations.
 * - The rest are not conversations: 1,647 live under a `<id>/subagents/` or
 *   `<id>/tool-results/` subtree, 6 are root-level `agent-<hash>.jsonl`, and the
 *   remainder are `memory/` markdown plus `tool-results/` sidecars.
 * So the depth rule is the load-bearing filter, and it is enforced here by
 * listing only the DIRECT `.jsonl` children of each `projects/` entry. Nothing
 * is ever recursed into, which also means a `<id>/` transcript directory's
 * nested subagent files can never be mistaken for conversations.
 */

/** A listable Claude conversation. */
export interface ClaudeSessionListItem extends SessionListItem {
  engine: 'claude';
}

/** `CLAUDE_CONFIG_DIR` is read by the CLI itself (123 literal occurrences in
 * the 2.1.332 binary). `CLAUDE_HOME` and `CLAUDE_CODE_DIR` are not (0 each). */
export function defaultClaudeHomeDir(home = homedir()): string {
  const fromEnv = process.env['CLAUDE_CONFIG_DIR']?.trim();
  return fromEnv && isAbsolute(fromEnv) ? fromEnv : join(home, '.claude');
}

export function claudeProjectsDir(homeDir = defaultClaudeHomeDir()): string {
  return join(homeDir, 'projects');
}

export function claudeArchivedProjectsDir(
  homeDir = defaultClaudeHomeDir(),
): string {
  return join(homeDir, 'projects-archived');
}

/** Live interactive/background sessions, one JSON file per pid. */
export function claudeRegistryDir(homeDir = defaultClaudeHomeDir()): string {
  return join(homeDir, 'sessions');
}

export interface ListClaudeSessionsOptions {
  homeDir?: string;
  /** Filter to these workspaces unless `includeAllWorkspaces` is set. */
  workspaces?: string[];
  /** Return conversations across every workspace, each with its true `cwd`. */
  includeAllWorkspaces?: boolean;
  /** Filter by archive state ('active' by default). */
  archiveState?: 'active' | 'archived';
  /** Reported as `cwd` for a transcript that carries none. */
  fallbackCwd?: string;
  /** Cap on transcripts opened per call; defaults to `MAX_LIST_SESSIONS`. */
  limit?: number;
}

/**
 * Bytes read from each end of a transcript while harvesting metadata. A
 * full-store scan showed the newest `ai-title` record lands within 64 KiB of
 * EOF in 2,746 of 2,746 titled transcripts, so a tail window reaches the
 * current title without reading the file. Bounded reads are mandatory here:
 * the largest transcript on this host is 100,061,989 bytes.
 */
const METADATA_WINDOW_BYTES = 64 * 1024;

/** Preview length, matching sessions/sessionList.ts PREVIEW_MAX_CHARS. */
const PREVIEW_MAX_CHARS = 120;

/** One parsed JSONL line, or null when the line is not a JSON object. */
function parseLine(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const obj = JSON.parse(trimmed) as unknown;
    return obj && typeof obj === 'object' && !Array.isArray(obj)
      ? (obj as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** A UTF-8 string field, trimmed, or undefined. */
function str(rec: Record<string, unknown>, key: string): string | undefined {
  const v = rec[key];
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t.length > 0 ? t : undefined;
}

/**
 * First text block of a `user` record. Claude stores `message.content` as
 * either a bare string or an array of typed blocks, and a subagent turn is
 * marked `isSidechain: true`.
 */
function userText(rec: Record<string, unknown>): string | undefined {
  const msg = rec['message'];
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return undefined;
  const content = (msg as Record<string, unknown>)['content'];
  const clean = (raw: string): string | undefined => {
    const t = raw.replace(/\s+/g, ' ').trim();
    if (!t) return undefined;
    return t.length > PREVIEW_MAX_CHARS
      ? t.slice(0, PREVIEW_MAX_CHARS) + '…'
      : t;
  };
  if (typeof content === 'string') return clean(content);
  if (Array.isArray(content)) {
    for (const block of content) {
      if (!block || typeof block !== 'object' || Array.isArray(block)) continue;
      const b = block as Record<string, unknown>;
      if (b['type'] === 'text' && typeof b['text'] === 'string') {
        const hit = clean(b['text']);
        if (hit) return hit;
      }
    }
  }
  return undefined;
}

/** Reads `length` bytes starting at `position`. */
function readWindow(path: string, position: number, length: number): Buffer {
  const buf = Buffer.alloc(Math.max(0, length));
  if (buf.length === 0) return buf;
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const n = readSync(fd, buf, 0, buf.length, position);
    return n === buf.length ? buf : buf.subarray(0, Math.max(0, n));
  } catch {
    return Buffer.alloc(0);
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Complete lines inside a window.
 *
 * `startsMidRecord`: the window began partway into a record, so its first
 * fragment is a tail of a line already counted (or unread) and must be dropped.
 * `endsAtEof`: the window reached the end of the file, so its last fragment is
 * a whole record and must be kept even without a trailing newline. Getting
 * this wrong silently discards the newest record of every transcript that does
 * not end in a newline, which is exactly where the current `ai-title` lives.
 */
function completeLines(
  buf: Buffer,
  startsMidRecord: boolean,
  endsAtEof: boolean,
): string[] {
  const text = buf.toString('utf8');
  if (!text) return [];
  const all = text.split('\n');
  if (startsMidRecord && all.length > 1) all.shift();
  if (!endsAtEof && all.length > 0) all.pop();
  return all;
}

/** What a head+tail harvest learned about one transcript. */
interface TranscriptMetadata {
  title?: string;
  titleSource?: 'manual' | 'auto';
  cwd?: string;
  preview?: string;
  /** Last timestamp seen in either window, as epoch ms. */
  lastTimestampMs?: number;
}

/** ISO-8601 to epoch ms, tolerating a space date separator. */
function toEpochMs(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const ms = Date.parse(raw.replace(' ', 'T'));
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * Harvests listing metadata from the two windows of one transcript. Records
 * that are not conversation content (api-request-blob, cost-state, queue
 * operations, hook noise) are skipped by type rather than parsed for meaning.
 * A sidechain (subagent) record never supplies the title, cwd or preview when a
 * non-sidechain record in the same file could, because the row being listed is
 * the parent conversation.
 */
function harvest(records: Array<Record<string, unknown>>): TranscriptMetadata {
  const out: TranscriptMetadata = {};
  let sidechainCwd: string | undefined;
  let sidechainPreview: string | undefined;
  for (const rec of records) {
    const type = str(rec, 'type');
    const ts = toEpochMs(str(rec, 'timestamp'));
    if (ts !== undefined) {
      out.lastTimestampMs = Math.max(out.lastTimestampMs ?? 0, ts);
    }
    const sidechain = rec['isSidechain'] === true;
    if (type === 'custom-title') {
      const t = str(rec, 'customTitle');
      if (t && !sidechain) {
        out.title = t;
        out.titleSource = 'manual';
      }
      continue;
    }
    if (type === 'ai-title') {
      const t = str(rec, 'aiTitle');
      // Later records win: the newest title record is the current title.
      if (t && !sidechain) {
        out.title = t;
        out.titleSource = 'auto';
      }
      continue;
    }
    const cwd = str(rec, 'cwd');
    if (cwd && !sidechain) out.cwd ??= cwd;
    else if (cwd) sidechainCwd ??= cwd;
    if (type === 'user' && !sidechain) {
      if (!out.preview) out.preview = userText(rec);
    } else if (type === 'user' && sidechain) {
      sidechainPreview ??= userText(rec);
    }
  }
  out.cwd ??= sidechainCwd;
  out.preview ??= sidechainPreview;
  return out;
}

/** Reads the head and tail windows of one transcript and harvests them. */
function readTranscriptMetadata(
  path: string,
  size: number,
): TranscriptMetadata {
  const headOnly = size <= METADATA_WINDOW_BYTES;
  const head = readWindow(path, 0, Math.min(METADATA_WINDOW_BYTES, size));
  const merged: Array<Record<string, unknown>> = [];
  // The head window starts at the file's first byte and ends at EOF only when
  // the whole transcript fit inside it.
  for (const line of completeLines(head, false, headOnly)) {
    const rec = parseLine(line);
    if (rec) merged.push(rec);
  }
  if (!headOnly) {
    const start = size - METADATA_WINDOW_BYTES;
    const tail = readWindow(path, start, METADATA_WINDOW_BYTES);
    for (const line of completeLines(tail, true, true)) {
      const rec = parseLine(line);
      if (rec) merged.push(rec);
    }
  }
  return harvest(merged);
}

const METADATA_CACHE_MAX_ENTRIES = 8_192;
const STAT_YIELD_BATCH = 64;
const COLD_READ_YIELD_BATCH = 8;

interface CachedTranscriptMetadata {
  mtimeMs: number;
  size: number;
  meta: TranscriptMetadata;
}

const metadataCache = new Map<string, CachedTranscriptMetadata>();

function getCachedTranscriptMetadata(
  path: string,
  mtimeMs: number,
  size: number,
): { meta: TranscriptMetadata; cacheHit: boolean } {
  const key = resolve(path);
  const existing = metadataCache.get(key);
  if (existing && existing.mtimeMs === mtimeMs && existing.size === size) {
    // Refresh insertion order for bounded LRU eviction.
    metadataCache.delete(key);
    metadataCache.set(key, existing);
    return { meta: existing.meta, cacheHit: true };
  }
  const meta = readTranscriptMetadata(path, size);
  metadataCache.set(key, { mtimeMs, size, meta });
  if (metadataCache.size > METADATA_CACHE_MAX_ENTRIES) {
    const oldest = metadataCache.keys().next().value;
    if (oldest !== undefined) metadataCache.delete(oldest);
  }
  return { meta, cacheHit: false };
}

function invalidateMetadataCachePath(path: string): void {
  metadataCache.delete(resolve(path));
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolvePromise) => setImmediate(resolvePromise));
}

/**
 * Internal plugin directories (such as `claude-mem` background observer
 * sessions under `~/.claude-mem/observer-sessions*`) write transcripts into
 * `~/.claude/projects/` but are not user conversations and must not appear in
 * the conversation list or folder picker.
 */
function isExcludedClaudeProjectDir(dirName: string): boolean {
  return /(^|-)--claude-mem($|-)/.test(dirName);
}

function isExcludedClaudeCwd(cwd: string | undefined): boolean {
  if (!cwd) return false;
  return cwd.split(/[\\/]+/).some((seg) => seg === '.claude-mem');
}

interface ScannedClaudeTranscript {
  sessionId: string;
  mtimeMs: number;
  meta: TranscriptMetadata;
}

const inFlightProjectScans = new Map<
  string,
  Promise<ScannedClaudeTranscript[]>
>();

async function scanClaudeProjectsDir(
  projectsDir: string,
): Promise<ScannedClaudeTranscript[]> {
  const dirKey = resolve(projectsDir);
  const active = inFlightProjectScans.get(dirKey);
  if (active) return active;

  const run = (async (): Promise<ScannedClaudeTranscript[]> => {
    if (!existsSync(projectsDir)) return [];
    // Collect depth-2 candidates only: direct .jsonl children of each projects/
    // entry. Nested subagent and tool-result files are never visited.
    const candidates: Array<{
      sessionId: string;
      path: string;
      mtimeMs: number;
      size: number;
    }> = [];
    let entries: string[];
    try {
      entries = await readdir(projectsDir);
    } catch {
      return [];
    }
    let statCount = 0;
    for (const entry of entries) {
      if (isExcludedClaudeProjectDir(entry)) continue;
      const dir = join(projectsDir, entry);
      let names: string[];
      try {
        names = await readdir(dir);
      } catch {
        continue; // not a directory, or unreadable
      }
      for (const name of names) {
        if (!name.endsWith('.jsonl')) continue;
        const sessionId = name.slice(0, -'.jsonl'.length);
        // Guards the path-join and rejects `agent-<hash>` sidecars.
        if (!isValidSessionId(sessionId)) continue;
        const path = join(dir, name);
        try {
          const st = statSync(path);
          if (!st.isFile()) continue;
          candidates.push({
            sessionId,
            path,
            mtimeMs: st.mtimeMs,
            size: st.size,
          });
        } catch {
          continue;
        }
        if (++statCount % STAT_YIELD_BATCH === 0) {
          await yieldToEventLoop();
        }
      }
    }

    candidates.sort(
      (a, b) => b.mtimeMs - a.mtimeMs || (a.sessionId < b.sessionId ? -1 : 1),
    );

    // Candidates are sorted newest-first, so the first row seen for an id is
    // the current transcript for it. One session id can exist under two
    // workspace dirs, and /rc/sessions keys rows by id, so a repeat would
    // collide.
    const seenIds = new Set<string>();
    const scanned: ScannedClaudeTranscript[] = [];
    let coldReads = 0;
    for (const cand of candidates) {
      if (seenIds.has(cand.sessionId)) continue;
      seenIds.add(cand.sessionId);
      const { meta, cacheHit } = getCachedTranscriptMetadata(
        cand.path,
        cand.mtimeMs,
        cand.size,
      );
      if (!isExcludedClaudeCwd(meta.cwd)) {
        scanned.push({
          sessionId: cand.sessionId,
          mtimeMs: cand.mtimeMs,
          meta,
        });
      }
      if (!cacheHit && ++coldReads % COLD_READ_YIELD_BATCH === 0) {
        await yieldToEventLoop();
      }
    }
    return scanned;
  })();

  inFlightProjectScans.set(dirKey, run);
  try {
    return await run;
  } finally {
    if (inFlightProjectScans.get(dirKey) === run) {
      inFlightProjectScans.delete(dirKey);
    }
  }
}

/**
 * Lists Claude conversations newest-first. Returns `[]` when there is no
 * `projects/` dir, so a host with Claude Code installed but unused (or a
 * different HOME) is not an error condition.
 */
export async function listClaudeSessions(
  opts: ListClaudeSessionsOptions = {},
): Promise<ClaudeSessionListItem[]> {
  const homeDir = opts.homeDir ?? defaultClaudeHomeDir();
  const isArchived = opts.archiveState === 'archived';
  const projectsDir = isArchived
    ? claudeArchivedProjectsDir(homeDir)
    : claudeProjectsDir(homeDir);

  const cap = Math.max(
    0,
    Math.min(opts.limit ?? MAX_LIST_SESSIONS, MAX_LIST_SESSIONS),
  );
  if (cap === 0) return [];

  const scanned = await scanClaudeProjectsDir(projectsDir);

  const targetWorkspaces =
    opts.workspaces && opts.workspaces.length > 0
      ? new Set(opts.workspaces.map((w) => resolve(w)))
      : undefined;

  const out: ClaudeSessionListItem[] = [];
  for (const item of scanned) {
    if (out.length >= cap) break;
    const { meta } = item;
    const cwd = meta.cwd ?? opts.fallbackCwd;
    if (isExcludedClaudeCwd(cwd)) continue;
    if (!opts.includeAllWorkspaces && targetWorkspaces) {
      // Without a cwd the row cannot be attributed to a requested workspace.
      if (!cwd || !targetWorkspaces.has(resolve(cwd))) continue;
    }
    // A record timestamp wins; mtime is the fallback, never the other way
    // round. `??` binds looser than `?:`, so this stays an explicit branch.
    const stampMs =
      meta.lastTimestampMs ??
      (Number.isFinite(item.mtimeMs) ? item.mtimeMs : Date.now());
    const updatedAt = new Date(stampMs).toISOString();
    out.push({
      engine: 'claude',
      sessionId: item.sessionId,
      ...(cwd ? { cwd } : {}),
      ...(meta.title
        ? { title: meta.title, titleSource: meta.titleSource ?? 'auto' }
        : {}),
      ...(meta.preview ? { preview: meta.preview } : {}),
      ...(isArchived ? { archived: true as const } : {}),
      forks: [],
      updatedAt,
    });
  }
  return out;
}

export interface ClaudeSessionLocation {
  path: string;
  projectDirName: string;
  archived: boolean;
}

/**
 * Locate a Claude transcript file at depth 2 in either `projects/` or
 * `projects-archived/`. When duplicates exist across project dirs, returns the
 * newest by mtime.
 */
export function findClaudeSessionLocation(
  sessionId: string,
  homeDir = defaultClaudeHomeDir(),
): ClaudeSessionLocation | undefined {
  if (!isValidSessionId(sessionId)) return undefined;
  const file = `${sessionId}.jsonl`;
  const roots: Array<{ dir: string; archived: boolean }> = [
    { dir: claudeProjectsDir(homeDir), archived: false },
    { dir: claudeArchivedProjectsDir(homeDir), archived: true },
  ];
  let best: (ClaudeSessionLocation & { mtimeMs: number }) | undefined;
  for (const { dir, archived } of roots) {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const candidate = join(dir, entry, file);
      try {
        const st = statSync(candidate);
        if (!st.isFile()) continue;
        if (!best || st.mtimeMs > best.mtimeMs) {
          best = {
            path: candidate,
            projectDirName: entry,
            archived,
            mtimeMs: st.mtimeMs,
          };
        }
      } catch {
        // not here
      }
    }
  }
  if (!best) return undefined;
  return {
    path: best.path,
    projectDirName: best.projectDirName,
    archived: best.archived,
  };
}

/**
 * True when a Claude transcript for `sessionId` exists on disk at depth 2
 * (active or archived).
 */
export function isClaudeSessionOnDisk(
  sessionId: string,
  homeDir = defaultClaudeHomeDir(),
): boolean {
  return findClaudeSessionLocation(sessionId, homeDir) !== undefined;
}

/**
 * Look up metadata for a single Claude session without scanning every file.
 */
export function findClaudeSession(
  sessionId: string,
  homeDir = defaultClaudeHomeDir(),
  fallbackCwd?: string,
): ClaudeSessionListItem | undefined {
  const loc = findClaudeSessionLocation(sessionId, homeDir);
  if (!loc) return undefined;
  let st;
  try {
    st = statSync(loc.path);
  } catch {
    return undefined;
  }
  const { meta } = getCachedTranscriptMetadata(loc.path, st.mtimeMs, st.size);
  const cwd = meta.cwd ?? fallbackCwd;
  const stampMs =
    meta.lastTimestampMs ??
    (Number.isFinite(st.mtimeMs) ? st.mtimeMs : Date.now());
  return {
    engine: 'claude',
    sessionId,
    ...(cwd ? { cwd } : {}),
    ...(meta.title
      ? { title: meta.title, titleSource: meta.titleSource ?? 'auto' }
      : {}),
    ...(meta.preview ? { preview: meta.preview } : {}),
    ...(loc.archived ? { archived: true as const } : {}),
    forks: [],
    updatedAt: new Date(stampMs).toISOString(),
  };
}

/**
 * Append a `custom-title` record to `<sessionId>.jsonl` so the new title is
 * persisted in-band with the transcript and read back on subsequent scans.
 */
export function renameClaudeSessionOnDisk(
  sessionId: string,
  newTitle: string,
  homeDir = defaultClaudeHomeDir(),
): boolean {
  const loc = findClaudeSessionLocation(sessionId, homeDir);
  if (!loc) return false;
  const trimmed = newTitle.trim();
  const record = JSON.stringify({
    type: 'custom-title',
    customTitle: trimmed,
    sessionId,
    timestamp: new Date().toISOString(),
  });
  try {
    appendFileSync(loc.path, `\n${record}\n`, 'utf8');
    invalidateMetadataCachePath(loc.path);
    return true;
  } catch {
    return false;
  }
}

export function archiveClaudeSessionOnDisk(
  sessionId: string,
  homeDir = defaultClaudeHomeDir(),
): 'archived' | 'already_archived' | 'not_found' {
  const loc = findClaudeSessionLocation(sessionId, homeDir);
  if (!loc) return 'not_found';
  if (loc.archived) return 'already_archived';
  const dest = join(
    claudeArchivedProjectsDir(homeDir),
    loc.projectDirName,
    `${sessionId}.jsonl`,
  );
  mkdirSync(dirname(dest), { recursive: true });
  renameSync(loc.path, dest);
  invalidateMetadataCachePath(loc.path);
  invalidateMetadataCachePath(dest);
  return 'archived';
}

export function unarchiveClaudeSessionOnDisk(
  sessionId: string,
  homeDir = defaultClaudeHomeDir(),
): 'unarchived' | 'already_active' | 'not_found' {
  const loc = findClaudeSessionLocation(sessionId, homeDir);
  if (!loc) return 'not_found';
  if (!loc.archived) return 'already_active';
  const dest = join(
    claudeProjectsDir(homeDir),
    loc.projectDirName,
    `${sessionId}.jsonl`,
  );
  mkdirSync(dirname(dest), { recursive: true });
  renameSync(loc.path, dest);
  invalidateMetadataCachePath(loc.path);
  invalidateMetadataCachePath(dest);
  return 'unarchived';
}

export function deleteClaudeSessionOnDisk(
  sessionId: string,
  homeDir = defaultClaudeHomeDir(),
): boolean {
  if (!isValidSessionId(sessionId)) return false;
  let removed = false;
  for (const root of [
    claudeProjectsDir(homeDir),
    claudeArchivedProjectsDir(homeDir),
  ]) {
    let entries: string[];
    try {
      entries = readdirSync(root);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const file = join(root, entry, `${sessionId}.jsonl`);
      if (existsSync(file)) {
        rmSync(file, { force: true });
        invalidateMetadataCachePath(file);
        removed = true;
      }
      const subDir = join(root, entry, sessionId);
      if (existsSync(subDir)) {
        rmSync(subDir, { recursive: true, force: true });
      }
    }
  }
  return removed;
}

/** Max bytes read from the tail when hydrating a Claude transcript on disk. */
const MAX_TRANSCRIPT_READ_BYTES = 8 * 1024 * 1024;

export interface ParsedClaudeTranscript {
  sessionId: string;
  path?: string;
  mtimeMs?: number;
  size?: number;
  cwd?: string;
  title?: string;
  model?: string;
  updatedAt: string;
  events: DaemonEvent[];
  hasMore: boolean;
}

function formatClaudeAskUserQuestionMarkdown(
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

/**
 * Parse a Claude Code `.jsonl` transcript into `DaemonEvent` (`session_update`)
 * frames for read-only hydration in `rc-gateway`. Bounded to the tail
 * `maxBytes` (default 8 MiB) so a 100 MB transcript never hangs or OOMs.
 */
export function readClaudeTranscriptEvents(
  sessionId: string,
  homeDir = defaultClaudeHomeDir(),
  opts: { maxBytes?: number; fallbackCwd?: string } = {},
): ParsedClaudeTranscript | undefined {
  const loc = findClaudeSessionLocation(sessionId, homeDir);
  if (!loc) return undefined;
  let st;
  try {
    st = statSync(loc.path);
  } catch {
    return undefined;
  }
  const maxBytes = opts.maxBytes ?? MAX_TRANSCRIPT_READ_BYTES;
  const hasMore = st.size > maxBytes;
  const start = hasMore ? st.size - maxBytes : 0;
  const buf = readWindow(loc.path, start, st.size - start);
  const lines = completeLines(buf, hasMore, true);

  const events: DaemonEvent[] = [];
  let nextId = 1;
  let cwd: string | undefined;
  let title: string | undefined;
  let model: string | undefined;
  let lastTimestampMs: number | undefined;

  const pushUpdate = (update: Record<string, unknown>, tsMs?: number): void => {
    events.push({
      id: nextId++,
      v: 1,
      type: 'session_update',
      data: {
        sessionId,
        update,
      } as DaemonEvent['data'],
      _meta: {
        serverTimestamp: tsMs ?? Date.now(),
      },
    } as DaemonEvent);
  };

  for (const line of lines) {
    const rec = parseLine(line);
    if (!rec) continue;
    const type = str(rec, 'type');
    const tsMs = toEpochMs(str(rec, 'timestamp'));
    if (tsMs !== undefined) {
      lastTimestampMs = Math.max(lastTimestampMs ?? 0, tsMs);
    }
    if (rec['isSidechain'] === true) continue;

    const recCwd = str(rec, 'cwd');
    if (recCwd) cwd ??= recCwd;

    if (type === 'custom-title') {
      const t = str(rec, 'customTitle');
      if (t) title = t;
      continue;
    }
    if (type === 'ai-title') {
      const t = str(rec, 'aiTitle');
      if (t) title = t;
      continue;
    }

    if (type === 'user') {
      if (rec['isMeta'] === true) continue;
      const msg = rec['message'];
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) continue;
      const content = (msg as Record<string, unknown>)['content'];
      if (typeof content === 'string') {
        const text = content.trim();
        if (text) {
          pushUpdate(
            {
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text },
            },
            tsMs,
          );
        }
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || typeof block !== 'object' || Array.isArray(block)) {
            continue;
          }
          const b = block as Record<string, unknown>;
          if (b['type'] === 'text' && typeof b['text'] === 'string') {
            const text = b['text'].trim();
            if (text) {
              pushUpdate(
                {
                  sessionUpdate: 'user_message_chunk',
                  content: { type: 'text', text },
                },
                tsMs,
              );
            }
          } else if (
            b['type'] === 'tool_result' &&
            typeof b['tool_use_id'] === 'string'
          ) {
            const resultText = extractToolResultText(b['content']);
            pushUpdate(
              {
                sessionUpdate: 'tool_call_update',
                toolCallId: b['tool_use_id'],
                status: b['is_error'] === true ? 'failed' : 'completed',
                ...(resultText
                  ? {
                      content: [
                        {
                          type: 'content',
                          content: { type: 'text', text: resultText },
                        },
                      ],
                    }
                  : {}),
              },
              tsMs,
            );
          }
        }
      }
      continue;
    }

    if (type === 'assistant') {
      const msg = rec['message'];
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) continue;
      const msgObj = msg as Record<string, unknown>;
      const recModel = str(msgObj, 'model');
      if (recModel && recModel !== '<synthetic>') {
        model = recModel;
      }
      const content = msgObj['content'];
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (!block || typeof block !== 'object' || Array.isArray(block)) {
          continue;
        }
        const b = block as Record<string, unknown>;
        if (b['type'] === 'thinking' && typeof b['thinking'] === 'string') {
          const text = b['thinking'].trim();
          if (text) {
            pushUpdate(
              {
                sessionUpdate: 'agent_thought_chunk',
                content: { type: 'text', text },
              },
              tsMs,
            );
          }
        } else if (b['type'] === 'text' && typeof b['text'] === 'string') {
          const text = b['text'];
          if (text.trim()) {
            pushUpdate(
              {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text },
              },
              tsMs,
            );
          }
        } else if (
          b['type'] === 'tool_use' &&
          typeof b['id'] === 'string' &&
          typeof b['name'] === 'string'
        ) {
          const input =
            b['input'] && typeof b['input'] === 'object'
              ? (b['input'] as Record<string, unknown>)
              : {};
          pushUpdate(
            {
              sessionUpdate: 'tool_call',
              toolCallId: b['id'],
              name: b['name'],
              title: b['name'],
              kind: 'other',
              status: 'completed',
              args: input,
              rawInput: input,
            },
            tsMs,
          );
          if (b['name'] === 'AskUserQuestion') {
            const md = formatClaudeAskUserQuestionMarkdown(input);
            if (md) {
              pushUpdate(
                {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: `\n\n${md}` },
                },
                tsMs,
              );
            }
          }
        }
      }
    }
  }

  // If the tail slice missed cwd/title, harvest them from the bounded head+tail metadata.
  if (!cwd || !title) {
    const { meta } = getCachedTranscriptMetadata(loc.path, st.mtimeMs, st.size);
    cwd ??= meta.cwd;
    title ??= meta.title;
  }

  const stampMs =
    lastTimestampMs ?? (Number.isFinite(st.mtimeMs) ? st.mtimeMs : Date.now());
  return {
    sessionId,
    path: loc.path,
    mtimeMs: st.mtimeMs,
    size: st.size,
    ...((cwd ?? opts.fallbackCwd) ? { cwd: cwd ?? opts.fallbackCwd } : {}),
    ...(title ? { title } : {}),
    ...(model ? { model } : {}),
    updatedAt: new Date(stampMs).toISOString(),
    events,
    hasMore,
  };
}

/** One row of `~/.claude/sessions/<pid>.json`. */
export interface ClaudeLiveSession {
  pid: number;
  sessionId: string;
  cwd?: string;
  name?: string;
  kind?: string;
  status?: string;
  entrypoint?: string;
  version?: string;
  startedAt?: number;
  updatedAt?: number;
  /** False when `/proc/<pid>` is gone, i.e. the row is stale. */
  alive: boolean;
}

/**
 * Reads the live-session registry. Every field is optional on read: the file
 * carries 22 keys and the key set is not a contract this module depends on.
 * Cheap by construction (a directory listing plus one small read per file, no
 * subprocess), which is why it is preferred over `claude agents --json --all`
 * on hot paths like `/rc/sessions` and mirror liveness.
 */
export function listClaudeLiveSessions(
  homeDir = defaultClaudeHomeDir(),
): ClaudeLiveSession[] {
  const dir = claudeRegistryDir(homeDir);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: ClaudeLiveSession[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    let raw: string;
    try {
      raw = readFileSync(join(dir, name), 'utf8');
    } catch {
      continue;
    }
    let rec: Record<string, unknown>;
    try {
      const obj = JSON.parse(raw) as unknown;
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
      rec = obj as Record<string, unknown>;
    } catch {
      continue;
    }
    const sessionId = str(rec, 'sessionId');
    if (!sessionId || !isValidSessionId(sessionId)) continue;
    const pidRaw = rec['pid'];
    const pid =
      typeof pidRaw === 'number'
        ? pidRaw
        : typeof pidRaw === 'string'
          ? Number(pidRaw)
          : NaN;
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const num = (k: string): number | undefined => {
      const v = rec[k];
      const n =
        typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
      return Number.isFinite(n) ? n : undefined;
    };
    const cwd = str(rec, 'cwd');
    if (isExcludedClaudeCwd(cwd)) continue;
    out.push({
      pid,
      sessionId,
      ...(cwd ? { cwd } : {}),
      ...(str(rec, 'name') ? { name: str(rec, 'name') } : {}),
      ...(str(rec, 'kind') ? { kind: str(rec, 'kind') } : {}),
      ...(str(rec, 'status') ? { status: str(rec, 'status') } : {}),
      ...(str(rec, 'entrypoint') ? { entrypoint: str(rec, 'entrypoint') } : {}),
      ...(str(rec, 'version') ? { version: str(rec, 'version') } : {}),
      ...(num('startedAt') !== undefined
        ? { startedAt: num('startedAt') }
        : {}),
      ...(num('updatedAt') !== undefined
        ? { updatedAt: num('updatedAt') }
        : {}),
      alive: existsSync(`/proc/${pid}`),
    });
  }
  return out;
}

/** True when a live-registry row for `sessionId` names a running pid. */
export function isClaudeSessionLive(
  sessionId: string,
  homeDir = defaultClaudeHomeDir(),
): boolean {
  return listClaudeLiveSessions(homeDir).some(
    (s) => s.sessionId === sessionId && s.alive,
  );
}
