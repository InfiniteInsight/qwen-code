/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Offline JSONL transcript compaction route (#324):
 *
 *   POST /session/:id/compact -> daemon POST /session/:id/compact
 *
 * WRITE floor, audited. Distinct from in-session live LLM context compaction
 * (`POST /session/:id/supported-commands/compact`), which runs `/compact`
 * inside an active conversation. Offline transcript compaction rewrites the
 * persisted `.jsonl` file on disk losslessly when the session is closed; the
 * daemon answers 409 `session_busy` while the session is live, or 422
 * `transcript_compact_unsafe` if the file cannot be safely compacted.
 */

import type { RequestHandler } from 'express';
import type { DaemonSessionCompactOptions } from '@qwen-code/sdk/daemon';
import type { AuditRecorder } from '../auditLog.js';
import {
  UnknownSessionError,
  WorkspacePoolFullError,
  type SessionDaemon,
} from '../daemonPool.js';
import { workspacePoolFullBodyFromRes } from '../daemonHttpError.js';
import { isValidSessionId } from '../sessions/chatsPath.js';
import { relayDaemonAuthFailure } from './daemonAuth.js';
import {
  badRequest,
  jsonBody,
  parseWorkspaceTarget,
} from './workspaceFileWrites.js';

export type SessionCompactDaemon = Pick<
  SessionDaemon,
  'compactSessionTranscript'
>;

export function createSessionCompactRoute(
  daemon: SessionCompactDaemon,
  audit?: AuditRecorder,
): RequestHandler {
  return async (req, res) => {
    const sessionId = req.params['id'];
    if (typeof sessionId !== 'string' || !isValidSessionId(sessionId)) {
      res
        .status(404)
        .json({ error: 'Session not found', code: 'session_not_found' });
      return;
    }

    if (typeof daemon.compactSessionTranscript !== 'function') {
      res.status(502).json({
        error: 'Daemon does not support session transcript compaction',
        code: 'session_compact_unsupported',
      });
      return;
    }

    const body = jsonBody(req);
    if (body['dryRun'] !== undefined && typeof body['dryRun'] !== 'boolean') {
      badRequest(res, '`dryRun` must be a boolean', 'invalid_dry_run');
      return;
    }

    const wsRaw =
      body['workspace'] !== undefined
        ? body['workspace']
        : body['cwd'] !== undefined
          ? body['cwd']
          : req.query['workspace'];
    const target = parseWorkspaceTarget(wsRaw);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }

    const opts: DaemonSessionCompactOptions = {};
    if (body['dryRun'] !== undefined) {
      opts.dryRun = body['dryRun'] as boolean;
    }
    if (target.cwd !== undefined) {
      opts.workspace = target.cwd;
      opts.cwd = target.cwd;
    }

    try {
      const result = await daemon.compactSessionTranscript(sessionId, opts);
      void audit?.record({
        action: 'session_transcript_compacted',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        target: sessionId,
        detail: {
          dryRun: opts.dryRun === true,
          status: result.status,
          beforeBytes: result.beforeBytes,
          afterBytes: result.afterBytes,
          savedBytes: result.savedBytes,
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });
      res.status(200).json(result);
    } catch (err) {
      if (res.headersSent) return;
      if (err instanceof WorkspacePoolFullError) {
        res.status(503).json(workspacePoolFullBodyFromRes(res, err));
        return;
      }
      if (relayDaemonAuthFailure(res, err, 'session_compact')) return;
      if (err instanceof UnknownSessionError) {
        res
          .status(404)
          .json({ error: 'Session not found', code: 'session_not_found' });
        return;
      }
      const status = (err as { status?: unknown } | null)?.status;
      const rawBody = (err as { body?: unknown } | null)?.body;
      const errBody =
        rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
          ? (rawBody as Record<string, unknown>)
          : undefined;
      if (typeof status === 'number' && status >= 400 && status < 500) {
        const code =
          typeof errBody?.['code'] === 'string' && errBody['code'].length > 0
            ? errBody['code']
            : undefined;
        const message =
          typeof errBody?.['error'] === 'string' && errBody['error'].length > 0
            ? errBody['error']
            : 'Daemon rejected the transcript compact request';
        if (status === 404 && code === undefined) {
          res.status(502).json({
            error: 'Daemon does not support session transcript compaction',
            code: 'session_compact_unsupported',
          });
          return;
        }
        res.status(status).json({
          ...(errBody ?? {}),
          error: message,
          code: code ?? 'daemon_rejected',
        });
        return;
      }
      res.status(502).json({
        error: 'Daemon unavailable',
        code: 'daemon_unavailable',
      });
    }
  };
}
