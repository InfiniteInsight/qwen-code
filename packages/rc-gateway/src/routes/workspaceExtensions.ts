/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { RequestHandler, Response } from 'express';
import type {
  ExtensionActivationState,
  ExtensionCatalog,
  ExtensionInitialActivation,
  ExtensionInstallResponse,
  WorkspaceExtensionProjection,
} from '@qwen-code/sdk/daemon';
import type { SessionDaemon } from '../daemonPool.js';
import { WorkspacePoolFullError } from '../daemonPool.js';
import {
  asDaemonHttpError,
  daemonErrorBody,
  workspacePoolFullBodyFromRes,
} from '../daemonHttpError.js';
import type { AuditRecorder } from '../auditLog.js';
import { relayDaemonAuthFailure } from './daemonAuth.js';

const SAFE_ID_RE = /^[A-Za-z0-9._:@/-]{1,256}$/;
const OPERATION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export type WorkspaceExtensionsDaemon = Pick<
  SessionDaemon,
  | 'extensionCatalog'
  | 'workspaceExtensionsProjection'
  | 'extensionOperation'
  | 'installUserExtension'
  | 'installExtensionForWorkspace'
  | 'checkUserExtensionUpdates'
  | 'updateUserExtension'
  | 'uninstallUserExtension'
  | 'setExtensionDefaultActivation'
  | 'setWorkspaceExtensionActivation'
  | 'clearWorkspaceExtensionActivation'
  | 'refreshExtensionRuntime'
>;

export interface WorkspaceExtensionsRouteDeps {
  audit?: AuditRecorder;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseWorkspaceTarget(
  raw: unknown,
): { ok: true; cwd: string | undefined } | { ok: false } {
  if (raw === undefined || (typeof raw === 'string' && raw.trim() === '')) {
    return { ok: true, cwd: undefined };
  }
  if (typeof raw === 'string') return { ok: true, cwd: raw.trim() };
  return { ok: false };
}

function parseExtensionId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.includes('..') ||
    trimmed.includes('\0') ||
    trimmed.includes('\\') ||
    !SAFE_ID_RE.test(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

function readHttpStatus(err: unknown): number | undefined {
  const http = asDaemonHttpError(err);
  if (http !== undefined) return http.status;
  const raw = (err as { status?: unknown } | null)?.status;
  return typeof raw === 'number' ? raw : undefined;
}

function readErrorBody(err: unknown): Record<string, unknown> | undefined {
  const body = daemonErrorBody(err);
  if (body !== undefined) return body;
  const raw = (err as { body?: unknown } | null)?.body;
  return isPlainObject(raw) ? raw : undefined;
}

function handleDaemonError(
  err: unknown,
  res: Response,
  opts: {
    routeTag: string;
    unsupportedCode?: string;
    unsupportedError?: string;
    passthroughStructured404?: boolean;
  },
): void {
  if (err instanceof WorkspacePoolFullError) {
    res.status(503).json(workspacePoolFullBodyFromRes(res, err));
    return;
  }
  if (relayDaemonAuthFailure(res, err, opts.routeTag)) return;
  const status = readHttpStatus(err);
  const body = readErrorBody(err);
  const humanError =
    (typeof body?.['error'] === 'string' && body['error'].length > 0
      ? body['error']
      : undefined) ??
    (typeof body?.['message'] === 'string' && body['message'].length > 0
      ? body['message']
      : undefined);
  const errCode =
    typeof body?.['code'] === 'string' && body['code'].length > 0
      ? body['code']
      : undefined;

  if (status === 400 || status === 403 || status === 409) {
    res.status(status).json({
      error: humanError ?? 'Daemon rejected the request',
      code: errCode ?? 'daemon_rejected',
    });
    return;
  }
  if (status === 404) {
    if (opts.passthroughStructured404 && body !== undefined) {
      res.status(404).json({
        error: humanError ?? 'Not found',
        code: errCode ?? 'not_found',
      });
      return;
    }
    res.status(502).json({
      error:
        opts.unsupportedError ??
        'Daemon does not support workspace extensions management',
      code: opts.unsupportedCode ?? 'extensions_unsupported',
    });
    return;
  }
  if (!res.headersSent) {
    res
      .status(502)
      .json({ error: 'Daemon unavailable', code: 'daemon_unavailable' });
  }
}

function mergeProjectionAndCatalog(
  projection: WorkspaceExtensionProjection | undefined,
  catalog: ExtensionCatalog | undefined,
): Record<string, unknown> {
  if (projection) {
    const byId = new Map(
      (catalog?.extensions ?? []).map((entry) => [entry.id, entry]),
    );
    const extensions = projection.extensions.map((entry) => {
      const cat = byId.get(entry.extensionId);
      return {
        ...entry,
        ...(cat?.installType !== undefined
          ? { installType: cat.installType }
          : {}),
        ...(cat?.workspaceOverrideCount !== undefined
          ? { workspaceOverrideCount: cat.workspaceOverrideCount }
          : {}),
      };
    });
    return {
      ...projection,
      extensions,
      ...(catalog ? { catalog } : {}),
    };
  }
  const cat = catalog!;
  return {
    v: cat.v,
    generation: cat.generation,
    extensions: cat.extensions.map((entry) => ({
      extensionId: entry.id,
      name: entry.name,
      version: entry.version,
      ...(entry.installType !== undefined
        ? { installType: entry.installType }
        : {}),
      defaultActivation: entry.defaultActivation,
      workspaceActivation: null,
      effectiveActivation: entry.defaultActivation,
      activationSource: 'default' as const,
      workspaceOverrideCount: entry.workspaceOverrideCount,
    })),
    catalog: cat,
  };
}

/**
 * Workspace extensions management routes (#325):
 *   - GET    /rc/workspace/extensions                        (WRITE)
 *   - GET    /rc/workspace/extensions/operations/:operationId (OWNER)
 *   - POST   /rc/workspace/extensions/install                (OWNER, audited)
 *   - POST   /rc/workspace/extensions/check-updates          (OWNER, audited)
 *   - POST   /rc/workspace/extensions/refresh                (OWNER, audited)
 *   - POST   /rc/workspace/extensions/:extensionId/update    (OWNER, audited)
 *   - PUT    /rc/workspace/extensions/:extensionId/activation (OWNER, audited)
 *   - DELETE /rc/workspace/extensions/:extensionId           (OWNER, audited)
 */
export function createWorkspaceExtensionsRoutes(
  daemon: WorkspaceExtensionsDaemon,
  deps: WorkspaceExtensionsRouteDeps = {},
): {
  list: RequestHandler;
  operation: RequestHandler;
  install: RequestHandler;
  checkUpdates: RequestHandler;
  update: RequestHandler;
  uninstall: RequestHandler;
  setActivation: RequestHandler;
  refresh: RequestHandler;
} {
  const ensureAuditOnApp = (res: Response) => {
    if (deps.audit && res.app?.locals && !res.app.locals.audit) {
      res.app.locals.audit = deps.audit;
    }
  };

  const list: RequestHandler = async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    ensureAuditOnApp(res);
    const target = parseWorkspaceTarget(req.query['workspace']);
    if (!target.ok) {
      res.status(400).json({
        error: 'Invalid workspace target',
        code: 'invalid_workspace',
      });
      return;
    }

    let projection: WorkspaceExtensionProjection | undefined;
    let projectionErr: unknown;
    if (typeof daemon.workspaceExtensionsProjection === 'function') {
      try {
        projection = await daemon.workspaceExtensionsProjection(target.cwd);
      } catch (err) {
        if (err instanceof WorkspacePoolFullError) {
          res.status(503).json(workspacePoolFullBodyFromRes(res, err));
          return;
        }
        if (relayDaemonAuthFailure(res, err, 'workspace_extensions')) return;
        const status = readHttpStatus(err);
        if (status !== 404) {
          handleDaemonError(err, res, { routeTag: 'workspace_extensions' });
          return;
        }
        projectionErr = err;
      }
    }

    let catalog: ExtensionCatalog | undefined;
    let catalogErr: unknown;
    if (typeof daemon.extensionCatalog === 'function') {
      try {
        catalog = await daemon.extensionCatalog();
      } catch (err) {
        if (!projection) {
          if (err instanceof WorkspacePoolFullError) {
            res.status(503).json(workspacePoolFullBodyFromRes(res, err));
            return;
          }
          if (relayDaemonAuthFailure(res, err, 'workspace_extensions')) return;
        }
        catalogErr = err;
      }
    }

    if (!projection && !catalog) {
      const err = projectionErr ?? catalogErr;
      if (err) {
        handleDaemonError(err, res, { routeTag: 'workspace_extensions' });
        return;
      }
      res.status(502).json({
        error: 'Daemon does not support workspace extensions management',
        code: 'extensions_unsupported',
      });
      return;
    }

    res.status(200).json(mergeProjectionAndCatalog(projection, catalog));
  };

  const operation: RequestHandler = async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    ensureAuditOnApp(res);
    const operationId =
      typeof req.params['operationId'] === 'string'
        ? req.params['operationId'].trim()
        : '';
    if (!OPERATION_ID_RE.test(operationId)) {
      res.status(400).json({
        error: 'Invalid operationId',
        code: 'invalid_operation_id',
      });
      return;
    }
    if (typeof daemon.extensionOperation !== 'function') {
      res.status(502).json({
        error: 'Daemon does not support extension operation polling',
        code: 'extensions_unsupported',
      });
      return;
    }

    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.once('close', onClose);

    try {
      const result = await daemon.extensionOperation(
        operationId,
        controller.signal,
      );
      if (res.writableEnded || res.destroyed) return;
      res.status(200).json(result);
    } catch (err) {
      if (res.writableEnded || res.destroyed) return;
      handleDaemonError(err, res, {
        routeTag: 'workspace_extensions_operation',
        passthroughStructured404: true,
      });
    } finally {
      res.off('close', onClose);
    }
  };

  const install: RequestHandler = async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    ensureAuditOnApp(res);
    const body = isPlainObject(req.body) ? req.body : {};
    const target = parseWorkspaceTarget(body['workspace']);
    if (!target.ok) {
      res.status(400).json({
        error: 'Invalid workspace target',
        code: 'invalid_workspace',
      });
      return;
    }
    const source =
      typeof body['source'] === 'string' ? body['source'].trim() : '';
    if (!source || source.length > 2048) {
      res.status(400).json({
        error: 'source must be a non-empty string',
        code: 'invalid_source',
      });
      return;
    }

    let activationScope: 'user' | 'workspace' = 'user';
    let parsedActivation:
      | ExtensionInitialActivation
      | {
          scope: 'workspace';
          workspaceId?: string;
          versioned?: boolean;
          declarationOwned?: boolean;
        } = { scope: 'user' };

    const rawActivation = body['activation'];
    if (rawActivation !== undefined) {
      if (rawActivation === 'user') {
        activationScope = 'user';
        parsedActivation = { scope: 'user' };
      } else if (rawActivation === 'workspace') {
        activationScope = 'workspace';
        parsedActivation = { scope: 'workspace' };
      } else if (isPlainObject(rawActivation)) {
        if (rawActivation['scope'] === 'user') {
          activationScope = 'user';
          parsedActivation = { scope: 'user' };
        } else if (rawActivation['scope'] === 'workspace') {
          activationScope = 'workspace';
          const wsId =
            typeof rawActivation['workspaceId'] === 'string' &&
            rawActivation['workspaceId'].trim()
              ? rawActivation['workspaceId'].trim()
              : undefined;
          parsedActivation = {
            scope: 'workspace',
            ...(wsId !== undefined ? { workspaceId: wsId } : {}),
            ...(typeof rawActivation['versioned'] === 'boolean'
              ? { versioned: rawActivation['versioned'] }
              : {}),
            ...(typeof rawActivation['declarationOwned'] === 'boolean'
              ? { declarationOwned: rawActivation['declarationOwned'] }
              : {}),
          };
        } else {
          res.status(400).json({
            error: 'Invalid activation scope',
            code: 'invalid_activation',
          });
          return;
        }
      } else {
        res.status(400).json({
          error: 'Invalid activation value',
          code: 'invalid_activation',
        });
        return;
      }
    }

    const ref =
      typeof body['ref'] === 'string' && body['ref'].trim()
        ? body['ref'].trim()
        : undefined;
    if (body['ref'] !== undefined && typeof body['ref'] !== 'string') {
      res.status(400).json({ error: 'ref must be a string', code: 'invalid_ref' });
      return;
    }
    if (
      body['autoUpdate'] !== undefined &&
      typeof body['autoUpdate'] !== 'boolean'
    ) {
      res.status(400).json({
        error: 'autoUpdate must be a boolean',
        code: 'invalid_auto_update',
      });
      return;
    }
    if (
      body['allowPreRelease'] !== undefined &&
      typeof body['allowPreRelease'] !== 'boolean'
    ) {
      res.status(400).json({
        error: 'allowPreRelease must be a boolean',
        code: 'invalid_allow_prerelease',
      });
      return;
    }
    if (
      body['registry'] !== undefined &&
      typeof body['registry'] !== 'string'
    ) {
      res.status(400).json({
        error: 'registry must be a string',
        code: 'invalid_registry',
      });
      return;
    }
    if (
      body['credentialPersistence'] !== undefined &&
      body['credentialPersistence'] !== 'stored' &&
      body['credentialPersistence'] !== 'one_time'
    ) {
      res.status(400).json({
        error: 'credentialPersistence must be stored or one_time',
        code: 'invalid_credential_persistence',
      });
      return;
    }

    const installParams = {
      source,
      consent: true as const,
      activation: parsedActivation,
      ...(ref !== undefined ? { ref } : {}),
      ...(body['autoUpdate'] !== undefined
        ? { autoUpdate: body['autoUpdate'] as boolean }
        : {}),
      ...(body['allowPreRelease'] !== undefined
        ? { allowPreRelease: body['allowPreRelease'] as boolean }
        : {}),
      ...(typeof body['registry'] === 'string' && body['registry'].trim()
        ? { registry: body['registry'].trim() }
        : {}),
      ...(body['credentialPersistence'] !== undefined
        ? {
            credentialPersistence: body['credentialPersistence'] as
              | 'stored'
              | 'one_time',
          }
        : {}),
    };

    try {
      let result: ExtensionInstallResponse;
      if (typeof daemon.installExtensionForWorkspace === 'function') {
        result = await daemon.installExtensionForWorkspace(installParams, {
          workspaceCwd: target.cwd,
        });
      } else if (typeof daemon.installUserExtension === 'function') {
        if (
          parsedActivation.scope === 'workspace' &&
          !parsedActivation.workspaceId
        ) {
          res.status(400).json({
            error: 'workspaceId is required for workspace activation',
            code: 'invalid_activation',
          });
          return;
        }
        result = await daemon.installUserExtension({
          ...installParams,
          activation: parsedActivation as ExtensionInitialActivation,
        });
      } else {
        res.status(502).json({
          error: 'Daemon does not support installing extensions',
          code: 'extensions_unsupported',
        });
        return;
      }

      void deps.audit?.record({
        action: 'extension_installed',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        detail: {
          activationScope,
          ...(ref !== undefined ? { ref } : {}),
          ...(result?.operationId ? { operationId: result.operationId } : {}),
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });
      res.status(202).json(result);
    } catch (err) {
      handleDaemonError(err, res, { routeTag: 'workspace_extensions_install' });
    }
  };

  const checkUpdates: RequestHandler = async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    ensureAuditOnApp(res);
    if (typeof daemon.checkUserExtensionUpdates !== 'function') {
      res.status(502).json({
        error: 'Daemon does not support extension update checks',
        code: 'extensions_unsupported',
      });
      return;
    }
    try {
      const result = await daemon.checkUserExtensionUpdates();
      void deps.audit?.record({
        action: 'extension_updates_checked',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        ...(result?.operationId
          ? { detail: { operationId: result.operationId } }
          : {}),
      });
      res.status(202).json(result);
    } catch (err) {
      handleDaemonError(err, res, {
        routeTag: 'workspace_extensions_check_updates',
      });
    }
  };

  const update: RequestHandler = async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    ensureAuditOnApp(res);
    const extensionId = parseExtensionId(req.params['extensionId']);
    if (!extensionId) {
      res.status(400).json({
        error: 'Invalid extensionId',
        code: 'invalid_extension_id',
      });
      return;
    }
    if (typeof daemon.updateUserExtension !== 'function') {
      res.status(502).json({
        error: 'Daemon does not support updating extensions',
        code: 'extensions_unsupported',
      });
      return;
    }
    try {
      const result = await daemon.updateUserExtension(extensionId);
      void deps.audit?.record({
        action: 'extension_updated',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        target: extensionId,
        ...(result?.operationId
          ? { detail: { operationId: result.operationId } }
          : {}),
      });
      res.status(202).json(result);
    } catch (err) {
      handleDaemonError(err, res, {
        routeTag: 'workspace_extensions_update',
        passthroughStructured404: true,
      });
    }
  };

  const uninstall: RequestHandler = async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    ensureAuditOnApp(res);
    const extensionId = parseExtensionId(req.params['extensionId']);
    if (!extensionId) {
      res.status(400).json({
        error: 'Invalid extensionId',
        code: 'invalid_extension_id',
      });
      return;
    }
    if (typeof daemon.uninstallUserExtension !== 'function') {
      res.status(502).json({
        error: 'Daemon does not support uninstalling extensions',
        code: 'extensions_unsupported',
      });
      return;
    }
    try {
      const result = await daemon.uninstallUserExtension(extensionId);
      void deps.audit?.record({
        action: 'extension_uninstalled',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        target: extensionId,
        ...(result?.operationId
          ? { detail: { operationId: result.operationId } }
          : {}),
      });
      if (result === undefined) {
        res.status(200).json({ uninstalled: true, extensionId });
        return;
      }
      res.status(202).json(result);
    } catch (err) {
      handleDaemonError(err, res, {
        routeTag: 'workspace_extensions_uninstall',
        passthroughStructured404: true,
      });
    }
  };

  const setActivation: RequestHandler = async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    ensureAuditOnApp(res);
    const extensionId = parseExtensionId(req.params['extensionId']);
    if (!extensionId) {
      res.status(400).json({
        error: 'Invalid extensionId',
        code: 'invalid_extension_id',
      });
      return;
    }
    const body = isPlainObject(req.body) ? req.body : {};
    const target = parseWorkspaceTarget(body['workspace']);
    if (!target.ok) {
      res.status(400).json({
        error: 'Invalid workspace target',
        code: 'invalid_workspace',
      });
      return;
    }
    const scope = body['scope'];
    if (scope !== 'user' && scope !== 'workspace') {
      res.status(400).json({
        error: 'scope must be user or workspace',
        code: 'invalid_scope',
      });
      return;
    }
    const state = body['state'];
    if (state !== 'enabled' && state !== 'disabled' && state !== 'inherit') {
      res.status(400).json({
        error: 'state must be enabled, disabled, or inherit',
        code: 'invalid_activation_state',
      });
      return;
    }
    if (scope === 'user' && state === 'inherit') {
      res.status(400).json({
        error: 'state inherit is only valid for workspace scope',
        code: 'invalid_activation_state',
      });
      return;
    }

    try {
      let result: ExtensionInstallResponse;
      if (scope === 'user') {
        if (typeof daemon.setExtensionDefaultActivation !== 'function') {
          res.status(502).json({
            error: 'Daemon does not support setting default activation',
            code: 'extensions_unsupported',
          });
          return;
        }
        result = await daemon.setExtensionDefaultActivation(
          extensionId,
          state as ExtensionActivationState,
        );
      } else if (state === 'inherit') {
        if (typeof daemon.clearWorkspaceExtensionActivation !== 'function') {
          res.status(502).json({
            error: 'Daemon does not support clearing workspace activation',
            code: 'extensions_unsupported',
          });
          return;
        }
        result = await daemon.clearWorkspaceExtensionActivation(extensionId, {
          workspaceCwd: target.cwd,
        });
      } else {
        if (typeof daemon.setWorkspaceExtensionActivation !== 'function') {
          res.status(502).json({
            error: 'Daemon does not support setting workspace activation',
            code: 'extensions_unsupported',
          });
          return;
        }
        result = await daemon.setWorkspaceExtensionActivation(
          extensionId,
          state as ExtensionActivationState,
          { workspaceCwd: target.cwd },
        );
      }

      void deps.audit?.record({
        action: 'extension_activation_set',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        target: extensionId,
        detail: {
          scope,
          state,
          ...(result?.operationId ? { operationId: result.operationId } : {}),
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });
      res.status(202).json(result);
    } catch (err) {
      handleDaemonError(err, res, {
        routeTag: 'workspace_extensions_activation',
        passthroughStructured404: true,
      });
    }
  };

  const refresh: RequestHandler = async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    ensureAuditOnApp(res);
    const body = isPlainObject(req.body) ? req.body : {};
    const target = parseWorkspaceTarget(body['workspace']);
    if (!target.ok) {
      res.status(400).json({
        error: 'Invalid workspace target',
        code: 'invalid_workspace',
      });
      return;
    }
    let sessionIds: string[] | undefined;
    if (body['sessionIds'] !== undefined) {
      if (
        !Array.isArray(body['sessionIds']) ||
        !body['sessionIds'].every(
          (id) => typeof id === 'string' && id.trim().length > 0,
        )
      ) {
        res.status(400).json({
          error: 'sessionIds must be an array of non-empty strings',
          code: 'invalid_session_ids',
        });
        return;
      }
      sessionIds = body['sessionIds'].map((id) => (id as string).trim());
    }
    if (typeof daemon.refreshExtensionRuntime !== 'function') {
      res.status(502).json({
        error: 'Daemon does not support refreshing extension runtime',
        code: 'extensions_unsupported',
      });
      return;
    }
    try {
      const result = await daemon.refreshExtensionRuntime({
        ...(sessionIds !== undefined ? { sessionIds } : {}),
        workspaceCwd: target.cwd,
      });
      void deps.audit?.record({
        action: 'extension_runtime_refreshed',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        detail: {
          ...(sessionIds !== undefined
            ? { sessionCount: sessionIds.length }
            : {}),
          ...(result?.operationId ? { operationId: result.operationId } : {}),
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });
      res.status(202).json(result);
    } catch (err) {
      handleDaemonError(err, res, { routeTag: 'workspace_extensions_refresh' });
    }
  };

  return {
    list,
    operation,
    install,
    checkUpdates,
    update,
    uninstall,
    setActivation,
    refresh,
  };
}
