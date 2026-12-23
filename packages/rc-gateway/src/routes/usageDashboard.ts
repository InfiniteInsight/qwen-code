/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { RequestHandler } from 'express';
import {
  DaemonCapabilityMissingError,
  type DaemonUsageRange,
} from '@qwen-code/sdk/daemon';
import { WorkspacePoolFullError, type SessionDaemon } from '../daemonPool.js';
import { workspacePoolFullBodyFromRes } from '../daemonHttpError.js';
import type { AuditRecorder } from '../auditLog.js';
import { relayDaemonAuthFailure } from './daemonAuth.js';

const ALLOWED_USAGE_RANGES: readonly DaemonUsageRange[] = [
  'today',
  'week',
  'month',
];
const DEFAULT_HEATMAP_DAYS = 183;
const MIN_HEATMAP_DAYS = 1;
const MAX_HEATMAP_DAYS = 366;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isValidCalendarDate(raw: string): boolean {
  const m = DATE_RE.exec(raw);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

/** The daemon surface this route needs. */
export type UsageDashboardDaemon = Pick<SessionDaemon, 'usageDashboard'>;

export interface UsageDashboardRouteDeps {
  audit?: AuditRecorder;
}

function usageDaemonError(
  err: unknown,
  res: Parameters<RequestHandler>[1],
): void {
  if (err instanceof WorkspacePoolFullError) {
    res.status(503).json(workspacePoolFullBodyFromRes(res, err));
    return;
  }
  if (relayDaemonAuthFailure(res, err, 'usage_dashboard')) return;
  if (err instanceof DaemonCapabilityMissingError) {
    res.status(502).json({
      error: 'Daemon does not support the usage analytics dashboard',
      code: 'usage_dashboard_unsupported',
    });
    return;
  }
  const status = (err as { status?: unknown }).status;
  const eBody = (err as { body?: unknown }).body as
    | { code?: unknown; error?: unknown; message?: unknown }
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
      error: humanError ?? 'Daemon rejected the usage dashboard request',
      code: typeof eBody?.code === 'string' ? eBody.code : 'daemon_rejected',
    });
    return;
  }
  if (status === 404) {
    res.status(502).json({
      error: 'Daemon does not support the usage analytics dashboard',
      code: 'usage_dashboard_unsupported',
    });
    return;
  }
  res
    .status(502)
    .json({ error: 'Daemon unavailable', code: 'daemon_unavailable' });
}

/**
 * GET /rc/usage/dashboard - aggregate local token-usage analytics dashboard
 * relayed from the daemon's `GET /usage/dashboard` (#329). Mounted at the
 * WRITE floor in `server.ts` (distinct from gateway-local SQLite
 * `GET /rc/usage`).
 */
export function createUsageDashboardRoute(
  daemon: UsageDashboardDaemon,
  deps: UsageDashboardRouteDeps = {},
): RequestHandler {
  return async (req, res) => {
    try {
      const rawRange = req.query.range;
      let range: DaemonUsageRange = 'today';
      if (rawRange !== undefined && rawRange !== '') {
        if (
          typeof rawRange !== 'string' ||
          !ALLOWED_USAGE_RANGES.includes(rawRange as DaemonUsageRange)
        ) {
          res.status(400).json({
            error: 'Invalid usage range',
            code: 'invalid_usage_range',
            allowed: [...ALLOWED_USAGE_RANGES],
          });
          return;
        }
        range = rawRange as DaemonUsageRange;
      }

      const rawDate = req.query.date;
      let date: string | undefined;
      if (rawDate !== undefined && rawDate !== '') {
        if (typeof rawDate !== 'string') {
          res.status(400).json({
            error: 'Invalid usage date',
            code: 'invalid_usage_date',
          });
          return;
        }
        const trimmedDate = rawDate.trim();
        if (range !== 'today') {
          res.status(400).json({
            error: 'date is only valid when range is today',
            code: 'invalid_usage_date',
          });
          return;
        }
        if (trimmedDate !== 'yesterday' && !isValidCalendarDate(trimmedDate)) {
          res.status(400).json({
            error: 'date must be "yesterday" or a valid YYYY-MM-DD date',
            code: 'invalid_usage_date',
          });
          return;
        }
        date = trimmedDate;
      }

      const rawHeatmapDays = req.query.heatmapDays;
      let heatmapDays = DEFAULT_HEATMAP_DAYS;
      if (rawHeatmapDays !== undefined && rawHeatmapDays !== '') {
        if (
          typeof rawHeatmapDays !== 'string' ||
          !/^-?\d+$/.test(rawHeatmapDays.trim())
        ) {
          res.status(400).json({
            error: 'heatmapDays must be an integer',
            code: 'invalid_heatmap_days',
          });
          return;
        }
        const parsed = Number.parseInt(rawHeatmapDays.trim(), 10);
        if (!Number.isSafeInteger(parsed)) {
          res.status(400).json({
            error: 'heatmapDays must be an integer',
            code: 'invalid_heatmap_days',
          });
          return;
        }
        heatmapDays = Math.min(
          MAX_HEATMAP_DAYS,
          Math.max(MIN_HEATMAP_DAYS, parsed),
        );
      }

      const rawRefresh = req.query.refresh;
      let refresh = false;
      if (rawRefresh !== undefined && rawRefresh !== '') {
        if (typeof rawRefresh !== 'string') {
          res.status(400).json({
            error: 'Invalid refresh flag',
            code: 'invalid_refresh',
          });
          return;
        }
        const normalized = rawRefresh.trim().toLowerCase();
        if (normalized === '1' || normalized === 'true') {
          refresh = true;
        } else if (normalized === '0' || normalized === 'false') {
          refresh = false;
        } else {
          res.status(400).json({
            error: 'refresh must be 1, true, 0, or false',
            code: 'invalid_refresh',
          });
          return;
        }
      }

      if (typeof daemon.usageDashboard !== 'function') {
        res.status(502).json({
          error: 'Daemon does not support the usage analytics dashboard',
          code: 'usage_dashboard_unsupported',
        });
        return;
      }

      try {
        const result = await daemon.usageDashboard({
          range,
          ...(date !== undefined ? { date } : {}),
          heatmapDays,
          ...(refresh ? { refresh: true } : {}),
        });
        res.status(200).json(result);
      } catch (err) {
        if (deps.audit && res.app?.locals && !res.app.locals.audit) {
          res.app.locals.audit = deps.audit;
        }
        usageDaemonError(err, res);
      }
    } catch {
      if (!res.headersSent) {
        res.status(500).json({
          error: 'Usage dashboard read failed',
          code: 'usage_dashboard_failed',
        });
      }
    }
  };
}
