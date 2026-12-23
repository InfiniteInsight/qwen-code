/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Workspace Git status, diff, branches, log, and worktrees routes (#324):
 *
 *   Read routes (WRITE floor):
 *     GET  /rc/workspace/git                    -> branch, dirty counts, ahead/behind
 *     GET  /rc/workspace/git/diff               -> changed files summary
 *     GET  /rc/workspace/git/diff/file          -> single-file unified diff hunks
 *     GET  /rc/workspace/git/branches           -> local, remote, tags, recent, head
 *     GET  /rc/workspace/git/log                -> commit history (search/all/paging)
 *     GET  /rc/workspace/git/log/commit         -> single commit details + files
 *     GET  /rc/workspace/git/worktrees          -> worktrees list
 *     GET  /rc/workspace/git/worktrees/status   -> single worktree status
 *     POST /rc/workspace/git/worktrees/statuses -> batch worktree statuses
 *
 *   Mutation routes (OWNER floor, audited):
 *     POST /rc/workspace/git/checkout           -> switch ref (optional stash/force)
 *     POST /rc/workspace/git/branch             -> create & checkout branch
 *     POST /rc/workspace/git/commit             -> commit staged or all changes
 *     POST /rc/workspace/git/pull               -> pull / fetch / rebase
 *     POST /rc/workspace/git/push               -> push (optional setUpstream/force)
 *     POST /rc/workspace/git/worktrees/remove   -> remove a non-main worktree
 */

import type { Request, RequestHandler, Response } from 'express';
import type {
  DaemonClient,
  DaemonGitLogOptions,
} from '@qwen-code/sdk/daemon';
import type { AuditRecorder } from '../auditLog.js';
import type {
  PrimaryWorkspaceGitClient,
  SessionDaemon,
} from '../daemonPool.js';
import {
  WorkspacePoolFullError,
  addWorkspaceGitRemoteOnPrimary,
  getWorkspaceGitWorktreeStatusOnPrimary,
  getWorkspaceGitWorktreeStatusesOnPrimary,
  listWorkspaceGitRemotesOnPrimary,
  listWorkspaceGitWorktreesOnPrimary,
  removeWorkspaceGitRemoteOnPrimary,
  removeWorkspaceGitWorktreeOnPrimary,
} from '../daemonPool.js';
import { workspacePoolFullBodyFromRes } from '../daemonHttpError.js';
import { relayDaemonAuthFailure } from './daemonAuth.js';
import {
  badRequest,
  jsonBody,
  parseWorkspaceTarget,
} from './workspaceFileWrites.js';

const SHA_RE = /^[0-9a-f]{7,40}$/i;
const NON_NEG_INT_RE = /^(0|[1-9]\d*)$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const PATH_FORBIDDEN_RE = /[\x00\r\n]/;
const MAX_LOG_LIMIT = 200;
const MAX_PATH_LENGTH = 4096;
const MAX_REF_LENGTH = 256;
const MAX_REMOTE_URL_LENGTH = 2048;
const REMOTE_NAME_WHITESPACE_RE = /\s/;
const MAX_SEARCH_LENGTH = 256;
const MAX_COMMIT_MESSAGE_LENGTH = 16_000;
const MAX_WORKTREE_STATUS_PATHS = 64;
const LONG_GIT_TIMEOUT_MS = 60_000;

export type WorkspaceGitDaemon = Pick<
  SessionDaemon,
  | 'getWorkspaceGitStatus'
  | 'getWorkspaceGitDiff'
  | 'getWorkspaceGitDiffFile'
  | 'getWorkspaceGitBranches'
  | 'getWorkspaceGitLog'
  | 'getWorkspaceGitCommitDetail'
  | 'listWorkspaceGitWorktrees'
  | 'getWorkspaceGitWorktreeStatus'
  | 'getWorkspaceGitWorktreeStatuses'
  | 'checkoutWorkspaceGitRef'
  | 'createWorkspaceGitBranch'
  | 'commitWorkspaceGit'
  | 'pullWorkspaceGit'
  | 'pushWorkspaceGit'
  | 'removeWorkspaceGitWorktree'
  | 'listWorkspaceGitRemotes'
  | 'addWorkspaceGitRemote'
  | 'removeWorkspaceGitRemote'
>;

export interface WorkspaceGitRoutes {
  status: RequestHandler;
  diff: RequestHandler;
  diffFile: RequestHandler;
  branches: RequestHandler;
  log: RequestHandler;
  commitDetail: RequestHandler;
  worktrees: RequestHandler;
  worktreeStatus: RequestHandler;
  worktreeStatuses: RequestHandler;
  checkout: RequestHandler;
  createBranch: RequestHandler;
  commit: RequestHandler;
  pull: RequestHandler;
  push: RequestHandler;
  removeWorktree: RequestHandler;
  remotes: RequestHandler;
  addRemote: RequestHandler;
  removeRemote: RequestHandler;
}

type BareGitClient = Pick<
  DaemonClient,
  | 'capabilities'
  | 'workspaceById'
  | 'workspaceByCwd'
  | 'workspaceGit'
  | 'workspaceGitDiff'
  | 'workspaceGitDiffFile'
  | 'workspaceGitBranches'
  | 'workspaceGitLog'
  | 'workspaceGitCommitDetail'
  | 'workspaceGitCheckout'
  | 'workspaceGitCreateBranch'
  | 'workspaceGitCommit'
  | 'workspaceGitPull'
  | 'workspaceGitPush'
>;

function asBareGitClient(daemon: WorkspaceGitDaemon): BareGitClient | null {
  const candidate = daemon as unknown as Partial<BareGitClient>;
  if (typeof candidate.workspaceGit === 'function') {
    return candidate as BareGitClient;
  }
  return null;
}

function asBarePrimaryWorktreeClient(
  daemon: WorkspaceGitDaemon,
): PrimaryWorkspaceGitClient | null {
  const candidate = daemon as unknown as Partial<PrimaryWorkspaceGitClient>;
  if (
    typeof candidate.capabilities === 'function' &&
    typeof candidate.workspaceById === 'function' &&
    typeof candidate.workspaceByCwd === 'function'
  ) {
    return candidate as PrimaryWorkspaceGitClient;
  }
  return null;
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

function parseRequiredPath(raw: unknown): string | null {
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

function parseOptionalPath(
  raw: unknown,
): { ok: true; value: string | undefined } | { ok: false } {
  if (raw === undefined || raw === '') return { ok: true, value: undefined };
  const parsed = parseRequiredPath(raw);
  return parsed === null ? { ok: false } : { ok: true, value: parsed };
}

function parseGitRef(raw: unknown, allowWhitespace = false): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_REF_LENGTH ||
    trimmed.startsWith('-') ||
    CONTROL_CHAR_RE.test(trimmed)
  ) {
    return null;
  }
  if (!allowWhitespace && /\s/.test(trimmed)) return null;
  return trimmed;
}

function parseOptionalBoolean(
  body: Record<string, unknown>,
  key: string,
  res: Response,
): { ok: true; value: boolean | undefined } | { ok: false } {
  if (!(key in body) || body[key] === undefined) {
    return { ok: true, value: undefined };
  }
  if (typeof body[key] !== 'boolean') {
    badRequest(res, `\`${key}\` must be a boolean`, `invalid_${key}`);
    return { ok: false };
  }
  return { ok: true, value: body[key] as boolean };
}

function parseOptionalNonNegInt(
  raw: unknown,
  max?: number,
): { ok: true; value: number | undefined } | { ok: false } {
  if (raw === undefined || raw === '') return { ok: true, value: undefined };
  if (typeof raw !== 'string' || !NON_NEG_INT_RE.test(raw)) {
    return { ok: false };
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || (max !== undefined && n > max)) {
    return { ok: false };
  }
  return { ok: true, value: n };
}

function unsupported(
  res: Response,
  message = 'Daemon does not support this workspace git route',
): void {
  res.status(502).json({
    error: message,
    code: 'workspace_git_unsupported',
  });
}

function sendWorkspaceGitError(res: Response, err: unknown): void {
  if (res.headersSent) return;
  if (err instanceof WorkspacePoolFullError) {
    res.status(503).json(workspacePoolFullBodyFromRes(res, err));
    return;
  }
  if (
    (err as { name?: unknown } | null)?.name === 'DaemonCapabilityMissingError'
  ) {
    unsupported(res, 'Daemon does not advertise a workspace for git operations');
    return;
  }
  if (relayDaemonAuthFailure(res, err, 'workspace_git')) return;
  const status = (err as { status?: unknown } | null)?.status;
  const rawBody = (err as { body?: unknown } | null)?.body;
  const body =
    rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
      ? (rawBody as Record<string, unknown>)
      : undefined;

  if (typeof status === 'number' && status >= 400 && status < 500) {
    const code =
      typeof body?.['code'] === 'string' && body['code'].length > 0
        ? body['code']
        : typeof body?.['error'] === 'string' &&
            /^[a-z0-9_]+$/.test(body['error'])
          ? body['error']
          : undefined;
    const message =
      typeof body?.['message'] === 'string' && body['message'].length > 0
        ? body['message']
        : typeof body?.['error'] === 'string' && body['error'].length > 0
          ? body['error']
          : 'Daemon rejected the git request';

    if (status === 404 && code === undefined) {
      unsupported(res);
      return;
    }
    res.status(status).json({
      ...(body ?? {}),
      error: message,
      code: code ?? 'daemon_rejected',
    });
    return;
  }

  res.status(502).json({
    error: 'Daemon unavailable',
    code: 'daemon_unavailable',
  });
}

export function createWorkspaceGitRoutes(
  daemon: WorkspaceGitDaemon,
  audit?: AuditRecorder,
): WorkspaceGitRoutes {
  const status: RequestHandler = async (req, res) => {
    const target = workspaceFromRequest(req);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }
    const wait = req.query['wait'] === '1' || req.query['wait'] === 'true';
    try {
      let result;
      if (typeof daemon.getWorkspaceGitStatus === 'function') {
        result = await daemon.getWorkspaceGitStatus({
          ...(wait ? { wait: true } : {}),
          ...(target.cwd !== undefined ? { workspaceCwd: target.cwd } : {}),
        });
      } else {
        const bare = asBareGitClient(daemon);
        if (!bare) {
          unsupported(res);
          return;
        }
        result =
          target.cwd !== undefined && typeof bare.workspaceByCwd === 'function'
            ? await bare
                .workspaceByCwd(target.cwd)
                .workspaceGit(wait ? { wait: true } : undefined)
            : await bare.workspaceGit(wait ? { wait: true } : undefined);
      }
      res.status(200).json(result);
    } catch (err) {
      sendWorkspaceGitError(res, err);
    }
  };

  const diff: RequestHandler = async (req, res) => {
    const target = workspaceFromRequest(req);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }
    try {
      let result;
      if (typeof daemon.getWorkspaceGitDiff === 'function') {
        result = await daemon.getWorkspaceGitDiff(
          target.cwd !== undefined ? { workspaceCwd: target.cwd } : undefined,
        );
      } else {
        const bare = asBareGitClient(daemon);
        if (!bare) {
          unsupported(res);
          return;
        }
        result =
          target.cwd !== undefined && typeof bare.workspaceByCwd === 'function'
            ? await bare.workspaceByCwd(target.cwd).workspaceGitDiff()
            : await bare.workspaceGitDiff();
      }
      res.status(200).json(result);
    } catch (err) {
      sendWorkspaceGitError(res, err);
    }
  };

  const diffFile: RequestHandler = async (req, res) => {
    const target = workspaceFromRequest(req);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }
    const filePath = parseRequiredPath(req.query['path']);
    if (!filePath) {
      badRequest(res, '`path` must be a non-empty file path', 'invalid_path');
      return;
    }
    const oldPath = parseOptionalPath(req.query['oldPath']);
    if (!oldPath.ok) {
      badRequest(res, '`oldPath` must be a valid file path', 'invalid_path');
      return;
    }
    try {
      let result;
      if (typeof daemon.getWorkspaceGitDiffFile === 'function') {
        result = await daemon.getWorkspaceGitDiffFile(
          filePath,
          oldPath.value,
          target.cwd !== undefined ? { workspaceCwd: target.cwd } : undefined,
        );
      } else {
        const bare = asBareGitClient(daemon);
        if (!bare) {
          unsupported(res);
          return;
        }
        result =
          target.cwd !== undefined && typeof bare.workspaceByCwd === 'function'
            ? await bare
                .workspaceByCwd(target.cwd)
                .workspaceGitDiffFile(filePath, oldPath.value)
            : await bare.workspaceGitDiffFile(filePath, oldPath.value);
      }
      res.status(200).json(result);
    } catch (err) {
      sendWorkspaceGitError(res, err);
    }
  };

  const branches: RequestHandler = async (req, res) => {
    const target = workspaceFromRequest(req);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }
    try {
      let result;
      if (typeof daemon.getWorkspaceGitBranches === 'function') {
        result = await daemon.getWorkspaceGitBranches(
          target.cwd !== undefined ? { workspaceCwd: target.cwd } : undefined,
        );
      } else {
        const bare = asBareGitClient(daemon);
        if (!bare) {
          unsupported(res);
          return;
        }
        result =
          target.cwd !== undefined && typeof bare.workspaceByCwd === 'function'
            ? await bare.workspaceByCwd(target.cwd).workspaceGitBranches()
            : await bare.workspaceGitBranches();
      }
      res.status(200).json(result);
    } catch (err) {
      sendWorkspaceGitError(res, err);
    }
  };

  const log: RequestHandler = async (req, res) => {
    const target = workspaceFromRequest(req);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }
    const limit = parseOptionalNonNegInt(req.query['limit'], MAX_LOG_LIMIT);
    if (!limit.ok || limit.value === 0) {
      badRequest(
        res,
        `\`limit\` must be an integer between 1 and ${MAX_LOG_LIMIT}`,
        'invalid_query',
      );
      return;
    }
    const skip = parseOptionalNonNegInt(req.query['skip']);
    if (!skip.ok) {
      badRequest(
        res,
        '`skip` must be a non-negative integer',
        'invalid_query',
      );
      return;
    }

    let range: string | undefined;
    if (req.query['range'] !== undefined && req.query['range'] !== '') {
      const parsed = parseGitRef(req.query['range']);
      if (!parsed) {
        badRequest(res, 'Invalid git revision range', 'invalid_range');
        return;
      }
      range = parsed;
    }

    const options: DaemonGitLogOptions = {};
    if (req.query['all'] === '1' || req.query['all'] === 'true') {
      options.all = true;
    }
    if (req.query['search'] !== undefined && req.query['search'] !== '') {
      if (
        typeof req.query['search'] !== 'string' ||
        req.query['search'].length > MAX_SEARCH_LENGTH ||
        CONTROL_CHAR_RE.test(req.query['search'])
      ) {
        badRequest(res, 'Invalid search query', 'invalid_query');
        return;
      }
      const trimmed = req.query['search'].trim();
      if (trimmed.length > 0) options.search = trimmed;
    }
    const hasOptions = options.all !== undefined || options.search !== undefined;

    try {
      let result;
      if (typeof daemon.getWorkspaceGitLog === 'function') {
        result = await daemon.getWorkspaceGitLog({
          ...(limit.value !== undefined ? { limit: limit.value } : {}),
          ...(skip.value !== undefined ? { skip: skip.value } : {}),
          ...(range !== undefined ? { range } : {}),
          ...(hasOptions ? { options } : {}),
          ...(target.cwd !== undefined ? { workspaceCwd: target.cwd } : {}),
        });
      } else {
        const bare = asBareGitClient(daemon);
        if (!bare) {
          unsupported(res);
          return;
        }
        result =
          target.cwd !== undefined && typeof bare.workspaceByCwd === 'function'
            ? await bare
                .workspaceByCwd(target.cwd)
                .workspaceGitLog(
                  limit.value,
                  skip.value,
                  undefined,
                  range,
                  hasOptions ? options : undefined,
                )
            : await bare.workspaceGitLog(
                limit.value,
                skip.value,
                range,
                hasOptions ? options : undefined,
              );
      }
      res.status(200).json(result);
    } catch (err) {
      sendWorkspaceGitError(res, err);
    }
  };

  const commitDetail: RequestHandler = async (req, res) => {
    const target = workspaceFromRequest(req);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }
    const sha =
      typeof req.query['sha'] === 'string' ? req.query['sha'].trim() : '';
    if (!SHA_RE.test(sha)) {
      badRequest(res, '`sha` must be a 7-40 hex commit SHA', 'invalid_sha');
      return;
    }
    try {
      let result;
      if (typeof daemon.getWorkspaceGitCommitDetail === 'function') {
        result = await daemon.getWorkspaceGitCommitDetail(
          sha,
          target.cwd !== undefined ? { workspaceCwd: target.cwd } : undefined,
        );
      } else {
        const bare = asBareGitClient(daemon);
        if (!bare) {
          unsupported(res);
          return;
        }
        result =
          target.cwd !== undefined && typeof bare.workspaceByCwd === 'function'
            ? await bare
                .workspaceByCwd(target.cwd)
                .workspaceGitCommitDetail(sha)
            : await bare.workspaceGitCommitDetail(sha);
      }
      res.status(200).json(result);
    } catch (err) {
      sendWorkspaceGitError(res, err);
    }
  };

  const worktrees: RequestHandler = async (req, res) => {
    const target = workspaceFromRequest(req);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }
    try {
      let result;
      if (typeof daemon.listWorkspaceGitWorktrees === 'function') {
        result = await daemon.listWorkspaceGitWorktrees(
          target.cwd !== undefined ? { workspaceCwd: target.cwd } : undefined,
        );
      } else {
        const bare = asBarePrimaryWorktreeClient(daemon);
        if (!bare) {
          unsupported(res);
          return;
        }
        result =
          target.cwd !== undefined
            ? await bare.workspaceByCwd(target.cwd).workspaceGitWorktrees()
            : await listWorkspaceGitWorktreesOnPrimary(bare);
      }
      res.status(200).json(result);
    } catch (err) {
      sendWorkspaceGitError(res, err);
    }
  };

  const worktreeStatus: RequestHandler = async (req, res) => {
    const target = workspaceFromRequest(req);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }
    const wtPath = parseRequiredPath(req.query['path']);
    if (!wtPath) {
      badRequest(
        res,
        '`path` must be a non-empty worktree path',
        'invalid_path',
      );
      return;
    }
    try {
      let result;
      if (typeof daemon.getWorkspaceGitWorktreeStatus === 'function') {
        result = await daemon.getWorkspaceGitWorktreeStatus(
          wtPath,
          target.cwd !== undefined ? { workspaceCwd: target.cwd } : undefined,
        );
      } else {
        const bare = asBarePrimaryWorktreeClient(daemon);
        if (!bare) {
          unsupported(res);
          return;
        }
        result =
          target.cwd !== undefined
            ? await bare
                .workspaceByCwd(target.cwd)
                .workspaceGitWorktreeStatus(wtPath)
            : await getWorkspaceGitWorktreeStatusOnPrimary(bare, wtPath);
      }
      res.status(200).json(result);
    } catch (err) {
      sendWorkspaceGitError(res, err);
    }
  };

  const worktreeStatuses: RequestHandler = async (req, res) => {
    const body = jsonBody(req);
    const target = workspaceFromRequest(req, body);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }
    const rawPaths = body['paths'];
    if (
      !Array.isArray(rawPaths) ||
      rawPaths.length === 0 ||
      rawPaths.length > MAX_WORKTREE_STATUS_PATHS
    ) {
      badRequest(
        res,
        `\`paths\` must be an array of 1 to ${MAX_WORKTREE_STATUS_PATHS} worktree paths`,
        'invalid_paths',
      );
      return;
    }
    const paths: string[] = [];
    for (const item of rawPaths) {
      const parsed = parseRequiredPath(item);
      if (!parsed) {
        badRequest(
          res,
          'Every item in `paths` must be a non-empty worktree path',
          'invalid_paths',
        );
        return;
      }
      paths.push(parsed);
    }
    try {
      let result;
      if (typeof daemon.getWorkspaceGitWorktreeStatuses === 'function') {
        result = await daemon.getWorkspaceGitWorktreeStatuses(
          paths,
          target.cwd !== undefined ? { workspaceCwd: target.cwd } : undefined,
        );
      } else {
        const bare = asBarePrimaryWorktreeClient(daemon);
        if (!bare) {
          unsupported(res);
          return;
        }
        result =
          target.cwd !== undefined
            ? await bare
                .workspaceByCwd(target.cwd)
                .workspaceGitWorktreeStatuses(paths)
            : await getWorkspaceGitWorktreeStatusesOnPrimary(bare, paths);
      }
      res.status(200).json(result);
    } catch (err) {
      sendWorkspaceGitError(res, err);
    }
  };

  const checkout: RequestHandler = async (req, res) => {
    const body = jsonBody(req);
    const target = workspaceFromRequest(req, body);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }
    const ref = parseGitRef(body['ref']);
    if (!ref) {
      badRequest(res, '`ref` must be a valid git ref', 'invalid_ref');
      return;
    }
    const stash = parseOptionalBoolean(body, 'stash', res);
    if (!stash.ok) return;
    const force = parseOptionalBoolean(body, 'force', res);
    if (!force.ok) return;

    const timeoutMs =
      stash.value || force.value ? LONG_GIT_TIMEOUT_MS : undefined;
    try {
      let result;
      if (typeof daemon.checkoutWorkspaceGitRef === 'function') {
        result = await daemon.checkoutWorkspaceGitRef(
          ref,
          {
            ...(stash.value !== undefined ? { stash: stash.value } : {}),
            ...(force.value !== undefined ? { force: force.value } : {}),
            ...(target.cwd !== undefined ? { workspaceCwd: target.cwd } : {}),
          },
          timeoutMs,
        );
      } else {
        const bare = asBareGitClient(daemon);
        if (!bare) {
          unsupported(res);
          return;
        }
        const opts = {
          ...(stash.value !== undefined ? { stash: stash.value } : {}),
          ...(force.value !== undefined ? { force: force.value } : {}),
        };
        result =
          target.cwd !== undefined && typeof bare.workspaceByCwd === 'function'
            ? await bare
                .workspaceByCwd(target.cwd)
                .workspaceGitCheckout(ref, undefined, undefined, opts, timeoutMs)
            : await bare.workspaceGitCheckout(ref, opts, timeoutMs);
      }
      void audit?.record({
        action: 'workspace_git_checkout',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        target: ref,
        detail: {
          branch: result.branch,
          detached: result.detached,
          ...(stash.value ? { stash: true } : {}),
          ...(force.value ? { force: true } : {}),
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });
      res.status(200).json(result);
    } catch (err) {
      sendWorkspaceGitError(res, err);
    }
  };

  const createBranch: RequestHandler = async (req, res) => {
    const body = jsonBody(req);
    const target = workspaceFromRequest(req, body);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }
    const name = parseGitRef(body['name']);
    if (!name) {
      badRequest(
        res,
        '`name` must be a valid git branch name',
        'invalid_branch_name',
      );
      return;
    }
    let startPoint: string | undefined;
    if (body['startPoint'] !== undefined && body['startPoint'] !== '') {
      const parsed = parseGitRef(body['startPoint']);
      if (!parsed) {
        badRequest(
          res,
          '`startPoint` must be a valid git ref',
          'invalid_start_point',
        );
        return;
      }
      startPoint = parsed;
    }
    try {
      let result;
      if (typeof daemon.createWorkspaceGitBranch === 'function') {
        result = await daemon.createWorkspaceGitBranch(
          name,
          startPoint,
          target.cwd !== undefined ? { workspaceCwd: target.cwd } : undefined,
        );
      } else {
        const bare = asBareGitClient(daemon);
        if (!bare) {
          unsupported(res);
          return;
        }
        result =
          target.cwd !== undefined && typeof bare.workspaceByCwd === 'function'
            ? await bare
                .workspaceByCwd(target.cwd)
                .workspaceGitCreateBranch(name, startPoint)
            : await bare.workspaceGitCreateBranch(name, startPoint);
      }
      void audit?.record({
        action: 'workspace_git_branch_created',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        target: name,
        detail: {
          ...(startPoint !== undefined ? { startPoint } : {}),
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });
      res.status(200).json(result);
    } catch (err) {
      sendWorkspaceGitError(res, err);
    }
  };

  const commit: RequestHandler = async (req, res) => {
    const body = jsonBody(req);
    const target = workspaceFromRequest(req, body);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }
    const rawMsg = body['message'];
    const message = typeof rawMsg === 'string' ? rawMsg.trim() : '';
    if (message.length === 0 || message.length > MAX_COMMIT_MESSAGE_LENGTH) {
      badRequest(
        res,
        '`message` must be a non-empty commit message within the length limit',
        'invalid_commit_message',
      );
      return;
    }
    const all = parseOptionalBoolean(body, 'all', res);
    if (!all.ok) return;

    try {
      let result;
      if (typeof daemon.commitWorkspaceGit === 'function') {
        result = await daemon.commitWorkspaceGit(message, {
          ...(all.value !== undefined ? { all: all.value } : {}),
          ...(target.cwd !== undefined ? { workspaceCwd: target.cwd } : {}),
        });
      } else {
        const bare = asBareGitClient(daemon);
        if (!bare) {
          unsupported(res);
          return;
        }
        const opts = all.value !== undefined ? { all: all.value } : undefined;
        result =
          target.cwd !== undefined && typeof bare.workspaceByCwd === 'function'
            ? await bare
                .workspaceByCwd(target.cwd)
                .workspaceGitCommit(message, opts)
            : await bare.workspaceGitCommit(message, opts);
      }
      void audit?.record({
        action: 'workspace_git_committed',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        target: result.sha,
        detail: {
          ...(all.value ? { all: true } : {}),
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });
      res.status(200).json(result);
    } catch (err) {
      sendWorkspaceGitError(res, err);
    }
  };

  const pull: RequestHandler = async (req, res) => {
    const body = jsonBody(req);
    const target = workspaceFromRequest(req, body);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }
    const rebase = parseOptionalBoolean(body, 'rebase', res);
    if (!rebase.ok) return;
    const fetchOnly = parseOptionalBoolean(body, 'fetchOnly', res);
    if (!fetchOnly.ok) return;
    const stash = parseOptionalBoolean(body, 'stash', res);
    if (!stash.ok) return;
    const force = parseOptionalBoolean(body, 'force', res);
    if (!force.ok) return;

    const timeoutMs =
      stash.value || force.value ? LONG_GIT_TIMEOUT_MS : undefined;
    try {
      let result;
      if (typeof daemon.pullWorkspaceGit === 'function') {
        result = await daemon.pullWorkspaceGit(
          {
            ...(rebase.value !== undefined ? { rebase: rebase.value } : {}),
            ...(fetchOnly.value !== undefined
              ? { fetchOnly: fetchOnly.value }
              : {}),
            ...(stash.value !== undefined ? { stash: stash.value } : {}),
            ...(force.value !== undefined ? { force: force.value } : {}),
            ...(target.cwd !== undefined ? { workspaceCwd: target.cwd } : {}),
          },
          timeoutMs,
        );
      } else {
        const bare = asBareGitClient(daemon);
        if (!bare) {
          unsupported(res);
          return;
        }
        const opts = {
          ...(rebase.value !== undefined ? { rebase: rebase.value } : {}),
          ...(fetchOnly.value !== undefined
            ? { fetchOnly: fetchOnly.value }
            : {}),
          ...(stash.value !== undefined ? { stash: stash.value } : {}),
          ...(force.value !== undefined ? { force: force.value } : {}),
        };
        result =
          target.cwd !== undefined && typeof bare.workspaceByCwd === 'function'
            ? await bare
                .workspaceByCwd(target.cwd)
                .workspaceGitPull(opts, undefined, timeoutMs)
            : await bare.workspaceGitPull(opts, timeoutMs);
      }
      void audit?.record({
        action: 'workspace_git_pulled',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        detail: {
          success: result.success,
          ...(rebase.value ? { rebase: true } : {}),
          ...(fetchOnly.value ? { fetchOnly: true } : {}),
          ...(stash.value ? { stash: true } : {}),
          ...(force.value ? { force: true } : {}),
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });
      res.status(200).json(result);
    } catch (err) {
      sendWorkspaceGitError(res, err);
    }
  };

  const push: RequestHandler = async (req, res) => {
    const body = jsonBody(req);
    const target = workspaceFromRequest(req, body);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }
    const setUpstream = parseOptionalBoolean(body, 'setUpstream', res);
    if (!setUpstream.ok) return;
    const force = parseOptionalBoolean(body, 'force', res);
    if (!force.ok) return;

    try {
      let result;
      if (typeof daemon.pushWorkspaceGit === 'function') {
        result = await daemon.pushWorkspaceGit({
          ...(setUpstream.value !== undefined
            ? { setUpstream: setUpstream.value }
            : {}),
          ...(force.value !== undefined ? { force: force.value } : {}),
          ...(target.cwd !== undefined ? { workspaceCwd: target.cwd } : {}),
        });
      } else {
        const bare = asBareGitClient(daemon);
        if (!bare) {
          unsupported(res);
          return;
        }
        const opts = {
          ...(setUpstream.value !== undefined
            ? { setUpstream: setUpstream.value }
            : {}),
          ...(force.value !== undefined ? { force: force.value } : {}),
        };
        result =
          target.cwd !== undefined && typeof bare.workspaceByCwd === 'function'
            ? await bare.workspaceByCwd(target.cwd).workspaceGitPush(opts)
            : await bare.workspaceGitPush(opts);
      }
      void audit?.record({
        action: 'workspace_git_pushed',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        detail: {
          success: result.success,
          ...(setUpstream.value ? { setUpstream: true } : {}),
          ...(force.value ? { force: true } : {}),
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });
      res.status(200).json(result);
    } catch (err) {
      sendWorkspaceGitError(res, err);
    }
  };

  const removeWorktree: RequestHandler = async (req, res) => {
    const body = jsonBody(req);
    const target = workspaceFromRequest(req, body);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }
    const wtPath = parseRequiredPath(body['path']);
    if (!wtPath) {
      badRequest(
        res,
        '`path` must be a non-empty worktree path',
        'invalid_path',
      );
      return;
    }
    const force = parseOptionalBoolean(body, 'force', res);
    if (!force.ok) return;

    try {
      let result;
      if (typeof daemon.removeWorkspaceGitWorktree === 'function') {
        result = await daemon.removeWorkspaceGitWorktree(wtPath, {
          ...(force.value !== undefined ? { force: force.value } : {}),
          ...(target.cwd !== undefined ? { workspaceCwd: target.cwd } : {}),
        });
      } else {
        const bare = asBarePrimaryWorktreeClient(daemon);
        if (!bare) {
          unsupported(res);
          return;
        }
        const opts = force.value !== undefined ? { force: force.value } : undefined;
        result =
          target.cwd !== undefined
            ? await bare
                .workspaceByCwd(target.cwd)
                .workspaceGitRemoveWorktree(wtPath, opts)
            : await removeWorkspaceGitWorktreeOnPrimary(bare, wtPath, opts);
      }
      void audit?.record({
        action: 'workspace_git_worktree_removed',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        target: wtPath,
        detail: {
          ...(force.value ? { force: true } : {}),
          ...(result.directoryRemains ? { directoryRemains: true } : {}),
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });
      res.status(200).json(result);
    } catch (err) {
      sendWorkspaceGitError(res, err);
    }
  };

  function parseRequiredRemoteName(raw: unknown): string | null {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (
      trimmed.length === 0 ||
      trimmed.length > MAX_REF_LENGTH ||
      CONTROL_CHAR_RE.test(trimmed) ||
      REMOTE_NAME_WHITESPACE_RE.test(trimmed)
    ) {
      return null;
    }
    return trimmed;
  }

  function parseRequiredRemoteUrl(raw: unknown): string | null {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (
      trimmed.length === 0 ||
      trimmed.length > MAX_REMOTE_URL_LENGTH ||
      CONTROL_CHAR_RE.test(trimmed)
    ) {
      return null;
    }
    return trimmed;
  }

  const remotes: RequestHandler = async (req, res) => {
    const target = workspaceFromRequest(req);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }
    try {
      let result;
      if (typeof daemon.listWorkspaceGitRemotes === 'function') {
        result = await daemon.listWorkspaceGitRemotes({
          ...(target.cwd !== undefined ? { workspaceCwd: target.cwd } : {}),
        });
      } else {
        const bare = asBarePrimaryWorktreeClient(daemon);
        if (!bare) {
          unsupported(res);
          return;
        }
        result =
          target.cwd !== undefined
            ? await bare.workspaceByCwd(target.cwd).workspaceGitRemotes()
            : await listWorkspaceGitRemotesOnPrimary(bare);
      }
      res.status(200).json(result);
    } catch (err) {
      sendWorkspaceGitError(res, err);
    }
  };

  const addRemote: RequestHandler = async (req, res) => {
    const body = jsonBody(req);
    const target = workspaceFromRequest(req, body);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }
    const name = parseRequiredRemoteName(body['name']);
    if (!name) {
      badRequest(
        res,
        '`name` must be a non-empty remote name without whitespace',
        'invalid_remote_name',
      );
      return;
    }
    const url = parseRequiredRemoteUrl(body['url']);
    if (!url) {
      badRequest(
        res,
        '`url` must be a non-empty remote URL',
        'invalid_remote_url',
      );
      return;
    }
    try {
      let result;
      if (typeof daemon.addWorkspaceGitRemote === 'function') {
        result = await daemon.addWorkspaceGitRemote(name, url, {
          ...(target.cwd !== undefined ? { workspaceCwd: target.cwd } : {}),
        });
      } else {
        const bare = asBarePrimaryWorktreeClient(daemon);
        if (!bare) {
          unsupported(res);
          return;
        }
        result =
          target.cwd !== undefined
            ? await bare
                .workspaceByCwd(target.cwd)
                .workspaceGitRemoteAdd(name, url)
            : await addWorkspaceGitRemoteOnPrimary(bare, name, url);
      }
      void audit?.record({
        action: 'workspace_git_remote_added',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        target: name,
        detail: {
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });
      res.status(200).json(result);
    } catch (err) {
      sendWorkspaceGitError(res, err);
    }
  };

  const removeRemote: RequestHandler = async (req, res) => {
    const body = jsonBody(req);
    const target = workspaceFromRequest(req, body);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }
    const name = parseRequiredRemoteName(body['name']);
    if (!name) {
      badRequest(
        res,
        '`name` must be a non-empty remote name without whitespace',
        'invalid_remote_name',
      );
      return;
    }
    try {
      let result;
      if (typeof daemon.removeWorkspaceGitRemote === 'function') {
        result = await daemon.removeWorkspaceGitRemote(name, {
          ...(target.cwd !== undefined ? { workspaceCwd: target.cwd } : {}),
        });
      } else {
        const bare = asBarePrimaryWorktreeClient(daemon);
        if (!bare) {
          unsupported(res);
          return;
        }
        result =
          target.cwd !== undefined
            ? await bare
                .workspaceByCwd(target.cwd)
                .workspaceGitRemoteRemove(name)
            : await removeWorkspaceGitRemoteOnPrimary(bare, name);
      }
      void audit?.record({
        action: 'workspace_git_remote_removed',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        target: name,
        detail: {
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });
      res.status(200).json(result);
    } catch (err) {
      sendWorkspaceGitError(res, err);
    }
  };

  return {
    status,
    diff,
    diffFile,
    branches,
    log,
    commitDetail,
    worktrees,
    worktreeStatus,
    worktreeStatuses,
    checkout,
    createBranch,
    commit,
    pull,
    push,
    removeWorktree,
    remotes,
    addRemote,
    removeRemote,
  };
}
