/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { RequestHandler, Response } from 'express';
import type {
  DaemonModelConfigurationPatch,
  DaemonModelDeleteRequest,
  DaemonModelEditablePurpose,
  DaemonModelPreferenceEffort,
  DaemonModelPreferencesPatch,
  DaemonModelWireApi,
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

const HEX64_RE = /^[0-9a-f]{64}$/i;
const VALID_WIRE_APIS = new Set<DaemonModelWireApi>([
  'chat-completions',
  'responses',
]);
const VALID_EDITABLE_PURPOSES = new Set<DaemonModelEditablePurpose>([
  'chat',
  'fast',
  'vision',
  'video',
  'image',
  'voice',
]);
const VALID_VIDEO_PROTOCOLS = new Set(['dashscope-video', 'openai-videos']);
const VALID_PREFERENCE_EFFORTS = new Set<DaemonModelPreferenceEffort>([
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

export type WorkspaceModelsDaemon = Pick<
  SessionDaemon,
  | 'modelConfigurations'
  | 'updateModelConfiguration'
  | 'testModelConnection'
  | 'deleteModel'
  | 'reloadModelProviders'
  | 'modelPreferences'
  | 'updateModelPreferences'
>;

export interface WorkspaceModelsRouteDeps {
  audit?: AuditRecorder;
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

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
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
    unsupportedCode: string;
    unsupportedError: string;
    passthrough404Code?: string;
    passthrough404Error?: string;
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
    if (opts.passthrough404Code !== undefined) {
      res.status(404).json({
        error: humanError ?? opts.passthrough404Error ?? 'Not found',
        code: errCode ?? opts.passthrough404Code,
      });
      return;
    }
    res.status(502).json({
      error: opts.unsupportedError,
      code: opts.unsupportedCode,
    });
    return;
  }
  if (!res.headersSent) {
    res
      .status(502)
      .json({ error: 'Daemon unavailable', code: 'daemon_unavailable' });
  }
}

function parseModelPatch(
  body: Record<string, unknown>,
):
  | { ok: true; patch: DaemonModelConfigurationPatch }
  | { ok: false; code: string; error: string } {
  const patch: DaemonModelConfigurationPatch = {};
  let fieldCount = 0;

  if ('name' in body && body['name'] !== undefined) {
    if (body['name'] !== null && typeof body['name'] !== 'string') {
      return {
        ok: false,
        code: 'invalid_name',
        error: 'name must be a string or null',
      };
    }
    patch.name = body['name'] as string | null;
    fieldCount++;
  }

  if ('baseUrl' in body && body['baseUrl'] !== undefined) {
    if (body['baseUrl'] !== null && typeof body['baseUrl'] !== 'string') {
      return {
        ok: false,
        code: 'invalid_base_url',
        error: 'baseUrl must be a string or null',
      };
    }
    patch.baseUrl = body['baseUrl'] as string | null;
    fieldCount++;
  }

  if ('envKey' in body && body['envKey'] !== undefined) {
    if (body['envKey'] !== null && typeof body['envKey'] !== 'string') {
      return {
        ok: false,
        code: 'invalid_env_key',
        error: 'envKey must be a string or null',
      };
    }
    patch.envKey = body['envKey'] as string | null;
    fieldCount++;
  }

  if ('wireApi' in body && body['wireApi'] !== undefined) {
    if (
      body['wireApi'] !== null &&
      (typeof body['wireApi'] !== 'string' ||
        !VALID_WIRE_APIS.has(body['wireApi'] as DaemonModelWireApi))
    ) {
      return {
        ok: false,
        code: 'invalid_wire_api',
        error: 'wireApi must be chat-completions, responses, or null',
      };
    }
    patch.wireApi = body['wireApi'] as DaemonModelWireApi | null;
    fieldCount++;
  }

  if ('purpose' in body && body['purpose'] !== undefined) {
    if (
      typeof body['purpose'] !== 'string' ||
      !VALID_EDITABLE_PURPOSES.has(
        body['purpose'] as DaemonModelEditablePurpose,
      )
    ) {
      return {
        ok: false,
        code: 'invalid_purpose',
        error: 'Invalid model purpose',
      };
    }
    patch.purpose = body['purpose'] as DaemonModelEditablePurpose;
    fieldCount++;
  }

  if ('videoProtocol' in body && body['videoProtocol'] !== undefined) {
    if (
      typeof body['videoProtocol'] !== 'string' ||
      !VALID_VIDEO_PROTOCOLS.has(body['videoProtocol'])
    ) {
      return {
        ok: false,
        code: 'invalid_video_protocol',
        error: 'videoProtocol must be dashscope-video or openai-videos',
      };
    }
    patch.videoProtocol = body['videoProtocol'] as
      | 'dashscope-video'
      | 'openai-videos';
    fieldCount++;
  }

  if ('contextWindowSize' in body && body['contextWindowSize'] !== undefined) {
    const raw = body['contextWindowSize'];
    if (
      raw !== null &&
      (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1)
    ) {
      return {
        ok: false,
        code: 'invalid_context_window',
        error: 'contextWindowSize must be a positive integer or null',
      };
    }
    patch.contextWindowSize = raw as number | null;
    fieldCount++;
  }

  if (fieldCount === 0) {
    return {
      ok: false,
      code: 'empty_model_patch',
      error: 'At least one model configuration field must be provided',
    };
  }
  return { ok: true, patch };
}

function parsePreferencesChanges(
  raw: unknown,
):
  | { ok: true; changes: DaemonModelPreferencesPatch['changes'] }
  | { ok: false; code: string; error: string } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return {
      ok: false,
      code: 'invalid_changes',
      error: 'changes must be a non-empty array',
    };
  }
  const changes: DaemonModelPreferencesPatch['changes'] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) {
      return {
        ok: false,
        code: 'invalid_changes',
        error: 'Each preference change must be an object',
      };
    }
    const key = typeof item['key'] === 'string' ? item['key'].trim() : '';
    if (!key) {
      return {
        ok: false,
        code: 'invalid_changes',
        error: 'Each preference change requires a non-empty key',
      };
    }
    const entry: DaemonModelPreferencesPatch['changes'][number] = { key };
    let hasField = false;

    if ('contextWindow' in item && item['contextWindow'] !== undefined) {
      const cw = item['contextWindow'];
      if (
        cw !== null &&
        (typeof cw !== 'number' || !Number.isSafeInteger(cw) || cw < 1)
      ) {
        return {
          ok: false,
          code: 'invalid_context_window',
          error: 'contextWindow must be a positive integer or null',
        };
      }
      entry.contextWindow = cw as number | null;
      hasField = true;
    }

    if ('reasoning' in item && item['reasoning'] !== undefined) {
      if (!isPlainObject(item['reasoning'])) {
        return {
          ok: false,
          code: 'invalid_reasoning',
          error: 'reasoning must be an object',
        };
      }
      const rObj = item['reasoning'];
      const rPatch: {
        enabled?: boolean | null;
        effort?: DaemonModelPreferenceEffort | null;
      } = {};
      if ('enabled' in rObj && rObj['enabled'] !== undefined) {
        if (rObj['enabled'] !== null && typeof rObj['enabled'] !== 'boolean') {
          return {
            ok: false,
            code: 'invalid_reasoning',
            error: 'reasoning.enabled must be a boolean or null',
          };
        }
        rPatch.enabled = rObj['enabled'] as boolean | null;
      }
      if ('effort' in rObj && rObj['effort'] !== undefined) {
        if (
          rObj['effort'] !== null &&
          (typeof rObj['effort'] !== 'string' ||
            !VALID_PREFERENCE_EFFORTS.has(
              rObj['effort'] as DaemonModelPreferenceEffort,
            ))
        ) {
          return {
            ok: false,
            code: 'invalid_reasoning',
            error: 'Invalid reasoning.effort value',
          };
        }
        rPatch.effort = rObj['effort'] as DaemonModelPreferenceEffort | null;
      }
      if (!('enabled' in rPatch) && !('effort' in rPatch)) {
        return {
          ok: false,
          code: 'invalid_reasoning',
          error: 'reasoning must specify enabled or effort',
        };
      }
      entry.reasoning = rPatch;
      hasField = true;
    }

    if (!hasField) {
      return {
        ok: false,
        code: 'invalid_changes',
        error: 'Each preference change must set contextWindow or reasoning',
      };
    }
    changes.push(entry);
  }
  return { ok: true, changes };
}

/**
 * OWNER-only model configuration and preferences routes (#325):
 *   - GET    /rc/workspace/models
 *   - PATCH  /rc/workspace/models
 *   - POST   /rc/workspace/models/test
 *   - DELETE /rc/workspace/models
 *   - POST   /rc/workspace/models/reload
 *   - GET    /rc/workspace/model-preferences
 *   - PATCH  /rc/workspace/model-preferences
 */
export function createWorkspaceModelsRoutes(
  daemon: WorkspaceModelsDaemon,
  deps: WorkspaceModelsRouteDeps = {},
): {
  list: RequestHandler;
  update: RequestHandler;
  test: RequestHandler;
  remove: RequestHandler;
  reload: RequestHandler;
  getPreferences: RequestHandler;
  updatePreferences: RequestHandler;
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
    const rawScene = req.query['scene'];
    let scene: 'video' | undefined;
    if (rawScene !== undefined && rawScene !== '') {
      if (rawScene !== 'video') {
        res.status(400).json({
          error: 'Invalid scene parameter',
          code: 'invalid_scene',
        });
        return;
      }
      scene = 'video';
    }
    if (typeof daemon.modelConfigurations !== 'function') {
      res.status(502).json({
        error: 'Daemon does not support model configurations',
        code: 'models_unsupported',
      });
      return;
    }
    try {
      const result = await daemon.modelConfigurations(scene, target.cwd);
      res.status(200).json(result);
    } catch (err) {
      handleDaemonError(err, res, {
        routeTag: 'workspace_models',
        unsupportedCode: 'models_unsupported',
        unsupportedError: 'Daemon does not support model configurations',
      });
    }
  };

  const update: RequestHandler = async (req, res) => {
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
    const key = typeof body['key'] === 'string' ? body['key'].trim() : '';
    if (!HEX64_RE.test(key)) {
      res.status(400).json({
        error: 'Invalid model key (expected 64-char hex)',
        code: 'invalid_model_key',
      });
      return;
    }
    const parsedPatch = parseModelPatch(body);
    if (!parsedPatch.ok) {
      res.status(400).json({
        error: parsedPatch.error,
        code: parsedPatch.code,
      });
      return;
    }
    if (typeof daemon.updateModelConfiguration !== 'function') {
      res.status(502).json({
        error: 'Daemon does not support updating model configurations',
        code: 'models_unsupported',
      });
      return;
    }
    try {
      const result = await daemon.updateModelConfiguration(
        key,
        parsedPatch.patch,
        { workspaceCwd: target.cwd },
      );
      void deps.audit?.record({
        action: 'workspace_model_updated',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        target: key,
        detail: {
          fields: Object.keys(parsedPatch.patch),
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });
      res.status(200).json(result);
    } catch (err) {
      handleDaemonError(err, res, {
        routeTag: 'workspace_models_update',
        unsupportedCode: 'models_unsupported',
        unsupportedError: 'Daemon does not support updating model configurations',
      });
    }
  };

  const test: RequestHandler = async (req, res) => {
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
    const key = typeof body['key'] === 'string' ? body['key'].trim() : '';
    if (!HEX64_RE.test(key)) {
      res.status(400).json({
        error: 'Invalid model key (expected 64-char hex)',
        code: 'invalid_model_key',
      });
      return;
    }
    if (typeof daemon.testModelConnection !== 'function') {
      res.status(502).json({
        error: 'Daemon does not support model connection tests',
        code: 'models_unsupported',
      });
      return;
    }
    try {
      const result = await daemon.testModelConnection(key, {
        workspaceCwd: target.cwd,
      });
      res.status(200).json(result);
    } catch (err) {
      handleDaemonError(err, res, {
        routeTag: 'workspace_models_test',
        unsupportedCode: 'models_unsupported',
        unsupportedError: 'Daemon does not support model connection tests',
      });
    }
  };

  const remove: RequestHandler = async (req, res) => {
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
    const authType =
      typeof body['authType'] === 'string' ? body['authType'].trim() : '';
    const modelId =
      typeof body['modelId'] === 'string' ? body['modelId'].trim() : '';
    if (!authType || !modelId) {
      res.status(400).json({
        error: 'authType and modelId are required',
        code: 'invalid_delete_target',
      });
      return;
    }
    const deleteReq: DaemonModelDeleteRequest = { authType, modelId };
    if ('baseUrl' in body && body['baseUrl'] !== undefined) {
      if (typeof body['baseUrl'] !== 'string') {
        res.status(400).json({
          error: 'baseUrl must be a string',
          code: 'invalid_base_url',
        });
        return;
      }
      deleteReq.baseUrl = body['baseUrl'];
    }
    if ('key' in body && body['key'] !== undefined) {
      const key = typeof body['key'] === 'string' ? body['key'].trim() : '';
      if (!HEX64_RE.test(key)) {
        res.status(400).json({
          error: 'Invalid model key (expected 64-char hex)',
          code: 'invalid_model_key',
        });
        return;
      }
      deleteReq.key = key;
    }
    if (typeof daemon.deleteModel !== 'function') {
      res.status(502).json({
        error: 'Daemon does not support deleting models',
        code: 'models_unsupported',
      });
      return;
    }
    try {
      const result = await daemon.deleteModel(deleteReq, {
        workspaceCwd: target.cwd,
      });
      void deps.audit?.record({
        action: 'workspace_model_deleted',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        ...(deleteReq.key ? { target: deleteReq.key } : {}),
        detail: {
          authType,
          modelId,
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });
      res.status(200).json(result);
    } catch (err) {
      handleDaemonError(err, res, {
        routeTag: 'workspace_models_delete',
        unsupportedCode: 'models_unsupported',
        unsupportedError: 'Daemon does not support deleting models',
      });
    }
  };

  const reload: RequestHandler = async (req, res) => {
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
    const rawRefresh = body['refreshModels'];
    if (rawRefresh !== undefined && typeof rawRefresh !== 'boolean') {
      res.status(400).json({
        error: 'refreshModels must be a boolean',
        code: 'invalid_refresh_models',
      });
      return;
    }
    if (typeof daemon.reloadModelProviders !== 'function') {
      res.status(502).json({
        error: 'Daemon does not support reloading model providers',
        code: 'models_reload_unsupported',
      });
      return;
    }
    try {
      const result = await daemon.reloadModelProviders({
        ...(rawRefresh !== undefined ? { refreshModels: rawRefresh } : {}),
        workspaceCwd: target.cwd,
      });
      void deps.audit?.record({
        action: 'workspace_models_reloaded',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        detail: {
          refreshModels: rawRefresh === true,
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });
      res.status(200).json(result);
    } catch (err) {
      handleDaemonError(err, res, {
        routeTag: 'workspace_models_reload',
        unsupportedCode: 'models_reload_unsupported',
        unsupportedError: 'Daemon does not support reloading model providers',
      });
    }
  };

  const getPreferences: RequestHandler = async (req, res) => {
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
    if (typeof daemon.modelPreferences !== 'function') {
      res.status(404).json({
        error: 'Model preferences are unavailable on this daemon',
        code: 'model_preferences_unavailable',
      });
      return;
    }
    try {
      const result = await daemon.modelPreferences(target.cwd);
      res.status(200).json(result);
    } catch (err) {
      handleDaemonError(err, res, {
        routeTag: 'workspace_model_preferences',
        unsupportedCode: 'model_preferences_unavailable',
        unsupportedError: 'Model preferences are unavailable on this daemon',
        passthrough404Code: 'model_preferences_unavailable',
        passthrough404Error: 'Model preferences are unavailable on this daemon',
      });
    }
  };

  const updatePreferences: RequestHandler = async (req, res) => {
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
    const scope = body['scope'];
    if (scope !== 'user' && scope !== 'workspace') {
      res.status(400).json({
        error: 'scope must be user or workspace',
        code: 'invalid_scope',
      });
      return;
    }
    const parsedChanges = parsePreferencesChanges(body['changes']);
    if (!parsedChanges.ok) {
      res.status(400).json({
        error: parsedChanges.error,
        code: parsedChanges.code,
      });
      return;
    }
    if (typeof daemon.updateModelPreferences !== 'function') {
      res.status(404).json({
        error: 'Model preferences are unavailable on this daemon',
        code: 'model_preferences_unavailable',
      });
      return;
    }
    try {
      const result = await daemon.updateModelPreferences(
        { scope, changes: parsedChanges.changes },
        target.cwd,
      );
      void deps.audit?.record({
        action: 'workspace_model_preferences_updated',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        detail: {
          scope,
          count: parsedChanges.changes.length,
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });
      res.status(200).json(result);
    } catch (err) {
      handleDaemonError(err, res, {
        routeTag: 'workspace_model_preferences_update',
        unsupportedCode: 'model_preferences_unavailable',
        unsupportedError: 'Model preferences are unavailable on this daemon',
        passthrough404Code: 'model_preferences_unavailable',
        passthrough404Error: 'Model preferences are unavailable on this daemon',
      });
    }
  };

  return {
    list,
    update,
    test,
    remove,
    reload,
    getPreferences,
    updatePreferences,
  };
}
