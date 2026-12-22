/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Durable scheduled-tasks CRUD routes (#320):
 *
 *   GET    /rc/scheduled-tasks           -> daemon GET /scheduled-tasks
 *   POST   /rc/scheduled-tasks           -> daemon POST /scheduled-tasks
 *   PATCH  /rc/scheduled-tasks/:id       -> daemon PATCH /scheduled-tasks/:id
 *   DELETE /rc/scheduled-tasks/:id       -> daemon DELETE /scheduled-tasks/:id
 *   POST   /rc/scheduled-tasks/:id/run   -> daemon POST /scheduled-tasks/:id/run
 *
 * All routes accept an optional workspace selector (`?workspace=<cwd>` on
 * GET/DELETE or `workspace` body field on POST/PATCH/run) that routes through
 * DaemonPool to the target workspace's daemon.
 */

import type { Request, RequestHandler, Response } from 'express';
import type {
  DaemonCreateScheduledTaskRequest,
  DaemonUpdateScheduledTaskRequest,
} from '@qwen-code/sdk/daemon';
import type { AuditRecorder } from '../auditLog.js';
import type { SessionDaemon } from '../daemonPool.js';
import { WorkspacePoolFullError } from '../daemonPool.js';
import { workspacePoolFullBodyFromRes } from '../daemonHttpError.js';
import { relayDaemonAuthFailure } from './daemonAuth.js';
import {
  badRequest,
  jsonBody,
  parseWorkspaceTarget,
} from './workspaceFileWrites.js';

const MAX_CRON_LENGTH = 200;
const MAX_PROMPT_LENGTH = 100_000;
const MAX_NAME_LENGTH = 200;
const MAX_GATE_LENGTH = 4000;
const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export type ScheduledTasksDaemon = Pick<
  SessionDaemon,
  | 'listScheduledTasks'
  | 'createScheduledTask'
  | 'updateScheduledTask'
  | 'deleteScheduledTask'
  | 'runScheduledTask'
>;

export interface ScheduledTaskRoutes {
  list: RequestHandler;
  create: RequestHandler;
  update: RequestHandler;
  remove: RequestHandler;
  run: RequestHandler;
}

function parseTaskId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (!TASK_ID_RE.test(raw) || raw.includes('..')) return null;
  return raw;
}

function parseExpectedSessionId(
  raw: unknown,
): { ok: true; value: string | null | undefined } | { ok: false } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === null || raw === '') return { ok: true, value: null };
  if (typeof raw === 'string' && raw.length <= 256) {
    return { ok: true, value: raw };
  }
  return { ok: false };
}

function sendScheduledTaskError(res: Response, err: unknown): void {
  if (res.headersSent) return;
  if (err instanceof WorkspacePoolFullError) {
    res.status(503).json(workspacePoolFullBodyFromRes(res, err));
    return;
  }
  if (relayDaemonAuthFailure(res, err, 'scheduled_tasks')) return;
  const status = (err as { status?: unknown } | null)?.status;
  const body = (err as { body?: unknown } | null)?.body as
    | { error?: unknown; code?: unknown }
    | undefined;
  const code = typeof body?.code === 'string' ? body.code : undefined;
  const message = typeof body?.error === 'string' ? body.error : undefined;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    if (status === 404 && code === undefined) {
      res.status(502).json({
        error: 'Daemon does not support scheduled tasks',
        code: 'scheduled_tasks_unsupported',
      });
      return;
    }
    res.status(status).json({
      error: message ?? 'Daemon rejected the scheduled task request',
      code: code ?? 'daemon_rejected',
    });
    return;
  }
  res.status(502).json({
    error: 'Daemon unavailable',
    code: 'daemon_unavailable',
  });
}

function unsupported(res: Response): void {
  res.status(502).json({
    error: 'Daemon does not support scheduled tasks',
    code: 'scheduled_tasks_unsupported',
  });
}

function workspaceFromRequest(
  req: Request,
  body?: Record<string, unknown>,
): { ok: true; cwd: string | undefined } | { ok: false } {
  const raw =
    body && body['workspace'] !== undefined
      ? body['workspace']
      : req.query['workspace'];
  return parseWorkspaceTarget(raw);
}

export function createScheduledTaskRoutes(
  daemon: ScheduledTasksDaemon,
  audit?: AuditRecorder,
): ScheduledTaskRoutes {
  const list: RequestHandler = async (req, res) => {
    if (typeof daemon.listScheduledTasks !== 'function') {
      unsupported(res);
      return;
    }
    const target = workspaceFromRequest(req);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }
    try {
      const result = await daemon.listScheduledTasks({
        ...(target.cwd !== undefined ? { workspaceCwd: target.cwd } : {}),
      });
      res.status(200).json(result);
    } catch (err) {
      sendScheduledTaskError(res, err);
    }
  };

  const create: RequestHandler = async (req, res) => {
    if (typeof daemon.createScheduledTask !== 'function') {
      unsupported(res);
      return;
    }
    const body = jsonBody(req);
    const target = workspaceFromRequest(req, body);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }

    const cron = typeof body['cron'] === 'string' ? body['cron'].trim() : '';
    if (cron.length === 0 || cron.length > MAX_CRON_LENGTH) {
      badRequest(
        res,
        '`cron` must be a non-empty string within the length limit',
        'invalid_cron',
      );
      return;
    }

    const prompt =
      typeof body['prompt'] === 'string' ? body['prompt'].trim() : '';
    if (prompt.length === 0 || prompt.length > MAX_PROMPT_LENGTH) {
      badRequest(
        res,
        '`prompt` must be a non-empty string within the length limit',
        'invalid_prompt',
      );
      return;
    }

    const input: DaemonCreateScheduledTaskRequest = { cron, prompt };

    if (body['name'] !== undefined && body['name'] !== null) {
      if (typeof body['name'] !== 'string') {
        badRequest(res, '`name` must be a string', 'invalid_name');
        return;
      }
      const trimmed = body['name'].trim();
      if (trimmed.length > MAX_NAME_LENGTH) {
        badRequest(
          res,
          `\`name\` exceeds ${MAX_NAME_LENGTH}-character limit`,
          'invalid_name',
        );
        return;
      }
      if (trimmed.length > 0) input.name = trimmed;
    }

    if (body['recurring'] !== undefined) {
      if (typeof body['recurring'] !== 'boolean') {
        badRequest(res, '`recurring` must be a boolean', 'invalid_recurring');
        return;
      }
      input.recurring = body['recurring'];
    }

    if (body['enabled'] !== undefined) {
      if (typeof body['enabled'] !== 'boolean') {
        badRequest(res, '`enabled` must be a boolean', 'invalid_enabled');
        return;
      }
      input.enabled = body['enabled'];
    }

    if (body['sessionMode'] !== undefined) {
      if (
        body['sessionMode'] !== 'persistent' &&
        body['sessionMode'] !== 'per_run'
      ) {
        badRequest(
          res,
          '`sessionMode` must be "persistent" or "per_run"',
          'invalid_session_mode',
        );
        return;
      }
      input.sessionMode = body['sessionMode'];
    }

    if (body['gate'] !== undefined && body['gate'] !== null) {
      if (
        typeof body['gate'] !== 'string' ||
        body['gate'].trim().length === 0 ||
        body['gate'].length > MAX_GATE_LENGTH
      ) {
        badRequest(
          res,
          '`gate` must be a non-empty command string',
          'invalid_gate',
        );
        return;
      }
      input.gate = body['gate'].trim();
    }

    try {
      const created = await daemon.createScheduledTask(input, {
        ...(target.cwd !== undefined ? { workspaceCwd: target.cwd } : {}),
      });
      void audit?.record({
        action: 'scheduled_task_created',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        target: created.id,
        detail: {
          cron: created.cron,
          recurring: created.recurring,
          enabled: created.enabled,
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });
      res.status(201).json(created);
    } catch (err) {
      sendScheduledTaskError(res, err);
    }
  };

  const update: RequestHandler = async (req, res) => {
    if (typeof daemon.updateScheduledTask !== 'function') {
      unsupported(res);
      return;
    }
    const id = parseTaskId(req.params['id']);
    if (!id) {
      badRequest(res, 'Invalid scheduled task id', 'invalid_task_id');
      return;
    }
    const body = jsonBody(req);
    const target = workspaceFromRequest(req, body);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }
    const expectedSession = parseExpectedSessionId(
      req.query['expectedSessionId'] ?? body['expectedSessionId'],
    );
    if (!expectedSession.ok) {
      badRequest(
        res,
        'Invalid expectedSessionId',
        'invalid_expected_session_id',
      );
      return;
    }

    const patch: DaemonUpdateScheduledTaskRequest = {};
    let hasField = false;

    if ('cron' in body) {
      const cron = typeof body['cron'] === 'string' ? body['cron'].trim() : '';
      if (cron.length === 0 || cron.length > MAX_CRON_LENGTH) {
        badRequest(
          res,
          '`cron` must be a non-empty string within the length limit',
          'invalid_cron',
        );
        return;
      }
      patch.cron = cron;
      hasField = true;
    }

    if ('prompt' in body) {
      const prompt =
        typeof body['prompt'] === 'string' ? body['prompt'].trim() : '';
      if (prompt.length === 0 || prompt.length > MAX_PROMPT_LENGTH) {
        badRequest(
          res,
          '`prompt` must be a non-empty string within the length limit',
          'invalid_prompt',
        );
        return;
      }
      patch.prompt = prompt;
      hasField = true;
    }

    if ('name' in body) {
      if (body['name'] === null || body['name'] === '') {
        patch.name = null;
        hasField = true;
      } else if (typeof body['name'] === 'string') {
        const trimmed = body['name'].trim();
        if (trimmed.length > MAX_NAME_LENGTH) {
          badRequest(
            res,
            `\`name\` exceeds ${MAX_NAME_LENGTH}-character limit`,
            'invalid_name',
          );
          return;
        }
        patch.name = trimmed.length === 0 ? null : trimmed;
        hasField = true;
      } else {
        badRequest(res, '`name` must be a string or null', 'invalid_name');
        return;
      }
    }

    if ('recurring' in body) {
      if (typeof body['recurring'] !== 'boolean') {
        badRequest(res, '`recurring` must be a boolean', 'invalid_recurring');
        return;
      }
      patch.recurring = body['recurring'];
      hasField = true;
    }

    if ('enabled' in body) {
      if (typeof body['enabled'] !== 'boolean') {
        badRequest(res, '`enabled` must be a boolean', 'invalid_enabled');
        return;
      }
      patch.enabled = body['enabled'];
      hasField = true;
    }

    if ('sessionMode' in body) {
      if (
        body['sessionMode'] !== 'persistent' &&
        body['sessionMode'] !== 'per_run'
      ) {
        badRequest(
          res,
          '`sessionMode` must be "persistent" or "per_run"',
          'invalid_session_mode',
        );
        return;
      }
      patch.sessionMode = body['sessionMode'];
      hasField = true;
    }

    if ('gate' in body) {
      if (body['gate'] === null || body['gate'] === '') {
        patch.gate = null;
        hasField = true;
      } else if (
        typeof body['gate'] === 'string' &&
        body['gate'].trim().length > 0 &&
        body['gate'].length <= MAX_GATE_LENGTH
      ) {
        patch.gate = body['gate'].trim();
        hasField = true;
      } else {
        badRequest(
          res,
          '`gate` must be null or a non-empty command string',
          'invalid_gate',
        );
        return;
      }
    }

    if (!hasField) {
      badRequest(res, 'No updatable fields provided', 'empty_patch');
      return;
    }

    try {
      const updated = await daemon.updateScheduledTask(id, patch, {
        ...(expectedSession.value !== undefined
          ? { expectedSessionId: expectedSession.value }
          : {}),
        ...(target.cwd !== undefined ? { workspaceCwd: target.cwd } : {}),
      });
      void audit?.record({
        action: 'scheduled_task_updated',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        target: id,
        detail: {
          fields: Object.keys(patch),
          enabled: updated.enabled,
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });
      res.status(200).json(updated);
    } catch (err) {
      sendScheduledTaskError(res, err);
    }
  };

  const remove: RequestHandler = async (req, res) => {
    if (typeof daemon.deleteScheduledTask !== 'function') {
      unsupported(res);
      return;
    }
    const id = parseTaskId(req.params['id']);
    if (!id) {
      badRequest(res, 'Invalid scheduled task id', 'invalid_task_id');
      return;
    }
    const target = workspaceFromRequest(req);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }
    const expectedSession = parseExpectedSessionId(
      req.query['expectedSessionId'],
    );
    if (!expectedSession.ok) {
      badRequest(
        res,
        'Invalid expectedSessionId',
        'invalid_expected_session_id',
      );
      return;
    }
    try {
      const result = await daemon.deleteScheduledTask(id, {
        ...(expectedSession.value !== undefined
          ? { expectedSessionId: expectedSession.value }
          : {}),
        ...(target.cwd !== undefined ? { workspaceCwd: target.cwd } : {}),
      });
      void audit?.record({
        action: 'scheduled_task_deleted',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        target: id,
        detail: {
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });
      res.status(200).json(result);
    } catch (err) {
      sendScheduledTaskError(res, err);
    }
  };

  const run: RequestHandler = async (req, res) => {
    if (typeof daemon.runScheduledTask !== 'function') {
      unsupported(res);
      return;
    }
    const id = parseTaskId(req.params['id']);
    if (!id) {
      badRequest(res, 'Invalid scheduled task id', 'invalid_task_id');
      return;
    }
    const body = jsonBody(req);
    const target = workspaceFromRequest(req, body);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }
    const expectedSession = parseExpectedSessionId(
      req.query['expectedSessionId'] ?? body['expectedSessionId'],
    );
    if (!expectedSession.ok) {
      badRequest(
        res,
        'Invalid expectedSessionId',
        'invalid_expected_session_id',
      );
      return;
    }
    try {
      const result = await daemon.runScheduledTask(id, {
        ...(expectedSession.value !== undefined
          ? { expectedSessionId: expectedSession.value }
          : {}),
        ...(target.cwd !== undefined ? { workspaceCwd: target.cwd } : {}),
      });
      void audit?.record({
        action: 'scheduled_task_triggered',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        target: id,
        detail: {
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });
      res.status(200).json(result);
    } catch (err) {
      sendScheduledTaskError(res, err);
    }
  };

  return { list, create, update, remove, run };
}
