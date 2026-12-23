/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * GitHub PR triage, inline merge, and autofix fleet control routes (#320):
 *
 *   GET  /rc/prs                              -> workspace PR list
 *   GET  /rc/prs/:number/decision             -> PR decision / checks / verification
 *   GET  /rc/prs/:number/merge-info           -> mergeability & allowed merge methods
 *   POST /rc/prs/:number/merge                -> merge PR (audited)
 *   POST /rc/prs/:number/auto-merge           -> enable auto-merge (audited)
 *   POST /rc/prs/:number/auto-merge/disable   -> disable auto-merge (audited)
 *   POST /rc/prs/:number/update-branch        -> update PR branch (audited)
 *   POST /rc/prs/:number/rerun-failed-checks  -> rerun failed workflow checks (audited)
 *   GET  /rc/prs/fleet                        -> autofix PR fleet snapshot
 *   POST /rc/prs/fleet/pause                  -> pause autofix PR fleet (audited)
 *   POST /rc/prs/fleet/resume                 -> resume autofix PR fleet (audited)
 */

import type { Request, RequestHandler, Response } from 'express';
import type {
  DaemonGitHubPullRequestsQuery,
  DaemonSessionPrMergeMethod,
  DaemonWorkspacePrReviewEvent,
  DaemonWorkspacePrStateAction,
} from '@qwen-code/sdk/daemon';
import type { AuditRecorder } from '../auditLog.js';
import type {
  PrimaryWorkspacePrClient,
  SessionDaemon,
  WorkspacePullRequestMergeInput,
  WorkspacePullRequestRerunInput,
  WorkspacePullRequestUpdateBranchInput,
} from '../daemonPool.js';
import {
  WorkspacePoolFullError,
  changeWorkspacePullRequestStateOnPrimary,
  createWorkspacePullRequestCommentOnPrimary,
  disableWorkspacePullRequestAutoMergeOnPrimary,
  dismissWorkspacePullRequestReviewOnPrimary,
  enableWorkspacePullRequestAutoMergeOnPrimary,
  getWorkspacePullRequestDecisionOnPrimary,
  getWorkspacePullRequestDiscussionOnPrimary,
  getWorkspacePullRequestMergeInfoOnPrimary,
  listWorkspacePullRequestBlockingReviewsOnPrimary,
  listWorkspacePullRequestsOnPrimary,
  mergeWorkspacePullRequestOnPrimary,
  rerunWorkspacePullRequestFailedChecksOnPrimary,
  submitWorkspacePullRequestReviewOnPrimary,
  updateWorkspacePullRequestBranchOnPrimary,
  updateWorkspacePullRequestLabelsOnPrimary,
} from '../daemonPool.js';
import { workspacePoolFullBodyFromRes } from '../daemonHttpError.js';
import { relayDaemonAuthFailure } from './daemonAuth.js';
import {
  badRequest,
  jsonBody,
  parseWorkspaceTarget,
} from './workspaceFileWrites.js';

const PR_NUMBER_RE = /^[1-9]\d*$/;
const SHA_RE = /^[0-9a-f]{7,64}$/i;
const RUN_ID_RE = /^[1-9]\d{0,19}$/;
const REVIEW_ID_RE = /^[1-9]\d{0,24}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MERGE_METHODS = new Set<DaemonSessionPrMergeMethod>([
  'merge',
  'squash',
  'rebase',
]);
const REVIEW_EVENTS = new Set<DaemonWorkspacePrReviewEvent>([
  'APPROVE',
  'REQUEST_CHANGES',
  'COMMENT',
]);
const PR_STATE_ACTIONS = new Set<DaemonWorkspacePrStateAction>([
  'close',
  'reopen',
  'ready',
  'draft',
]);
const PR_STATES = new Set(['open', 'closed', 'merged', 'all']);
const MAX_COMMIT_TITLE_LENGTH = 512;
const MAX_COMMIT_MESSAGE_LENGTH = 16_000;
const MAX_COMMENT_BODY_LENGTH = 65_536;
const MAX_REVIEW_BODY_LENGTH = 8_000;
const MAX_DISMISS_MESSAGE_LENGTH = 1_000;
const MAX_CURSOR_LENGTH = 256;
const MAX_LABEL_NAME_LENGTH = 50;
const MAX_LABELS_PER_ARRAY = 20;
const MAX_RUN_IDS = 10;

export type PrTriageDaemon = Pick<
  SessionDaemon,
  | 'listWorkspacePullRequests'
  | 'getWorkspacePullRequestDecision'
  | 'getWorkspacePullRequestDiscussion'
  | 'createWorkspacePullRequestComment'
  | 'submitWorkspacePullRequestReview'
  | 'changeWorkspacePullRequestState'
  | 'updateWorkspacePullRequestLabels'
  | 'listWorkspacePullRequestBlockingReviews'
  | 'dismissWorkspacePullRequestReview'
  | 'getWorkspacePullRequestMergeInfo'
  | 'mergeWorkspacePullRequest'
  | 'enableWorkspacePullRequestAutoMerge'
  | 'disableWorkspacePullRequestAutoMerge'
  | 'updateWorkspacePullRequestBranch'
  | 'rerunWorkspacePullRequestFailedChecks'
  | 'getAutofixPrFleet'
  | 'pauseAutofixPrFleet'
  | 'resumeAutofixPrFleet'
>;

export interface PrTriageRoutes {
  list: RequestHandler;
  decision: RequestHandler;
  discussion: RequestHandler;
  createComment: RequestHandler;
  submitReview: RequestHandler;
  changeState: RequestHandler;
  updateLabels: RequestHandler;
  blockingReviews: RequestHandler;
  dismissReview: RequestHandler;
  mergeInfo: RequestHandler;
  merge: RequestHandler;
  enableAutoMerge: RequestHandler;
  disableAutoMerge: RequestHandler;
  updateBranch: RequestHandler;
  rerunFailedChecks: RequestHandler;
  fleetStatus: RequestHandler;
  fleetPause: RequestHandler;
  fleetResume: RequestHandler;
}

function parsePrNumber(raw: unknown): number | null {
  if (typeof raw !== 'string' || !PR_NUMBER_RE.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function asBarePrClient(
  daemon: PrTriageDaemon,
): PrimaryWorkspacePrClient | null {
  const candidate = daemon as unknown as Partial<PrimaryWorkspacePrClient>;
  if (
    typeof candidate.capabilities === 'function' &&
    typeof candidate.workspaceById === 'function' &&
    typeof candidate.workspaceByCwd === 'function' &&
    typeof candidate.workspaceJsonRequest === 'function'
  ) {
    return candidate as PrimaryWorkspacePrClient;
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

function parseOptionalRepo(
  req: Request,
  body?: Record<string, unknown>,
): { ok: true; repo: string | undefined } | { ok: false } {
  const raw =
    body && body['repo'] !== undefined ? body['repo'] : req.query['repo'];
  if (raw === undefined || raw === '') return { ok: true, repo: undefined };
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length > 0 && trimmed.length <= 256) {
      return { ok: true, repo: trimmed };
    }
  }
  return { ok: false };
}

function parseOptionalSha(
  body: Record<string, unknown>,
): { ok: true; sha: string | undefined } | { ok: false } {
  const raw =
    body['expectedHeadSha'] !== undefined
      ? body['expectedHeadSha']
      : body['sha'];
  if (raw === undefined || raw === '') return { ok: true, sha: undefined };
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (SHA_RE.test(trimmed)) return { ok: true, sha: trimmed };
  }
  return { ok: false };
}

function parseMergeBody(
  body: Record<string, unknown>,
  res: Response,
): WorkspacePullRequestMergeInput | null {
  const input: WorkspacePullRequestMergeInput = {};

  if (body['method'] !== undefined) {
    if (
      typeof body['method'] !== 'string' ||
      !MERGE_METHODS.has(body['method'] as DaemonSessionPrMergeMethod)
    ) {
      badRequest(
        res,
        '`method` must be "merge", "squash", or "rebase"',
        'invalid_merge_method',
      );
      return null;
    }
    input.method = body['method'] as DaemonSessionPrMergeMethod;
  }

  const sha = parseOptionalSha(body);
  if (!sha.ok) {
    badRequest(res, '`sha` must be a valid hex commit SHA', 'invalid_sha');
    return null;
  }
  if (sha.sha !== undefined) input.expectedHeadSha = sha.sha;

  if (body['commitTitle'] !== undefined) {
    if (
      typeof body['commitTitle'] !== 'string' ||
      body['commitTitle'].length > MAX_COMMIT_TITLE_LENGTH
    ) {
      badRequest(
        res,
        '`commitTitle` must be a string within length limit',
        'invalid_commit_title',
      );
      return null;
    }
    const trimmed = body['commitTitle'].trim();
    if (trimmed.length > 0) input.commitTitle = trimmed;
  }

  if (body['commitMessage'] !== undefined) {
    if (
      typeof body['commitMessage'] !== 'string' ||
      body['commitMessage'].length > MAX_COMMIT_MESSAGE_LENGTH
    ) {
      badRequest(
        res,
        '`commitMessage` must be a string within length limit',
        'invalid_commit_message',
      );
      return null;
    }
    input.commitMessage = body['commitMessage'];
  }

  return input;
}

function sendPrTriageError(
  res: Response,
  err: unknown,
  unsupportedCode = 'pr_triage_unsupported',
): void {
  if (res.headersSent) return;
  if (err instanceof WorkspacePoolFullError) {
    res.status(503).json(workspacePoolFullBodyFromRes(res, err));
    return;
  }
  if (
    (err as { name?: unknown } | null)?.name === 'DaemonCapabilityMissingError'
  ) {
    res.status(502).json({
      error: 'Daemon does not advertise a workspace for PR triage',
      code: unsupportedCode,
    });
    return;
  }
  if (relayDaemonAuthFailure(res, err, 'pr_triage')) return;
  const status = (err as { status?: unknown } | null)?.status;
  const body = (err as { body?: unknown } | null)?.body as
    | { error?: unknown; code?: unknown }
    | undefined;
  const code = typeof body?.code === 'string' ? body.code : undefined;
  const message = typeof body?.error === 'string' ? body.error : undefined;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    if (status === 404 && code === undefined) {
      res.status(502).json({
        error: 'Daemon does not support this PR triage route',
        code: unsupportedCode,
      });
      return;
    }
    res.status(status).json({
      error: message ?? 'Daemon rejected the PR triage request',
      code: code ?? 'daemon_rejected',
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
  code = 'pr_triage_unsupported',
  message = 'Daemon does not support PR triage',
): void {
  res.status(502).json({ error: message, code });
}

export function createPrTriageRoutes(
  daemon: PrTriageDaemon,
  audit?: AuditRecorder,
): PrTriageRoutes {
  const list: RequestHandler = async (req, res) => {
    const target = workspaceFromRequest(req);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }

    const query: DaemonGitHubPullRequestsQuery = {};
    if (req.query['state'] !== undefined && req.query['state'] !== '') {
      if (
        typeof req.query['state'] !== 'string' ||
        !PR_STATES.has(req.query['state'])
      ) {
        badRequest(
          res,
          '`state` must be open, closed, merged, or all',
          'invalid_query',
        );
        return;
      }
      query.state = req.query[
        'state'
      ] as DaemonGitHubPullRequestsQuery['state'];
    }
    if (typeof req.query['author'] === 'string' && req.query['author'].trim()) {
      query.author = req.query['author'].trim();
    }
    if (typeof req.query['search'] === 'string' && req.query['search'].trim()) {
      query.search = req.query['search'].trim();
    }
    if (req.query['limit'] !== undefined && req.query['limit'] !== '') {
      const rawLimit = String(req.query['limit']);
      if (!PR_NUMBER_RE.test(rawLimit)) {
        badRequest(res, '`limit` must be a positive integer', 'invalid_query');
        return;
      }
      query.limit = Number(rawLimit);
    }
    if (req.query['refresh'] === '1' || req.query['refresh'] === 'true') {
      query.refresh = true;
    }

    try {
      let result;
      if (typeof daemon.listWorkspacePullRequests === 'function') {
        result = await daemon.listWorkspacePullRequests({
          ...query,
          ...(target.cwd !== undefined ? { workspaceCwd: target.cwd } : {}),
        });
      } else {
        const bare = asBarePrClient(daemon);
        if (!bare) {
          unsupported(res);
          return;
        }
        result = await listWorkspacePullRequestsOnPrimary(bare, query);
      }
      res.status(200).json(result);
    } catch (err) {
      sendPrTriageError(res, err);
    }
  };

  const decision: RequestHandler = async (req, res) => {
    const prNumber = parsePrNumber(req.params['number']);
    if (prNumber === null) {
      badRequest(
        res,
        'PR number must be a positive integer',
        'invalid_pr_number',
      );
      return;
    }
    const target = workspaceFromRequest(req);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }
    const repo = parseOptionalRepo(req);
    if (!repo.ok) {
      badRequest(res, 'Invalid repo selector', 'invalid_repo');
      return;
    }
    const refresh =
      req.query['refresh'] === '1' || req.query['refresh'] === 'true';

    try {
      let result;
      if (typeof daemon.getWorkspacePullRequestDecision === 'function') {
        result = await daemon.getWorkspacePullRequestDecision(prNumber, {
          ...(refresh ? { refresh: true } : {}),
          ...(repo.repo !== undefined ? { repo: repo.repo } : {}),
          ...(target.cwd !== undefined ? { workspaceCwd: target.cwd } : {}),
        });
      } else {
        const bare = asBarePrClient(daemon);
        if (!bare) {
          unsupported(res);
          return;
        }
        result = await getWorkspacePullRequestDecisionOnPrimary(
          bare,
          prNumber,
          {
            ...(refresh ? { refresh: true } : {}),
            ...(repo.repo !== undefined ? { repo: repo.repo } : {}),
          },
        );
      }
      res.status(200).json(result);
    } catch (err) {
      sendPrTriageError(res, err);
    }
  };

  const mergeInfo: RequestHandler = async (req, res) => {
    const prNumber = parsePrNumber(req.params['number']);
    if (prNumber === null) {
      badRequest(
        res,
        'PR number must be a positive integer',
        'invalid_pr_number',
      );
      return;
    }
    const target = workspaceFromRequest(req);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }
    const repo = parseOptionalRepo(req);
    if (!repo.ok) {
      badRequest(res, 'Invalid repo selector', 'invalid_repo');
      return;
    }

    try {
      let result;
      if (typeof daemon.getWorkspacePullRequestMergeInfo === 'function') {
        result = await daemon.getWorkspacePullRequestMergeInfo(prNumber, {
          ...(repo.repo !== undefined ? { repo: repo.repo } : {}),
          ...(target.cwd !== undefined ? { workspaceCwd: target.cwd } : {}),
        });
      } else {
        const bare = asBarePrClient(daemon);
        if (!bare) {
          unsupported(res);
          return;
        }
        result = await getWorkspacePullRequestMergeInfoOnPrimary(
          bare,
          prNumber,
          {
            ...(repo.repo !== undefined ? { repo: repo.repo } : {}),
          },
        );
      }
      res.status(200).json(result);
    } catch (err) {
      sendPrTriageError(res, err);
    }
  };

  const merge: RequestHandler = async (req, res) => {
    const prNumber = parsePrNumber(req.params['number']);
    if (prNumber === null) {
      badRequest(
        res,
        'PR number must be a positive integer',
        'invalid_pr_number',
      );
      return;
    }
    const body = jsonBody(req);
    const target = workspaceFromRequest(req, body);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }
    const repo = parseOptionalRepo(req, body);
    if (!repo.ok) {
      badRequest(res, 'Invalid repo selector', 'invalid_repo');
      return;
    }
    const input = parseMergeBody(body, res);
    if (!input) return;
    if (repo.repo !== undefined) input.repo = repo.repo;

    try {
      let result;
      if (typeof daemon.mergeWorkspacePullRequest === 'function') {
        result = await daemon.mergeWorkspacePullRequest(prNumber, input, {
          ...(repo.repo !== undefined ? { repo: repo.repo } : {}),
          ...(target.cwd !== undefined ? { workspaceCwd: target.cwd } : {}),
        });
      } else {
        const bare = asBarePrClient(daemon);
        if (!bare) {
          unsupported(res);
          return;
        }
        result = await mergeWorkspacePullRequestOnPrimary(
          bare,
          prNumber,
          input,
          {
            ...(repo.repo !== undefined ? { repo: repo.repo } : {}),
          },
        );
      }
      void audit?.record({
        action: 'pr_merged',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        target: String(prNumber),
        detail: {
          method: result.method,
          merged: result.merged,
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });
      res.status(200).json(result);
    } catch (err) {
      sendPrTriageError(res, err);
    }
  };

  const enableAutoMerge: RequestHandler = async (req, res) => {
    const prNumber = parsePrNumber(req.params['number']);
    if (prNumber === null) {
      badRequest(
        res,
        'PR number must be a positive integer',
        'invalid_pr_number',
      );
      return;
    }
    const body = jsonBody(req);
    const target = workspaceFromRequest(req, body);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }
    const repo = parseOptionalRepo(req, body);
    if (!repo.ok) {
      badRequest(res, 'Invalid repo selector', 'invalid_repo');
      return;
    }
    const input = parseMergeBody(body, res);
    if (!input) return;
    if (repo.repo !== undefined) input.repo = repo.repo;

    try {
      let result;
      if (typeof daemon.enableWorkspacePullRequestAutoMerge === 'function') {
        result = await daemon.enableWorkspacePullRequestAutoMerge(
          prNumber,
          input,
          {
            ...(repo.repo !== undefined ? { repo: repo.repo } : {}),
            ...(target.cwd !== undefined ? { workspaceCwd: target.cwd } : {}),
          },
        );
      } else {
        const bare = asBarePrClient(daemon);
        if (!bare) {
          unsupported(res);
          return;
        }
        result = await enableWorkspacePullRequestAutoMergeOnPrimary(
          bare,
          prNumber,
          input,
          { ...(repo.repo !== undefined ? { repo: repo.repo } : {}) },
        );
      }
      void audit?.record({
        action: 'pr_auto_merge_enabled',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        target: String(prNumber),
        detail: {
          method: result.method,
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });
      res.status(200).json(result);
    } catch (err) {
      sendPrTriageError(res, err);
    }
  };

  const disableAutoMerge: RequestHandler = async (req, res) => {
    const prNumber = parsePrNumber(req.params['number']);
    if (prNumber === null) {
      badRequest(
        res,
        'PR number must be a positive integer',
        'invalid_pr_number',
      );
      return;
    }
    const body = jsonBody(req);
    const target = workspaceFromRequest(req, body);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }
    const repo = parseOptionalRepo(req, body);
    if (!repo.ok) {
      badRequest(res, 'Invalid repo selector', 'invalid_repo');
      return;
    }

    try {
      let result;
      if (typeof daemon.disableWorkspacePullRequestAutoMerge === 'function') {
        result = await daemon.disableWorkspacePullRequestAutoMerge(prNumber, {
          ...(repo.repo !== undefined ? { repo: repo.repo } : {}),
          ...(target.cwd !== undefined ? { workspaceCwd: target.cwd } : {}),
        });
      } else {
        const bare = asBarePrClient(daemon);
        if (!bare) {
          unsupported(res);
          return;
        }
        result = await disableWorkspacePullRequestAutoMergeOnPrimary(
          bare,
          prNumber,
          { ...(repo.repo !== undefined ? { repo: repo.repo } : {}) },
        );
      }
      void audit?.record({
        action: 'pr_auto_merge_disabled',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        target: String(prNumber),
        detail: {
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });
      res.status(200).json(result);
    } catch (err) {
      sendPrTriageError(res, err);
    }
  };

  const updateBranch: RequestHandler = async (req, res) => {
    const prNumber = parsePrNumber(req.params['number']);
    if (prNumber === null) {
      badRequest(
        res,
        'PR number must be a positive integer',
        'invalid_pr_number',
      );
      return;
    }
    const body = jsonBody(req);
    const target = workspaceFromRequest(req, body);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }
    const repo = parseOptionalRepo(req, body);
    if (!repo.ok) {
      badRequest(res, 'Invalid repo selector', 'invalid_repo');
      return;
    }
    const sha = parseOptionalSha(body);
    if (!sha.ok) {
      badRequest(res, '`sha` must be a valid hex commit SHA', 'invalid_sha');
      return;
    }
    const input: WorkspacePullRequestUpdateBranchInput = {
      ...(sha.sha !== undefined ? { expectedHeadSha: sha.sha } : {}),
      ...(repo.repo !== undefined ? { repo: repo.repo } : {}),
    };

    try {
      let result;
      if (typeof daemon.updateWorkspacePullRequestBranch === 'function') {
        result = await daemon.updateWorkspacePullRequestBranch(
          prNumber,
          input,
          {
            ...(repo.repo !== undefined ? { repo: repo.repo } : {}),
            ...(target.cwd !== undefined ? { workspaceCwd: target.cwd } : {}),
          },
        );
      } else {
        const bare = asBarePrClient(daemon);
        if (!bare) {
          unsupported(res);
          return;
        }
        result = await updateWorkspacePullRequestBranchOnPrimary(
          bare,
          prNumber,
          input,
          { ...(repo.repo !== undefined ? { repo: repo.repo } : {}) },
        );
      }
      void audit?.record({
        action: 'pr_branch_updated',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        target: String(prNumber),
        detail: {
          updated: result.updated,
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });
      res.status(200).json(result);
    } catch (err) {
      sendPrTriageError(res, err);
    }
  };

  const rerunFailedChecks: RequestHandler = async (req, res) => {
    const prNumber = parsePrNumber(req.params['number']);
    if (prNumber === null) {
      badRequest(
        res,
        'PR number must be a positive integer',
        'invalid_pr_number',
      );
      return;
    }
    const body = jsonBody(req);
    const target = workspaceFromRequest(req, body);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }
    const repo = parseOptionalRepo(req, body);
    if (!repo.ok) {
      badRequest(res, 'Invalid repo selector', 'invalid_repo');
      return;
    }
    const sha = parseOptionalSha(body);
    if (!sha.ok) {
      badRequest(res, '`sha` must be a valid hex commit SHA', 'invalid_sha');
      return;
    }

    let runIds: string[] | undefined;
    if (body['runIds'] !== undefined) {
      if (
        !Array.isArray(body['runIds']) ||
        body['runIds'].length === 0 ||
        body['runIds'].length > MAX_RUN_IDS
      ) {
        badRequest(
          res,
          `\`runIds\` must be a non-empty array of at most ${MAX_RUN_IDS} run ids`,
          'invalid_run_ids',
        );
        return;
      }
      const parsed: string[] = [];
      for (const item of body['runIds']) {
        if (typeof item !== 'string' || !RUN_ID_RE.test(item.trim())) {
          badRequest(
            res,
            '`runIds` must contain positive numeric workflow run ids',
            'invalid_run_ids',
          );
          return;
        }
        parsed.push(item.trim());
      }
      runIds = parsed;
    }

    const input: WorkspacePullRequestRerunInput = {
      ...(sha.sha !== undefined ? { expectedHeadSha: sha.sha } : {}),
      ...(runIds !== undefined ? { runIds } : {}),
      ...(repo.repo !== undefined ? { repo: repo.repo } : {}),
    };

    try {
      let result;
      if (typeof daemon.rerunWorkspacePullRequestFailedChecks === 'function') {
        result = await daemon.rerunWorkspacePullRequestFailedChecks(
          prNumber,
          input,
          {
            ...(repo.repo !== undefined ? { repo: repo.repo } : {}),
            ...(target.cwd !== undefined ? { workspaceCwd: target.cwd } : {}),
          },
        );
      } else {
        const bare = asBarePrClient(daemon);
        if (!bare) {
          unsupported(res);
          return;
        }
        result = await rerunWorkspacePullRequestFailedChecksOnPrimary(
          bare,
          prNumber,
          input,
          { ...(repo.repo !== undefined ? { repo: repo.repo } : {}) },
        );
      }
      void audit?.record({
        action: 'pr_checks_rerun',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        target: String(prNumber),
        detail: {
          rerunCount: result.rerunRunIds.length,
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });
      res.status(200).json(result);
    } catch (err) {
      sendPrTriageError(res, err);
    }
  };

  const fleetStatus: RequestHandler = async (req, res) => {
    if (typeof daemon.getAutofixPrFleet !== 'function') {
      unsupported(
        res,
        'pr_fleet_unsupported',
        'Daemon does not support autofix PR fleet inspection',
      );
      return;
    }
    const target = workspaceFromRequest(req);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }
    try {
      const result = await daemon.getAutofixPrFleet({
        ...(target.cwd !== undefined ? { workspaceCwd: target.cwd } : {}),
      });
      res.status(200).json(result);
    } catch (err) {
      sendPrTriageError(res, err, 'pr_fleet_unsupported');
    }
  };

  const fleetPause: RequestHandler = async (req, res) => {
    if (typeof daemon.pauseAutofixPrFleet !== 'function') {
      unsupported(
        res,
        'pr_fleet_unsupported',
        'Daemon does not support autofix PR fleet controls',
      );
      return;
    }
    const body = jsonBody(req);
    const target = workspaceFromRequest(req, body);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }
    try {
      const result = await daemon.pauseAutofixPrFleet({
        ...(target.cwd !== undefined ? { workspaceCwd: target.cwd } : {}),
      });
      void audit?.record({
        action: 'pr_fleet_paused',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        detail: {
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });
      res.status(200).json(result);
    } catch (err) {
      sendPrTriageError(res, err, 'pr_fleet_unsupported');
    }
  };

  const fleetResume: RequestHandler = async (req, res) => {
    if (typeof daemon.resumeAutofixPrFleet !== 'function') {
      unsupported(
        res,
        'pr_fleet_unsupported',
        'Daemon does not support autofix PR fleet controls',
      );
      return;
    }
    const body = jsonBody(req);
    const target = workspaceFromRequest(req, body);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }
    try {
      const result = await daemon.resumeAutofixPrFleet({
        ...(target.cwd !== undefined ? { workspaceCwd: target.cwd } : {}),
      });
      void audit?.record({
        action: 'pr_fleet_resumed',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        detail: {
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });
      res.status(200).json(result);
    } catch (err) {
      sendPrTriageError(res, err, 'pr_fleet_unsupported');
    }
  };

  const discussion: RequestHandler = async (req, res) => {
    const prNumber = parsePrNumber(req.params['number']);
    if (prNumber === null) {
      badRequest(
        res,
        'PR number must be a positive integer',
        'invalid_pr_number',
      );
      return;
    }
    const target = workspaceFromRequest(req);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }
    const repo = parseOptionalRepo(req);
    if (!repo.ok) {
      badRequest(res, 'Invalid repo selector', 'invalid_repo');
      return;
    }
    const refresh =
      req.query['refresh'] === '1' || req.query['refresh'] === 'true';
    let before: string | undefined;
    if (req.query['before'] !== undefined && req.query['before'] !== '') {
      if (typeof req.query['before'] !== 'string') {
        badRequest(res, 'Invalid pagination cursor', 'invalid_cursor');
        return;
      }
      const trimmed = req.query['before'].trim();
      if (
        trimmed.length === 0 ||
        trimmed.length > MAX_CURSOR_LENGTH ||
        CONTROL_CHAR_RE.test(trimmed)
      ) {
        badRequest(res, 'Invalid pagination cursor', 'invalid_cursor');
        return;
      }
      before = trimmed;
    }

    try {
      let result;
      if (typeof daemon.getWorkspacePullRequestDiscussion === 'function') {
        result = await daemon.getWorkspacePullRequestDiscussion(prNumber, {
          ...(refresh ? { refresh: true } : {}),
          ...(before !== undefined ? { before } : {}),
          ...(repo.repo !== undefined ? { repo: repo.repo } : {}),
          ...(target.cwd !== undefined ? { workspaceCwd: target.cwd } : {}),
        });
      } else {
        const bare = asBarePrClient(daemon);
        if (!bare) {
          unsupported(res);
          return;
        }
        result = await getWorkspacePullRequestDiscussionOnPrimary(
          bare,
          prNumber,
          {
            ...(refresh ? { refresh: true } : {}),
            ...(before !== undefined ? { before } : {}),
            ...(repo.repo !== undefined ? { repo: repo.repo } : {}),
          },
        );
      }
      res.status(200).json(result);
    } catch (err) {
      sendPrTriageError(res, err);
    }
  };

  const createComment: RequestHandler = async (req, res) => {
    const prNumber = parsePrNumber(req.params['number']);
    if (prNumber === null) {
      badRequest(
        res,
        'PR number must be a positive integer',
        'invalid_pr_number',
      );
      return;
    }
    const body = jsonBody(req);
    const target = workspaceFromRequest(req, body);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }
    const repo = parseOptionalRepo(req, body);
    if (!repo.ok) {
      badRequest(res, 'Invalid repo selector', 'invalid_repo');
      return;
    }
    const rawBody = body['body'];
    if (
      typeof rawBody !== 'string' ||
      rawBody.trim().length === 0 ||
      rawBody.length > MAX_COMMENT_BODY_LENGTH
    ) {
      badRequest(
        res,
        '`body` must be a non-empty string within length limit',
        'invalid_comment_body',
      );
      return;
    }

    try {
      let result;
      if (typeof daemon.createWorkspacePullRequestComment === 'function') {
        result = await daemon.createWorkspacePullRequestComment(
          prNumber,
          { body: rawBody },
          {
            ...(repo.repo !== undefined ? { repo: repo.repo } : {}),
            ...(target.cwd !== undefined ? { workspaceCwd: target.cwd } : {}),
          },
        );
      } else {
        const bare = asBarePrClient(daemon);
        if (!bare) {
          unsupported(res);
          return;
        }
        result = await createWorkspacePullRequestCommentOnPrimary(
          bare,
          prNumber,
          { body: rawBody },
          { ...(repo.repo !== undefined ? { repo: repo.repo } : {}) },
        );
      }
      void audit?.record({
        action: 'pr_comment_posted',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        target: String(prNumber),
        detail: {
          commentId: result.comment.id,
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });
      res.status(201).json(result);
    } catch (err) {
      sendPrTriageError(res, err);
    }
  };

  const submitReview: RequestHandler = async (req, res) => {
    const prNumber = parsePrNumber(req.params['number']);
    if (prNumber === null) {
      badRequest(
        res,
        'PR number must be a positive integer',
        'invalid_pr_number',
      );
      return;
    }
    const body = jsonBody(req);
    const target = workspaceFromRequest(req, body);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }
    const repo = parseOptionalRepo(req, body);
    if (!repo.ok) {
      badRequest(res, 'Invalid repo selector', 'invalid_repo');
      return;
    }
    const event = body['event'];
    if (
      typeof event !== 'string' ||
      !REVIEW_EVENTS.has(event as DaemonWorkspacePrReviewEvent)
    ) {
      badRequest(
        res,
        '`event` must be APPROVE, REQUEST_CHANGES, or COMMENT',
        'invalid_review_event',
      );
      return;
    }
    const sha = parseOptionalSha(body);
    if (!sha.ok || !sha.sha) {
      badRequest(
        res,
        '`expectedHeadSha` must be a valid hex commit SHA',
        'invalid_sha',
      );
      return;
    }
    let reviewBody: string | undefined;
    if (body['body'] !== undefined) {
      if (
        typeof body['body'] !== 'string' ||
        body['body'].length > MAX_REVIEW_BODY_LENGTH
      ) {
        badRequest(
          res,
          '`body` must be a string within length limit',
          'invalid_review_body',
        );
        return;
      }
      if (body['body'].trim().length > 0) reviewBody = body['body'];
    }
    const input = {
      event: event as DaemonWorkspacePrReviewEvent,
      expectedHeadSha: sha.sha,
      ...(reviewBody !== undefined ? { body: reviewBody } : {}),
      ...(repo.repo !== undefined ? { repo: repo.repo } : {}),
    };

    try {
      let result;
      if (typeof daemon.submitWorkspacePullRequestReview === 'function') {
        result = await daemon.submitWorkspacePullRequestReview(
          prNumber,
          input,
          {
            ...(repo.repo !== undefined ? { repo: repo.repo } : {}),
            ...(target.cwd !== undefined ? { workspaceCwd: target.cwd } : {}),
          },
        );
      } else {
        const bare = asBarePrClient(daemon);
        if (!bare) {
          unsupported(res);
          return;
        }
        result = await submitWorkspacePullRequestReviewOnPrimary(
          bare,
          prNumber,
          input,
          { ...(repo.repo !== undefined ? { repo: repo.repo } : {}) },
        );
      }
      void audit?.record({
        action: 'pr_review_submitted',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        target: String(prNumber),
        detail: {
          event,
          state: result.state,
          ...(result.reviewId ? { reviewId: result.reviewId } : {}),
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });
      res.status(200).json(result);
    } catch (err) {
      sendPrTriageError(res, err);
    }
  };

  const changeState: RequestHandler = async (req, res) => {
    const prNumber = parsePrNumber(req.params['number']);
    if (prNumber === null) {
      badRequest(
        res,
        'PR number must be a positive integer',
        'invalid_pr_number',
      );
      return;
    }
    const body = jsonBody(req);
    const target = workspaceFromRequest(req, body);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }
    const repo = parseOptionalRepo(req, body);
    if (!repo.ok) {
      badRequest(res, 'Invalid repo selector', 'invalid_repo');
      return;
    }
    const action = body['action'];
    if (
      typeof action !== 'string' ||
      !PR_STATE_ACTIONS.has(action as DaemonWorkspacePrStateAction)
    ) {
      badRequest(
        res,
        '`action` must be close, reopen, ready, or draft',
        'invalid_state_action',
      );
      return;
    }
    const input = {
      action: action as DaemonWorkspacePrStateAction,
      ...(repo.repo !== undefined ? { repo: repo.repo } : {}),
    };

    try {
      let result;
      if (typeof daemon.changeWorkspacePullRequestState === 'function') {
        result = await daemon.changeWorkspacePullRequestState(prNumber, input, {
          ...(repo.repo !== undefined ? { repo: repo.repo } : {}),
          ...(target.cwd !== undefined ? { workspaceCwd: target.cwd } : {}),
        });
      } else {
        const bare = asBarePrClient(daemon);
        if (!bare) {
          unsupported(res);
          return;
        }
        result = await changeWorkspacePullRequestStateOnPrimary(
          bare,
          prNumber,
          input,
          { ...(repo.repo !== undefined ? { repo: repo.repo } : {}) },
        );
      }
      void audit?.record({
        action: 'pr_state_changed',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        target: String(prNumber),
        detail: {
          action: result.action,
          state: result.state,
          isDraft: result.isDraft,
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });
      res.status(200).json(result);
    } catch (err) {
      sendPrTriageError(res, err);
    }
  };

  function parseLabelArray(
    raw: unknown,
  ): { ok: true; labels: string[] | undefined } | { ok: false } {
    if (raw === undefined) return { ok: true, labels: undefined };
    if (!Array.isArray(raw) || raw.length > MAX_LABELS_PER_ARRAY) {
      return { ok: false };
    }
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item !== 'string') return { ok: false };
      const trimmed = item.trim();
      if (
        trimmed.length === 0 ||
        trimmed.length > MAX_LABEL_NAME_LENGTH ||
        CONTROL_CHAR_RE.test(trimmed)
      ) {
        return { ok: false };
      }
      out.push(trimmed);
    }
    return { ok: true, labels: out };
  }

  const updateLabels: RequestHandler = async (req, res) => {
    const prNumber = parsePrNumber(req.params['number']);
    if (prNumber === null) {
      badRequest(
        res,
        'PR number must be a positive integer',
        'invalid_pr_number',
      );
      return;
    }
    const body = jsonBody(req);
    const target = workspaceFromRequest(req, body);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }
    const repo = parseOptionalRepo(req, body);
    if (!repo.ok) {
      badRequest(res, 'Invalid repo selector', 'invalid_repo');
      return;
    }
    const addParsed = parseLabelArray(body['add']);
    const removeParsed = parseLabelArray(body['remove']);
    if (!addParsed.ok || !removeParsed.ok) {
      badRequest(
        res,
        '`add` and `remove` must be arrays of valid label names',
        'invalid_labels',
      );
      return;
    }
    const addCount = addParsed.labels?.length ?? 0;
    const removeCount = removeParsed.labels?.length ?? 0;
    if (addCount === 0 && removeCount === 0) {
      badRequest(
        res,
        'Provide at least one label in `add` or `remove`',
        'invalid_labels',
      );
      return;
    }
    const input = {
      ...(addCount > 0 ? { add: addParsed.labels } : {}),
      ...(removeCount > 0 ? { remove: removeParsed.labels } : {}),
      ...(repo.repo !== undefined ? { repo: repo.repo } : {}),
    };

    try {
      let result;
      if (typeof daemon.updateWorkspacePullRequestLabels === 'function') {
        result = await daemon.updateWorkspacePullRequestLabels(
          prNumber,
          input,
          {
            ...(repo.repo !== undefined ? { repo: repo.repo } : {}),
            ...(target.cwd !== undefined ? { workspaceCwd: target.cwd } : {}),
          },
        );
      } else {
        const bare = asBarePrClient(daemon);
        if (!bare) {
          unsupported(res);
          return;
        }
        result = await updateWorkspacePullRequestLabelsOnPrimary(
          bare,
          prNumber,
          input,
          { ...(repo.repo !== undefined ? { repo: repo.repo } : {}) },
        );
      }
      void audit?.record({
        action: 'pr_labels_updated',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        target: String(prNumber),
        detail: {
          added: result.added,
          removed: result.removed,
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });
      res.status(200).json(result);
    } catch (err) {
      sendPrTriageError(res, err);
    }
  };

  const blockingReviews: RequestHandler = async (req, res) => {
    const prNumber = parsePrNumber(req.params['number']);
    if (prNumber === null) {
      badRequest(
        res,
        'PR number must be a positive integer',
        'invalid_pr_number',
      );
      return;
    }
    const target = workspaceFromRequest(req);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }
    const repo = parseOptionalRepo(req);
    if (!repo.ok) {
      badRequest(res, 'Invalid repo selector', 'invalid_repo');
      return;
    }

    try {
      let result;
      if (typeof daemon.listWorkspacePullRequestBlockingReviews === 'function') {
        result = await daemon.listWorkspacePullRequestBlockingReviews(
          prNumber,
          {
            ...(repo.repo !== undefined ? { repo: repo.repo } : {}),
            ...(target.cwd !== undefined ? { workspaceCwd: target.cwd } : {}),
          },
        );
      } else {
        const bare = asBarePrClient(daemon);
        if (!bare) {
          unsupported(res);
          return;
        }
        result = await listWorkspacePullRequestBlockingReviewsOnPrimary(
          bare,
          prNumber,
          { ...(repo.repo !== undefined ? { repo: repo.repo } : {}) },
        );
      }
      res.status(200).json(result);
    } catch (err) {
      sendPrTriageError(res, err);
    }
  };

  const dismissReview: RequestHandler = async (req, res) => {
    const prNumber = parsePrNumber(req.params['number']);
    if (prNumber === null) {
      badRequest(
        res,
        'PR number must be a positive integer',
        'invalid_pr_number',
      );
      return;
    }
    const rawReviewId = req.params['reviewId'];
    if (typeof rawReviewId !== 'string' || !REVIEW_ID_RE.test(rawReviewId)) {
      badRequest(
        res,
        'PR reviewId must be a positive numeric string',
        'invalid_review_id',
      );
      return;
    }
    const body = jsonBody(req);
    const target = workspaceFromRequest(req, body);
    if (!target.ok) {
      badRequest(res, 'Invalid workspace target', 'invalid_workspace');
      return;
    }
    const repo = parseOptionalRepo(req, body);
    if (!repo.ok) {
      badRequest(res, 'Invalid repo selector', 'invalid_repo');
      return;
    }
    const rawMessage = body['message'];
    if (
      typeof rawMessage !== 'string' ||
      rawMessage.trim().length === 0 ||
      rawMessage.length > MAX_DISMISS_MESSAGE_LENGTH
    ) {
      badRequest(
        res,
        '`message` must be a non-empty string within length limit',
        'invalid_dismiss_message',
      );
      return;
    }
    const input = {
      message: rawMessage.trim(),
      ...(repo.repo !== undefined ? { repo: repo.repo } : {}),
    };

    try {
      let result;
      if (typeof daemon.dismissWorkspacePullRequestReview === 'function') {
        result = await daemon.dismissWorkspacePullRequestReview(
          prNumber,
          rawReviewId,
          input,
          {
            ...(repo.repo !== undefined ? { repo: repo.repo } : {}),
            ...(target.cwd !== undefined ? { workspaceCwd: target.cwd } : {}),
          },
        );
      } else {
        const bare = asBarePrClient(daemon);
        if (!bare) {
          unsupported(res);
          return;
        }
        result = await dismissWorkspacePullRequestReviewOnPrimary(
          bare,
          prNumber,
          rawReviewId,
          input,
          { ...(repo.repo !== undefined ? { repo: repo.repo } : {}) },
        );
      }
      void audit?.record({
        action: 'pr_review_dismissed',
        actorTokenId: req.rcClient?.id,
        subActor: req.rcClient?.subActor,
        target: String(prNumber),
        detail: {
          reviewId: rawReviewId,
          ...(target.cwd !== undefined ? { workspace: target.cwd } : {}),
        },
      });
      res.status(200).json(result);
    } catch (err) {
      sendPrTriageError(res, err);
    }
  };

  return {
    list,
    decision,
    discussion,
    createComment,
    submitReview,
    changeState,
    updateLabels,
    blockingReviews,
    dismissReview,
    mergeInfo,
    merge,
    enableAutoMerge,
    disableAutoMerge,
    updateBranch,
    rerunFailedChecks,
    fleetStatus,
    fleetPause,
    fleetResume,
  };
}
