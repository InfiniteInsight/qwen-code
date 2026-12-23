/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type {
  DaemonGitBranchesResult,
  DaemonGitCheckoutResult,
  DaemonGitCommitDetail,
  DaemonGitCommitResult,
  DaemonGitLog,
  DaemonGitPullResult,
  DaemonGitPushResult,
  DaemonGitRemoteMutationResult,
  DaemonGitRemotesResult,
  DaemonGitWorktreeRemoveResult,
  DaemonGitWorktreeStatus,
  DaemonGitWorktreeStatusesResult,
  DaemonGitWorktreesResult,
  DaemonWorkspaceGitDiff,
  DaemonWorkspaceGitDiffHunks,
  DaemonWorkspaceGitStatus,
} from '@qwen-code/sdk/daemon';
import type { AuditEntry, AuditRecorder } from '../auditLog.js';
import { requireScope } from '../auth.js';
import { OWNER, WRITE } from '../scopes.js';
import {
  createWorkspaceGitRoutes,
  type WorkspaceGitDaemon,
} from './workspaceGit.js';

const sampleStatus: DaemonWorkspaceGitStatus = {
  v: 2,
  workspaceCwd: '/repo',
  branch: 'main',
  detached: false,
  hasHead: true,
  staged: 1,
  unstaged: 2,
  untracked: 1,
  conflicted: 0,
  hasUpstream: true,
  ahead: 2,
  behind: 1,
  worktreeSupported: true,
};

const sampleDiff: DaemonWorkspaceGitDiff = {
  v: 1,
  workspaceCwd: '/repo',
  available: true,
  filesCount: 1,
  linesAdded: 5,
  linesRemoved: 2,
  files: [
    {
      path: 'src/app.ts',
      added: 5,
      removed: 2,
      isBinary: false,
      isUntracked: false,
      isDeleted: false,
      truncated: false,
    },
  ],
  hiddenCount: 0,
};

const sampleDiffFile: DaemonWorkspaceGitDiffHunks = {
  v: 1,
  workspaceCwd: '/repo',
  path: 'src/app.ts',
  available: true,
  hunks: [
    {
      oldStart: 1,
      oldLines: 2,
      newStart: 1,
      newLines: 3,
      lines: [' const a = 1;', '-const b = 2;', '+const b = 3;', '+const c = 4;'],
    },
  ],
};

const sampleBranches: DaemonGitBranchesResult = {
  v: 1,
  workspaceCwd: '/repo',
  available: true,
  local: [
    {
      name: 'main',
      isHead: true,
      upstream: 'origin/main',
      ahead: 2,
      behind: 0,
      commitDate: 1_700_000_000,
      commitSubject: 'Initial commit',
    },
  ],
  remote: [],
  tags: [],
  recent: ['main'],
  head: 'main',
  detached: false,
};

const sampleLog: DaemonGitLog = {
  v: 1,
  workspaceCwd: '/repo',
  available: true,
  entries: [
    {
      sha: '0123456789abcdef0123456789abcdef01234567',
      shortSha: '0123456',
      authorName: 'Alice',
      authorEmail: 'alice@example.com',
      authorDate: 1_700_000_000,
      subject: 'feat: git panel',
      refs: 'HEAD -> main',
      parents: ['abcdef0123456789abcdef0123456789abcdef01'],
    },
  ],
  hasMore: false,
};

const sampleCommitDetail: DaemonGitCommitDetail = {
  v: 1,
  workspaceCwd: '/repo',
  available: true,
  sha: '0123456789abcdef0123456789abcdef01234567',
  shortSha: '0123456',
  authorName: 'Alice',
  authorEmail: 'alice@example.com',
  authorDate: 1_700_000_000,
  subject: 'feat: git panel',
  body: 'Full commit body',
  files: [{ path: 'src/app.ts', added: 5, removed: 2, isBinary: false }],
  filesCount: 1,
  linesAdded: 5,
  linesRemoved: 2,
  hiddenCount: 0,
};

const sampleWorktrees: DaemonGitWorktreesResult = {
  v: 1,
  workspaceCwd: '/repo',
  available: true,
  worktrees: [
    {
      path: '/repo',
      head: '0123456789abcdef',
      branch: 'main',
      detached: false,
      bare: false,
      isMain: true,
      isWorkspace: true,
    },
    {
      path: '/repo/.qwen/worktrees/feat',
      head: 'abcdef0123456789',
      branch: 'feat/x',
      detached: false,
      bare: false,
      isMain: false,
      isWorkspace: false,
    },
  ],
};

const sampleWorktreeStatus: DaemonGitWorktreeStatus = {
  v: 1,
  path: '/repo/.qwen/worktrees/feat',
  available: true,
  branch: 'feat/x',
  detached: false,
  hasHead: true,
  staged: 0,
  unstaged: 1,
  untracked: 0,
  conflicted: 0,
  ahead: 0,
  behind: 0,
};

const sampleWorktreeStatuses: DaemonGitWorktreeStatusesResult = {
  v: 1,
  items: [
    {
      path: '/repo/.qwen/worktrees/feat',
      available: true,
      branch: 'feat/x',
      detached: false,
      hasHead: true,
      staged: 0,
      unstaged: 1,
      untracked: 0,
      conflicted: 0,
      ahead: 0,
      behind: 0,
    },
  ],
};

async function mount(
  daemon: WorkspaceGitDaemon,
  scopes: string[] = ['owner'],
) {
  const auditRows: AuditEntry[] = [];
  const audit: AuditRecorder = {
    record: async (entry) => {
      auditRows.push(entry);
    },
  };
  const routes = createWorkspaceGitRoutes(daemon, audit);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as { rcClient?: unknown }).rcClient = {
      id: 'tok-1',
      scopes,
    };
    next();
  });

  app.get('/rc/workspace/git', requireScope(WRITE, audit), routes.status);
  app.get('/rc/workspace/git/diff', requireScope(WRITE, audit), routes.diff);
  app.get(
    '/rc/workspace/git/diff/file',
    requireScope(WRITE, audit),
    routes.diffFile,
  );
  app.get(
    '/rc/workspace/git/branches',
    requireScope(WRITE, audit),
    routes.branches,
  );
  app.get('/rc/workspace/git/log', requireScope(WRITE, audit), routes.log);
  app.get(
    '/rc/workspace/git/log/commit',
    requireScope(WRITE, audit),
    routes.commitDetail,
  );
  app.get(
    '/rc/workspace/git/worktrees',
    requireScope(WRITE, audit),
    routes.worktrees,
  );
  app.get(
    '/rc/workspace/git/worktrees/status',
    requireScope(WRITE, audit),
    routes.worktreeStatus,
  );
  app.post(
    '/rc/workspace/git/worktrees/statuses',
    requireScope(WRITE, audit),
    routes.worktreeStatuses,
  );
  app.post(
    '/rc/workspace/git/checkout',
    requireScope(OWNER, audit),
    routes.checkout,
  );
  app.post(
    '/rc/workspace/git/branch',
    requireScope(OWNER, audit),
    routes.createBranch,
  );
  app.post(
    '/rc/workspace/git/commit',
    requireScope(OWNER, audit),
    routes.commit,
  );
  app.post('/rc/workspace/git/pull', requireScope(OWNER, audit), routes.pull);
  app.post('/rc/workspace/git/push', requireScope(OWNER, audit), routes.push);
  app.post(
    '/rc/workspace/git/worktrees/remove',
    requireScope(OWNER, audit),
    routes.removeWorktree,
  );
  app.get(
    '/rc/workspace/git/remotes',
    requireScope(WRITE, audit),
    routes.remotes,
  );
  app.post(
    '/rc/workspace/git/remote',
    requireScope(OWNER, audit),
    routes.addRemote,
  );
  app.post(
    '/rc/workspace/git/remote/remove',
    requireScope(OWNER, audit),
    routes.removeRemote,
  );

  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const port = (server.address() as AddressInfo).port;
  return {
    base: `http://127.0.0.1:${port}`,
    auditRows,
    close: () => new Promise((r) => server.close(r)),
  };
}

describe('workspace git routes (#324)', () => {
  it('relays all git read routes and forwards optional workspace selectors', async () => {
    const getWorkspaceGitStatus = vi.fn(async () => sampleStatus);
    const getWorkspaceGitDiff = vi.fn(async () => sampleDiff);
    const getWorkspaceGitDiffFile = vi.fn(async () => sampleDiffFile);
    const getWorkspaceGitBranches = vi.fn(async () => sampleBranches);
    const getWorkspaceGitLog = vi.fn(async () => sampleLog);
    const getWorkspaceGitCommitDetail = vi.fn(async () => sampleCommitDetail);
    const listWorkspaceGitWorktrees = vi.fn(async () => sampleWorktrees);
    const getWorkspaceGitWorktreeStatus = vi.fn(
      async () => sampleWorktreeStatus,
    );
    const getWorkspaceGitWorktreeStatuses = vi.fn(
      async () => sampleWorktreeStatuses,
    );

    const { base, close } = await mount(
      {
        getWorkspaceGitStatus,
        getWorkspaceGitDiff,
        getWorkspaceGitDiffFile,
        getWorkspaceGitBranches,
        getWorkspaceGitLog,
        getWorkspaceGitCommitDetail,
        listWorkspaceGitWorktrees,
        getWorkspaceGitWorktreeStatus,
        getWorkspaceGitWorktreeStatuses,
      },
      ['write'],
    );
    try {
      const ws = encodeURIComponent('/repo/a');
      expect((await fetch(`${base}/rc/workspace/git?wait=1&workspace=${ws}`)).status).toBe(200);
      expect(getWorkspaceGitStatus).toHaveBeenCalledWith({
        wait: true,
        workspaceCwd: '/repo/a',
      });

      const diffRes = await fetch(`${base}/rc/workspace/git/diff?workspace=${ws}`);
      expect(diffRes.status).toBe(200);
      await expect(diffRes.json()).resolves.toEqual(sampleDiff);
      expect(getWorkspaceGitDiff).toHaveBeenCalledWith({
        workspaceCwd: '/repo/a',
      });

      const fileRes = await fetch(
        `${base}/rc/workspace/git/diff/file?path=src/app.ts&oldPath=src/old.ts&workspace=${ws}`,
      );
      expect(fileRes.status).toBe(200);
      await expect(fileRes.json()).resolves.toEqual(sampleDiffFile);
      expect(getWorkspaceGitDiffFile).toHaveBeenCalledWith(
        'src/app.ts',
        'src/old.ts',
        { workspaceCwd: '/repo/a' },
      );

      expect((await fetch(`${base}/rc/workspace/git/branches?workspace=${ws}`)).status).toBe(200);
      expect(getWorkspaceGitBranches).toHaveBeenCalledWith({
        workspaceCwd: '/repo/a',
      });

      const logRes = await fetch(
        `${base}/rc/workspace/git/log?limit=25&skip=10&search=panel&all=1&workspace=${ws}`,
      );
      expect(logRes.status).toBe(200);
      expect(getWorkspaceGitLog).toHaveBeenCalledWith({
        limit: 25,
        skip: 10,
        options: { all: true, search: 'panel' },
        workspaceCwd: '/repo/a',
      });

      const commitRes = await fetch(
        `${base}/rc/workspace/git/log/commit?sha=0123456&workspace=${ws}`,
      );
      expect(commitRes.status).toBe(200);
      await expect(commitRes.json()).resolves.toEqual(sampleCommitDetail);
      expect(getWorkspaceGitCommitDetail).toHaveBeenCalledWith('0123456', {
        workspaceCwd: '/repo/a',
      });

      expect((await fetch(`${base}/rc/workspace/git/worktrees?workspace=${ws}`)).status).toBe(200);
      expect(listWorkspaceGitWorktrees).toHaveBeenCalledWith({
        workspaceCwd: '/repo/a',
      });

      const wtSt = await fetch(
        `${base}/rc/workspace/git/worktrees/status?path=${encodeURIComponent('/repo/.qwen/worktrees/feat')}&workspace=${ws}`,
      );
      expect(wtSt.status).toBe(200);
      expect(getWorkspaceGitWorktreeStatus).toHaveBeenCalledWith(
        '/repo/.qwen/worktrees/feat',
        { workspaceCwd: '/repo/a' },
      );

      const wtBatch = await fetch(`${base}/rc/workspace/git/worktrees/statuses`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paths: ['/repo/.qwen/worktrees/feat'],
          workspace: '/repo/a',
        }),
      });
      expect(wtBatch.status).toBe(200);
      expect(getWorkspaceGitWorktreeStatuses).toHaveBeenCalledWith(
        ['/repo/.qwen/worktrees/feat'],
        { workspaceCwd: '/repo/a' },
      );
    } finally {
      await close();
    }
  });

  it('enforces WRITE floor on reads and OWNER floor on mutations', async () => {
    const getWorkspaceGitStatus = vi.fn(async () => sampleStatus);
    const checkoutWorkspaceGitRef = vi.fn(
      async (): Promise<DaemonGitCheckoutResult> => ({
        branch: 'feat/x',
        detached: false,
      }),
    );

    const reader = await mount(
      { getWorkspaceGitStatus, checkoutWorkspaceGitRef },
      ['session:read'],
    );
    const writer = await mount(
      { getWorkspaceGitStatus, checkoutWorkspaceGitRef },
      ['write'],
    );
    try {
      expect((await fetch(`${reader.base}/rc/workspace/git`)).status).toBe(403);
      expect((await fetch(`${writer.base}/rc/workspace/git`)).status).toBe(200);

      const writerCheckout = await fetch(
        `${writer.base}/rc/workspace/git/checkout`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ref: 'feat/x' }),
        },
      );
      expect(writerCheckout.status).toBe(403);
      expect(checkoutWorkspaceGitRef).not.toHaveBeenCalled();
    } finally {
      await reader.close();
      await writer.close();
    }
  });

  it('validates inputs strictly before calling the daemon', async () => {
    const getWorkspaceGitDiffFile = vi.fn(async () => sampleDiffFile);
    const getWorkspaceGitCommitDetail = vi.fn(async () => sampleCommitDetail);
    const checkoutWorkspaceGitRef = vi.fn();
    const createWorkspaceGitBranch = vi.fn();
    const commitWorkspaceGit = vi.fn();
    const removeWorkspaceGitWorktree = vi.fn();

    const { base, close } = await mount({
      getWorkspaceGitDiffFile,
      getWorkspaceGitCommitDetail,
      checkoutWorkspaceGitRef,
      createWorkspaceGitBranch,
      commitWorkspaceGit,
      removeWorkspaceGitWorktree,
    });
    try {
      expect(
        (await fetch(`${base}/rc/workspace/git/diff/file`)).status,
      ).toBe(400);
      expect(
        (await fetch(`${base}/rc/workspace/git/log/commit?sha=not-hex!`)).status,
      ).toBe(400);
      expect(
        (await fetch(`${base}/rc/workspace/git/log/commit?sha=12345`)).status,
      ).toBe(400);
      expect(
        (await fetch(`${base}/rc/workspace/git/log?limit=0`)).status,
      ).toBe(400);
      expect(
        (await fetch(`${base}/rc/workspace/git/log?limit=999`)).status,
      ).toBe(400);
      expect(
        (await fetch(`${base}/rc/workspace/git/log?skip=-1`)).status,
      ).toBe(400);

      const badRef = await fetch(`${base}/rc/workspace/git/checkout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ref: '--upload-pack=evil' }),
      });
      expect(badRef.status).toBe(400);
      expect((await badRef.json()).code).toBe('invalid_ref');

      const badBranch = await fetch(`${base}/rc/workspace/git/branch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'bad branch name' }),
      });
      expect(badBranch.status).toBe(400);
      expect((await badBranch.json()).code).toBe('invalid_branch_name');

      const badCommit = await fetch(`${base}/rc/workspace/git/commit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: '   ' }),
      });
      expect(badCommit.status).toBe(400);
      expect((await badCommit.json()).code).toBe('invalid_commit_message');

      const badBool = await fetch(`${base}/rc/workspace/git/pull`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rebase: 'yes' }),
      });
      expect(badBool.status).toBe(400);
      expect((await badBool.json()).code).toBe('invalid_rebase');

      const badWt = await fetch(`${base}/rc/workspace/git/worktrees/remove`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: '' }),
      });
      expect(badWt.status).toBe(400);
      expect((await badWt.json()).code).toBe('invalid_path');

      expect(getWorkspaceGitDiffFile).not.toHaveBeenCalled();
      expect(getWorkspaceGitCommitDetail).not.toHaveBeenCalled();
      expect(checkoutWorkspaceGitRef).not.toHaveBeenCalled();
      expect(createWorkspaceGitBranch).not.toHaveBeenCalled();
      expect(commitWorkspaceGit).not.toHaveBeenCalled();
      expect(removeWorkspaceGitWorktree).not.toHaveBeenCalled();
    } finally {
      await close();
    }
  });

  it('executes all git mutations and records audit entries', async () => {
    const checkoutWorkspaceGitRef = vi.fn(
      async (): Promise<DaemonGitCheckoutResult> => ({
        branch: 'feat/demo',
        detached: false,
      }),
    );
    const createWorkspaceGitBranch = vi.fn(
      async (): Promise<DaemonGitCheckoutResult> => ({
        branch: 'feat/new',
        detached: false,
      }),
    );
    const commitWorkspaceGit = vi.fn(
      async (): Promise<DaemonGitCommitResult> => ({
        sha: '0123456789abcdef',
        subject: 'feat: commit',
      }),
    );
    const pullWorkspaceGit = vi.fn(
      async (): Promise<DaemonGitPullResult> => ({
        success: true,
        output: 'Already up to date.',
      }),
    );
    const pushWorkspaceGit = vi.fn(
      async (): Promise<DaemonGitPushResult> => ({
        success: true,
        output: 'Everything up-to-date',
      }),
    );
    const removeWorkspaceGitWorktree = vi.fn(
      async (): Promise<DaemonGitWorktreeRemoveResult> => ({
        removed: true,
        path: '/repo/.qwen/worktrees/feat',
      }),
    );

    const { base, auditRows, close } = await mount({
      checkoutWorkspaceGitRef,
      createWorkspaceGitBranch,
      commitWorkspaceGit,
      pullWorkspaceGit,
      pushWorkspaceGit,
      removeWorkspaceGitWorktree,
    });
    try {
      expect(
        (
          await fetch(`${base}/rc/workspace/git/checkout`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              ref: 'feat/demo',
              stash: true,
              workspace: '/repo',
            }),
          })
        ).status,
      ).toBe(200);
      expect(checkoutWorkspaceGitRef).toHaveBeenCalledWith(
        'feat/demo',
        { stash: true, workspaceCwd: '/repo' },
        60_000,
      );

      expect(
        (
          await fetch(`${base}/rc/workspace/git/branch`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              name: 'feat/new',
              startPoint: 'main',
            }),
          })
        ).status,
      ).toBe(200);

      expect(
        (
          await fetch(`${base}/rc/workspace/git/commit`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ message: 'feat: commit', all: true }),
          })
        ).status,
      ).toBe(200);

      expect(
        (
          await fetch(`${base}/rc/workspace/git/pull`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ rebase: true }),
          })
        ).status,
      ).toBe(200);

      expect(
        (
          await fetch(`${base}/rc/workspace/git/push`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ setUpstream: true }),
          })
        ).status,
      ).toBe(200);

      expect(
        (
          await fetch(`${base}/rc/workspace/git/worktrees/remove`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              path: '/repo/.qwen/worktrees/feat',
              force: false,
            }),
          })
        ).status,
      ).toBe(200);

      expect(auditRows.map((r) => r.action)).toEqual([
        'workspace_git_checkout',
        'workspace_git_branch_created',
        'workspace_git_committed',
        'workspace_git_pulled',
        'workspace_git_pushed',
        'workspace_git_worktree_removed',
      ]);
      expect(auditRows[0]?.target).toBe('feat/demo');
      expect(auditRows[2]?.target).toBe('0123456789abcdef');
    } finally {
      await close();
    }
  });

  it('preserves 409 conflict codes/payloads and maps bare 404 to 502 workspace_git_unsupported', async () => {
    const checkoutWorkspaceGitRef = vi.fn(async () => {
      throw Object.assign(new Error('409'), {
        status: 409,
        body: {
          error: 'dirty_working_tree',
          message: 'Working tree has uncommitted changes',
          stashSha: 'abcdef123456',
        },
      });
    });
    const removeWorkspaceGitWorktree = vi.fn(async () => {
      throw Object.assign(new Error('409'), {
        status: 409,
        body: {
          error: 'Worktree has 2 active sessions',
          code: 'worktree_in_use',
          sessions: 2,
        },
      });
    });
    const getWorkspaceGitStatus = vi.fn(async () => {
      throw Object.assign(new Error('404'), {
        status: 404,
        body: { error: 'Not Found' },
      });
    });

    const { base, close } = await mount({
      checkoutWorkspaceGitRef,
      removeWorkspaceGitWorktree,
      getWorkspaceGitStatus,
    });
    try {
      const dirtyRes = await fetch(`${base}/rc/workspace/git/checkout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ref: 'main' }),
      });
      expect(dirtyRes.status).toBe(409);
      await expect(dirtyRes.json()).resolves.toMatchObject({
        code: 'dirty_working_tree',
        error: 'Working tree has uncommitted changes',
        stashSha: 'abcdef123456',
      });

      const inUseRes = await fetch(
        `${base}/rc/workspace/git/worktrees/remove`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: '/repo/.qwen/worktrees/feat' }),
        },
      );
      expect(inUseRes.status).toBe(409);
      await expect(inUseRes.json()).resolves.toMatchObject({
        code: 'worktree_in_use',
        error: 'Worktree has 2 active sessions',
        sessions: 2,
      });

      const unsupportedRes = await fetch(`${base}/rc/workspace/git`);
      expect(unsupportedRes.status).toBe(502);
      await expect(unsupportedRes.json()).resolves.toMatchObject({
        code: 'workspace_git_unsupported',
      });
    } finally {
      await close();
    }
  });
});

describe('Workspace Git remotes routes (#333)', () => {
  const sampleRemotes: DaemonGitRemotesResult = {
    v: 1,
    workspaceCwd: '/repo',
    available: true,
    remotes: [
      {
        name: 'origin',
        fetchUrl: 'https://github.com/org/repo.git',
        pushUrl: 'https://github.com/org/repo.git',
        extraFetchUrls: 0,
        extraPushUrls: 0,
        promisor: false,
        customRefspec: false,
        otherSettings: 0,
      },
    ],
  };

  it('lists remotes (WRITE), adds & removes remotes (OWNER) with auditing', async () => {
    const listWorkspaceGitRemotes = vi.fn(async () => sampleRemotes);
    const addWorkspaceGitRemote = vi.fn(
      async (): Promise<DaemonGitRemoteMutationResult> => ({
        v: 1,
        workspaceCwd: '/repo',
        remotes: [
          ...sampleRemotes.remotes,
          {
            name: 'upstream',
            fetchUrl: 'https://github.com/upstream/repo.git',
            pushUrl: 'https://github.com/upstream/repo.git',
            extraFetchUrls: 0,
            extraPushUrls: 0,
            promisor: false,
            customRefspec: false,
            otherSettings: 0,
          },
        ],
      }),
    );
    const removeWorkspaceGitRemote = vi.fn(
      async (): Promise<DaemonGitRemoteMutationResult> => ({
        v: 1,
        workspaceCwd: '/repo',
        remotes: sampleRemotes.remotes,
      }),
    );

    const { base, auditRows, close } = await mount(
      {
        listWorkspaceGitRemotes,
        addWorkspaceGitRemote,
        removeWorkspaceGitRemote,
      },
      ['owner'],
    );
    try {
      const listRes = await fetch(
        `${base}/rc/workspace/git/remotes?workspace=/repo`,
      );
      expect(listRes.status).toBe(200);
      await expect(listRes.json()).resolves.toEqual(sampleRemotes);
      expect(listWorkspaceGitRemotes).toHaveBeenCalledWith({
        workspaceCwd: '/repo',
      });

      const addRes = await fetch(`${base}/rc/workspace/git/remote`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'upstream',
          url: 'https://github.com/upstream/repo.git',
          workspace: '/repo',
        }),
      });
      expect(addRes.status).toBe(200);
      expect(addWorkspaceGitRemote).toHaveBeenCalledWith(
        'upstream',
        'https://github.com/upstream/repo.git',
        { workspaceCwd: '/repo' },
      );

      const remRes = await fetch(`${base}/rc/workspace/git/remote/remove`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'upstream', workspace: '/repo' }),
      });
      expect(remRes.status).toBe(200);
      expect(removeWorkspaceGitRemote).toHaveBeenCalledWith('upstream', {
        workspaceCwd: '/repo',
      });

      expect(auditRows.map((a) => a.action)).toEqual([
        'workspace_git_remote_added',
        'workspace_git_remote_removed',
      ]);
      expect(auditRows[0]?.target).toBe('upstream');
      expect(auditRows[1]?.target).toBe('upstream');
    } finally {
      await close();
    }
  });

  it('validates remote name and url and enforces OWNER gate on add/remove', async () => {
    const listWorkspaceGitRemotes = vi.fn(async () => sampleRemotes);
    const { base: writeBase, close: closeWrite } = await mount(
      { listWorkspaceGitRemotes },
      ['write'],
    );
    try {
      expect((await fetch(`${writeBase}/rc/workspace/git/remotes`)).status).toBe(
        200,
      );
      expect(
        (
          await fetch(`${writeBase}/rc/workspace/git/remote`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              name: 'upstream',
              url: 'https://github.com/u/r.git',
            }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await fetch(`${writeBase}/rc/workspace/git/remote/remove`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: 'upstream' }),
          })
        ).status,
      ).toBe(403);
    } finally {
      await closeWrite();
    }

    const { base: ownerBase, close: closeOwner } = await mount({}, ['owner']);
    try {
      expect(
        (
          await fetch(`${ownerBase}/rc/workspace/git/remote`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              name: 'bad name',
              url: 'https://github.com/u/r.git',
            }),
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await fetch(`${ownerBase}/rc/workspace/git/remote`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: 'upstream', url: '   ' }),
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await fetch(`${ownerBase}/rc/workspace/git/remote/remove`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: '' }),
          })
        ).status,
      ).toBe(400);
    } finally {
      await closeOwner();
    }
  });
});
