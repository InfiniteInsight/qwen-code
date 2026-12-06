/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { RequestHandler } from 'express';
import { stat } from 'node:fs/promises';
import {
  UnknownSessionError,
  WorkspacePoolFullError,
  type SessionDaemon,
} from '../daemonPool.js';
import type { AuditRecorder } from '../auditLog.js';
import type { EndedSessionsView } from '../endedSessions.js';
import { isValidSessionId } from '../sessions/chatsPath.js';
import {
  daemonUnavailableBody,
  workspacePoolFullBody,
} from '../daemonHttpError.js';

/**
 * POST /session/:id/resume - reactivate a past (ended) conversation on its
 * workspace's daemon so a phone can pick it back up (add-resume-conversations).
 *
 * Body: `{ cwd: string }` - the workspace the session originally ran in.
 * Unlike `POST /session` (create), `cwd` is REQUIRED here: a resumed session
 * was never in this process's memory (the gateway may have restarted since
 * it ended), so there is no default workspace to fall back to - the caller
 * must supply the one the session's transcript lives under.
 *
 * `cwd` MUST name an existing directory (checked here, before any daemon
 * call) or the request is rejected `400 invalid_workspace` - mirrors
 * `sessionCreate.ts`'s cwd validation exactly.
 *
 * On success, `daemon.resumeSession(sessionId, { workspaceCwd: cwd })` (a
 * `SessionDaemon` - either a single `DaemonClient` or the multi-workspace
 * `DaemonPool`, add-workspace-pool) spawns/reuses the daemon bound to `cwd`
 * and restores the session there, returning `200 { sessionId, workspaceCwd, … }`
 * so the caller can immediately attach/watch it. The `DaemonPool` implements
 * the restore with the daemon's `load` action rather than ACP's history-less
 * `resume`: since upstream `e23c8e845` the load action returns the transcript
 * **in the response** (`compactedReplay` + `liveJournal`) and clears the event
 * bus ring after seeding it, so a cursor-0 watch would replay nothing. This
 * route therefore forwards the replay frames and the `lastEventId` watermark:
 * the dashboard renders the in-band frames and starts its SSE watch at
 * `lastEventId`, from which only live events follow (no-history bug, #37 →
 * #39).
 *
 * Audit carries only the session id (`target`) - never the `cwd` path (audit
 * records stay free of paths/args per the gateway's data contract).
 *
 * #294: for a session ended on purpose (`ended`, recorded by
 * `POST /session/:id/end`) only a resume a person asked for goes ahead:
 * `explicit: true` in the body (a tap on the conversation, the page's Join,
 * Retry resume and send-to-an-unloaded-session paths). Anything else is
 * refused `409 session_ended` before the daemon is asked: the page's self-heal
 * and background resyncs, and every client that predates the flag (the
 * Android shell's background stream, a page opened before it), so ending a
 * conversation sticks without waiting for those to update. An explicit resume
 * that succeeds forgets the end; nothing else does, so an automatic resume
 * that was already under way when End landed cannot erase it.
 */
export function createSessionResumeRoute(
  daemon: Pick<SessionDaemon, 'resumeSession'> &
    Partial<Pick<SessionDaemon, 'closeSession'>>,
  audit?: AuditRecorder,
  ended?: EndedSessionsView,
): RequestHandler {
  return async (req, res) => {
    const sessionId = req.params.id;
    // Reject a malformed/path-traversal-shaped id BEFORE any work - mirrors
    // every sibling session route (sessionEvents.ts, sessionContext.ts,
    // fork.ts, rewind.ts).
    if (!isValidSessionId(sessionId)) {
      res
        .status(404)
        .json({ error: 'Session not found', code: 'session_not_found' });
      return;
    }

    const body = (req.body ?? {}) as {
      cwd?: unknown;
      historyPageSize?: unknown;
      explicit?: unknown;
    };
    const explicit = body.explicit === true;
    if (!explicit && ended?.has(sessionId)) {
      res
        .status(409)
        .json({ error: 'Session was ended', code: 'session_ended' });
      return;
    }
    const workspaceCwd =
      typeof body.cwd === 'string' && body.cwd.length > 0
        ? body.cwd
        : undefined;
    const rawPageSize = body.historyPageSize;
    if (
      rawPageSize !== undefined &&
      (typeof rawPageSize !== 'number' ||
        !Number.isSafeInteger(rawPageSize) ||
        rawPageSize < 1 ||
        rawPageSize > 500)
    ) {
      res.status(400).json({
        error: 'historyPageSize must be an integer between 1 and 500',
        code: 'invalid_request',
      });
      return;
    }
    const historyPageSize =
      typeof rawPageSize === 'number' ? rawPageSize : undefined;
    const actorTokenId = req.rcClient?.id;

    // A resumed session's workspace was never in this process's memory -
    // require a non-empty cwd naming an existing directory BEFORE any daemon
    // call. Any stat failure (ENOENT, EACCES, not-a-dir, …) or a missing cwd
    // collapses to the same 400 - the error message never echoes the path
    // (audit/error-hygiene invariant, see the module doc above).
    let isDir = false;
    if (workspaceCwd !== undefined) {
      try {
        isDir = (await stat(workspaceCwd)).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir || workspaceCwd === undefined) {
      res.status(400).json({
        error: 'cwd must be an existing directory',
        code: 'invalid_workspace',
      });
      return;
    }

    let restored;
    try {
      restored = await daemon.resumeSession(sessionId, {
        workspaceCwd,
        ...(historyPageSize !== undefined ? { historyPageSize } : {}),
      });
    } catch (err) {
      // A full workspace daemon pool (max concurrent workspace daemons, all
      // busy) is a distinct, RETRYABLE condition - surface it as its own 503
      // rather than collapsing it into the generic 502 below (mirrors
      // sessionCreate.ts).
      if (err instanceof WorkspacePoolFullError) {
        res.status(503).json(workspacePoolFullBody(req, err));
        return;
      }
      if (isSessionNotFoundError(err)) {
        res
          .status(404)
          .json({ error: 'Session not found', code: 'session_not_found' });
        return;
      }
      // #211: a write or owner caller also gets what the daemon said (its
      // status, code and message) in `daemon`; the sentence stays as it was.
      res.status(502).json(daemonUnavailableBody(req, err));
      return;
    }

    if (explicit) {
      ended?.clear(sessionId);
    } else if (ended?.has(sessionId)) {
      // #294: End landed while this automatic resume was loading the
      // session. If the close ran before the load finished, the session is
      // running again: close it once more and answer as ended.
      await daemon.closeSession?.(sessionId).catch(() => {});
      res
        .status(409)
        .json({ error: 'Session was ended', code: 'session_ended' });
      return;
    }
    void audit?.record({
      action: 'session_resumed',
      actorTokenId,
      target: sessionId,
    });

    // Forward the in-band replay (see doc above): the daemon's load action
    // returns the transcript in the response and the bus ring is cleared
    // after seeding, so the history MUST travel in this body. All fields are
    // additive - older clients that only read {sessionId, workspaceCwd} are
    // unaffected.
    res.status(200).json({
      sessionId,
      workspaceCwd,
      ...(restored.compactedReplay
        ? { compactedReplay: restored.compactedReplay }
        : {}),
      ...(restored.liveJournal ? { liveJournal: restored.liveJournal } : {}),
      ...(typeof restored.lastEventId === 'number'
        ? { lastEventId: restored.lastEventId }
        : {}),
      ...(restored.eventEpoch ? { eventEpoch: restored.eventEpoch } : {}),
      ...(restored.partial ? { partial: true } : {}),
      ...(restored.replayDegraded ? { replayDegraded: true } : {}),
      ...(typeof restored.historyHasMore === 'boolean'
        ? { historyHasMore: restored.historyHasMore }
        : {}),
      ...(restored.historyAnchorRecordId
        ? { historyAnchorRecordId: restored.historyAnchorRecordId }
        : {}),
      ...(restored.replayError ? { replayError: restored.replayError } : {}),
      ...(typeof restored.hasActivePrompt === 'boolean'
        ? { hasActivePrompt: restored.hasActivePrompt }
        : {}),
      ...(typeof restored.hasRunningBackgroundTasks === 'boolean'
        ? { hasRunningBackgroundTasks: restored.hasRunningBackgroundTasks }
        : {}),
    });
  };
}

/**
 * Whether `err` indicates the daemon couldn't find the session's transcript
 * on disk (as opposed to being unreachable or erroring some other way) - a
 * distinct `404 session_not_found` rather than the generic `502
 * daemon_unavailable`. `DaemonHttpError` (thrown by `DaemonClient`) carries a
 * numeric `status`; a plain 404 there is unambiguous. Otherwise fall back to
 * a case-insensitive "not found" match in the error message, which is what
 * `DaemonHttpError`'s formatted message produces. `UnknownSessionError`
 * (thrown by `DaemonPool` for a session id it has no record of) is matched by
 * type: its message reads "Unknown session", which the text match misses.
 * Exported so routes/hostAttach.ts draws the same 404 line on its resume.
 */
export function isSessionNotFoundError(err: unknown): boolean {
  if (err instanceof UnknownSessionError) return true;
  const status = (err as { status?: unknown } | undefined)?.status;
  if (status === 404) return true;
  const message = err instanceof Error ? err.message : String(err);
  return /not found/i.test(message);
}
