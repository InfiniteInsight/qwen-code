/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { RequestHandler, Response } from 'express';
import { UnknownSessionError, type SessionDaemon } from '../daemonPool.js';
import type { AuditRecorder } from '../auditLog.js';
import { asDaemonHttpError, daemonErrorBody } from '../daemonHttpError.js';
import { isValidSessionId } from '../sessions/chatsPath.js';

const MAX_TURN_ID_LENGTH = 200;

function isValidTurnId(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_TURN_ID_LENGTH ||
    value.includes('..')
  ) {
    return false;
  }
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x2f || code === 0x5c) {
      return false;
    }
  }
  return true;
}

function mapBookmarkError(res: Response, err: unknown): void {
  if (err instanceof UnknownSessionError) {
    res.status(409).json({
      error: 'Open this conversation before modifying its bookmarks',
      code: 'session_not_loaded',
    });
    return;
  }
  const http = asDaemonHttpError(err);
  const body = daemonErrorBody(err);
  const code = typeof body?.['code'] === 'string' ? body['code'] : undefined;
  if (http?.status === 400) {
    res.status(400).json({
      error:
        typeof body?.['error'] === 'string'
          ? body['error']
          : 'Invalid turn bookmark request',
      code: code ?? 'invalid_turn_id',
    });
    return;
  }
  if (http?.status === 403) {
    res.status(403).json({
      error:
        typeof body?.['error'] === 'string'
          ? body['error']
          : 'Turn bookmarks are not allowed for this workspace',
      code: code ?? 'bookmarks_forbidden',
    });
    return;
  }
  if (http?.status === 404) {
    if (body !== undefined) {
      res.status(404).json({
        error:
          typeof body['error'] === 'string'
            ? body['error']
            : 'Turn or session not found',
        code: code ?? 'turn_not_found',
      });
      return;
    }
    res.status(502).json({
      error: 'Turn bookmarks are not supported by this daemon',
      code: 'bookmarks_unsupported',
    });
    return;
  }
  if (http?.status === 409) {
    res.status(409).json({
      error:
        typeof body?.['error'] === 'string'
          ? body['error']
          : 'Bookmark conflict',
      code: code ?? 'bookmark_conflict',
    });
    return;
  }
  res
    .status(502)
    .json({ error: 'Daemon unavailable', code: 'daemon_unavailable' });
}

/**
 * PUT /session/:id/bookmarks/:turnId - bookmark a turn in a session (#321).
 * WRITE scope, audited `turn_bookmarked`.
 */
export function createSessionBookmarkPutRoute(
  daemon: Pick<SessionDaemon, 'addSessionTurnBookmark'>,
  audit?: AuditRecorder,
): RequestHandler {
  return async (req, res) => {
    const sessionId = req.params.id;
    if (!isValidSessionId(sessionId)) {
      res
        .status(404)
        .json({ error: 'Session not found', code: 'session_not_found' });
      return;
    }
    const turnId = req.params.turnId;
    if (!isValidTurnId(turnId)) {
      res
        .status(400)
        .json({ error: 'Invalid turn id', code: 'invalid_turn_id' });
      return;
    }
    if (typeof daemon.addSessionTurnBookmark !== 'function') {
      res.status(502).json({
        error: 'Turn bookmarks are not supported by this daemon',
        code: 'bookmarks_unsupported',
      });
      return;
    }
    try {
      const result = await daemon.addSessionTurnBookmark(sessionId, turnId);
      void audit?.record({
        action: 'turn_bookmarked',
        actorTokenId: req.rcClient?.id,
        shareId: req.rcClient?.shareId,
        shareLabel: req.rcClient?.shareLabel,
        target: sessionId,
        detail: { turnId },
      });
      res.status(200).json(result);
    } catch (err) {
      mapBookmarkError(res, err);
    }
  };
}

/**
 * DELETE /session/:id/bookmarks/:turnId - remove a turn bookmark (#321).
 * WRITE scope, audited `turn_bookmark_removed`.
 */
export function createSessionBookmarkDeleteRoute(
  daemon: Pick<SessionDaemon, 'removeSessionTurnBookmark'>,
  audit?: AuditRecorder,
): RequestHandler {
  return async (req, res) => {
    const sessionId = req.params.id;
    if (!isValidSessionId(sessionId)) {
      res
        .status(404)
        .json({ error: 'Session not found', code: 'session_not_found' });
      return;
    }
    const turnId = req.params.turnId;
    if (!isValidTurnId(turnId)) {
      res
        .status(400)
        .json({ error: 'Invalid turn id', code: 'invalid_turn_id' });
      return;
    }
    if (typeof daemon.removeSessionTurnBookmark !== 'function') {
      res.status(502).json({
        error: 'Turn bookmarks are not supported by this daemon',
        code: 'bookmarks_unsupported',
      });
      return;
    }
    try {
      const result = await daemon.removeSessionTurnBookmark(sessionId, turnId);
      void audit?.record({
        action: 'turn_bookmark_removed',
        actorTokenId: req.rcClient?.id,
        shareId: req.rcClient?.shareId,
        shareLabel: req.rcClient?.shareLabel,
        target: sessionId,
        detail: { turnId },
      });
      res.status(200).json(result);
    } catch (err) {
      mapBookmarkError(res, err);
    }
  };
}
