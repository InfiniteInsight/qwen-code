/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type { RequestHandler, Response } from 'express';
import {
  DaemonCapabilityMissingError,
  previewSessionBundle,
} from '@qwen-code/sdk/daemon';
import {
  UnknownSessionError,
  WorkspacePoolFullError,
  exportSessionBundleOnPrimary,
  importSessionBundleOnPrimary,
  type PrimaryWorkspaceDeleteClient,
  type SessionBundleExportResult,
  type SessionDaemon,
} from '../daemonPool.js';
import type { AuditRecorder } from '../auditLog.js';
import {
  asDaemonHttpError,
  daemonErrorBody,
  workspacePoolFullBodyFromRes,
} from '../daemonHttpError.js';
import { isValidSessionId } from '../sessions/chatsPath.js';

const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{1,128}$/;

function isBarePrimaryClient(v: unknown): v is PrimaryWorkspaceDeleteClient {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o['capabilities'] === 'function' &&
    typeof o['workspaceById'] === 'function' &&
    typeof o['workspaceByCwd'] === 'function'
  );
}

/**
 * Sanitize a bundle filename for Content-Disposition so header injection and
 * path traversal are impossible, always ending in `.zip`.
 */
function safeBundleFilename(
  raw: string | undefined,
  sessionId: string,
): string {
  const leaf = (raw ?? '')
    .split(/[/\\]/)
    .pop()
    ?.replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[._]+/, '')
    .slice(0, 120);
  const base = leaf && leaf.length > 0 ? leaf : `${sessionId}.zip`;
  return base.toLowerCase().endsWith('.zip') ? base : `${base}.zip`;
}

function hasZipMagic(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b;
}

function isCapabilityMissing(err: unknown): boolean {
  return (
    err instanceof DaemonCapabilityMissingError ||
    (err instanceof Error && err.name === 'DaemonCapabilityMissingError')
  );
}

function mapPortabilityError(
  res: Response,
  err: unknown,
  mode: 'export' | 'import',
): void {
  if (err instanceof UnknownSessionError) {
    res.status(409).json({
      error: 'Open this conversation before exporting its bundle',
      code: 'session_not_loaded',
    });
    return;
  }
  if (err instanceof WorkspacePoolFullError) {
    res.status(503).json(workspacePoolFullBodyFromRes(res, err));
    return;
  }
  if (isCapabilityMissing(err)) {
    res.status(502).json({
      error: 'Session bundle portability is not supported by this daemon',
      code: 'bundle_unsupported',
    });
    return;
  }
  const http = asDaemonHttpError(err);
  const body = daemonErrorBody(err);
  const code = typeof body?.['code'] === 'string' ? body['code'] : undefined;
  const message =
    typeof body?.['error'] === 'string' ? body['error'] : undefined;
  if (http?.status === 400) {
    res.status(400).json({
      error: message ?? 'Invalid session bundle request',
      code: code ?? 'invalid_bundle_request',
    });
    return;
  }
  if (http?.status === 403) {
    res.status(403).json({
      error: message ?? 'Workspace does not permit session bundle portability',
      code: code ?? 'unsupported_workspace',
    });
    return;
  }
  if (http?.status === 404) {
    if (body !== undefined) {
      res.status(404).json({
        error:
          message ??
          (mode === 'export' ? 'Session not found' : 'Workspace not found'),
        code:
          code ??
          (mode === 'export' ? 'session_not_found' : 'workspace_not_found'),
      });
      return;
    }
    res.status(502).json({
      error: 'Session bundle portability is not supported by this daemon',
      code: 'bundle_unsupported',
    });
    return;
  }
  if (http?.status === 409) {
    res.status(409).json({
      error: message ?? 'Workspace changed during bundle operation',
      code: code ?? 'workspace_changed',
    });
    return;
  }
  res
    .status(502)
    .json({ error: 'Daemon unavailable', code: 'daemon_unavailable' });
}

/**
 * GET /session/:id/bundle - export a resumable session ZIP bundle (#321).
 * WRITE scope, audited `session_bundle_exported` with `{ bytes, includeArtifacts }`.
 */
export function createSessionBundleExportRoute(
  daemon: Pick<SessionDaemon, 'exportSessionBundle'> &
    Partial<PrimaryWorkspaceDeleteClient>,
  audit?: AuditRecorder,
): RequestHandler {
  return async (req, res) => {
    const sessionId = req.params.id;
    if (!isValidSessionId(sessionId)) {
      res
        .status(404)
        .json({ error: 'Session not found', code: 'session_not_found' });
      return;
    }
    const rawInc = req.query['includeArtifacts'];
    const includeArtifacts = rawInc === '1' || rawInc === 'true';

    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.once('close', onClose);

    try {
      let bundle: SessionBundleExportResult;
      if (typeof daemon.exportSessionBundle === 'function') {
        bundle = await daemon.exportSessionBundle(sessionId, {
          includeArtifacts,
          signal: controller.signal,
        });
      } else if (isBarePrimaryClient(daemon)) {
        bundle = await exportSessionBundleOnPrimary(daemon, sessionId, {
          includeArtifacts,
          signal: controller.signal,
        });
      } else {
        res.status(502).json({
          error: 'Session bundle export is not supported by this daemon',
          code: 'bundle_unsupported',
        });
        return;
      }

      if (controller.signal.aborted || res.destroyed) return;

      const filename = safeBundleFilename(bundle.filename, sessionId);
      const buf = Buffer.from(
        bundle.bytes.buffer,
        bundle.bytes.byteOffset,
        bundle.bytes.byteLength,
      );
      void audit?.record({
        action: 'session_bundle_exported',
        actorTokenId: req.rcClient?.id,
        shareId: req.rcClient?.shareId,
        shareLabel: req.rcClient?.shareLabel,
        target: sessionId,
        detail: {
          bytes: buf.byteLength,
          includeArtifacts,
        },
      });
      res.status(200);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${filename}"`,
      );
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      if (bundle.summary) {
        const includedCount = bundle.summary.artifacts.filter(
          (a) => a.status === 'included',
        ).length;
        res.setHeader('X-Bundle-Artifact-Mode', bundle.summary.artifactMode);
        res.setHeader('X-Bundle-Artifacts-Included', String(includedCount));
        res.setHeader(
          'X-Bundle-Artifacts-Total',
          String(bundle.summary.artifacts.length),
        );
        const expose = [
          'Content-Disposition',
          'X-Bundle-Artifact-Mode',
          'X-Bundle-Artifacts-Included',
          'X-Bundle-Artifacts-Total',
        ];
        const prev = res.getHeader('Access-Control-Expose-Headers');
        res.setHeader(
          'Access-Control-Expose-Headers',
          prev ? `${String(prev)}, ${expose.join(', ')}` : expose.join(', '),
        );
      }
      res.send(buf);
    } catch (err) {
      if (controller.signal.aborted || res.destroyed) return;
      mapPortabilityError(res, err, 'export');
    } finally {
      res.off('close', onClose);
    }
  };
}

/**
 * POST /rc/sessions/import - import a resumable session ZIP bundle (#321).
 * OWNER scope, audited `session_bundle_imported`.
 */
export function createSessionBundleImportRoute(
  daemon: Pick<SessionDaemon, 'importSessionBundle'> &
    Partial<PrimaryWorkspaceDeleteClient>,
  audit?: AuditRecorder,
): RequestHandler {
  return async (req, res) => {
    const rawBody = req.body;
    const bytes =
      rawBody instanceof Uint8Array
        ? rawBody
        : Buffer.isBuffer(rawBody)
          ? rawBody
          : undefined;
    if (!bytes || !hasZipMagic(bytes)) {
      res.status(400).json({
        error: 'Expected a valid non-empty ZIP archive payload',
        code: 'invalid_bundle_zip',
      });
      return;
    }

    const rawIdem = req.header('idempotency-key')?.trim();
    if (
      rawIdem !== undefined &&
      rawIdem.length > 0 &&
      !IDEMPOTENCY_KEY_RE.test(rawIdem)
    ) {
      res.status(400).json({
        error: 'Invalid Idempotency-Key header',
        code: 'invalid_idempotency_key',
      });
      return;
    }
    const idempotencyKey =
      rawIdem && rawIdem.length > 0 ? rawIdem : randomUUID();

    const queryWorkspace =
      typeof req.query['workspace'] === 'string' &&
      req.query['workspace'].trim()
        ? req.query['workspace'].trim()
        : undefined;
    const headerWorkspace = req.header('x-workspace-cwd')?.trim() || undefined;
    const workspaceCwd = queryWorkspace ?? headerWorkspace;

    const rawFilename =
      (typeof req.query['filename'] === 'string'
        ? req.query['filename']
        : undefined) ?? req.header('x-filename');
    const filename = safeBundleFilename(rawFilename, 'session-import');

    const rawIncQuery = req.query['includeArtifacts'];
    const rawIncHeader = req.header('x-include-artifacts')?.trim().toLowerCase();
    const includeArtifacts =
      rawIncQuery === '1' ||
      rawIncQuery === 'true' ||
      rawIncHeader === '1' ||
      rawIncHeader === 'true';

    const rawIdPolicy =
      (typeof req.query['idPolicy'] === 'string' &&
      req.query['idPolicy'].trim().length > 0
        ? req.query['idPolicy'].trim()
        : undefined) ??
      (req.header('x-id-policy')?.trim() || undefined);
    if (
      rawIdPolicy !== undefined &&
      rawIdPolicy !== 'preserve' &&
      rawIdPolicy !== 'regenerate'
    ) {
      res.status(400).json({
        error: 'Invalid idPolicy (expected preserve or regenerate)',
        code: 'invalid_id_policy',
      });
      return;
    }
    const idPolicy: 'preserve' | 'regenerate' = rawIdPolicy ?? 'regenerate';

    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.once('close', onClose);

    try {
      let receipt: unknown;
      if (typeof daemon.importSessionBundle === 'function') {
        receipt = await daemon.importSessionBundle(bytes, {
          filename,
          idempotencyKey,
          workspaceCwd,
          includeArtifacts,
          idPolicy,
          signal: controller.signal,
        });
      } else if (isBarePrimaryClient(daemon)) {
        receipt = await importSessionBundleOnPrimary(daemon, bytes, {
          filename,
          idempotencyKey,
          workspaceCwd,
          includeArtifacts,
          idPolicy,
          signal: controller.signal,
        });
      } else {
        res.status(502).json({
          error: 'Session bundle import is not supported by this daemon',
          code: 'bundle_unsupported',
        });
        return;
      }

      if (controller.signal.aborted || res.destroyed) return;

      const rObj =
        receipt && typeof receipt === 'object'
          ? (receipt as Record<string, unknown>)
          : undefined;
      void audit?.record({
        action: 'session_bundle_imported',
        actorTokenId: req.rcClient?.id,
        target:
          typeof rObj?.['sessionId'] === 'string'
            ? rObj['sessionId']
            : undefined,
        detail: {
          bytes: bytes.byteLength,
          status:
            typeof rObj?.['status'] === 'string' ? rObj['status'] : 'unknown',
          includeArtifacts,
        },
      });
      res.status(200).json(receipt);
    } catch (err) {
      if (controller.signal.aborted || res.destroyed) return;
      mapPortabilityError(res, err, 'import');
    } finally {
      res.off('close', onClose);
    }
  };
}

/**
 * POST /rc/sessions/import/preview - inspect manifest.json in a portable
 * session ZIP bundle before importing (#334). OWNER scope.
 */
export function createSessionBundlePreviewRoute(): RequestHandler {
  return async (req, res) => {
    const rawBody = req.body;
    const bytes =
      rawBody instanceof Uint8Array
        ? rawBody
        : Buffer.isBuffer(rawBody)
          ? rawBody
          : undefined;
    if (!bytes || !hasZipMagic(bytes)) {
      res.status(400).json({
        error: 'Expected a valid non-empty ZIP archive payload',
        code: 'invalid_bundle',
      });
      return;
    }

    try {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const summary = await previewSessionBundle(
        new Blob([copy], { type: 'application/zip' }),
      );
      res.status(200).json(summary);
    } catch (err) {
      res.status(400).json({
        error:
          err instanceof Error && err.message
            ? err.message
            : 'Invalid or unsupported session bundle',
        code: 'invalid_bundle',
      });
    }
  };
}
