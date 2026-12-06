/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { RequestHandler } from 'express';
import type { SessionDaemon } from '../daemonPool.js';
import type { AuditRecorder } from '../auditLog.js';
import type { EndedSessionsView } from '../endedSessions.js';
import { isValidSessionId } from '../sessions/chatsPath.js';

/**
 * POST /session/:id/end - tell the daemon to end (terminate) the named session.
 *
 * Write-scoped. On success the daemon emits `session_died` with
 * `reason: "ended_by_client"` on the session's event stream (spec:
 * remote-session-host "Requirement: Explicit session termination").
 *
 * The gateway does not need to fan-out anything itself here - the daemon's
 * `session_died` event flows naturally through the live SSE relay.
 *
 * #294: the end is recorded in `ended` (endedSessions.ts) so the paths that
 * bring a lost session back on their own (a host tab's re-attach, the page's
 * self-heal resume) leave this one ended. It is recorded BEFORE the daemon is
 * asked, because those paths start the moment the daemon drops the session,
 * which can be before this call returns; a close that fails forgets it, so a
 * session the user could not end is treated as before.
 */
export function createSessionEndRoute(
  daemon: SessionDaemon,
  audit?: AuditRecorder,
  ended?: EndedSessionsView,
): RequestHandler {
  return async (req, res) => {
    const sessionId = req.params.id;
    const actorTokenId = req.rcClient?.id;

    // Only ids that could name a session go into the kept record.
    if (isValidSessionId(sessionId)) ended?.mark(sessionId);
    try {
      await daemon.closeSession(sessionId);
    } catch {
      ended?.clear(sessionId);
      res.status(502).json({
        error: 'Daemon unavailable',
        code: 'daemon_unavailable',
      });
      return;
    }

    void audit?.record({
      action: 'session_ended',
      actorTokenId,
      target: sessionId,
    });

    res.status(200).json({ sessionId, ended: true });
  };
}
