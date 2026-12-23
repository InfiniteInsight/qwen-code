/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { RequestHandler } from 'express';
import type { SessionDaemon } from '../daemonPool.js';
import { WorkspacePoolFullError } from '../daemonPool.js';
import { workspacePoolFullBody } from '../daemonHttpError.js';
import type { AuditRecorder } from '../auditLog.js';
import { relayDaemonAuthFailure } from './daemonAuth.js';

/** Read-only daemon surface (backwards-compatible with createWorkspaceSettingsRoute). */
export type WorkspaceSettingsReadDaemon = Pick<
  SessionDaemon,
  'workspaceSettings'
>;

/** Full daemon surface for GET, POST, and DELETE /rc/workspace/settings (#330). */
export type WorkspaceSettingsDaemon = Pick<
  SessionDaemon,
  'workspaceSettings' | 'setWorkspaceSetting' | 'unsetWorkspaceSetting'
>;

export interface WorkspaceSettingsRouteDeps {
  audit?: AuditRecorder;
}

const SETTING_SCOPES = new Set<string>(['user', 'workspace']);
const MAX_SETTING_KEY_LEN = 256;

function isSettingScope(v: unknown): v is 'user' | 'workspace' {
  return typeof v === 'string' && SETTING_SCOPES.has(v);
}

function parseSettingKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_SETTING_KEY_LEN) return null;
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null;
  }
  return trimmed;
}

/**
 * rc-workspace-scoping (#28): resolve the optional `workspace` target out
 * of a GET query / POST body value. Absent or empty string -> the
 * default/boot workspace (`undefined`); a non-empty string is trimmed and
 * used as the target cwd; any other shape is a 400 `invalid_workspace`
 * (the handler sends it and returns).
 */
function parseWorkspaceTarget(
  raw: unknown,
): { ok: true; cwd: string | undefined } | { ok: false } {
  if (raw === undefined || (typeof raw === 'string' && raw.trim() === '')) {
    return { ok: true, cwd: undefined };
  }
  if (typeof raw === 'string') return { ok: true, cwd: raw.trim() };
  return { ok: false };
}

function relaySettingsDaemonError(
  err: unknown,
  req: Parameters<RequestHandler>[0],
  res: Parameters<RequestHandler>[1],
  deps: WorkspaceSettingsRouteDeps,
  unsupportedMessage: string,
): void {
  if (deps.audit && res.app?.locals && !res.app.locals.audit) {
    res.app.locals.audit = deps.audit;
  }
  // rc-workspace-scoping (#28): targeting a non-default workspace
  // spawns on demand; at the pool cap with no idle victim this is a
  // 503, not a daemon failure.
  if (err instanceof WorkspacePoolFullError) {
    res.status(503).json(workspacePoolFullBody(req, err));
    return;
  }
  if (relayDaemonAuthFailure(res, err, 'workspace_settings')) return;
  const status = (err as { status?: unknown }).status;
  const eBody = (err as { body?: unknown }).body as
    | { code?: unknown; error?: unknown; message?: unknown }
    | undefined;
  if (status === 400 || status === 403 || status === 409) {
    const humanError =
      (typeof eBody?.error === 'string' && eBody.error.length > 0
        ? eBody.error
        : undefined) ??
      (typeof eBody?.message === 'string' && eBody.message.length > 0
        ? eBody.message
        : undefined) ??
      'Daemon rejected the setting update';
    res.status(status as number).json({
      error: humanError,
      code: typeof eBody?.code === 'string' ? eBody.code : 'daemon_rejected',
    });
    return;
  }
  if (status === 404) {
    res.status(502).json({
      error: unsupportedMessage,
      code: 'settings_unsupported',
    });
    return;
  }
  if (!res.headersSent) {
    res
      .status(502)
      .json({ error: 'Daemon unavailable', code: 'daemon_unavailable' });
  }
}

/**
 * GET /rc/workspace/settings - read the workspace's effective settings
 * (including the normalized `disabledTools` list, when the daemon
 * provides it). Mounted at the WRITE floor (server.ts). The daemon body is
 * passed through unchanged - `mcpServers` values are already redacted by
 * the daemon.
 *
 * Accepts an optional `workspace` target (rc-workspace-scoping, #28):
 * `?workspace=<cwd>`; absent/empty -> the default/boot workspace.
 */
export function createWorkspaceSettingsRoute(
  daemon: WorkspaceSettingsReadDaemon,
  deps: WorkspaceSettingsRouteDeps = {},
): RequestHandler {
  return async (req, res) => {
    const target = parseWorkspaceTarget(req.query.workspace);
    if (!target.ok) {
      res.status(400).json({
        error: 'Invalid workspace target',
        code: 'invalid_workspace',
      });
      return;
    }
    try {
      const result = await daemon.workspaceSettings(undefined, target.cwd);
      res.status(200).json(result);
    } catch (err) {
      relaySettingsDaemonError(
        err,
        req,
        res,
        deps,
        'Daemon does not support workspace settings read',
      );
    }
  };
}

/**
 * GET, POST, and DELETE /rc/workspace/settings (#330).
 *
 * - GET is mounted at the WRITE floor in server.ts.
 * - POST and DELETE are mounted OWNER-only in server.ts and audited via
 *   `workspace_setting_updated` and `workspace_setting_unset` (recording scope,
 *   key, requiresRestart, and optional workspace, never raw secret values).
 * - Daemon 400/403/409 policy rejections (disallowed_key,
 *   workspace_restricted_setting, workspace_tighten_only_setting, unknown_key,
 *   invalid_value, untrusted_workspace) are preserved verbatim.
 */
export function createWorkspaceSettingsRoutes(
  daemon: WorkspaceSettingsDaemon,
  deps: WorkspaceSettingsRouteDeps = {},
): { get: RequestHandler; post: RequestHandler; del: RequestHandler } {
  const get = createWorkspaceSettingsRoute(daemon, deps);

  const post: RequestHandler = async (req, res) => {
    const body = (req.body ?? {}) as {
      scope?: unknown;
      key?: unknown;
      value?: unknown;
      workspace?: unknown;
    };
    const target = parseWorkspaceTarget(body.workspace);
    if (!target.ok) {
      res.status(400).json({
        error: 'Invalid workspace target',
        code: 'invalid_workspace',
      });
      return;
    }
    if (!isSettingScope(body.scope)) {
      res.status(400).json({
        error: 'Invalid setting scope',
        code: 'invalid_scope',
        allowed: ['user', 'workspace'],
      });
      return;
    }
    const key = parseSettingKey(body.key);
    if (!key) {
      res.status(400).json({
        error: 'Invalid setting key',
        code: 'invalid_key',
      });
      return;
    }
    if (body.value === undefined) {
      res.status(400).json({
        error: 'Setting value is required',
        code: 'invalid_value',
      });
      return;
    }

    try {
      const result = await daemon.setWorkspaceSetting(
        body.scope,
        key,
        body.value,
        undefined,
        target.cwd,
      );
      void deps.audit?.record({
        action: 'workspace_setting_updated',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        detail: {
          scope: body.scope,
          key,
          requiresRestart: result.requiresRestart === true,
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });
      res.status(200).json(result);
    } catch (err) {
      relaySettingsDaemonError(
        err,
        req,
        res,
        deps,
        'Daemon does not support workspace settings write',
      );
    }
  };

  const del: RequestHandler = async (req, res) => {
    const body =
      req.body && typeof req.body === 'object'
        ? (req.body as {
            scope?: unknown;
            key?: unknown;
            workspace?: unknown;
          })
        : {};
    const rawScope = body.scope !== undefined ? body.scope : req.query.scope;
    const rawKey = body.key !== undefined ? body.key : req.query.key;
    const rawWorkspace =
      body.workspace !== undefined ? body.workspace : req.query.workspace;

    const target = parseWorkspaceTarget(rawWorkspace);
    if (!target.ok) {
      res.status(400).json({
        error: 'Invalid workspace target',
        code: 'invalid_workspace',
      });
      return;
    }
    if (!isSettingScope(rawScope)) {
      res.status(400).json({
        error: 'Invalid setting scope',
        code: 'invalid_scope',
        allowed: ['user', 'workspace'],
      });
      return;
    }
    const key = parseSettingKey(rawKey);
    if (!key) {
      res.status(400).json({
        error: 'Invalid setting key',
        code: 'invalid_key',
      });
      return;
    }

    try {
      const result = await daemon.unsetWorkspaceSetting(
        rawScope,
        key,
        undefined,
        target.cwd,
      );
      void deps.audit?.record({
        action: 'workspace_setting_unset',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        detail: {
          scope: rawScope,
          key,
          requiresRestart: result.requiresRestart === true,
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });
      res.status(200).json(result);
    } catch (err) {
      relaySettingsDaemonError(
        err,
        req,
        res,
        deps,
        'Daemon does not support workspace settings unset',
      );
    }
  };

  return { get, post, del };
}
