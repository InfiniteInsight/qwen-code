/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express, {
  type ErrorRequestHandler,
  type RequestHandler,
  type Response,
} from 'express';
import type {
  DaemonSkillConfigInstallRequest,
  DaemonSkillScope,
  DaemonUserSkillActivation,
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

/** Maximum skill archive upload size (50 MiB). */
export const MAX_SKILL_ARCHIVE_BYTES = 50 * 1024 * 1024;

const ATTEMPT_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

export type WorkspaceSkillsManageDaemon = Pick<
  SessionDaemon,
  | 'workspaceConfigSkills'
  | 'setWorkspaceSkillEnabled'
  | 'setUserSkillsActivation'
  | 'installSkillConfig'
  | 'installSkillConfigArchive'
  | 'deleteSkillConfig'
  | 'refreshWorkspaceSkills'
>;

export interface WorkspaceSkillsRouteDeps {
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

function parseSkillName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > 128 ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    trimmed.includes('\0')
  ) {
    return undefined;
  }
  return trimmed;
}

function parseSkillScope(raw: unknown): DaemonSkillScope | undefined {
  return raw === 'global' || raw === 'workspace' ? raw : undefined;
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
  const attemptId =
    typeof (err as { attemptId?: unknown } | null)?.attemptId === 'string'
      ? ((err as { attemptId: string }).attemptId)
      : undefined;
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

  if (status === 400 || status === 403 || status === 409 || status === 413) {
    res.status(status).json({
      error: humanError ?? 'Daemon rejected the request',
      code: errCode ?? 'daemon_rejected',
      ...(attemptId !== undefined ? { attemptId } : {}),
    });
    return;
  }
  if (status === 404) {
    if (opts.passthroughStructured404 && body !== undefined) {
      res.status(404).json({
        error: humanError ?? 'Skill not found',
        code: errCode ?? 'skill_not_found',
      });
      return;
    }
    res.status(502).json({
      error:
        opts.unsupportedError ??
        'Daemon does not support workspace skills management',
      code: opts.unsupportedCode ?? 'skills_manage_unsupported',
    });
    return;
  }
  if (!res.headersSent) {
    res.status(502).json({
      error: 'Daemon unavailable',
      code: 'daemon_unavailable',
      ...(attemptId !== undefined ? { attemptId } : {}),
    });
  }
}

/**
 * Raw body parser + 413 JSON guard for `POST /rc/workspace/skills/install-archive`.
 * Accepts `application/octet-stream` or `application/zip` up to `limitBytes` (default 50 MiB).
 */
export function createSkillArchiveBody(
  limitBytes: number = MAX_SKILL_ARCHIVE_BYTES,
): [RequestHandler, ErrorRequestHandler] {
  const parser = express.raw({
    type: ['application/octet-stream', 'application/zip'],
    limit: limitBytes,
  });
  const guard: ErrorRequestHandler = (err, _req, res, next) => {
    if (res.headersSent) return next(err);
    if ((err as { type?: unknown })?.type === 'entity.too.large') {
      res.status(413).json({
        error: `Skill archive must not exceed ${limitBytes} bytes`,
        code: 'archive_too_large',
      });
      return;
    }
    res.status(400).json({
      error: 'Could not read skill archive body',
      code: 'invalid_archive_body',
    });
  };
  return [parser, guard];
}

function parseInstallSource(
  raw: unknown,
):
  | { ok: true; source: DaemonSkillConfigInstallRequest['source'] }
  | { ok: false; error: string } {
  if (!isPlainObject(raw) || typeof raw['type'] !== 'string') {
    return { ok: false, error: 'source with a valid type is required' };
  }
  const type = raw['type'];
  if (type === 'github') {
    const url = typeof raw['url'] === 'string' ? raw['url'].trim() : '';
    if (!url || url.length > 2048) {
      return { ok: false, error: 'source.url must be a non-empty string' };
    }
    return { ok: true, source: { type: 'github', url } };
  }
  if (type === 'zip') {
    const contentBase64 =
      typeof raw['contentBase64'] === 'string'
        ? raw['contentBase64'].trim()
        : '';
    if (!contentBase64) {
      return {
        ok: false,
        error: 'source.contentBase64 must be a non-empty string',
      };
    }
    return { ok: true, source: { type: 'zip', contentBase64 } };
  }
  if (type === 'folder') {
    const path = typeof raw['path'] === 'string' ? raw['path'].trim() : '';
    if (!path) {
      return { ok: false, error: 'source.path must be a non-empty string' };
    }
    return { ok: true, source: { type: 'folder', path } };
  }
  if (type === 'zip-file') {
    const path = typeof raw['path'] === 'string' ? raw['path'].trim() : '';
    if (!path) {
      return { ok: false, error: 'source.path must be a non-empty string' };
    }
    if (raw['sha256'] !== undefined && typeof raw['sha256'] !== 'string') {
      return { ok: false, error: 'source.sha256 must be a string' };
    }
    const sha256 =
      typeof raw['sha256'] === 'string' && raw['sha256'].trim()
        ? raw['sha256'].trim()
        : undefined;
    return {
      ok: true,
      source: {
        type: 'zip-file',
        path,
        ...(sha256 !== undefined ? { sha256 } : {}),
      },
    };
  }
  return {
    ok: false,
    error: 'source.type must be github, zip, folder, or zip-file',
  };
}

/**
 * Workspace skills management routes (#325):
 *   - GET    /rc/workspace/skills/config          (WRITE)
 *   - POST   /rc/workspace/skills/:name/enable    (OWNER, audited)
 *   - PUT    /rc/workspace/skills/activation      (OWNER, audited)
 *   - POST   /rc/workspace/skills/install         (OWNER, audited)
 *   - POST   /rc/workspace/skills/install-archive (OWNER, audited)
 *   - DELETE /rc/workspace/skills/:name           (OWNER, audited)
 *   - POST   /rc/workspace/skills/refresh         (OWNER, audited)
 */
export function createWorkspaceSkillsManageRoutes(
  daemon: WorkspaceSkillsManageDaemon,
  deps: WorkspaceSkillsRouteDeps = {},
): {
  config: RequestHandler;
  enable: RequestHandler;
  setUserActivation: RequestHandler;
  install: RequestHandler;
  installArchive: RequestHandler;
  remove: RequestHandler;
  refresh: RequestHandler;
} {
  const ensureAuditOnApp = (res: Response) => {
    if (deps.audit && res.app?.locals && !res.app.locals.audit) {
      res.app.locals.audit = deps.audit;
    }
  };

  const config: RequestHandler = async (req, res) => {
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
    if (typeof daemon.workspaceConfigSkills !== 'function') {
      res.status(502).json({
        error: 'Daemon does not support workspace config skills read',
        code: 'skills_config_unsupported',
      });
      return;
    }
    try {
      const result = await daemon.workspaceConfigSkills(target.cwd);
      res.status(200).json(result);
    } catch (err) {
      handleDaemonError(err, res, {
        routeTag: 'workspace_skills_config',
        unsupportedCode: 'skills_config_unsupported',
        unsupportedError: 'Daemon does not support workspace config skills read',
      });
    }
  };

  const enable: RequestHandler = async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    ensureAuditOnApp(res);
    const skillName = parseSkillName(req.params['name']);
    if (!skillName) {
      res.status(400).json({
        error: 'Invalid skill name',
        code: 'invalid_skill_name',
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
    if (typeof body['enabled'] !== 'boolean') {
      res.status(400).json({
        error: 'enabled must be a boolean',
        code: 'invalid_enabled',
      });
      return;
    }
    if (typeof daemon.setWorkspaceSkillEnabled !== 'function') {
      res.status(502).json({
        error: 'Daemon does not support toggling workspace skills',
        code: 'skills_manage_unsupported',
      });
      return;
    }
    try {
      const result = await daemon.setWorkspaceSkillEnabled(
        skillName,
        body['enabled'],
        { workspaceCwd: target.cwd },
      );
      void deps.audit?.record({
        action: 'workspace_skill_toggled',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        target: skillName,
        detail: {
          enabled: body['enabled'],
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });
      res.status(200).json(result);
    } catch (err) {
      handleDaemonError(err, res, {
        routeTag: 'workspace_skills_enable',
        passthroughStructured404: true,
      });
    }
  };

  const setUserActivation: RequestHandler = async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    ensureAuditOnApp(res);
    const body = isPlainObject(req.body) ? req.body : {};
    const rawNames = body['skillNames'];
    if (
      !Array.isArray(rawNames) ||
      rawNames.length === 0 ||
      rawNames.length > 100
    ) {
      res.status(400).json({
        error: 'skillNames must be a non-empty array of up to 100 skill names',
        code: 'invalid_skill_names',
      });
      return;
    }
    const skillNames: string[] = [];
    for (const item of rawNames) {
      const parsed = parseSkillName(item);
      if (!parsed) {
        res.status(400).json({
          error: 'Each skill name must be a valid non-empty string',
          code: 'invalid_skill_names',
        });
        return;
      }
      skillNames.push(parsed);
    }
    const state = body['state'];
    if (state !== 'enabled' && state !== 'disabled') {
      res.status(400).json({
        error: 'state must be enabled or disabled',
        code: 'invalid_state',
      });
      return;
    }
    const mode = body['mode'];
    if (mode !== undefined && mode !== 'hard' && mode !== 'default') {
      res.status(400).json({
        error: 'mode must be hard or default',
        code: 'invalid_mode',
      });
      return;
    }
    const activation: DaemonUserSkillActivation =
      state === 'disabled'
        ? {
            state: 'disabled',
            ...(mode !== undefined ? { mode } : {}),
          }
        : { state: 'enabled' };

    if (typeof daemon.setUserSkillsActivation !== 'function') {
      res.status(502).json({
        error: 'Daemon does not support user skills activation',
        code: 'skills_manage_unsupported',
      });
      return;
    }
    try {
      const result = await daemon.setUserSkillsActivation(
        skillNames,
        activation,
      );
      void deps.audit?.record({
        action: 'user_skills_activation_set',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        detail: {
          count: skillNames.length,
          state,
          ...(state === 'disabled' && mode !== undefined ? { mode } : {}),
        },
      });
      res.status(200).json(result);
    } catch (err) {
      handleDaemonError(err, res, { routeTag: 'workspace_skills_activation' });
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
    const name = parseSkillName(body['name']);
    if (!name) {
      res.status(400).json({
        error: 'Invalid skill name',
        code: 'invalid_skill_name',
      });
      return;
    }
    const scope = parseSkillScope(body['scope']);
    if (!scope) {
      res.status(400).json({
        error: 'scope must be global or workspace',
        code: 'invalid_scope',
      });
      return;
    }
    const parsedSource = parseInstallSource(body['source']);
    if (!parsedSource.ok) {
      res.status(400).json({
        error: parsedSource.error,
        code: 'invalid_source',
      });
      return;
    }
    let attemptId: string | undefined;
    if (body['attemptId'] !== undefined) {
      if (
        typeof body['attemptId'] !== 'string' ||
        !ATTEMPT_ID_RE.test(body['attemptId'].trim())
      ) {
        res.status(400).json({
          error: 'Invalid attemptId',
          code: 'invalid_attempt_id',
        });
        return;
      }
      attemptId = body['attemptId'].trim();
    }
    if (typeof daemon.installSkillConfig !== 'function') {
      res.status(502).json({
        error: 'Daemon does not support installing skills',
        code: 'skills_manage_unsupported',
      });
      return;
    }

    const request: DaemonSkillConfigInstallRequest =
      parsedSource.source.type === 'zip-file'
        ? {
            name,
            scope,
            source: parsedSource.source,
            ...(attemptId !== undefined ? { attemptId } : {}),
          }
        : {
            name,
            scope,
            source: parsedSource.source,
          };

    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.once('close', onClose);

    try {
      const result = await daemon.installSkillConfig(request, {
        workspaceCwd: target.cwd,
        signal: controller.signal,
      });
      if (res.writableEnded || res.destroyed) return;
      void deps.audit?.record({
        action: 'workspace_skill_installed',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        target: name,
        detail: {
          scope,
          sourceType: parsedSource.source.type,
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });
      res.status(200).json(result);
    } catch (err) {
      if (res.writableEnded || res.destroyed) return;
      handleDaemonError(err, res, { routeTag: 'workspace_skills_install' });
    } finally {
      res.off('close', onClose);
    }
  };

  const installArchive: RequestHandler = async (req, res) => {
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
    const name = parseSkillName(req.query['name']);
    if (!name) {
      res.status(400).json({
        error: 'Invalid skill name',
        code: 'invalid_skill_name',
      });
      return;
    }
    const scope = parseSkillScope(req.query['scope']);
    if (!scope) {
      res.status(400).json({
        error: 'scope must be global or workspace',
        code: 'invalid_scope',
      });
      return;
    }
    let attemptId: string | undefined;
    if (
      req.query['attemptId'] !== undefined &&
      req.query['attemptId'] !== ''
    ) {
      if (
        typeof req.query['attemptId'] !== 'string' ||
        !ATTEMPT_ID_RE.test(req.query['attemptId'].trim())
      ) {
        res.status(400).json({
          error: 'Invalid attemptId',
          code: 'invalid_attempt_id',
        });
        return;
      }
      attemptId = req.query['attemptId'].trim();
    }

    const rawBody = req.body;
    const bytes =
      rawBody instanceof Uint8Array
        ? rawBody
        : Buffer.isBuffer(rawBody)
          ? rawBody
          : undefined;
    if (!bytes || bytes.byteLength === 0) {
      res.status(400).json({
        error: 'Expected a non-empty binary archive payload',
        code: 'empty_archive',
      });
      return;
    }
    if (bytes.byteLength > MAX_SKILL_ARCHIVE_BYTES) {
      res.status(413).json({
        error: `Skill archive must not exceed ${MAX_SKILL_ARCHIVE_BYTES} bytes`,
        code: 'archive_too_large',
      });
      return;
    }
    if (typeof daemon.installSkillConfigArchive !== 'function') {
      res.status(502).json({
        error: 'Daemon does not support archive skill installation',
        code: 'skills_manage_unsupported',
      });
      return;
    }

    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.once('close', onClose);

    try {
      const result = await daemon.installSkillConfigArchive(
        scope,
        {
          name,
          data: bytes,
          ...(attemptId !== undefined ? { attemptId } : {}),
          signal: controller.signal,
        },
        { workspaceCwd: target.cwd },
      );
      if (res.writableEnded || res.destroyed) return;
      void deps.audit?.record({
        action: 'workspace_skill_installed',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        target: name,
        detail: {
          scope,
          sourceType: 'archive',
          bytes: bytes.byteLength,
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });
      res.status(200).json(result);
    } catch (err) {
      if (res.writableEnded || res.destroyed) return;
      handleDaemonError(err, res, {
        routeTag: 'workspace_skills_install_archive',
      });
    } finally {
      res.off('close', onClose);
    }
  };

  const remove: RequestHandler = async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    ensureAuditOnApp(res);
    const skillName = parseSkillName(req.params['name']);
    if (!skillName) {
      res.status(400).json({
        error: 'Invalid skill name',
        code: 'invalid_skill_name',
      });
      return;
    }
    const scope = parseSkillScope(req.query['scope']);
    if (!scope) {
      res.status(400).json({
        error: 'scope must be global or workspace',
        code: 'invalid_scope',
      });
      return;
    }
    const target = parseWorkspaceTarget(req.query['workspace']);
    if (!target.ok) {
      res.status(400).json({
        error: 'Invalid workspace target',
        code: 'invalid_workspace',
      });
      return;
    }
    if (typeof daemon.deleteSkillConfig !== 'function') {
      res.status(502).json({
        error: 'Daemon does not support deleting skills',
        code: 'skills_manage_unsupported',
      });
      return;
    }
    try {
      const result = await daemon.deleteSkillConfig(skillName, scope, {
        workspaceCwd: target.cwd,
      });
      void deps.audit?.record({
        action: 'workspace_skill_deleted',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        target: skillName,
        detail: {
          scope,
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });
      res.status(200).json(result);
    } catch (err) {
      handleDaemonError(err, res, {
        routeTag: 'workspace_skills_delete',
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
    if (typeof daemon.refreshWorkspaceSkills !== 'function') {
      res.status(502).json({
        error: 'Daemon does not support refreshing workspace skills',
        code: 'skills_manage_unsupported',
      });
      return;
    }
    try {
      const result = await daemon.refreshWorkspaceSkills(
        sessionIds !== undefined ? { sessionIds } : undefined,
        undefined,
        target.cwd,
      );
      void deps.audit?.record({
        action: 'workspace_skills_refreshed',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        detail: {
          ...(sessionIds !== undefined
            ? { sessionCount: sessionIds.length }
            : {}),
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });
      res.status(200).json(result);
    } catch (err) {
      handleDaemonError(err, res, { routeTag: 'workspace_skills_refresh' });
    }
  };

  return {
    config,
    enable,
    setUserActivation,
    install,
    installArchive,
    remove,
    refresh,
  };
}
