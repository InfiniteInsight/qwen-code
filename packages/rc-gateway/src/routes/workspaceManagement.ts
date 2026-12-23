/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Workspace registration & lifecycle management routes (#333):
 *
 *   GET    /rc/workspaces/suggestions?prefix=<absPath>  -> host path suggestions (OWNER)
 *   POST   /rc/workspaces                               -> add local or scratch workspace (OWNER, audited)
 *   PATCH  /rc/workspaces/meta                          -> update workspace displayName (OWNER, audited)
 *   DELETE /rc/workspaces                               -> remove registered workspace (OWNER, audited)
 *   GET    /rc/workspaces/order                         -> workspace display order (WRITE)
 *   POST   /rc/workspaces/order                         -> update workspace display order (OWNER, audited)
 *
 * Note: remote-daemon SSRF proxy routes (/remote-workspaces,
 * /remote-workspace-path-suggestions) are deliberately NOT exposed.
 */

import type { RequestHandler, Response } from 'express';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import type { AuditRecorder } from '../auditLog.js';
import type { SessionDaemon } from '../daemonPool.js';
import { WorkspacePoolFullError } from '../daemonPool.js';
import { workspacePoolFullBodyFromRes } from '../daemonHttpError.js';
import { relayDaemonAuthFailure } from './daemonAuth.js';
import { badRequest, jsonBody } from './workspaceFileWrites.js';

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const PATH_FORBIDDEN_RE = /[\x00\r\n]/;
const MAX_PATH_LENGTH = 4096;
const MAX_DISPLAY_NAME_LENGTH = 200;
const MAX_WORKSPACE_ORDER_ITEMS = 500;

export type WorkspaceManagementDaemon = Pick<
  SessionDaemon,
  | 'workspacePathSuggestions'
  | 'addWorkspace'
  | 'addScratchWorkspace'
  | 'updateWorkspace'
  | 'removeWorkspace'
  | 'getWorkspaceOrder'
  | 'setWorkspaceOrder'
>;

export interface WorkspaceManagementRoutes {
  suggestions: RequestHandler;
  add: RequestHandler;
  updateMeta: RequestHandler;
  remove: RequestHandler;
  getOrder: RequestHandler;
  setOrder: RequestHandler;
}

type BareWorkspaceRemovalClient = Pick<DaemonClient, 'workspaceByCwd'>;

function asBareWorkspaceRemovalClient(
  daemon: WorkspaceManagementDaemon,
): BareWorkspaceRemovalClient | null {
  const candidate = daemon as unknown as Partial<BareWorkspaceRemovalClient>;
  if (typeof candidate.workspaceByCwd === 'function') {
    return candidate as BareWorkspaceRemovalClient;
  }
  return null;
}

function parseNonEmptyPath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_PATH_LENGTH ||
    PATH_FORBIDDEN_RE.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

function parseOptionalDisplayName(
  raw: unknown,
): { ok: true; value: string | undefined } | { ok: false } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== 'string') return { ok: false };
  const trimmed = raw.trim();
  if (
    trimmed.length > MAX_DISPLAY_NAME_LENGTH ||
    CONTROL_CHAR_RE.test(trimmed)
  ) {
    return { ok: false };
  }
  return { ok: true, value: trimmed.length > 0 ? trimmed : undefined };
}

function parseNullableDisplayName(
  raw: unknown,
): { ok: true; value: string | null } | { ok: false } {
  if (raw === null) return { ok: true, value: null };
  if (typeof raw !== 'string') return { ok: false };
  const trimmed = raw.trim();
  if (
    trimmed.length > MAX_DISPLAY_NAME_LENGTH ||
    CONTROL_CHAR_RE.test(trimmed)
  ) {
    return { ok: false };
  }
  return { ok: true, value: trimmed.length > 0 ? trimmed : null };
}

function sendWorkspaceManagementError(
  res: Response,
  err: unknown,
  unsupportedCode = 'workspace_management_unsupported',
): void {
  if (res.headersSent) return;
  if (err instanceof WorkspacePoolFullError) {
    res.status(503).json(workspacePoolFullBodyFromRes(res, err));
    return;
  }
  if (relayDaemonAuthFailure(res, err, 'workspace_management')) return;
  const status = (err as { status?: unknown } | null)?.status;
  const body = (err as { body?: unknown } | null)?.body as
    | {
        error?: unknown;
        message?: unknown;
        code?: unknown;
        activity?: unknown;
      }
    | undefined;
  const code = typeof body?.code === 'string' ? body.code : undefined;
  const message =
    (typeof body?.error === 'string' && body.error.length > 0
      ? body.error
      : undefined) ??
    (typeof body?.message === 'string' && body.message.length > 0
      ? body.message
      : undefined);

  if (typeof status === 'number' && status >= 400 && status < 500) {
    if (status === 404 && code === undefined) {
      res.status(502).json({
        error: 'Daemon does not support this workspace management route',
        code: unsupportedCode,
      });
      return;
    }
    res.status(status).json({
      error: message ?? 'Daemon rejected the workspace management request',
      code: code ?? 'daemon_rejected',
      ...(body?.activity !== undefined ? { activity: body.activity } : {}),
    });
    return;
  }
  if (status === 503 && code !== undefined) {
    res.status(503).json({
      error: message ?? 'Workspace service temporarily unavailable',
      code,
    });
    return;
  }
  res.status(502).json({
    error: 'Daemon unavailable',
    code: 'daemon_unavailable',
  });
}

function unsupported(
  res: Response,
  message = 'Daemon does not support workspace management',
): void {
  res.status(502).json({
    error: message,
    code: 'workspace_management_unsupported',
  });
}

export function createWorkspaceManagementRoutes(
  daemon: WorkspaceManagementDaemon,
  audit?: AuditRecorder,
): WorkspaceManagementRoutes {
  const suggestions: RequestHandler = async (req, res) => {
    const rawPrefix = req.query['prefix'];
    if (typeof rawPrefix !== 'string') {
      badRequest(
        res,
        '`prefix` query parameter must be a non-empty path string',
        'invalid_prefix',
      );
      return;
    }
    if (
      rawPrefix.length === 0 ||
      rawPrefix.length > MAX_PATH_LENGTH ||
      PATH_FORBIDDEN_RE.test(rawPrefix)
    ) {
      badRequest(
        res,
        '`prefix` query parameter must be a non-empty path string',
        'invalid_prefix',
      );
      return;
    }
    if (typeof daemon.workspacePathSuggestions !== 'function') {
      unsupported(res);
      return;
    }
    try {
      const result = await daemon.workspacePathSuggestions(rawPrefix);
      res.status(200).json(result);
    } catch (err) {
      sendWorkspaceManagementError(res, err);
    }
  };

  const add: RequestHandler = async (req, res) => {
    const body = jsonBody(req);
    const kind = body['kind'];

    if (kind === 'scratch') {
      if (typeof daemon.addScratchWorkspace !== 'function') {
        unsupported(res);
        return;
      }
      try {
        const result = await daemon.addScratchWorkspace();
        void audit?.record({
          action: 'workspace_added',
          actorTokenId: req.rcClient?.id,
          subActor: req.rcClient?.subActor,
          target: result.cwd,
          detail: {
            kind: 'scratch',
            id: result.id,
          },
        });
        res.status(201).json(result);
      } catch (err) {
        sendWorkspaceManagementError(res, err);
      }
      return;
    }

    if (kind !== undefined && kind !== 'local') {
      badRequest(
        res,
        '`kind` must be "scratch" or omitted for a local path',
        'invalid_workspace_kind',
      );
      return;
    }

    const cwd = parseNonEmptyPath(body['cwd']);
    if (!cwd) {
      badRequest(
        res,
        '`cwd` must be a non-empty workspace directory path',
        'invalid_cwd',
      );
      return;
    }
    if (body['persist'] !== undefined && typeof body['persist'] !== 'boolean') {
      badRequest(res, '`persist` must be a boolean', 'invalid_persist');
      return;
    }
    const persist = body['persist'] as boolean | undefined;
    const displayName = parseOptionalDisplayName(body['displayName']);
    if (!displayName.ok) {
      badRequest(
        res,
        '`displayName` must be a valid string within length limit',
        'invalid_display_name',
      );
      return;
    }

    if (typeof daemon.addWorkspace !== 'function') {
      unsupported(res);
      return;
    }
    try {
      const result = await daemon.addWorkspace(cwd, {
        ...(persist !== undefined ? { persist } : {}),
        ...(displayName.value !== undefined
          ? { displayName: displayName.value }
          : {}),
      });
      void audit?.record({
        action: 'workspace_added',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        target: result.cwd,
        detail: {
          kind: 'local',
          id: result.id,
          ...(persist ? { persist: true } : {}),
          ...(displayName.value !== undefined
            ? { displayName: displayName.value }
            : {}),
        },
      });
      res.status(201).json(result);
    } catch (err) {
      sendWorkspaceManagementError(res, err);
    }
  };

  const updateMeta: RequestHandler = async (req, res) => {
    const body = jsonBody(req);
    const workspace = parseNonEmptyPath(body['workspace']);
    if (!workspace) {
      badRequest(
        res,
        '`workspace` must be a non-empty workspace path or id',
        'invalid_workspace',
      );
      return;
    }
    if (!Object.prototype.hasOwnProperty.call(body, 'displayName')) {
      badRequest(
        res,
        '`displayName` is required (string or null)',
        'invalid_display_name',
      );
      return;
    }
    const displayName = parseNullableDisplayName(body['displayName']);
    if (!displayName.ok) {
      badRequest(
        res,
        '`displayName` must be a string within length limit or null',
        'invalid_display_name',
      );
      return;
    }
    if (typeof daemon.updateWorkspace !== 'function') {
      unsupported(res);
      return;
    }
    try {
      const result = await daemon.updateWorkspace(workspace, {
        displayName: displayName.value,
      });
      void audit?.record({
        action: 'workspace_updated',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        target: result.cwd ?? workspace,
        detail: {
          displayName: displayName.value,
        },
      });
      res.status(200).json(result);
    } catch (err) {
      sendWorkspaceManagementError(res, err);
    }
  };

  const remove: RequestHandler = async (req, res) => {
    const body = jsonBody(req);
    const rawWorkspace =
      body['workspace'] !== undefined
        ? body['workspace']
        : req.query['workspace'];
    const workspace = parseNonEmptyPath(rawWorkspace);
    if (!workspace) {
      badRequest(
        res,
        '`workspace` must be a non-empty workspace path or id',
        'invalid_workspace',
      );
      return;
    }
    if (body['force'] !== undefined && typeof body['force'] !== 'boolean') {
      badRequest(res, '`force` must be a boolean', 'invalid_force');
      return;
    }
    const force = body['force'] as boolean | undefined;

    try {
      let result;
      if (typeof daemon.removeWorkspace === 'function') {
        result = await daemon.removeWorkspace(
          workspace,
          force !== undefined ? { force } : undefined,
        );
      } else {
        const bare = asBareWorkspaceRemovalClient(daemon);
        if (!bare) {
          unsupported(res);
          return;
        }
        result = await bare
          .workspaceByCwd(workspace)
          .remove(force !== undefined ? { force } : undefined);
      }
      void audit?.record({
        action: 'workspace_removed',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        target: result.workspaceCwd,
        detail: {
          workspaceId: result.workspaceId,
          forced: result.forced,
        },
      });
      res.status(200).json(result);
    } catch (err) {
      sendWorkspaceManagementError(res, err);
    }
  };

  const getOrder: RequestHandler = async (_req, res) => {
    if (typeof daemon.getWorkspaceOrder !== 'function') {
      unsupported(res);
      return;
    }
    try {
      const result = await daemon.getWorkspaceOrder();
      res.status(200).json(result);
    } catch (err) {
      sendWorkspaceManagementError(res, err);
    }
  };

  const setOrder: RequestHandler = async (req, res) => {
    const body = jsonBody(req);
    const rawCwds = body['cwds'];
    if (
      !Array.isArray(rawCwds) ||
      rawCwds.length > MAX_WORKSPACE_ORDER_ITEMS
    ) {
      badRequest(
        res,
        '`cwds` must be an array of workspace paths',
        'invalid_cwds',
      );
      return;
    }
    const cwds: string[] = [];
    for (const item of rawCwds) {
      const parsed = parseNonEmptyPath(item);
      if (!parsed) {
        badRequest(
          res,
          '`cwds` must contain non-empty workspace path strings',
          'invalid_cwds',
        );
        return;
      }
      cwds.push(parsed);
    }
    if (typeof daemon.setWorkspaceOrder !== 'function') {
      unsupported(res);
      return;
    }
    try {
      const result = await daemon.setWorkspaceOrder(cwds);
      void audit?.record({
        action: 'workspace_order_updated',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        detail: {
          count: result.cwds.length,
        },
      });
      res.status(200).json(result);
    } catch (err) {
      sendWorkspaceManagementError(res, err);
    }
  };

  return {
    suggestions,
    add,
    updateMeta,
    remove,
    getOrder,
    setOrder,
  };
}
