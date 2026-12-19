/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Request, RequestHandler, Response } from 'express';
import { isAbsolute } from 'node:path';
import { stat } from 'node:fs/promises';
import {
  UnknownSessionError,
  WorkspacePoolFullError,
  type DaemonEndpoint,
  type SessionDaemon,
} from '../daemonPool.js';
import type { AuditRecorder } from '../auditLog.js';
import { forwardedPeer } from '../tls/http2Front.js';
import { bearerMatches, isLoopbackRemote } from '../localCredential.js';
import { isValidSessionId } from '../sessions/chatsPath.js';
import {
  planAttachedTuiCommand,
  type TerminalPlanOptions,
} from '../terminals.js';
import { isSessionNotFoundError } from './sessionResume.js';
import {
  isSessionLevelGone,
  workspacePoolFullDetailBody,
} from '../daemonHttpError.js';
import { isValidTabId } from '../hostTabs.js';
import type { EndedSessionsView } from '../endedSessions.js';

/** The slice of the pool these routes call. */
export type HostAttachDaemon = Pick<
  SessionDaemon,
  'createOrAttachSession' | 'resumeSession' | 'daemonEndpointForSession'
> &
  Partial<
    Pick<
      SessionDaemon,
      'sessionStatus' | 'sessionWorkspaceCwd' | 'closeSession'
    >
  >;

export interface HostAttachDeps {
  daemon: HostAttachDaemon;
  /** The persistent host-attach token (localCredential.ts). */
  token: string;
  audit?: AuditRecorder;
  /** The same options the terminals route gets (`QWEN_RC_TERMINAL_QWEN`). */
  planOpts?: TerminalPlanOptions;
  /**
   * Where each successful attach notes its workspace, so the phone's session
   * listing widens to it (hostAttachedWorkspaces.ts). Never the request log:
   * the launcher opens a tab for every line in that.
   */
  attachedWorkspaces?: { record(cwd: string): Promise<void> };
  /**
   * The host tab registry (#212, hostTabs.ts). A 200 whose body carries the
   * wrapper's `pid` opens a record and answers its `tabId`; one that carries
   * a `tabId` it already holds for the same session (a re-attach of the same
   * tab) opens nothing and answers it back. Best effort: a record that cannot
   * be written costs the tab its tracking, never the attach.
   */
  tabs?: {
    start(input: {
      sessionId: string;
      cwd: string;
      pid: number;
    }): Promise<{ tabId: string }>;
    get(
      tabId: string,
    ): { sessionId: string; endedAt?: number | string } | undefined;
  };
  /**
   * The sessions ended on purpose (#294, endedSessions.ts). Anything but a
   * first attach by id is refused `410 session_ended`; a first attach brings
   * it back and forgets the end.
   */
  ended?: EndedSessionsView;
}

/** How the session in a 200 was reached. */
type Via = 'created' | 'pooled' | 'resumed';
/** Which step a refused call was on, for the audit row. */
type Step = 'create' | 'attach' | 'resume';

export interface HostAttachRoutes {
  create: RequestHandler;
  attach: RequestHandler;
}

/**
 * Host attach (InfiniteInsight/Qwen-Code-Remote#194 slice D): the
 * terminal-first half of the mirror. A terminal on the gateway's own machine
 * (`qwen-rc attach`) asks for a daemon session and gets back the command that
 * runs the attached TUI on it, so a conversation can start at the keyboard and
 * be picked up from the phone, which sees it as an ordinary pooled session.
 *
 * - `POST /rc/host/attach` body `{ cwd }`: create a fresh `scope: 'thread'`
 *   session on the daemon for `cwd` (spawned or reused through the pool, the
 *   same call `POST /session` makes).
 * - `POST /rc/host/attach/:sessionId` body `{ cwd? }`: hand back a session
 *   that already exists. Two cases, kept apart on purpose:
 *     - the pool tracks the session (its daemon is alive): answer its
 *       endpoint, `cwd` is ignored;
 *     - the pool does not (the daemon died or was reaped, or the gateway
 *       restarted): restore it with `resumeSession(id, { workspaceCwd: cwd })`
 *       exactly as `POST /session/:id/resume` does. `cwd` is required for this
 *       case only (`400 cwd_required`), because nothing in memory says where the
 *       transcript lives, and a session the daemon cannot find there is
 *       `404 session_not_found`. A terminal whose daemon died re-attaches
 *       through this (slice E); the 404 is its signal that there is nothing to
 *       come back to, as opposed to a 502/503, which is worth retrying.
 *
 * Both answer `200 { sessionId, workspaceCwd, daemonUrl, daemonToken,
 * linuxArgv, title, via }`. `linuxArgv` comes from `planAttachedTuiCommand`
 * (the TUI, not the wrapper) with the terminals route's options, so qwen's flag names keep one owner.
 * `workspaceCwd` is the pool's canonical path for the daemon, which is the
 * directory the TUI must run in. `via` (`created` | `pooled` | `resumed`) says
 * which path was taken.
 *
 * Tabs (#212): with a tab registry wired, a body that carries the wrapper's
 * `pid` opens a tab record and the 200 adds its `tabId`; the wrapper sends
 * that `tabId` back on each re-attach, which answers it again and opens
 * nothing, and posts its exit code to `/rc/host/tabs/:tabId/end` when it
 * ends. A body with neither (an older wrapper) is answered as before.
 *
 * Ended on purpose (#294): for a session `POST /session/:id/end` ended, only
 * a first attach by id goes ahead: someone opening that conversation in a
 * terminal (`qwen-rc attach --session`, which the phone's Open in WSL tab and
 * Reopen also run). Its body carries the wrapper's `pid` and no `tabId` or
 * `reattach`. Anything else is the re-attach loop (`reattach: true` since
 * #294, its `tabId` since #212, neither before that) and is answered
 * `410 session_ended` before any lookup, since the close may still be in
 * flight, so the loop stops instead of resuming what the user ended. A first
 * attach's 200 forgets the end; a re-attach's never does, so one already
 * under way when End landed cannot erase it.
 *
 * Gates, in order: loopback peer (403 `loopback_only`, read through
 * `forwardedPeer` so the HTTP/2 front's loopback hop does not count), then the
 * host-attach bearer in constant time (401). Mounted BEFORE bearerResolve:
 * the host-attach token is not a TokenStore token, so a phone's token never
 * opens these routes and this token never opens a phone route.
 *
 * Trust: the response carries the daemon's own token. It crosses only the
 * loopback hop, to a process that proved it can read a 0600 file in the
 * gateway user's home, so it is a process running as that same user. That is
 * the trust the terminal request log already extends (it holds the same token
 * at 0600 for the launcher), and such a process could read the daemon's
 * environment anyway. On WSL the Windows session is inside that boundary
 * too: Windows loopback is forwarded into the distro and `\\wsl$` reads the
 * home dir as this user. That was already true of the request log, which the
 * Windows launcher reads.
 *
 * Folder list: every 200 notes `workspaceCwd` in the host-attach record, which
 * the session listing merges with the request log's workspaces, so a
 * conversation started in a folder the phone never used still shows there.
 * Refusals note nothing.
 *
 * Audit: one row per call. `host_attach_rejected` with the gate's reason, or
 * `host_attached` with `outcome`, the session id as `target` when there is a
 * valid one, and `via` (or the failing step plus its code). Never a path,
 * never a token.
 */
/**
 * The two gates every host-attach-token route shares (this file's and the
 * tab end report, routes/hostTabs.ts): loopback peer, then the bearer in
 * constant time. Answers and audits a refusal; true when the call may go on.
 */
export function hostAttachGate(
  token: string,
  audit?: AuditRecorder,
): (req: Request, res: Response) => boolean {
  return (req, res) => {
    if (!isLoopbackRemote(forwardedPeer(req))) {
      void audit?.record({
        action: 'host_attach_rejected',
        detail: { reason: 'non_loopback' },
      });
      res.status(403).json({ error: 'Loopback only', code: 'loopback_only' });
      return false;
    }
    if (!bearerMatches(req.headers.authorization, token)) {
      void audit?.record({
        action: 'host_attach_rejected',
        detail: { reason: 'bad_token' },
      });
      res.status(401).json({ error: 'Unauthorized', code: 'unauthorized' });
      return false;
    }
    return true;
  };
}

export function createHostAttachRoutes(deps: HostAttachDeps): HostAttachRoutes {
  const { daemon, audit } = deps;

  /** The two gates. Answers and audits a refusal; true when the call may go on. */
  const admit = hostAttachGate(deps.token, audit);

  /**
   * The tab this attach belongs to (#212), or undefined when it is not
   * tracked: no registry, a body with neither a known `tabId` nor a `pid`
   * (an older wrapper), or a registry that could not write.
   */
  const noteTab = async (
    req: Request,
    sessionId: string,
    cwd: string,
  ): Promise<string | undefined> => {
    const tabs = deps.tabs;
    if (!tabs) return undefined;
    const body = (req.body ?? {}) as { pid?: unknown; tabId?: unknown };
    if (isValidTabId(body.tabId)) {
      const known = tabs.get(body.tabId);
      if (
        known &&
        known.sessionId === sessionId &&
        known.endedAt === undefined
      ) {
        return body.tabId;
      }
    }
    const pid = body.pid;
    if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) {
      return undefined;
    }
    try {
      const { tabId } = await tabs.start({ sessionId, cwd, pid });
      void audit?.record({
        action: 'host_tab_started',
        target: sessionId,
        outcome: 'ok',
        detail: { tabId },
      });
      return tabId;
    } catch {
      return undefined;
    }
  };

  const fail = (
    res: Response,
    step: Step,
    status: number,
    code: string,
    error: string,
    sessionId?: string,
    extra?: Record<string, unknown>,
  ): void => {
    void audit?.record({
      action: 'host_attached',
      ...(sessionId !== undefined ? { target: sessionId } : {}),
      outcome: 'failed',
      detail: { via: step, code },
    });
    res.status(status).json({ ...(extra ?? {}), error, code });
  };

  /**
   * Answer the attach material for a session the pool now tracks, after
   * noting its workspace for the session listing. The note is best effort: a
   * record that cannot be written costs the listing one folder, never the
   * attach.
   */
  const answer = async (
    req: Request,
    res: Response,
    step: Step,
    via: Via,
    sessionId: string,
    endpoint: DaemonEndpoint | undefined,
    /** Called just before the 200 goes out (#294: a first attach forgets the end). */
    onAnswered?: () => void,
  ): Promise<void> => {
    if (!endpoint?.token) {
      // Reachable in attach mode (the gateway did not mint the daemon's token)
      // and for a daemon registered without endpoint material; mirrors the
      // terminals route.
      fail(
        res,
        step,
        409,
        'daemon_unavailable',
        'No credentials for this session daemon',
        sessionId,
      );
      return;
    }
    // The TUI itself, never the `qwen-rc attach` wrapper a phone-opened tab
    // runs: the caller here IS that wrapper and would otherwise run itself.
    const agyBridge = (
      daemon as {
        antigravity?: {
          ownsSession(id: string): boolean;
          planHostAttachArgv(id: string): { linuxArgv: string[] };
          clearEndedSyncMarker?(id: string): void;
        };
      }
    ).antigravity;
    const isAntigravity = Boolean(agyBridge?.ownsSession(sessionId));
    const linuxArgv = isAntigravity
      ? agyBridge!.planHostAttachArgv(sessionId).linuxArgv
      : planAttachedTuiCommand(
          {
            sessionId,
            daemonUrl: endpoint.url,
            daemonToken: endpoint.token,
          },
          deps.planOpts,
        );
    if (isAntigravity && via !== 'created') {
      agyBridge?.clearEndedSyncMarker?.(sessionId);
    }
    try {
      await deps.attachedWorkspaces?.record(endpoint.workspaceCwd);
    } catch {
      // See above: the listing loses a folder, the terminal still attaches.
    }
    void audit?.record({
      action: 'host_attached',
      target: sessionId,
      outcome: 'ok',
      detail: { via },
    });
    const tabId = await noteTab(req, sessionId, endpoint.workspaceCwd);
    onAnswered?.();
    res.status(200).json({
      sessionId,
      workspaceCwd: endpoint.workspaceCwd,
      daemonUrl: endpoint.url,
      daemonToken: endpoint.token,
      linuxArgv,
      title: `${isAntigravity ? 'agy' : 'qwen'} ${sessionId.slice(0, 8)}`,
      via,
      ...(tabId !== undefined ? { tabId } : {}),
    });
  };

  /**
   * The body's `cwd`, checked like sessionCreate.ts checks it, plus one rule
   * of its own: it must be absolute. A relative path would be resolved
   * against the gateway's own cwd, which is never what a terminal meant. Any
   * failure is the same 400 and never echoes the path.
   */
  const readCwd = async (
    req: Request,
  ): Promise<{
    cwd?: string;
    error?: 'cwd_required' | 'invalid_workspace';
  }> => {
    const raw = (req.body ?? {}) as { cwd?: unknown };
    if (typeof raw.cwd !== 'string' || raw.cwd.length === 0) {
      return { error: 'cwd_required' };
    }
    if (!isAbsolute(raw.cwd)) return { error: 'invalid_workspace' };
    try {
      if ((await stat(raw.cwd)).isDirectory()) return { cwd: raw.cwd };
    } catch {
      // ENOENT, EACCES, ...: all the same 400 below.
    }
    return { error: 'invalid_workspace' };
  };

  const cwdError = (
    res: Response,
    step: Step,
    error: 'cwd_required' | 'invalid_workspace',
    sessionId?: string,
  ): void =>
    fail(
      res,
      step,
      400,
      error,
      error === 'cwd_required'
        ? 'cwd is required'
        : 'cwd must be an existing absolute directory',
      sessionId,
    );

  const create: RequestHandler = async (req, res) => {
    if (!admit(req, res)) return;
    // Checked before the session exists: without an endpoint lookup the
    // session would be created and then unusable from a terminal.
    if (typeof daemon.daemonEndpointForSession !== 'function') {
      fail(
        res,
        'create',
        501,
        'host_attach_unsupported',
        'This gateway cannot attach host terminals',
      );
      return;
    }
    const { cwd, error } = await readCwd(req);
    if (error || cwd === undefined) {
      cwdError(res, 'create', error ?? 'invalid_workspace');
      return;
    }

    let sessionId: string;
    try {
      ({ sessionId } = await daemon.createOrAttachSession({
        workspaceCwd: cwd,
        sessionScope: 'thread',
      }));
    } catch (err) {
      if (err instanceof WorkspacePoolFullError) {
        const detail = workspacePoolFullDetailBody(err);
        fail(
          res,
          'create',
          503,
          'workspace_pool_full',
          detail.error,
          undefined,
          { ...detail },
        );
        return;
      }
      fail(res, 'create', 502, 'daemon_unavailable', 'Daemon unavailable');
      return;
    }

    let endpoint: DaemonEndpoint | undefined;
    try {
      endpoint = daemon.daemonEndpointForSession(sessionId);
    } catch {
      // The pool records the session before createOrAttachSession resolves,
      // so this is only a daemon that died in between.
      fail(
        res,
        'create',
        502,
        'daemon_unavailable',
        'Daemon unavailable',
        sessionId,
      );
      return;
    }
    await answer(req, res, 'create', 'created', sessionId, endpoint);
  };

  const attach: RequestHandler = async (req, res) => {
    if (!admit(req, res)) return;
    const sessionId = req.params['sessionId'];
    // A malformed id is refused before any lookup, like every sibling session
    // route; it is not echoed into the audit either.
    if (typeof sessionId !== 'string' || !isValidSessionId(sessionId)) {
      fail(res, 'attach', 404, 'session_not_found', 'Session not found');
      return;
    }
    // #294: only a first attach by id brings back a session ended on purpose.
    const attachBody = (req.body ?? {}) as {
      reattach?: unknown;
      tabId?: unknown;
      pid?: unknown;
    };
    const firstAttach =
      typeof attachBody.pid === 'number' &&
      Number.isSafeInteger(attachBody.pid) &&
      attachBody.pid > 0 &&
      attachBody.tabId === undefined &&
      attachBody.reattach !== true;
    if (!firstAttach && deps.ended?.has(sessionId)) {
      fail(res, 'attach', 410, 'session_ended', 'Session was ended', sessionId);
      return;
    }
    const forgetEnd = (): void => {
      if (firstAttach) deps.ended?.clear(sessionId);
    };
    const lookup = daemon.daemonEndpointForSession?.bind(daemon);
    if (!lookup) {
      fail(
        res,
        'attach',
        501,
        'host_attach_unsupported',
        'This gateway cannot attach host terminals',
        sessionId,
      );
      return;
    }

    // Case 1: the pool tracks the session, so its daemon is alive.
    let pooled: DaemonEndpoint | undefined;
    let tracked = true;
    try {
      pooled = lookup(sessionId);
    } catch (err) {
      if (!(err instanceof UnknownSessionError)) {
        fail(
          res,
          'attach',
          502,
          'daemon_unavailable',
          'Daemon unavailable',
          sessionId,
        );
        return;
      }
      tracked = false;
    }
    if (tracked && daemon.sessionStatus) {
      try {
        await daemon.sessionStatus(sessionId);
      } catch (err) {
        if (isSessionLevelGone(err) || err instanceof UnknownSessionError) {
          tracked = false;
        } else {
          fail(
            res,
            'attach',
            502,
            'daemon_unavailable',
            'Daemon unavailable',
            sessionId,
          );
          return;
        }
      }
    }
    if (tracked) {
      await answer(req, res, 'attach', 'pooled', sessionId, pooled, forgetEnd);
      return;
    }

    // Case 2: nothing in memory owns it. Restore it in the caller's cwd (or
    // the workspace the pool had recorded before the daemon reaped the session).
    const { cwd: bodyCwd, error } = await readCwd(req);
    const knownCwd =
      pooled?.workspaceCwd ?? daemon.sessionWorkspaceCwd?.(sessionId);
    const cwd =
      bodyCwd ?? (error === 'cwd_required' && knownCwd ? knownCwd : undefined);
    if ((error && cwd === undefined) || cwd === undefined) {
      cwdError(res, 'resume', error ?? 'invalid_workspace', sessionId);
      return;
    }
    try {
      await daemon.resumeSession(sessionId, { workspaceCwd: cwd });
    } catch (err) {
      if (err instanceof WorkspacePoolFullError) {
        const detail = workspacePoolFullDetailBody(err);
        fail(
          res,
          'resume',
          503,
          'workspace_pool_full',
          detail.error,
          sessionId,
          { ...detail },
        );
        return;
      }
      if (isSessionNotFoundError(err)) {
        fail(
          res,
          'resume',
          404,
          'session_not_found',
          'Session not found',
          sessionId,
        );
        return;
      }
      fail(
        res,
        'resume',
        502,
        'daemon_unavailable',
        'Daemon unavailable',
        sessionId,
      );
      return;
    }
    // #294: End landed while this re-attach was loading the session; if the
    // close ran first, the session is running again. Close it once more.
    if (!firstAttach && deps.ended?.has(sessionId)) {
      await daemon.closeSession?.(sessionId).catch(() => {});
      fail(res, 'attach', 410, 'session_ended', 'Session was ended', sessionId);
      return;
    }

    let endpoint: DaemonEndpoint | undefined;
    try {
      endpoint = lookup(sessionId);
    } catch {
      fail(
        res,
        'resume',
        502,
        'daemon_unavailable',
        'Daemon unavailable',
        sessionId,
      );
      return;
    }
    await answer(req, res, 'resume', 'resumed', sessionId, endpoint, forgetEnd);
  };

  return { create, attach };
}
