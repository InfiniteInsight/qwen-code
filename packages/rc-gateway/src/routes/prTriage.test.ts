/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  DaemonAutofixPrFleetSnapshot,
  DaemonGitHubPrDecisionResponse,
  DaemonGitHubPrDiscussionResponse,
  DaemonGitHubPullRequestList,
  DaemonSessionPrMergeInfo,
} from '@qwen-code/sdk/daemon';
import type { AuditEntry, AuditRecorder } from '../auditLog.js';
import { createGatewayApp } from '../server.js';
import { TokenStore } from '../tokenStore.js';
import { PairingService } from '../pairing.js';
import type { SessionDaemon } from '../daemonPool.js';
import { createPrTriageRoutes, type PrTriageDaemon } from './prTriage.js';

const HEAD_SHA = '0123456789abcdef0123456789abcdef01234567';

const samplePrList: DaemonGitHubPullRequestList = {
  v: 1,
  workspaceCwd: '/repo',
  available: true,
  pullRequests: [
    {
      number: 42,
      title: 'Fix flaky tests',
      url: 'https://github.com/org/repo/pull/42',
      state: 'open',
      isDraft: false,
      author: 'alice',
      headRefName: 'fix/flaky',
      baseRefName: 'main',
      updatedAt: '2026-12-22T00:00:00Z',
    },
  ],
};

const sampleDecision: DaemonGitHubPrDecisionResponse = {
  v: 1,
  workspaceCwd: '/repo',
  fetchedAt: 1_700_000_000_000,
  decision: {
    viewerPermission: 'write',
    number: 42,
    url: 'https://github.com/org/repo/pull/42',
    title: 'Fix flaky tests',
    state: 'open',
    isDraft: false,
    author: 'alice',
    headSha: HEAD_SHA,
    headRefName: 'fix/flaky',
    baseRefName: 'main',
    labels: [],
    mergeable: 'mergeable',
    mergeStateStatus: 'clean',
    allowedMergeMethods: ['squash', 'merge'],
    autoMergeAllowed: true,
    autoMergeRequest: null,
    checks: {
      items: [],
      overall: 'passing',
      passingCount: 3,
      failingCount: 0,
      pendingCount: 0,
      skippedCount: 0,
      totalCount: 3,
    },
    approvedBy: ['bob'],
    approvedByTotal: 1,
    blockingReviews: [],
    unresolvedReviewThreads: 0,
    recentComments: [],
  },
};

const sampleMergeInfo: DaemonSessionPrMergeInfo = {
  state: 'open',
  isDraft: false,
  title: 'Fix flaky tests',
  headSha: HEAD_SHA,
  headRefName: 'fix/flaky',
  baseRefName: 'main',
  mergeable: 'mergeable',
  mergeStateStatus: 'clean',
  allowedMergeMethods: ['squash', 'merge'],
  autoMergeAllowed: true,
  autoMergeRequest: null,
};

const sampleFleet: DaemonAutofixPrFleetSnapshot = {
  v: 1,
  paused: false,
  maxConcurrentRounds: 2,
  centralDriverEnabled: true,
  running: [],
  queued: [],
};

async function mount(daemon: PrTriageDaemon) {
  const auditRows: AuditEntry[] = [];
  const audit: AuditRecorder = {
    record: async (entry) => {
      auditRows.push(entry);
    },
  };
  const routes = createPrTriageRoutes(daemon, audit);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as { rcClient?: unknown }).rcClient = {
      id: 'owner-tok',
      scopes: ['owner'],
    };
    next();
  });
  app.get('/rc/prs/fleet', routes.fleetStatus);
  app.post('/rc/prs/fleet/pause', routes.fleetPause);
  app.post('/rc/prs/fleet/resume', routes.fleetResume);
  app.get('/rc/prs', routes.list);
  app.get('/rc/prs/:number/decision', routes.decision);
  app.get('/rc/prs/:number/merge-info', routes.mergeInfo);
  app.post('/rc/prs/:number/merge', routes.merge);
  app.post('/rc/prs/:number/auto-merge', routes.enableAutoMerge);
  app.post('/rc/prs/:number/auto-merge/disable', routes.disableAutoMerge);
  app.post('/rc/prs/:number/update-branch', routes.updateBranch);
  app.post('/rc/prs/:number/rerun-failed-checks', routes.rerunFailedChecks);
  app.get('/rc/prs/:number/discussion', routes.discussion);
  app.post('/rc/prs/:number/comments', routes.createComment);
  app.post('/rc/prs/:number/review', routes.submitReview);
  app.post('/rc/prs/:number/state', routes.changeState);
  app.post('/rc/prs/:number/labels', routes.updateLabels);
  app.get('/rc/prs/:number/blocking-reviews', routes.blockingReviews);
  app.post('/rc/prs/:number/reviews/:reviewId/dismiss', routes.dismissReview);

  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const port = (server.address() as AddressInfo).port;
  return {
    base: `http://127.0.0.1:${port}`,
    auditRows,
    close: () => new Promise((r) => server.close(r)),
  };
}

describe('PR triage and inline merge routes (#320)', () => {
  it('lists PRs and fetches decision and merge-info', async () => {
    const listWorkspacePullRequests = vi.fn(async () => samplePrList);
    const getWorkspacePullRequestDecision = vi.fn(async () => sampleDecision);
    const getWorkspacePullRequestMergeInfo = vi.fn(async () => sampleMergeInfo);
    const { base, close } = await mount({
      listWorkspacePullRequests,
      getWorkspacePullRequestDecision,
      getWorkspacePullRequestMergeInfo,
    });
    try {
      const listRes = await fetch(
        `${base}/rc/prs?state=open&refresh=1&workspace=${encodeURIComponent('/repo')}`,
      );
      expect(listRes.status).toBe(200);
      await expect(listRes.json()).resolves.toEqual(samplePrList);
      expect(listWorkspacePullRequests).toHaveBeenCalledWith({
        state: 'open',
        refresh: true,
        workspaceCwd: '/repo',
      });

      const decRes = await fetch(`${base}/rc/prs/42/decision?refresh=1`);
      expect(decRes.status).toBe(200);
      await expect(decRes.json()).resolves.toEqual(sampleDecision);
      expect(getWorkspacePullRequestDecision).toHaveBeenCalledWith(42, {
        refresh: true,
      });

      const miRes = await fetch(`${base}/rc/prs/42/merge-info`);
      expect(miRes.status).toBe(200);
      await expect(miRes.json()).resolves.toEqual(sampleMergeInfo);
    } finally {
      await close();
    }
  });

  it('strictly validates :number as a positive integer before calling the daemon', async () => {
    const getWorkspacePullRequestDecision = vi.fn(async () => sampleDecision);
    const mergeWorkspacePullRequest = vi.fn(async () => ({
      merged: true,
      method: 'squash' as const,
      message: 'Merged',
    }));
    const { base, close } = await mount({
      getWorkspacePullRequestDecision,
      mergeWorkspacePullRequest,
    });
    try {
      for (const bad of ['0', '-5', '1.5', 'abc', '042', '42a']) {
        const r1 = await fetch(`${base}/rc/prs/${bad}/decision`);
        expect(r1.status).toBe(400);
        expect((await r1.json()).code).toBe('invalid_pr_number');

        const r2 = await fetch(`${base}/rc/prs/${bad}/merge`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ method: 'squash', sha: HEAD_SHA }),
        });
        expect(r2.status).toBe(400);
        expect((await r2.json()).code).toBe('invalid_pr_number');
      }
      expect(getWorkspacePullRequestDecision).not.toHaveBeenCalled();
      expect(mergeWorkspacePullRequest).not.toHaveBeenCalled();
    } finally {
      await close();
    }
  });

  it('validates merge payload and audits merge, auto-merge, update-branch, and rerun actions', async () => {
    const mergeWorkspacePullRequest = vi.fn(async () => ({
      merged: true,
      method: 'squash' as const,
      sha: HEAD_SHA,
      message: 'Pull request successfully merged',
    }));
    const enableWorkspacePullRequestAutoMerge = vi.fn(async () => ({
      autoMergeEnabled: true,
      method: 'squash' as const,
    }));
    const disableWorkspacePullRequestAutoMerge = vi.fn(async () => ({
      autoMergeDisabled: true,
    }));
    const updateWorkspacePullRequestBranch = vi.fn(async () => ({
      updated: true,
      message: 'Updated branch',
    }));
    const rerunWorkspacePullRequestFailedChecks = vi.fn(async () => ({
      headSha: HEAD_SHA,
      rerunRunIds: ['1001'],
      skippedRunIds: [],
      failedRuns: [],
    }));
    const { base, auditRows, close } = await mount({
      mergeWorkspacePullRequest,
      enableWorkspacePullRequestAutoMerge,
      disableWorkspacePullRequestAutoMerge,
      updateWorkspacePullRequestBranch,
      rerunWorkspacePullRequestFailedChecks,
    });
    try {
      const badMethod = await fetch(`${base}/rc/prs/42/merge`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ method: 'fast-forward' }),
      });
      expect(badMethod.status).toBe(400);
      expect((await badMethod.json()).code).toBe('invalid_merge_method');

      const badSha = await fetch(`${base}/rc/prs/42/merge`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ method: 'squash', sha: 'not-a-sha!' }),
      });
      expect(badSha.status).toBe(400);
      expect((await badSha.json()).code).toBe('invalid_sha');

      const mergeRes = await fetch(`${base}/rc/prs/42/merge`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          method: 'squash',
          sha: HEAD_SHA,
          commitTitle: 'Fix flaky tests (#42)',
          commitMessage: 'Details',
        }),
      });
      expect(mergeRes.status).toBe(200);
      expect(mergeWorkspacePullRequest).toHaveBeenCalledWith(
        42,
        {
          method: 'squash',
          expectedHeadSha: HEAD_SHA,
          commitTitle: 'Fix flaky tests (#42)',
          commitMessage: 'Details',
        },
        {},
      );

      const amOn = await fetch(`${base}/rc/prs/42/auto-merge`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ method: 'squash', sha: HEAD_SHA }),
      });
      expect(amOn.status).toBe(200);

      const amOff = await fetch(`${base}/rc/prs/42/auto-merge/disable`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(amOff.status).toBe(200);

      const upd = await fetch(`${base}/rc/prs/42/update-branch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sha: HEAD_SHA }),
      });
      expect(upd.status).toBe(200);

      const badRuns = await fetch(`${base}/rc/prs/42/rerun-failed-checks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runIds: ['not-numeric'] }),
      });
      expect(badRuns.status).toBe(400);
      expect((await badRuns.json()).code).toBe('invalid_run_ids');

      const rerun = await fetch(`${base}/rc/prs/42/rerun-failed-checks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sha: HEAD_SHA, runIds: ['1001'] }),
      });
      expect(rerun.status).toBe(200);

      expect(auditRows.map((a) => a.action)).toEqual([
        'pr_merged',
        'pr_auto_merge_enabled',
        'pr_auto_merge_disabled',
        'pr_branch_updated',
        'pr_checks_rerun',
      ]);
      expect(auditRows[0]?.target).toBe('42');
    } finally {
      await close();
    }
  });

  it('exposes autofix PR fleet status, pause, and resume with auditing', async () => {
    const getAutofixPrFleet = vi.fn(async () => sampleFleet);
    const pauseAutofixPrFleet = vi.fn(async () => ({
      ok: true as const,
      paused: true as const,
    }));
    const resumeAutofixPrFleet = vi.fn(async () => ({
      ok: true as const,
      paused: false as const,
    }));
    const { base, auditRows, close } = await mount({
      getAutofixPrFleet,
      pauseAutofixPrFleet,
      resumeAutofixPrFleet,
    });
    try {
      const s = await fetch(`${base}/rc/prs/fleet`);
      expect(s.status).toBe(200);
      await expect(s.json()).resolves.toEqual(sampleFleet);

      const p = await fetch(`${base}/rc/prs/fleet/pause`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(p.status).toBe(200);
      await expect(p.json()).resolves.toEqual({ ok: true, paused: true });

      const r = await fetch(`${base}/rc/prs/fleet/resume`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(r.status).toBe(200);
      await expect(r.json()).resolves.toEqual({ ok: true, paused: false });

      expect(auditRows.map((a) => a.action)).toEqual([
        'pr_fleet_paused',
        'pr_fleet_resumed',
      ]);
    } finally {
      await close();
    }
  });
});

describe('PR discussion, reviews, state, labels, and blocking reviews (#333)', () => {
  const sampleDiscussion: DaemonGitHubPrDiscussionResponse = {
    v: 1,
    workspaceCwd: '/repo',
    fetchedAt: 1_700_000_000_000,
    discussion: {
      number: 42,
      url: 'https://github.com/org/repo/pull/42',
      title: 'Fix flaky tests',
      author: 'alice',
      headSha: HEAD_SHA,
      body: 'PR description body',
      comments: [
        {
          id: 'c1',
          kind: 'issue_comment',
          author: 'bob',
          createdAt: '2026-12-22T01:00:00Z',
          body: 'Looks good so far',
        },
      ],
      commentsHasMore: true,
      commentsBeforeCursor: 'cursor-older-1',
      reviewThreads: [
        {
          id: 't1',
          isResolved: false,
          isOutdated: false,
          path: 'src/app.ts',
          line: 12,
          comments: [
            {
              id: 'tc1',
              author: 'carol',
              createdAt: '2026-12-22T01:05:00Z',
              body: 'Consider extracting helper',
            },
          ],
        },
      ],
    },
  };

  it('fetches discussion with pagination/refresh/repo/workspace and preserves all fields', async () => {
    const getWorkspacePullRequestDiscussion = vi.fn(
      async () => sampleDiscussion,
    );
    const { base, close } = await mount({ getWorkspacePullRequestDiscussion });
    try {
      const res = await fetch(
        `${base}/rc/prs/42/discussion?workspace=/repo&refresh=1&before=cursor-older-1&repo=org/repo`,
      );
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toEqual(sampleDiscussion);
      expect(getWorkspacePullRequestDiscussion).toHaveBeenCalledWith(42, {
        refresh: true,
        before: 'cursor-older-1',
        repo: 'org/repo',
        workspaceCwd: '/repo',
      });
    } finally {
      await close();
    }
  });

  it('posts comments (201), submits reviews, changes state, updates labels, lists & dismisses blocking reviews with auditing', async () => {
    const createWorkspacePullRequestComment = vi.fn(async () => ({
      v: 1 as const,
      workspaceCwd: '/repo',
      prNumber: 42,
      comment: {
        id: 'ic-99',
        author: 'owner',
        createdAt: '2026-12-22T02:00:00Z',
        body: 'Ship it',
      },
    }));
    const submitWorkspacePullRequestReview = vi.fn(async () => ({
      reviewed: true as const,
      reviewId: '501',
      state: 'APPROVED',
      commitSha: HEAD_SHA,
    }));
    const changeWorkspacePullRequestState = vi.fn(async () => ({
      action: 'ready' as const,
      state: 'open' as const,
      isDraft: false,
    }));
    const updateWorkspacePullRequestLabels = vi.fn(async () => ({
      added: ['bug'],
      removed: ['wip'],
      currentLabels: ['bug'],
    }));
    const listWorkspacePullRequestBlockingReviews = vi.fn(async () => ({
      state: 'open' as const,
      headSha: HEAD_SHA,
      reviews: [
        {
          id: '777',
          author: 'carol',
          submittedAt: '2026-12-22T01:30:00Z',
          bodyExcerpt: 'Please fix lint',
        },
      ],
    }));
    const dismissWorkspacePullRequestReview = vi.fn(async () => ({
      dismissed: true,
      reviewId: '777',
    }));

    const { base, auditRows, close } = await mount({
      createWorkspacePullRequestComment,
      submitWorkspacePullRequestReview,
      changeWorkspacePullRequestState,
      updateWorkspacePullRequestLabels,
      listWorkspacePullRequestBlockingReviews,
      dismissWorkspacePullRequestReview,
    });
    try {
      const cRes = await fetch(`${base}/rc/prs/42/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: 'Ship it', workspace: '/repo' }),
      });
      expect(cRes.status).toBe(201);
      await expect(cRes.json()).resolves.toMatchObject({
        prNumber: 42,
        workspaceCwd: '/repo',
        comment: { id: 'ic-99' },
      });

      const rRes = await fetch(`${base}/rc/prs/42/review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          event: 'APPROVE',
          expectedHeadSha: HEAD_SHA,
          body: 'LGTM',
          workspace: '/repo',
        }),
      });
      expect(rRes.status).toBe(200);
      await expect(rRes.json()).resolves.toMatchObject({
        reviewed: true,
        state: 'APPROVED',
      });

      const sRes = await fetch(`${base}/rc/prs/42/state`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'ready', workspace: '/repo' }),
      });
      expect(sRes.status).toBe(200);
      await expect(sRes.json()).resolves.toMatchObject({
        action: 'ready',
        isDraft: false,
      });

      const lRes = await fetch(`${base}/rc/prs/42/labels`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          add: ['bug'],
          remove: ['wip'],
          workspace: '/repo',
        }),
      });
      expect(lRes.status).toBe(200);
      await expect(lRes.json()).resolves.toMatchObject({
        added: ['bug'],
        removed: ['wip'],
      });

      const brRes = await fetch(
        `${base}/rc/prs/42/blocking-reviews?workspace=/repo`,
      );
      expect(brRes.status).toBe(200);
      await expect(brRes.json()).resolves.toMatchObject({
        reviews: [{ id: '777', author: 'carol' }],
      });

      const dRes = await fetch(`${base}/rc/prs/42/reviews/777/dismiss`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: 'Resolved in latest commit',
          workspace: '/repo',
        }),
      });
      expect(dRes.status).toBe(200);
      await expect(dRes.json()).resolves.toMatchObject({
        dismissed: true,
        reviewId: '777',
      });

      expect(auditRows.map((a) => a.action)).toEqual([
        'pr_comment_posted',
        'pr_review_submitted',
        'pr_state_changed',
        'pr_labels_updated',
        'pr_review_dismissed',
      ]);
      expect(auditRows.every((a) => a.target === '42')).toBe(true);
    } finally {
      await close();
    }
  });

  it('validates payloads for comment, review, state, labels, and dismiss', async () => {
    const { base, close } = await mount({});
    try {
      expect(
        (
          await fetch(`${base}/rc/prs/42/comments`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ body: '   ' }),
          })
        ).status,
      ).toBe(400);

      expect(
        (
          await fetch(`${base}/rc/prs/42/review`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ event: 'NOPE', expectedHeadSha: HEAD_SHA }),
          })
        ).status,
      ).toBe(400);

      expect(
        (
          await fetch(`${base}/rc/prs/42/review`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ event: 'APPROVE' }),
          })
        ).status,
      ).toBe(400);

      expect(
        (
          await fetch(`${base}/rc/prs/42/state`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'delete' }),
          })
        ).status,
      ).toBe(400);

      expect(
        (
          await fetch(`${base}/rc/prs/42/labels`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ add: [], remove: [] }),
          })
        ).status,
      ).toBe(400);

      expect(
        (
          await fetch(`${base}/rc/prs/42/reviews/not-num/dismiss`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ message: 'ok' }),
          })
        ).status,
      ).toBe(400);

      expect(
        (
          await fetch(`${base}/rc/prs/42/reviews/777/dismiss`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ message: '   ' }),
          })
        ).status,
      ).toBe(400);
    } finally {
      await close();
    }
  });

  it('enforces WRITE floor on discussion/blocking-reviews and OWNER floor on mutations via createGatewayApp', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rc-pr-scope-'));
    const store = await TokenStore.open(join(dir, 'tokens.json'));
    const { token: readToken } = await store.issue(['session:read'], 'r');
    const { token: writeToken } = await store.issue(['write'], 'w');
    const { token: ownerToken } = await store.issue(['owner'], 'o');

    const daemonStub = {
      getWorkspacePullRequestDiscussion: vi.fn(async () => sampleDiscussion),
      listWorkspacePullRequestBlockingReviews: vi.fn(async () => ({
        state: 'open' as const,
        reviews: [],
      })),
      createWorkspacePullRequestComment: vi.fn(async () => ({
        v: 1 as const,
        workspaceCwd: '/repo',
        prNumber: 42,
        comment: {
          id: 'c-1',
          author: 'owner',
          createdAt: '2026-12-22T02:00:00Z',
          body: 'hi',
        },
      })),
      submitWorkspacePullRequestReview: vi.fn(async () => ({
        reviewed: true as const,
        state: 'COMMENTED',
      })),
      changeWorkspacePullRequestState: vi.fn(async () => ({
        action: 'draft' as const,
        state: 'draft' as const,
        isDraft: true,
      })),
      updateWorkspacePullRequestLabels: vi.fn(async () => ({
        added: ['a'],
        removed: [],
      })),
      dismissWorkspacePullRequestReview: vi.fn(async () => ({
        dismissed: true,
        reviewId: '1',
      })),
    } as unknown as SessionDaemon;

    const gw = createGatewayApp({
      daemon: daemonStub,
      store,
      pairing: new PairingService(),
      auditPath: join(dir, 'audit.log'),
    });
    const srv = await new Promise<ReturnType<typeof gw.app.listen>>((r) => {
      const s = gw.app.listen(0, '127.0.0.1', () => r(s));
    });
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const hdr = (t: string) => ({
      Authorization: `Bearer ${t}`,
      'Content-Type': 'application/json',
    });

    try {
      // session:read rejected on discussion & blocking-reviews
      expect(
        (
          await fetch(`${base}/rc/prs/42/discussion`, {
            headers: hdr(readToken),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await fetch(`${base}/rc/prs/42/blocking-reviews`, {
            headers: hdr(readToken),
          })
        ).status,
      ).toBe(403);

      // WRITE allowed on reads, rejected (403) on mutations
      expect(
        (
          await fetch(`${base}/rc/prs/42/discussion`, {
            headers: hdr(writeToken),
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await fetch(`${base}/rc/prs/42/blocking-reviews`, {
            headers: hdr(writeToken),
          })
        ).status,
      ).toBe(200);

      for (const [path, body] of [
        ['/rc/prs/42/comments', { body: 'hi' }],
        ['/rc/prs/42/review', { event: 'COMMENT', expectedHeadSha: HEAD_SHA }],
        ['/rc/prs/42/state', { action: 'draft' }],
        ['/rc/prs/42/labels', { add: ['a'] }],
        ['/rc/prs/42/reviews/1/dismiss', { message: 'ok' }],
      ] as const) {
        const wRes = await fetch(`${base}${path}`, {
          method: 'POST',
          headers: hdr(writeToken),
          body: JSON.stringify(body),
        });
        expect(wRes.status, `WRITE on ${path}`).toBe(403);

        const oRes = await fetch(`${base}${path}`, {
          method: 'POST',
          headers: hdr(ownerToken),
          body: JSON.stringify(body),
        });
        expect(oRes.status, `OWNER on ${path}`).toBeLessThan(300);
      }
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
      await rm(dir, { recursive: true, force: true });
    }
  });
});
