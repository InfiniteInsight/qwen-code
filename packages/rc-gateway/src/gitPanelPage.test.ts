/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(here, '..', 'public', 'index.html'), 'utf8');
const gitModuleJs = readFileSync(
  join(here, '..', 'public', 'modules', 'panel-git.js'),
  'utf8',
);
const statusControlsModuleJs = readFileSync(
  join(here, '..', 'public', 'modules', 'core-status-controls.js'),
  'utf8',
);

function extract(name: string): string {
  const start = gitModuleJs.search(
    new RegExp(`\\n {2}(async )?function ${name}\\(`),
  );
  expect(start, `function ${name} in panel-git.js`).toBeGreaterThan(-1);
  const end = gitModuleJs.indexOf('\n  }\n', start);
  expect(end).toBeGreaterThan(start);
  return gitModuleJs.slice(start, end + '\n  }\n'.length);
}

describe('public/index.html Git panel & Compact context UI (#324)', () => {
  it('has valid JavaScript syntax in all inline <script> blocks', () => {
    const scriptMatches = [
      ...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi),
    ];
    expect(scriptMatches.length).toBeGreaterThan(0);
    for (const match of scriptMatches) {
      const code = match[1] ?? '';
      if (!code.trim()) continue;
      expect(() => new vm.Script(code)).not.toThrow();
    }
    expect(() => new vm.Script(gitModuleJs)).not.toThrow();
    expect(html).toContain('/ui/modules/panel-git.js');
  });

  it('declares #panel-git, sub-tabs, workspace selector, #btn-compact-context wiring, and offline compact dialog', () => {
    const dom = new JSDOM(html);
    const doc = dom.window.document;

    expect(doc.getElementById('more-git')?.getAttribute('data-panel')).toBe(
      'git',
    );
    expect(doc.getElementById('panel-git')?.getAttribute('data-panel')).toBe(
      'git',
    );
    expect(doc.getElementById('git-workspace')).not.toBeNull();
    expect(doc.getElementById('git-tab-diff')).not.toBeNull();
    expect(doc.getElementById('git-tab-branches')).not.toBeNull();
    expect(doc.getElementById('git-tab-log')).not.toBeNull();
    expect(doc.getElementById('git-tab-worktrees')).not.toBeNull();
    expect(doc.getElementById('git-commit-form')).not.toBeNull();
    expect(doc.getElementById('git-branch-create-form')).not.toBeNull();
    expect(doc.getElementById('git-log-form')).not.toBeNull();
    expect(doc.getElementById('h1-menu-compact-transcript')).not.toBeNull();
    expect(doc.getElementById('compact-transcript-dialog')).not.toBeNull();
    expect(statusControlsModuleJs).toContain("btn.id = 'btn-compact-context'");
    expect(gitModuleJs).toContain('/supported-commands/compact');
    expect(gitModuleJs).toContain("'/compact'");
  });

  it('renders git status, unified diff hunks, branches, log, and worktrees safely (XSS-proof)', () => {
    const dom = new JSDOM(`<!doctype html><html><body>
      <span id="more-git-val"></span>
      <div id="git-status-bar" hidden></div>
      <div id="git-diff-summary"></div>
      <div id="git-diff-files"></div>
      <div id="git-diff-empty" hidden></div>
      <div id="git-quick-ops" hidden>
        <button id="git-commit-btn"></button>
        <button id="git-pull-btn"></button>
        <button id="git-pull-rebase-btn"></button>
        <button id="git-push-btn"></button>
      </div>
      <div id="git-branch-create-card" hidden>
        <button id="git-new-branch-submit"></button>
      </div>
      <div id="git-branches-local"></div>
      <div id="git-branches-local-empty" hidden></div>
      <div id="git-branches-remote"></div>
      <div id="git-branches-remote-empty" hidden></div>
      <div id="git-log-list"></div>
      <div id="git-log-empty" hidden></div>
      <button id="git-log-more" hidden></button>
      <div id="git-worktrees-list"></div>
      <div id="git-worktrees-empty" hidden></div>
    </body></html>`);
    const doc = dom.window.document;
    const $ = (id: string) => doc.getElementById(id);

    const fns = [
      'gitOwnerOn',
      'formatRelativeGitDate',
      'renderGitStatusBar',
      'renderGitFileHunks',
      'renderGitDiffFiles',
      'renderGitBranches',
      'renderGitLog',
      'renderGitWorktrees',
    ];
    const xss = '<img src=x onerror=alert(1)>';
    const capsObj = { remoteControl: { workspaceGit: true, ownerScope: true } };
    const sandbox: Record<string, unknown> = {
      document: doc,
      $,
      caps: capsObj,
      ctx: {
        get caps() {
          return capsObj;
        },
      },
      gitState: {
        status: {
          branch: `feat/${xss}`,
          detached: false,
          ahead: 2,
          behind: 1,
          staged: 1,
          unstaged: 1,
          untracked: 0,
          conflicted: 0,
        },
        diff: {
          available: true,
          filesCount: 1,
          linesAdded: 2,
          linesRemoved: 1,
          hiddenCount: 0,
          files: [
            {
              path: `src/${xss}.ts`,
              added: 2,
              removed: 1,
              isBinary: false,
              isUntracked: false,
              isDeleted: false,
              truncated: false,
            },
          ],
        },
        expandedFileKey: `src/${xss}.ts`,
        fileHunks: {
          [`src/${xss}.ts`]: {
            available: true,
            hunks: [
              {
                oldStart: 1,
                oldLines: 2,
                newStart: 1,
                newLines: 3,
                lines: [
                  ' unchanged',
                  `-old ${xss}`,
                  `+new ${xss}`,
                ],
              },
            ],
            truncated: true,
          },
        },
        branches: {
          available: true,
          detached: false,
          local: [
            {
              name: `feat/${xss}`,
              isHead: true,
              ahead: 2,
              behind: 0,
              commitDate: Math.floor(Date.now() / 1000) - 120,
              commitSubject: `msg ${xss}`,
            },
            {
              name: 'main',
              isHead: false,
              ahead: 0,
              behind: 0,
              commitDate: Math.floor(Date.now() / 1000) - 3600,
              commitSubject: 'base',
            },
          ],
          remote: [],
        },
        logEntries: [
          {
            sha: '0123456789abcdef0123456789abcdef01234567',
            shortSha: '0123456',
            authorName: `Bob ${xss}`,
            authorDate: Math.floor(Date.now() / 1000) - 600,
            subject: `fix: ${xss}`,
            refs: 'HEAD -> main',
            parents: [],
          },
        ],
        logHasMore: true,
        expandedSha: null,
        commitDetails: {},
        worktrees: {
          available: true,
          worktrees: [
            {
              path: '/repo',
              head: '0123456',
              branch: 'main',
              detached: false,
              bare: false,
              isMain: true,
              isWorkspace: true,
            },
            {
              path: `/repo/.qwen/worktrees/${xss}`,
              head: 'abcdef1',
              branch: 'wt-1',
              detached: false,
              bare: false,
              isMain: false,
              isWorkspace: false,
              sessionSummary: { liveSessions: 1, totalSessions: 2 },
            },
          ],
        },
        worktreeStatuses: {
          [`/repo/.qwen/worktrees/${xss}`]: {
            available: true,
            staged: 0,
            unstaged: 2,
            untracked: 0,
            conflicted: 0,
          },
        },
        confirmRemovePath: null,
        forceRemovePath: null,
        busy: false,
      },
      loadGitFileHunks: () => {},
      loadGitCommitDetail: () => {},
      runGitCheckout: () => {},
      runGitRemoveWorktree: () => {},
    };

    vm.runInNewContext(
      fns.map(extract).join('\n') +
        fns.map((n) => `\nthis.${n} = ${n};`).join(''),
      sandbox,
    );

    (sandbox['renderGitStatusBar'] as () => void)();
    (sandbox['renderGitDiffFiles'] as () => void)();
    (sandbox['renderGitBranches'] as () => void)();
    (sandbox['renderGitLog'] as () => void)();
    (sandbox['renderGitWorktrees'] as () => void)();

    // Zero injected <img> elements anywhere across all 4 Git views.
    expect(doc.querySelectorAll('img').length).toBe(0);

    // Status bar shows branch + ahead/behind + dirty counts.
    expect($('git-status-bar')?.textContent).toContain(`feat/${xss}`);
    expect($('git-status-bar')?.textContent).toContain('+2 ahead');
    expect($('git-status-bar')?.textContent).toContain('-1 behind');

    // Diff hunks render color-coded classes and truncation notice.
    expect(doc.querySelectorAll('.git-hunk-hdr').length).toBe(2);
    expect(doc.querySelector('.git-diff-add')?.textContent).toContain(
      `+new ${xss}`,
    );
    expect(doc.querySelector('.git-diff-del')?.textContent).toContain(
      `-old ${xss}`,
    );

    // Branches list renders HEAD badge and Checkout button for non-HEAD branch.
    expect($('git-branches-local')?.textContent).toContain('HEAD');
    expect($('git-branches-local')?.textContent).toContain('Checkout');

    // Log list renders shortSha, subject, refs, and Load more button.
    expect($('git-log-list')?.textContent).toContain('0123456');
    expect($('git-log-list')?.textContent).toContain(`fix: ${xss}`);
    expect($('git-log-more')?.hidden).toBe(false);

    // Worktrees list renders dirty badge, session summary, and Remove button only on non-main worktree.
    const wtButtons = doc.querySelectorAll('#git-worktrees-list button');
    expect(wtButtons.length).toBe(1);
    expect(wtButtons[0]?.textContent).toBe('Remove');
    expect($('git-worktrees-list')?.textContent).toContain('2 dirty');
    expect($('git-worktrees-list')?.textContent).toContain(
      'Sessions: 1 active / 2 total',
    );
  });

  it('handles live /compact and offline transcript compaction dry-run & 409 session_busy feedback', async () => {
    const dom = new JSDOM(`<!doctype html><html><body>
      <div id="compact-transcript-summary"></div>
      <div id="compact-transcript-note" hidden></div>
      <button id="compact-transcript-run" disabled></button>
    </body></html>`);
    const doc = dom.window.document;
    const $ = (id: string) => doc.getElementById(id);

    const fetchMock = vi
      .fn()
      // 1. Live /compact success
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ stopReason: 'end_turn' }),
      })
      // 2. Offline dry-run preview with reclaimable bytes
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          status: 'dry_run',
          beforeBytes: 20_480,
          afterBytes: 10_240,
          savedBytes: 10_240,
        }),
      })
      // 3. Offline 409 session_busy
      .mockResolvedValueOnce({
        ok: false,
        status: 409,
        json: async () => ({
          error: 'Session is live',
          code: 'session_busy',
        }),
      });

    const fns = [
      'canCompactContext',
      'runLiveContextCompact',
      'formatCompactBytes',
      'runOfflineTranscriptCompact',
    ];
    const renderFooter = vi.fn();
    const fetchContextUsage = vi.fn();
    const setStatus = vi.fn();
    const capsObj = {
      remoteControl: {
        writeScope: true,
        sessionTranscriptCompact: true,
      },
    };
    const ctxInfoObj = { cwd: '/repo' };
    const sandbox: Record<string, unknown> = {
      document: doc,
      $,
      fetch: fetchMock,
      encodeURIComponent,
      caps: capsObj,
      watchedSessionId: 'sess-1',
      ctxInfo: ctxInfoObj,
      ctx: {
        get caps() {
          return capsObj;
        },
        get watchedSessionId() {
          return 'sess-1';
        },
        get ctxInfo() {
          return ctxInfoObj;
        },
      },
      token: () => 'tok',
      panelAuthHeaders: () => ({ Authorization: 'Bearer tok' }),
      activePanelWorkspaceCwd: () => '/repo',
      describeFailure: (_r: unknown, b: { error?: string } | null) =>
        b?.error ?? 'failed',
      failureOf: (e: unknown) => String(e),
      renderFooter,
      fetchContextUsage,
      setStatus,
      compactContextState: {
        busy: false,
        note: '',
        isError: false,
        sessionId: null,
        supported: null,
      },
      offlineCompactState: {
        sessionId: 'sess-1',
        busy: false,
        canRun: false,
      },
    };

    vm.runInNewContext(
      fns.map(extract).join('\n') +
        fns.map((n) => `\nthis.${n} = ${n};`).join(''),
      sandbox,
    );

    expect((sandbox['canCompactContext'] as () => boolean)()).toBe(true);
    await (sandbox['runLiveContextCompact'] as () => Promise<void>)();
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      '/session/sess-1/supported-commands/compact',
    );
    expect(setStatus).toHaveBeenCalledWith('Context compacted');
    expect(fetchContextUsage).toHaveBeenCalledWith('sess-1');

    await (
      sandbox['runOfflineTranscriptCompact'] as (d: boolean) => Promise<void>
    )(true);
    expect(fetchMock.mock.calls[1]?.[0]).toBe('/session/sess-1/compact');
    expect($('compact-transcript-summary')?.textContent).toContain('20.0 KiB');
    expect($('compact-transcript-summary')?.textContent).toContain(
      'saves 10.0 KiB',
    );
    expect(
      ($('compact-transcript-run') as HTMLButtonElement).disabled,
    ).toBe(false);

    await (
      sandbox['runOfflineTranscriptCompact'] as (d: boolean) => Promise<void>
    )(false);
    expect($('compact-transcript-summary')?.textContent).toContain(
      'currently live',
    );
    expect(
      ($('compact-transcript-run') as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it('keeps mobile touch targets >= 40px on git log rows and panel checkbox labels (#328)', () => {
    const panelsCss = readFileSync(
      join(here, '..', 'public', 'styles', 'panels.css'),
      'utf8',
    );
    expect(panelsCss).toContain('.git-log-head');
    expect(panelsCss).toMatch(/\.git-file-head\s*\{[^}]*min-height:\s*42px/s);
    expect(panelsCss).toMatch(/\.git-log-head\s*\{[^}]*min-height:\s*42px/s);
    expect(panelsCss).toMatch(
      /\.cfg-check-row label\s*\{[^}]*min-height:\s*40px/s,
    );
    expect(gitModuleJs).toContain(
      "shaBtn.className = 'git-file-head git-log-head'",
    );
    expect(gitModuleJs).not.toContain("shaBtn.style.padding = '0'");
  });
});
