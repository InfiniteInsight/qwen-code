/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isAbsolute } from 'node:path';
import type { RequestHandler } from 'express';
import type { AuditRecorder } from '../auditLog.js';
import {
  CannotRestartAttachedDaemonError,
  DEFAULT_RESTART_DAEMON_DEADLINE_MS,
  UnknownSessionError,
  WorkspacePoolFullError,
  type DaemonRestartResult,
  type SessionDaemon,
} from '../daemonPool.js';
import {
  daemonUnavailableBody,
  isSessionLevelGone,
  workspacePoolFullBodyFromRes,
} from '../daemonHttpError.js';
import { relayDaemonAuthFailure } from './daemonAuth.js';

const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export interface SessionRestartDaemonRouteOptions {
  /**
   * Overall route deadline in ms (#292). Forwarded to
   * `daemon.restartSessionDaemon` and enforced at the route boundary so a
   * stalled or custom daemon implementation still answers with a structured
   * `timedOut: true` result instead of hanging the HTTP request indefinitely.
   */
  deadlineMs?: number;
}

function withRouteDeadline(
  p: Promise<DaemonRestartResult>,
  deadlineMs: number,
  fallback: () => DaemonRestartResult,
): Promise<DaemonRestartResult> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(fallback());
    }, deadlineMs);
    timer.unref?.();
    p.then(
      (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * POST /rc/sessions/:id/restart-daemon - OWNER-scoped control-plane route that
 * stops the `qwen serve` workspace daemon owning `:id` (`SIGTERM` with grace,
 * or immediate `SIGKILL` when `{ force: true }`), spawns a fresh replacement
 * daemon, and resumes `:id` (ahead of any sibling sessions on that workspace)
 * within a bounded deadline (#292).
 */
export function createSessionRestartDaemonRoute(
  daemon: Pick<SessionDaemon, 'restartSessionDaemon'>,
  audit?: AuditRecorder,
  routeOpts?: SessionRestartDaemonRouteOptions,
): RequestHandler {
  return async (req, res) => {
    const sessionId = req.params.id;
    if (typeof sessionId !== 'string' || !SAFE_SESSION_ID.test(sessionId)) {
      res
        .status(404)
        .json({ error: 'Session not found', code: 'session_not_found' });
      return;
    }
    if (typeof daemon.restartSessionDaemon !== 'function') {
      res.status(501).json({
        error: 'This gateway does not manage workspace daemon lifecycles',
        code: 'daemon_restart_unsupported',
      });
      return;
    }

    const body =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : {};
    const rawForce = body['force'];
    if (rawForce !== undefined && typeof rawForce !== 'boolean') {
      res.status(400).json({
        error: '`force` must be a boolean when provided',
        code: 'invalid_body',
      });
      return;
    }
    const rawCwd = body['workspaceCwd'];
    let workspaceCwd: string | undefined;
    if (rawCwd !== undefined) {
      if (
        typeof rawCwd !== 'string' ||
        rawCwd.trim().length === 0 ||
        !isAbsolute(rawCwd.trim())
      ) {
        res.status(400).json({
          error: '`workspaceCwd` must be an absolute path when provided',
          code: 'invalid_workspace',
        });
        return;
      }
      workspaceCwd = rawCwd.trim();
    }

    const force = rawForce === true;
    const deadlineMs = Math.max(
      1,
      routeOpts?.deadlineMs ?? DEFAULT_RESTART_DAEMON_DEADLINE_MS,
    );

    try {
      const call = daemon.restartSessionDaemon(sessionId, {
        force,
        deadlineMs,
        ...(workspaceCwd !== undefined ? { workspaceCwd } : {}),
      });
      // Prevent late unhandled rejections if the route deadline wins.
      call.catch(() => {});
      // Give `daemon.restartSessionDaemon`'s own `deadlineMs` a small grace
      // margin so it always wins with its structured partial session lists,
      // while a custom/stalled `SessionDaemon` that ignores `deadlineMs` is
      // still bounded by `outerDeadlineMs`.
      const outerDeadlineMs =
        deadlineMs + Math.min(2000, Math.max(50, Math.floor(deadlineMs * 0.5)));
      const result = await withRouteDeadline(call, outerDeadlineMs, () => ({
        sessionId,
        restarted: false,
        recovered: false,
        timedOut: true,
        force,
        sessionCount: 1,
        resumedSessionIds: [],
        failedSessionIds: [],
        pendingSessionIds: [sessionId],
      }));
      void audit?.record({
        action: 'session_daemon_restarted',
        actorTokenId: req.rcClient?.id,
        target: sessionId,
        outcome: result.recovered ? 'ok' : 'failed',
        detail: {
          force: result.force,
          restarted: result.restarted,
          recovered: result.recovered,
          ...(result.timedOut ? { timedOut: true } : {}),
          sessionCount: result.sessionCount,
          resumedCount:
            result.resumedSessionIds?.length ?? (result.recovered ? 1 : 0),
          failedCount: result.failedSessionIds?.length ?? 0,
          pendingCount: result.pendingSessionIds?.length ?? 0,
        },
      });
      res.status(200).json(result);
    } catch (err) {
      if (res.headersSent) return;
      if (err instanceof CannotRestartAttachedDaemonError) {
        void audit?.record({
          action: 'session_daemon_restarted',
          actorTokenId: req.rcClient?.id,
          target: sessionId,
          outcome: 'failed',
          detail: { force, reason: err.code },
        });
        res.status(409).json({ error: err.message, code: err.code });
        return;
      }
      if (err instanceof WorkspacePoolFullError) {
        res.status(503).json(workspacePoolFullBodyFromRes(res, err));
        return;
      }
      if (relayDaemonAuthFailure(res, err, 'session_restart_daemon')) return;
      if (
        err instanceof UnknownSessionError ||
        isSessionLevelGone(err) ||
        (err as { status?: unknown } | null)?.status === 404
      ) {
        res
          .status(404)
          .json({ error: 'Session not found', code: 'session_not_found' });
        return;
      }
      void audit?.record({
        action: 'session_daemon_restarted',
        actorTokenId: req.rcClient?.id,
        target: sessionId,
        outcome: 'failed',
        detail: { force },
      });
      res.status(502).json(daemonUnavailableBody(req, err));
    }
  };
}
