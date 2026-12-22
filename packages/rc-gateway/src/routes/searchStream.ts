/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { RequestHandler } from 'express';
import type { DaemonSessionSearchStreamRequest } from '@qwen-code/sdk/daemon';
import type { SessionDaemon } from '../daemonPool.js';
import type { AuditRecorder } from '../auditLog.js';
import { asDaemonHttpError, daemonErrorBody } from '../daemonHttpError.js';
import { OWNER } from '../scopes.js';

const MAX_QUERY_LENGTH = 1024;
const MAX_RESULTS_LIMIT = 50;
const MAX_REQUESTED_WORKSPACES = 256;
const MAX_WORKSPACE_SELECTOR_LENGTH = 4096;
const MAX_SOURCE_TYPE_LENGTH = 128;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * POST /rc/sessions/search/stream - cross-workspace streaming session search
 * over SSE (#321). OWNER only.
 *
 * Audits `search_stream_performed` with `{ resultCount }` only; the query text
 * is never written to the audit log.
 */
export function createSearchStreamRoute(
  daemon: Pick<SessionDaemon, 'searchSessionsStream'>,
  audit?: AuditRecorder,
): RequestHandler {
  return async (req, res) => {
    // Defense-in-depth: this route crosses workspace boundaries and requires
    // an unlocked OWNER token even if mounted without middleware.
    if (
      req.rcClient !== undefined &&
      (req.rcClient.sessionLockId !== undefined ||
        !req.rcClient.scopes.includes(OWNER))
    ) {
      void audit?.record({
        action: 'scope_denied',
        actorTokenId: req.rcClient.id,
        shareId: req.rcClient.shareId,
        shareLabel: req.rcClient.shareLabel,
        detail: { required: OWNER },
      });
      res
        .status(403)
        .json({ error: 'Insufficient scope', code: 'insufficient_scope' });
      return;
    }

    const body = isPlainObject(req.body) ? req.body : {};
    const { referencesOnly } = body;
    if (referencesOnly !== undefined && typeof referencesOnly !== 'boolean') {
      res.status(400).json({
        error: '`referencesOnly` must be a boolean',
        code: 'invalid_search_references_only',
      });
      return;
    }

    const rawQ = body['q'];
    if (typeof rawQ !== 'string') {
      res.status(400).json({
        error: '`q` must be a string',
        code: 'invalid_search_query',
      });
      return;
    }
    const q = rawQ.trim();
    if ((!referencesOnly && q.length === 0) || q.length > MAX_QUERY_LENGTH) {
      res.status(400).json({
        error: `\`q\` must be a ${referencesOnly ? '' : 'non-empty '}string of at most ${MAX_QUERY_LENGTH} characters`,
        code: 'invalid_search_query',
      });
      return;
    }

    let workspaces: string[] | undefined;
    if (body['workspaces'] !== undefined) {
      const rawWorkspaces = body['workspaces'];
      if (
        !Array.isArray(rawWorkspaces) ||
        rawWorkspaces.length === 0 ||
        rawWorkspaces.length > MAX_REQUESTED_WORKSPACES ||
        !rawWorkspaces.every(
          (entry) =>
            typeof entry === 'string' &&
            entry.length > 0 &&
            entry.length <= MAX_WORKSPACE_SELECTOR_LENGTH,
        )
      ) {
        res.status(400).json({
          error: `\`workspaces\` must be 1-${MAX_REQUESTED_WORKSPACES} workspace ids or absolute paths`,
          code: 'invalid_search_workspaces',
        });
        return;
      }
      workspaces = rawWorkspaces as string[];
    }

    let maxResults: number | undefined;
    if (body['maxResults'] !== undefined) {
      const parsed =
        typeof body['maxResults'] === 'number'
          ? body['maxResults']
          : Number.NaN;
      if (
        !Number.isSafeInteger(parsed) ||
        parsed < 1 ||
        parsed > MAX_RESULTS_LIMIT
      ) {
        res.status(400).json({
          error: `\`maxResults\` must be an integer between 1 and ${MAX_RESULTS_LIMIT}`,
          code: 'invalid_search_max_results',
        });
        return;
      }
      maxResults = parsed;
    }

    let sourceType: string | undefined;
    if (body['sourceType'] !== undefined) {
      const rawSource = body['sourceType'];
      if (
        typeof rawSource !== 'string' ||
        rawSource.trim().length === 0 ||
        rawSource.length > MAX_SOURCE_TYPE_LENGTH
      ) {
        res.status(400).json({
          error: '`sourceType` must be a non-empty string',
          code: 'invalid_session_source',
        });
        return;
      }
      sourceType = rawSource.trim();
    }

    if (typeof daemon.searchSessionsStream !== 'function') {
      res.status(502).json({
        error: 'Streaming session search is not supported by this daemon',
        code: 'search_stream_unsupported',
      });
      return;
    }

    const request: DaemonSessionSearchStreamRequest = {
      q,
      ...(referencesOnly !== undefined ? { referencesOnly } : {}),
      ...(workspaces !== undefined ? { workspaces } : {}),
      ...(maxResults !== undefined ? { maxResults } : {}),
      ...(sourceType !== undefined ? { sourceType } : {}),
    };

    const controller = new AbortController();
    const onAbort = () => {
      if (!controller.signal.aborted) controller.abort();
    };
    const onClose = () => {
      if (!res.writableEnded) onAbort();
    };
    req.once('aborted', onAbort);
    res.once('close', onClose);

    let resultCount = 0;
    let streamStarted = false;
    const ensureSseHeaders = () => {
      if (streamStarted || res.headersSent) return;
      streamStarted = true;
      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('X-Accel-Buffering', 'no');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();
    };

    try {
      const iterable = daemon.searchSessionsStream(request, {
        signal: controller.signal,
      });
      for await (const ev of iterable) {
        if (controller.signal.aborted || res.writableEnded || res.destroyed) {
          break;
        }
        ensureSseHeaders();
        const type =
          isPlainObject(ev) && typeof ev['type'] === 'string'
            ? ev['type']
            : 'message';
        if (type === 'metadata_hits' || type === 'content_hit') {
          resultCount += 1;
        }
        res.write(`event: ${type}\ndata: ${JSON.stringify(ev)}\n\n`);
      }
      if (!controller.signal.aborted && !res.writableEnded && !res.destroyed) {
        if (!streamStarted) {
          ensureSseHeaders();
          res.write(
            `event: done\ndata: ${JSON.stringify({ type: 'done', v: 1 })}\n\n`,
          );
        }
        res.end();
      }
    } catch (err) {
      if (controller.signal.aborted || res.destroyed) {
        return;
      }
      if (!res.headersSent) {
        const http = asDaemonHttpError(err);
        const errBody = daemonErrorBody(err);
        const code =
          typeof errBody?.['code'] === 'string' ? errBody['code'] : undefined;
        if (http?.status === 400) {
          res.status(400).json({
            error:
              typeof errBody?.['error'] === 'string'
                ? errBody['error']
                : 'Invalid search query',
            code: code ?? 'invalid_search_query',
          });
          return;
        }
        if (http?.status === 404) {
          res.status(502).json({
            error: 'Streaming session search is not supported by this daemon',
            code: 'search_stream_unsupported',
          });
          return;
        }
        res.status(502).json({
          error: 'Daemon unavailable',
          code: 'daemon_unavailable',
        });
        return;
      }
      if (!res.writableEnded) {
        res.write(
          `event: error\ndata: ${JSON.stringify({
            type: 'error',
            v: 1,
            status: 502,
            code: 'daemon_unavailable',
            message: 'Search stream failed',
          })}\n\n`,
        );
        res.end();
      }
    } finally {
      req.off('aborted', onAbort);
      res.off('close', onClose);
      if (streamStarted) {
        // Privacy: audit ONLY resultCount, never the query string.
        void audit?.record({
          action: 'search_stream_performed',
          actorTokenId: req.rcClient?.id,
          detail: { resultCount },
        });
      }
    }
  };
}
