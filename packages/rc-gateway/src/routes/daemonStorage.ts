/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Request, RequestHandler, Response } from 'express';
import type {
  DaemonCleanupCategory,
  DaemonCleanupRunRequest,
} from '@qwen-code/sdk/daemon';
import type { AuditRecorder } from '../auditLog.js';
import type { SessionDaemon } from '../daemonPool.js';
import {
  asDaemonHttpError,
  daemonErrorBody,
  daemonUnavailableBody,
} from '../daemonHttpError.js';
import { relayDaemonAuthFailure } from './daemonAuth.js';

export type DaemonStorageInventoryDaemon = Pick<
  SessionDaemon,
  'getDaemonStorageInventory'
>;

export type DaemonCleanupStatusDaemon = Pick<
  SessionDaemon,
  'getDaemonCleanupStatus'
>;

export type DaemonCleanupRunDaemon = Pick<SessionDaemon, 'runDaemonCleanup'>;

const MAX_TOP_N = 100;
const MAX_DURATION_MS = 60_000;
const ALLOWED_INVENTORY_QUERY_KEYS = new Set(['topN', 'maxDurationMs']);

const ALLOWED_CLEANUP_POST_KEYS = new Set(['dryRun', 'categories']);
export const ALLOWED_CLEANUP_CATEGORIES: readonly DaemonCleanupCategory[] = [
  'tool-results',
  'updates',
  'agent-worktrees',
];
const CLEANUP_CATEGORY_SET = new Set<string>(ALLOWED_CLEANUP_CATEGORIES);

function readHttpStatus(err: unknown): number | undefined {
  const http = asDaemonHttpError(err);
  if (http !== undefined) return http.status;
  const raw = (err as { status?: unknown } | null)?.status;
  return typeof raw === 'number' ? raw : undefined;
}

function readErrorBody(err: unknown): Record<string, unknown> | undefined {
  const body = daemonErrorBody(err);
  if (body !== undefined) return body;
  const raw = (err as { body?: unknown } | null)?.body;
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : undefined;
}

type ParsedOptionalInt =
  | { ok: true; value: number | undefined }
  | { ok: false; error: string };

function parseOptionalBoundedInteger(
  value: unknown,
  name: string,
  max: number,
): ParsedOptionalInt {
  if (value === undefined) return { ok: true, value: undefined };
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) {
    return {
      ok: false,
      error: `${name} must be an integer between 1 and ${max}`,
    };
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) {
    return {
      ok: false,
      error: `${name} must be an integer between 1 and ${max}`,
    };
  }
  return { ok: true, value: parsed };
}

type ParsedInventoryQuery =
  | { ok: true; topN?: number; maxDurationMs?: number }
  | { ok: false; error: string };

function parseInventoryQuery(
  query: Record<string, unknown>,
): ParsedInventoryQuery {
  for (const key of Object.keys(query)) {
    if (!ALLOWED_INVENTORY_QUERY_KEYS.has(key)) {
      return {
        ok: false,
        error: `Unknown storage inventory query parameter: ${key}`,
      };
    }
  }
  const topN = parseOptionalBoundedInteger(query['topN'], 'topN', MAX_TOP_N);
  if (!topN.ok) return topN;
  const maxDurationMs = parseOptionalBoundedInteger(
    query['maxDurationMs'],
    'maxDurationMs',
    MAX_DURATION_MS,
  );
  if (!maxDurationMs.ok) return maxDurationMs;
  return {
    ok: true,
    ...(topN.value !== undefined ? { topN: topN.value } : {}),
    ...(maxDurationMs.value !== undefined
      ? { maxDurationMs: maxDurationMs.value }
      : {}),
  };
}

type ParsedCleanupRunBody =
  | { ok: true; request: DaemonCleanupRunRequest }
  | { ok: false; error: string };

function parseCleanupRunBody(body: unknown): ParsedCleanupRunBody {
  if (body === undefined) {
    return { ok: true, request: {} };
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return {
      ok: false,
      error: 'Cleanup request body must be a JSON object',
    };
  }
  const record = body as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!ALLOWED_CLEANUP_POST_KEYS.has(key)) {
      return { ok: false, error: `Unknown cleanup parameter: ${key}` };
    }
  }
  const request: DaemonCleanupRunRequest = {};
  if (record['dryRun'] !== undefined) {
    if (typeof record['dryRun'] !== 'boolean') {
      return { ok: false, error: 'dryRun must be a boolean' };
    }
    request.dryRun = record['dryRun'];
  }
  if (record['categories'] !== undefined) {
    if (!Array.isArray(record['categories'])) {
      return { ok: false, error: 'categories must be an array of strings' };
    }
    if (record['categories'].length === 0) {
      return {
        ok: false,
        error: 'categories must not be empty when provided',
      };
    }
    const categories: DaemonCleanupCategory[] = [];
    for (const item of record['categories']) {
      if (typeof item !== 'string' || !CLEANUP_CATEGORY_SET.has(item)) {
        return {
          ok: false,
          error: `Unknown cleanup category: ${String(item)}. Valid categories: ${ALLOWED_CLEANUP_CATEGORIES.join(', ')}`,
        };
      }
      categories.push(item as DaemonCleanupCategory);
    }
    request.categories = categories;
  }
  return { ok: true, request };
}

function sendDaemonError(
  req: Request,
  res: Response,
  err: unknown,
  opts: {
    route: string;
    unsupportedMessage: string;
    unsupportedCode: string;
    forbiddenCode: string;
    allowConflict?: boolean;
    badRequestCode?: string;
  },
): void {
  if (res.writableEnded || res.destroyed || res.headersSent) return;
  if (relayDaemonAuthFailure(res, err, opts.route)) return;
  const status = readHttpStatus(err);
  const body = readErrorBody(err);
  const message =
    typeof body?.['error'] === 'string' ? body['error'] : undefined;
  const code = typeof body?.['code'] === 'string' ? body['code'] : undefined;

  if (status === 404) {
    res.status(502).json({
      error: opts.unsupportedMessage,
      code: opts.unsupportedCode,
    });
    return;
  }
  if (status === 403) {
    res.status(403).json({
      error: message ?? 'Daemon refused request',
      code: code ?? opts.forbiddenCode,
    });
    return;
  }
  if (opts.allowConflict && status === 409) {
    res.status(409).json({
      error: message ?? 'Daemon cleanup is already running',
      code: code ?? 'cleanup_in_progress',
    });
    return;
  }
  if (opts.badRequestCode && status === 400) {
    res.status(400).json({
      error: message ?? 'Invalid request',
      code: code ?? opts.badRequestCode,
    });
    return;
  }
  res.status(502).json(daemonUnavailableBody(req, err));
}

/**
 * GET /rc/daemon/storage/inventory (#319) - owner-only bounded inventory of
 * `~/.qwen` directories, worktrees, large transcripts, and backups.
 */
export function createDaemonStorageInventoryRoute(
  daemon: DaemonStorageInventoryDaemon,
): RequestHandler {
  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const parsed = parseInventoryQuery(req.query as Record<string, unknown>);
    if (!parsed.ok) {
      res.status(400).json({
        error: parsed.error,
        code: 'invalid_storage_inventory_query',
      });
      return;
    }
    if (typeof daemon.getDaemonStorageInventory !== 'function') {
      res.status(502).json({
        error: 'Daemon does not support storage inventory',
        code: 'storage_inventory_unsupported',
      });
      return;
    }

    const abortController = new AbortController();
    const abortIfDisconnected = () => {
      if (!res.writableEnded) abortController.abort();
    };
    res.on('close', abortIfDisconnected);

    try {
      const inventory = await daemon.getDaemonStorageInventory({
        ...(parsed.topN !== undefined ? { topN: parsed.topN } : {}),
        ...(parsed.maxDurationMs !== undefined
          ? { maxDurationMs: parsed.maxDurationMs }
          : {}),
        signal: abortController.signal,
      });
      if (res.writableEnded || res.destroyed) return;
      res.status(200).json(inventory);
    } catch (err) {
      sendDaemonError(req, res, err, {
        route: 'daemon_storage_inventory',
        unsupportedMessage: 'Daemon does not support storage inventory',
        unsupportedCode: 'storage_inventory_unsupported',
        forbiddenCode: 'storage_inventory_connection_unsupported',
        badRequestCode: 'invalid_storage_inventory_query',
      });
    } finally {
      res.off('close', abortIfDisconnected);
    }
  };
}

/**
 * GET /rc/daemon/cleanup (#319) - owner-only cleanup controller status and
 * supported categories.
 */
export function createDaemonCleanupStatusRoute(
  daemon: DaemonCleanupStatusDaemon,
): RequestHandler {
  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (typeof daemon.getDaemonCleanupStatus !== 'function') {
      res.status(502).json({
        error: 'Daemon does not support cleanup',
        code: 'cleanup_unsupported',
      });
      return;
    }

    const abortController = new AbortController();
    const abortIfDisconnected = () => {
      if (!res.writableEnded) abortController.abort();
    };
    res.on('close', abortIfDisconnected);

    try {
      const status = await daemon.getDaemonCleanupStatus(
        abortController.signal,
      );
      if (res.writableEnded || res.destroyed) return;
      res.status(200).json(status);
    } catch (err) {
      sendDaemonError(req, res, err, {
        route: 'daemon_cleanup_status',
        unsupportedMessage: 'Daemon does not support cleanup',
        unsupportedCode: 'cleanup_unsupported',
        forbiddenCode: 'cleanup_connection_unsupported',
      });
    } finally {
      res.off('close', abortIfDisconnected);
    }
  };
}

/**
 * POST /rc/daemon/cleanup (#319) - owner-only manual cleanup pass or dry-run
 * preview. Audited via `daemon_cleanup`.
 */
export function createDaemonCleanupRunRoute(
  daemon: DaemonCleanupRunDaemon,
  audit?: AuditRecorder,
): RequestHandler {
  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const parsed = parseCleanupRunBody(req.body);
    if (!parsed.ok) {
      res.status(400).json({
        error: parsed.error,
        code: 'invalid_cleanup_request',
      });
      return;
    }
    if (typeof daemon.runDaemonCleanup !== 'function') {
      res.status(502).json({
        error: 'Daemon does not support cleanup',
        code: 'cleanup_unsupported',
      });
      return;
    }

    const abortController = new AbortController();
    const abortIfDisconnected = () => {
      if (!res.writableEnded) abortController.abort();
    };
    res.on('close', abortIfDisconnected);

    try {
      const result = await daemon.runDaemonCleanup(
        parsed.request,
        abortController.signal,
      );
      void audit?.record({
        action: 'daemon_cleanup',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        detail: {
          dryRun: result.cleanup.dryRun,
          categories:
            parsed.request.categories ??
            result.cleanup.categories.map((c) => c.category),
          totalRemoved: result.cleanup.totalRemoved,
          totalReclaimedBytes: result.cleanup.totalReclaimedBytes,
        },
      });
      if (res.writableEnded || res.destroyed) return;
      res.status(200).json(result);
    } catch (err) {
      sendDaemonError(req, res, err, {
        route: 'daemon_cleanup_run',
        unsupportedMessage: 'Daemon does not support cleanup',
        unsupportedCode: 'cleanup_unsupported',
        forbiddenCode: 'cleanup_connection_unsupported',
        allowConflict: true,
        badRequestCode: 'invalid_cleanup_request',
      });
    } finally {
      res.off('close', abortIfDisconnected);
    }
  };
}
