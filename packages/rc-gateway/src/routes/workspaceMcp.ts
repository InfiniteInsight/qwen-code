/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type { RequestHandler } from 'express';
import {
  DaemonCapabilityMissingError,
  type DaemonMcpManageAction,
  type DaemonWorkspaceMcpReloadOptions,
  type DaemonWorkspaceMcpServerStatus,
  type DaemonWorkspaceMcpStatus,
} from '@qwen-code/sdk/daemon';
import {
  WorkspacePoolFullError,
  setWorkspaceMcpServerEnabledOnPrimary,
  type PrimaryWorkspaceDeleteClient,
  type SessionDaemon,
} from '../daemonPool.js';
import { workspacePoolFullBodyFromRes } from '../daemonHttpError.js';
import type { AuditRecorder } from '../auditLog.js';
import { relayDaemonAuthFailure } from './daemonAuth.js';

const MAX_SERVER_NAME_LEN = 256;
const MAX_FORCE_RECONNECT_ITEMS = 256;
const ALLOWED_MCP_ACTIONS: readonly DaemonMcpManageAction[] = [
  'enable',
  'disable',
  'approve',
  'authenticate',
  'clear-auth',
];
const ALLOWED_MCP_SCOPES = ['workspace', 'user'] as const;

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

function parseServerNameParam(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (raw.length === 0 || raw.length > MAX_SERVER_NAME_LEN) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  return trimmed;
}

function isBarePrimaryClient(
  daemon: WorkspaceMcpDaemon,
): daemon is WorkspaceMcpDaemon & PrimaryWorkspaceDeleteClient {
  return (
    typeof daemon.capabilities === 'function' &&
    typeof daemon.workspaceById === 'function' &&
    typeof daemon.workspaceByCwd === 'function'
  );
}

/**
 * True when an error indicates the daemon does not implement the durable
 * config-level enable/disable route, so we can safely fall back to
 * `manageMcpServer`. Never returns true for 400/403/409 (such as
 * `409 mcp_excluded_by_pattern`), auth failures, or pool exhaustion.
 */
function isConfigRouteUnsupportedError(err: unknown): boolean {
  if (err instanceof DaemonCapabilityMissingError) return true;
  const status = (err as { status?: unknown })?.status;
  if (status !== 404) return false;
  const eBody = (err as { body?: unknown })?.body as
    | { code?: unknown }
    | undefined;
  return typeof eBody?.code !== 'string' || eBody.code.length === 0;
}

/**
 * Stable ETag for an MCP GET: hashes ONLY the mutable, persisted server
 * state (`name`, `configOrigin`, `disabled`, `disabledReason`, `config`)
 * while EXCLUDING all transient connection/runtime state (`mcpStatus`,
 * `transport`, `hasOAuthTokens`, `requiresAuth`, `approvalState`,
 * `authenticationState`, `authenticationError`, `resourceCount`) so a
 * transport reconnect or client-count tick can't provoke a spurious 409.
 * A POST whose `baseVersion` no longer matches the current hash is
 * rejected with 409 `stale_base`.
 */
function mcpVersion(data: DaemonWorkspaceMcpStatus): string {
  const servers: DaemonWorkspaceMcpServerStatus[] = Array.isArray(data.servers)
    ? data.servers
    : [];
  const stable = servers.map((s) => ({
    name: s.name,
    configOrigin: s.configOrigin,
    disabled: s.disabled,
    disabledReason: s.disabledReason,
    config: s.config,
  }));
  return createHash('sha1')
    .update(JSON.stringify(stable), 'utf8')
    .digest('base64url');
}

/** The daemon surface this route file needs. */
export type WorkspaceMcpDaemon = Pick<
  SessionDaemon,
  | 'workspaceMcp'
  | 'reloadWorkspaceMcp'
  | 'setWorkspaceSetting'
  | 'workspaceMcpTools'
  | 'workspaceMcpResources'
  | 'initializeWorkspaceMcp'
  | 'restartMcpServer'
  | 'manageMcpServer'
  | 'setWorkspaceMcpServerEnabled'
  | 'setUserMcpServerEnabled'
> &
  Partial<PrimaryWorkspaceDeleteClient>;

export interface WorkspaceMcpRouteDeps {
  audit?: AuditRecorder;
}

interface DaemonErrorOptions {
  notFoundCode?: string;
  notFoundError?: string;
  passthroughServerNotFound?: boolean;
}

/**
 * Map a daemon rejection to a gateway response (mirrors
 * routes/approvalMode.ts's mapping, widened to every 4xx the daemon may
 * raise on this surface):
 * - 400/403/409: the daemon's own code + human message, unchanged (plus
 *   `patterns` when present on 409 `mcp_excluded_by_pattern`);
 * - 404: optionally passthrough structured `mcp_server_not_found`, otherwise
 *   502 with the route's `*_unsupported` code;
 * - 502 with structured `mcp_server_restart_failed`: relay structured 502;
 * - anything else (network, 5xx, timeout): 502 `daemon_unavailable`.
 * Always sends a response; the caller must return after it.
 */
function daemonError(
  err: unknown,
  res: Parameters<RequestHandler>[1],
  opts: DaemonErrorOptions = {},
): void {
  // rc-workspace-scoping (#28): targeting a non-default workspace spawns
  // on demand; at the pool cap with no idle victim this is a 503, not a
  // daemon failure.
  if (err instanceof WorkspacePoolFullError) {
    res.status(503).json(workspacePoolFullBodyFromRes(res, err));
    return;
  }
  if (relayDaemonAuthFailure(res, err, 'workspace_mcp')) return;
  if (err instanceof DaemonCapabilityMissingError) {
    res.status(502).json({
      error:
        opts.notFoundError ?? 'Daemon does not support workspace MCP control',
      code: opts.notFoundCode ?? 'mcp_unsupported',
    });
    return;
  }
  const status = (err as { status?: unknown }).status;
  const eBody = (err as { body?: unknown }).body as
    | { code?: unknown; error?: unknown; message?: unknown; patterns?: unknown }
    | undefined;
  const humanError =
    (typeof eBody?.error === 'string' && eBody.error.length > 0
      ? eBody.error
      : undefined) ??
    (typeof eBody?.message === 'string' && eBody.message.length > 0
      ? eBody.message
      : undefined);
  if (status === 400 || status === 403 || status === 409) {
    res.status(status as number).json({
      error: humanError ?? 'Daemon rejected the request',
      code: typeof eBody?.code === 'string' ? eBody.code : 'daemon_rejected',
      ...(Array.isArray(eBody?.patterns) ? { patterns: eBody.patterns } : {}),
    });
    return;
  }
  if (status === 404) {
    if (
      opts.passthroughServerNotFound &&
      typeof eBody?.code === 'string' &&
      eBody.code === 'mcp_server_not_found'
    ) {
      res.status(404).json({
        error: humanError ?? 'MCP server not found',
        code: eBody.code,
      });
      return;
    }
    res.status(502).json({
      error:
        opts.notFoundError ?? 'Daemon does not support workspace MCP control',
      code: opts.notFoundCode ?? 'mcp_unsupported',
    });
    return;
  }
  if (status === 502 && eBody?.code === 'mcp_server_restart_failed') {
    res.status(502).json({
      error: humanError ?? 'MCP server restart failed',
      code: 'mcp_server_restart_failed',
    });
    return;
  }
  res
    .status(502)
    .json({ error: 'Daemon unavailable', code: 'daemon_unavailable' });
}

/**
 * GET /rc/workspace/mcp - read the workspace MCP status (server list with
 * connection state). Mounted at the WRITE floor (server.ts). The daemon
 * redacts credential-bearing config values before this response is built.
 *
 * GET /rc/workspace/mcp/:server/tools - inspect discovered tools for one MCP
 * server. Mounted at the WRITE floor.
 *
 * GET /rc/workspace/mcp/:server/resources - inspect advertised resources for
 * one MCP server. Mounted at the WRITE floor.
 *
 * POST /rc/workspace/mcp/initialize - trigger workspace MCP initialization.
 * Mounted OWNER-only. Audits `workspace_mcp_initialized` on success.
 *
 * POST /rc/workspace/mcp/reload - (re)run workspace MCP discovery, with
 * optional `forceReconnectAll` or `forceReconnectWhich` (mutually exclusive).
 * Mounted OWNER-only. Audits `workspace_mcp_reloaded` on success.
 *
 * POST /rc/workspace/mcp/:server/restart - restart one MCP server (or pooled
 * entry). Mounted OWNER-only. Audits `workspace_mcp_server_restarted`.
 *
 * POST /rc/workspace/mcp/:server/action - perform a lifecycle action
 * (`enable`, `disable`, `approve`, `authenticate`, `clear-auth`) on one MCP
 * server. Mounted OWNER-only. Audits `workspace_mcp_server_action`.
 *
 * POST /rc/workspace/mcp/servers - persist one MCP server into the
 * workspace's `mcpServers` setting: `{operation: 'set' | 'remove', name,
 * config?}`. Mounted OWNER-only.
 *
 * SECURITY: MCP config values and OAuth URLs/tokens are credential material.
 * They are NEVER logged or audited: audit rows carry server NAME, action,
 * scope, and non-default `workspace` cwd only.
 */
export function createWorkspaceMcpRoutes(
  daemon: WorkspaceMcpDaemon,
  deps: WorkspaceMcpRouteDeps = {},
): {
  get: RequestHandler;
  tools: RequestHandler;
  resources: RequestHandler;
  initialize: RequestHandler;
  reload: RequestHandler;
  restart: RequestHandler;
  action: RequestHandler;
  servers: RequestHandler;
} {
  const onDaemonError = (
    err: unknown,
    res: Parameters<RequestHandler>[1],
    opts?: DaemonErrorOptions,
  ) => {
    if (deps.audit && res.app?.locals && !res.app.locals.audit) {
      res.app.locals.audit = deps.audit;
    }
    daemonError(err, res, opts);
  };

  const get: RequestHandler = async (req, res) => {
    try {
      const target = parseWorkspaceTarget(req.query.workspace);
      if (!target.ok) {
        res.status(400).json({
          error: 'Invalid workspace target',
          code: 'invalid_workspace',
        });
        return;
      }
      try {
        const result = await daemon.workspaceMcp(target.cwd);
        res.status(200).json({ ...result, version: mcpVersion(result) });
      } catch (err) {
        onDaemonError(err, res);
      }
    } catch {
      if (!res.headersSent) {
        res.status(500).json({
          error: 'Workspace MCP read failed',
          code: 'workspace_mcp_failed',
        });
      }
    }
  };

  const tools: RequestHandler = async (req, res) => {
    try {
      const serverName = parseServerNameParam(req.params.server);
      if (!serverName) {
        res.status(400).json({
          error: 'Invalid server name',
          code: 'invalid_server_name',
        });
        return;
      }
      const target = parseWorkspaceTarget(req.query.workspace);
      if (!target.ok) {
        res.status(400).json({
          error: 'Invalid workspace target',
          code: 'invalid_workspace',
        });
        return;
      }
      if (typeof daemon.workspaceMcpTools !== 'function') {
        res.status(502).json({
          error: 'Daemon does not support MCP tool inspection',
          code: 'mcp_tools_unsupported',
        });
        return;
      }
      try {
        const result = await daemon.workspaceMcpTools(serverName, target.cwd);
        res.status(200).json(result);
      } catch (err) {
        onDaemonError(err, res, {
          notFoundCode: 'mcp_tools_unsupported',
          notFoundError: 'Daemon does not support MCP tool inspection',
        });
      }
    } catch {
      if (!res.headersSent) {
        res.status(500).json({
          error: 'Workspace MCP tools read failed',
          code: 'workspace_mcp_failed',
        });
      }
    }
  };

  const resources: RequestHandler = async (req, res) => {
    try {
      const serverName = parseServerNameParam(req.params.server);
      if (!serverName) {
        res.status(400).json({
          error: 'Invalid server name',
          code: 'invalid_server_name',
        });
        return;
      }
      const target = parseWorkspaceTarget(req.query.workspace);
      if (!target.ok) {
        res.status(400).json({
          error: 'Invalid workspace target',
          code: 'invalid_workspace',
        });
        return;
      }
      if (typeof daemon.workspaceMcpResources !== 'function') {
        res.status(502).json({
          error: 'Daemon does not support MCP resource inspection',
          code: 'mcp_resources_unsupported',
        });
        return;
      }
      try {
        const result = await daemon.workspaceMcpResources(
          serverName,
          target.cwd,
        );
        res.status(200).json(result);
      } catch (err) {
        onDaemonError(err, res, {
          notFoundCode: 'mcp_resources_unsupported',
          notFoundError: 'Daemon does not support MCP resource inspection',
        });
      }
    } catch {
      if (!res.headersSent) {
        res.status(500).json({
          error: 'Workspace MCP resources read failed',
          code: 'workspace_mcp_failed',
        });
      }
    }
  };

  const initialize: RequestHandler = async (req, res) => {
    try {
      const target = parseWorkspaceTarget(
        ((req.body ?? {}) as { workspace?: unknown }).workspace,
      );
      if (!target.ok) {
        res.status(400).json({
          error: 'Invalid workspace target',
          code: 'invalid_workspace',
        });
        return;
      }
      if (typeof daemon.initializeWorkspaceMcp !== 'function') {
        res.status(502).json({
          error: 'Daemon does not support workspace MCP initialization',
          code: 'mcp_initialize_unsupported',
        });
        return;
      }
      let result;
      try {
        result = await daemon.initializeWorkspaceMcp(target.cwd);
      } catch (err) {
        onDaemonError(err, res, {
          notFoundCode: 'mcp_initialize_unsupported',
          notFoundError: 'Daemon does not support workspace MCP initialization',
        });
        return;
      }

      void deps.audit?.record({
        action: 'workspace_mcp_initialized',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        ...(target.cwd !== undefined
          ? { detail: { workspace: target.cwd } }
          : {}),
      });

      res.status(200).json(result);
    } catch {
      if (!res.headersSent) {
        res.status(500).json({
          error: 'Workspace MCP initialize failed',
          code: 'workspace_mcp_failed',
        });
      }
    }
  };

  const reload: RequestHandler = async (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        workspace?: unknown;
        forceReconnectAll?: unknown;
        forceReconnectWhich?: unknown;
      };
      const target = parseWorkspaceTarget(body.workspace);
      if (!target.ok) {
        res.status(400).json({
          error: 'Invalid workspace target',
          code: 'invalid_workspace',
        });
        return;
      }
      if (
        body.forceReconnectAll !== undefined &&
        typeof body.forceReconnectAll !== 'boolean'
      ) {
        res.status(400).json({
          error: 'forceReconnectAll must be a boolean',
          code: 'invalid_force_reconnect_all',
        });
        return;
      }
      let forceReconnectWhich: string[] | undefined;
      if (body.forceReconnectWhich !== undefined) {
        if (
          !Array.isArray(body.forceReconnectWhich) ||
          body.forceReconnectWhich.length > MAX_FORCE_RECONNECT_ITEMS ||
          body.forceReconnectWhich.some(
            (item) =>
              typeof item !== 'string' ||
              item.trim().length === 0 ||
              item.length > MAX_SERVER_NAME_LEN,
          )
        ) {
          res.status(400).json({
            error:
              'forceReconnectWhich must be an array of non-empty server names',
            code: 'invalid_force_reconnect_which',
          });
          return;
        }
        forceReconnectWhich = body.forceReconnectWhich.map((s: string) =>
          s.trim(),
        );
      }
      if (
        body.forceReconnectAll !== undefined &&
        forceReconnectWhich !== undefined
      ) {
        res.status(400).json({
          error:
            'Cannot specify both forceReconnectAll and forceReconnectWhich',
          code: 'conflicting_force_reconnect_options',
        });
        return;
      }

      const reloadOptions: DaemonWorkspaceMcpReloadOptions | undefined =
        body.forceReconnectAll !== undefined ||
        forceReconnectWhich !== undefined
          ? {
              ...(body.forceReconnectAll !== undefined
                ? { forceReconnectAll: body.forceReconnectAll }
                : {}),
              ...(forceReconnectWhich !== undefined
                ? { forceReconnectWhich }
                : {}),
            }
          : undefined;

      let result;
      try {
        result = await daemon.reloadWorkspaceMcp(reloadOptions, target.cwd);
      } catch (err) {
        onDaemonError(err, res);
        return;
      }

      const detail: Record<string, unknown> = {};
      if (target.cwd !== undefined) detail.workspace = target.cwd;
      if (body.forceReconnectAll !== undefined) {
        detail.forceReconnectAll = body.forceReconnectAll;
      }
      if (forceReconnectWhich !== undefined) {
        detail.forceReconnectWhich = forceReconnectWhich;
      }

      void deps.audit?.record({
        action: 'workspace_mcp_reloaded',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        // Keep the row shape unchanged when no extra options or non-default
        // workspace target are supplied.
        ...(Object.keys(detail).length > 0 ? { detail } : {}),
      });

      res.status(200).json(result);
    } catch {
      if (!res.headersSent) {
        res.status(500).json({
          error: 'Workspace MCP reload failed',
          code: 'workspace_mcp_failed',
        });
      }
    }
  };

  const restart: RequestHandler = async (req, res) => {
    try {
      const serverName = parseServerNameParam(req.params.server);
      if (!serverName) {
        res.status(400).json({
          error: 'Invalid server name',
          code: 'invalid_server_name',
        });
        return;
      }
      const body = (req.body ?? {}) as {
        entryIndex?: unknown;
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
      let entryIndex: number | '*' | undefined;
      if (body.entryIndex !== undefined) {
        if (body.entryIndex === '*') {
          entryIndex = '*';
        } else if (
          typeof body.entryIndex === 'number' &&
          Number.isInteger(body.entryIndex) &&
          body.entryIndex >= 0
        ) {
          entryIndex = body.entryIndex;
        } else {
          res.status(400).json({
            error: 'entryIndex must be a non-negative integer or "*"',
            code: 'invalid_entry_index',
          });
          return;
        }
      }
      if (typeof daemon.restartMcpServer !== 'function') {
        res.status(502).json({
          error: 'Daemon does not support MCP server restart',
          code: 'mcp_restart_unsupported',
        });
        return;
      }
      let result;
      try {
        result = await daemon.restartMcpServer(
          serverName,
          entryIndex !== undefined ? { entryIndex } : undefined,
          target.cwd,
        );
      } catch (err) {
        onDaemonError(err, res, {
          notFoundCode: 'mcp_restart_unsupported',
          notFoundError: 'Daemon does not support MCP server restart',
          passthroughServerNotFound: true,
        });
        return;
      }

      void deps.audit?.record({
        action: 'workspace_mcp_server_restarted',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        detail: {
          name: serverName,
          ...(entryIndex !== undefined ? { entryIndex } : {}),
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });

      res.status(200).json(result);
    } catch {
      if (!res.headersSent) {
        res.status(500).json({
          error: 'Workspace MCP server restart failed',
          code: 'workspace_mcp_failed',
        });
      }
    }
  };

  const action: RequestHandler = async (req, res) => {
    try {
      const serverName = parseServerNameParam(req.params.server);
      if (!serverName) {
        res.status(400).json({
          error: 'Invalid server name',
          code: 'invalid_server_name',
        });
        return;
      }
      const body = (req.body ?? {}) as {
        action?: unknown;
        scope?: unknown;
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
      if (
        typeof body.action !== 'string' ||
        !ALLOWED_MCP_ACTIONS.includes(body.action as DaemonMcpManageAction)
      ) {
        res.status(400).json({
          error: 'Invalid MCP server action',
          code: 'invalid_mcp_action',
          allowed: [...ALLOWED_MCP_ACTIONS],
        });
        return;
      }
      const mcpAction = body.action as DaemonMcpManageAction;
      let scope: 'workspace' | 'user' | undefined;
      if (body.scope !== undefined) {
        if (
          typeof body.scope !== 'string' ||
          !(ALLOWED_MCP_SCOPES as readonly string[]).includes(body.scope)
        ) {
          res.status(400).json({
            error: 'Invalid MCP scope',
            code: 'invalid_mcp_scope',
            allowed: [...ALLOWED_MCP_SCOPES],
          });
          return;
        }
        scope = body.scope as 'workspace' | 'user';
      }

      let result: unknown;
      try {
        if (mcpAction === 'enable' || mcpAction === 'disable') {
          const enabled = mcpAction === 'enable';
          const effectiveScope = scope ?? 'workspace';
          let handled = false;
          try {
            if (effectiveScope === 'user') {
              if (typeof daemon.setUserMcpServerEnabled === 'function') {
                result = await daemon.setUserMcpServerEnabled(
                  serverName,
                  enabled,
                  target.cwd,
                );
                handled = true;
              }
            } else if (
              typeof daemon.setWorkspaceMcpServerEnabled === 'function'
            ) {
              result = await daemon.setWorkspaceMcpServerEnabled(
                serverName,
                enabled,
                target.cwd,
              );
              handled = true;
            } else if (isBarePrimaryClient(daemon)) {
              result = await setWorkspaceMcpServerEnabledOnPrimary(
                daemon,
                serverName,
                enabled,
              );
              handled = true;
            }
          } catch (cfgErr) {
            if (!isConfigRouteUnsupportedError(cfgErr)) {
              throw cfgErr;
            }
          }

          if (!handled) {
            if (typeof daemon.manageMcpServer !== 'function') {
              res.status(502).json({
                error: 'Daemon does not support MCP server control actions',
                code: 'mcp_action_unsupported',
              });
              return;
            }
            result = await daemon.manageMcpServer(
              serverName,
              mcpAction,
              undefined,
              target.cwd,
            );
          }
        } else {
          if (typeof daemon.manageMcpServer !== 'function') {
            res.status(502).json({
              error: 'Daemon does not support MCP server control actions',
              code: 'mcp_action_unsupported',
            });
            return;
          }
          result = await daemon.manageMcpServer(
            serverName,
            mcpAction,
            undefined,
            target.cwd,
          );
        }
      } catch (err) {
        onDaemonError(err, res, {
          notFoundCode: 'mcp_action_unsupported',
          notFoundError: 'Daemon does not support MCP server control actions',
          passthroughServerNotFound: true,
        });
        return;
      }

      void deps.audit?.record({
        action: 'workspace_mcp_server_action',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        detail: {
          name: serverName,
          action: mcpAction,
          ...(scope !== undefined ? { scope } : {}),
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });

      res.status(200).json(result);
    } catch {
      if (!res.headersSent) {
        res.status(500).json({
          error: 'Workspace MCP server action failed',
          code: 'workspace_mcp_failed',
        });
      }
    }
  };

  const servers: RequestHandler = async (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        operation?: unknown;
        name?: unknown;
        config?: unknown;
        baseVersion?: unknown;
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
      const operation = body.operation;
      if (operation !== 'set' && operation !== 'remove') {
        res.status(400).json({
          error: 'Invalid operation',
          code: 'invalid_operation',
          allowed: ['set', 'remove'],
        });
        return;
      }
      if (typeof body.name !== 'string' || body.name.trim().length === 0) {
        res.status(400).json({
          error: 'Invalid server name',
          code: 'invalid_server_name',
        });
        return;
      }
      if (
        body.baseVersion !== undefined &&
        typeof body.baseVersion !== 'string'
      ) {
        res.status(400).json({
          error: 'Invalid base version',
          code: 'invalid_base_version',
        });
        return;
      }
      const name = body.name;
      const baseVersion = body.baseVersion as string | undefined;
      if (
        operation === 'set' &&
        (typeof body.config !== 'object' ||
          body.config === null ||
          Array.isArray(body.config))
      ) {
        res.status(400).json({
          error: 'Invalid server config',
          code: 'invalid_config',
        });
        return;
      }

      // Optimistic concurrency: when a `baseVersion` is supplied (from the
      // prior GET's `version`), re-fetch the current MCP status and confirm
      // the server list the caller saw is still current. A mismatch means
      // another writer added/removed/renamed a server in the window -
      // reject with the current version so the caller can reload and retry
      // instead of silently clobbering.
      if (baseVersion !== undefined) {
        let current: DaemonWorkspaceMcpStatus;
        try {
          // Same target as the mutation below - a baseVersion from one
          // workspace must not be checked against another's servers.
          current = await daemon.workspaceMcp(target.cwd);
        } catch (err) {
          onDaemonError(err, res);
          return;
        }
        const currentVersion = mcpVersion(current);
        if (currentVersion !== baseVersion) {
          res.status(409).json({
            error: 'Stale MCP server list - reload and try again',
            code: 'stale_base',
            currentVersion,
          });
          return;
        }
      }

      let result;
      try {
        result = await daemon.setWorkspaceSetting(
          'workspace',
          'mcpServers',
          operation === 'set' ? body.config : {},
          { mcpServerMutation: { operation, name } },
          target.cwd,
        );
      } catch (err) {
        onDaemonError(err, res);
        return;
      }

      // Name only - NEVER the config (credential material). The
      // non-default `workspace` cwd is metadata, not config.
      void deps.audit?.record({
        action:
          operation === 'set'
            ? 'workspace_mcp_server_set'
            : 'workspace_mcp_server_removed',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        detail: {
          name,
          // Only recorded for a non-default target (undefined for the
          // default workspace keeps the row shape unchanged for existing
          // readers).
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });

      res.status(200).json(result);
    } catch {
      if (!res.headersSent) {
        res.status(500).json({
          error: 'Workspace MCP server update failed',
          code: 'workspace_mcp_failed',
        });
      }
    }
  };

  return {
    get,
    tools,
    resources,
    initialize,
    reload,
    restart,
    action,
    servers,
  };
}
