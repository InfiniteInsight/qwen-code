/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { RequestHandler } from 'express';
import type { SessionDaemon } from '../daemonPool.js';
import {
  asDaemonHttpError,
  daemonErrorBody,
  daemonUnavailableBody,
} from '../daemonHttpError.js';
import { relayDaemonAuthFailure } from './daemonAuth.js';

export type DaemonModelHealthDaemon = Pick<SessionDaemon, 'daemonModelHealth'>;

function parseRefreshFlag(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const lower = raw.trim().toLowerCase();
  return lower === '1' || lower === 'true';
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
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : undefined;
}

/**
 * GET /rc/daemon/model-health (#319) - owner-only relay of the daemon's
 * process-global `GET /daemon/model-health` route.
 *
 * Accepts optional `?refresh=1` or `?refresh=true` to force a refresh of
 * configured provider health endpoints. Maps daemon 404 or missing method
 * to 502 `model_health_unsupported`, passes daemon 403 through (after
 * filtering request-wall 403s via `relayDaemonAuthFailure`), and maps
 * transport/upstream errors to 502 `daemon_unavailable`.
 */
export function createDaemonModelHealthRoute(
  daemon: DaemonModelHealthDaemon,
): RequestHandler {
  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (typeof daemon.daemonModelHealth !== 'function') {
      res.status(502).json({
        error: 'Daemon does not support model health',
        code: 'model_health_unsupported',
      });
      return;
    }

    const refresh = parseRefreshFlag(req.query['refresh']);
    const abortController = new AbortController();
    const abortIfDisconnected = () => {
      if (!res.writableEnded) abortController.abort();
    };
    res.on('close', abortIfDisconnected);

    try {
      const result = await daemon.daemonModelHealth({
        ...(refresh ? { refresh: true } : {}),
        signal: abortController.signal,
      });
      if (res.writableEnded || res.destroyed) return;
      res.status(200).json(result);
    } catch (err) {
      if (res.writableEnded || res.destroyed) return;
      if (relayDaemonAuthFailure(res, err, 'daemon_model_health')) return;
      const status = readHttpStatus(err);
      if (status === 404) {
        res.status(502).json({
          error: 'Daemon does not support model health',
          code: 'model_health_unsupported',
        });
        return;
      }
      if (status === 403) {
        const body = readErrorBody(err);
        res.status(403).json({
          error:
            typeof body?.['error'] === 'string'
              ? body['error']
              : 'Daemon refused model health request',
          code:
            typeof body?.['code'] === 'string'
              ? body['code']
              : 'model_health_connection_unsupported',
        });
        return;
      }
      if (!res.headersSent) {
        res.status(502).json(daemonUnavailableBody(req, err));
      }
    } finally {
      res.off('close', abortIfDisconnected);
    }
  };
}
