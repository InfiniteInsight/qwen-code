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
const prsJs = readFileSync(
  join(here, '..', 'public', 'modules', 'panel-prs.js'),
  'utf8',
);
const gitJs = readFileSync(
  join(here, '..', 'public', 'modules', 'panel-git.js'),
  'utf8',
);
const permsJs = readFileSync(
  join(here, '..', 'public', 'modules', 'panel-permissions.js'),
  'utf8',
);
const daemonsJs = readFileSync(
  join(here, '..', 'public', 'modules', 'panel-daemons.js'),
  'utf8',
);

const XSS = '<img src=x onerror=alert(1)>';

function loadModule(
  code: string,
  name: string,
  dom: JSDOM,
  ctx: Record<string, unknown>,
  extraGlobals: Record<string, unknown> = {},
): Record<string, unknown> {
  const registered: Record<string, (c: Record<string, unknown>) => unknown> =
    Object.create(null);
  const win = dom.window as unknown as Record<string, unknown>;
  win.__rcRegisterModule = (
    modName: string,
    factory: (c: Record<string, unknown>) => unknown,
  ) => {
    registered[modName] = factory;
  };
  const sandbox: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    localStorage: dom.window.localStorage,
    URL,
    URLSearchParams,
    AbortSignal,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    confirm: () => true,
    ...extraGlobals,
  };
  vm.runInNewContext(code, sandbox);
  expect(typeof registered[name]).toBe('function');
  return registered[name](ctx) as Record<string, unknown>;
}

describe('#333 UI modules: PR discussion/reviews, Git remotes, Trust grant, Registered workspaces', () => {
  it('has valid JavaScript syntax in index.html and all four updated panel modules', () => {
    const scriptMatches = [
      ...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi),
    ];
    expect(scriptMatches.length).toBeGreaterThan(0);
    for (const match of scriptMatches) {
      const code = match[1] ?? '';
      if (!code.trim()) continue;
      expect(() => new vm.Script(code)).not.toThrow();
    }
    for (const modCode of [prsJs, gitJs, permsJs, daemonsJs]) {
      expect(() => new vm.Script(modCode)).not.toThrow();
    }
  });

  it('declares Remotes sub-tab in #panel-git and Registered workspaces card in #panel-daemons', () => {
    const dom = new JSDOM(html);
    const doc = dom.window.document;

    expect(doc.getElementById('git-tab-remotes')).not.toBeNull();
    expect(doc.getElementById('git-pane-remotes')).not.toBeNull();
    expect(doc.getElementById('git-remote-add-form')).not.toBeNull();
    expect(doc.getElementById('git-remotes-list')).not.toBeNull();

    expect(doc.getElementById('ws-manage')).not.toBeNull();
    expect(doc.getElementById('ws-manage-add-form')).not.toBeNull();
    expect(doc.getElementById('ws-manage-cwd')).not.toBeNull();
    expect(doc.getElementById('ws-manage-suggestions')).not.toBeNull();
    expect(doc.getElementById('ws-manage-scratch-btn')).not.toBeNull();
    expect(doc.getElementById('ws-manage-list')).not.toBeNull();
  });

  it('renders PR decision details, blocking reviews dismiss, discussion threads, pagination, comment & review composers safely (XSS-proof)', async () => {
    const dom = new JSDOM(
      `<!doctype html><html><body>
      <div id="prs-fleet-banner" hidden><span id="prs-fleet-title"></span><span id="prs-fleet-meta"></span><button id="prs-fleet-toggle"></button></div>
      <select id="prs-state"><option value="open">Open</option></select>
      <button id="prs-refresh"></button>
      <div id="prs-note" hidden></div>
      <div id="prs-list"></div>
      <div id="prs-empty" hidden></div>
      <span id="more-prs-val"></span>
    </body></html>`,
      { url: 'http://localhost/' },
    );
    const doc = dom.window.document;
    const $ = (id: string) => doc.getElementById(id);

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/discussion')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            v: 1,
            workspaceCwd: '/repo',
            fetchedAt: 1,
            discussion: {
              number: 42,
              url: 'https://github.com/org/repo/pull/42',
              title: 'Demo PR',
              author: 'alice',
              headSha: 'abcdef1234567890',
              body: 'Body text',
              comments: [
                {
                  id: 'c1',
                  kind: 'issue_comment',
                  author: XSS,
                  createdAt: '2026-12-22T01:00:00Z',
                  body: `Comment ${XSS}`,
                },
              ],
              commentsHasMore: true,
              commentsBeforeCursor: 'cur-1',
              reviewThreads: [
                {
                  id: 'rt1',
                  isResolved: false,
                  isOutdated: false,
                  path: `src/${XSS}.ts`,
                  line: 10,
                  comments: [
                    {
                      id: 'rtc1',
                      author: 'carol',
                      createdAt: '2026-12-22T01:10:00Z',
                      body: `Thread ${XSS}`,
                    },
                  ],
                },
              ],
            },
          }),
        };
      }
      if (init?.method === 'POST') {
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    });

    const caps = {
      remoteControl: { prTriage: true, prDiscussion: true, ownerScope: true },
    };
    const mod = loadModule(
      prsJs,
      'prs',
      dom,
      {
        $,
        activePanelWorkspaceCwd: () => '/repo',
        panelAuthHeaders: () => ({ Authorization: 'Bearer t' }),
        describeFailure: () => 'failed',
        failureOf: () => 'failed',
        token: () => 't',
        caps,
      },
      { fetch: fetchMock },
    );

    const prsState = mod.prsState as Record<string, unknown>;
    const pr = {
      number: 42,
      title: `PR ${XSS}`,
      state: 'open',
      isDraft: false,
      author: 'alice',
    };
    prsState.prs = [pr];
    prsState.expandedNumber = 42;
    (prsState.details as Record<number, unknown>)[42] = {
      loading: false,
      decision: {
        decision: {
          number: 42,
          state: 'open',
          isDraft: false,
          headSha: 'abcdef1234567890',
          labels: [{ name: `bug-${XSS}` }],
          approvedBy: ['bob'],
          approvedByTotal: 1,
          blockingReviews: [
            { id: '9001', author: 'carol', bodyExcerpt: `Fix ${XSS}` },
          ],
          unresolvedReviewThreads: 2,
          bodyExcerpt: `Summary ${XSS}`,
          checks: {
            items: [],
            overall: 'passing',
            passingCount: 1,
            failingCount: 0,
            pendingCount: 0,
            skippedCount: 0,
            totalCount: 1,
          },
          allowedMergeMethods: ['squash'],
          autoMergeAllowed: false,
          autoMergeRequest: null,
        },
        automationReports: [
          {
            id: 'r1',
            name: 'Verifier',
            source: 'bot_comment',
            status: 'passed',
            summary: `OK ${XSS}`,
            isStale: false,
          },
        ],
      },
      mergeInfo: null,
    };

    (mod.renderPrsPanel as () => void)();
    const list = $('prs-list')!;
    expect(list.querySelectorAll('img').length).toBe(0);
    expect(list.textContent).toContain('Approved by: @bob');
    expect(list.textContent).toContain('2 unresolved threads');
    expect(list.textContent).toContain('Blocking reviews (1)');
    expect(list.textContent).toContain('Automation reports');
    expect(list.textContent).toContain('Convert to draft');
    expect(list.textContent).toContain('Close PR');

    // Open collapsible Discussion & Reviews section
    const discBtn = list.querySelector(
      '.pr-discussion-toggle',
    ) as HTMLButtonElement;
    expect(discBtn).not.toBeNull();
    discBtn.click();
    await new Promise((r) => setTimeout(r, 20));

    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/rc/prs/42/discussion'),
      expect.anything(),
    );
    expect(list.querySelectorAll('img').length).toBe(0);
    expect(list.textContent).toContain('Load older comments');
    expect(list.textContent).toContain('Review threads (1)');
    expect(list.textContent).toContain('Post comment');
    expect(list.textContent).toContain('Submit review');
  });

  it('renders Git Remotes list, badges, and OWNER add/remove controls safely (XSS-proof)', () => {
    const dom = new JSDOM(
      `<!doctype html><html><body>
      <button id="h1-menu-compact-transcript"></button>
      <button id="compact-transcript-close"></button>
      <button id="compact-transcript-run"></button>
      <select id="git-workspace"></select>
      <button id="git-refresh"></button>
      <div id="git-note" hidden></div>
      <div id="git-conflict-bar" hidden></div>
      <div id="git-status-bar" hidden></div>
      <form id="git-commit-form"><textarea id="git-commit-msg"></textarea><input id="git-commit-all" type="checkbox" /></form>
      <button id="git-pull-btn"></button><button id="git-pull-rebase-btn"></button><button id="git-push-btn"></button>
      <form id="git-branch-create-form"><input id="git-new-branch-name" /><input id="git-new-branch-start" /></form>
      <form id="git-log-form"><input id="git-log-search" /><input id="git-log-all" type="checkbox" /></form>
      <button id="git-log-more"></button>
      <button id="git-tab-remotes"></button>
      <div id="git-pane-remotes">
        <div id="git-remote-add-card" hidden>
          <form id="git-remote-add-form">
            <input id="git-remote-name" />
            <input id="git-remote-url" />
            <button id="git-remote-add-submit" type="submit">Add</button>
          </form>
        </div>
        <div id="git-remotes-list"></div>
        <div id="git-remotes-empty" hidden></div>
      </div>
    </body></html>`,
      { url: 'http://localhost/' },
    );
    const doc = dom.window.document;
    const $ = (id: string) => doc.getElementById(id);

    const mod = loadModule(gitJs, 'git', dom, {
      $,
      activePanelWorkspaceCwd: () => '/repo',
      panelAuthHeaders: () => ({ Authorization: 'Bearer t' }),
      describeFailure: () => 'failed',
      failureOf: () => 'failed',
      renderFooter: () => {},
      renderList: () => {},
      fetchContextUsage: () => {},
      setStatus: () => {},
      token: () => 't',
      compactContextState: {},
      caps: {
        remoteControl: {
          workspaceGit: true,
          workspaceGitRemotes: true,
          ownerScope: true,
        },
      },
    });

    const gitState = mod.gitState as Record<string, unknown>;
    gitState.remotes = {
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        {
          name: `origin-${XSS}`,
          fetchUrl: `https://example.com/${XSS}.git`,
          pushUrl: 'ssh://git@example.com/push.git',
          extraFetchUrls: 1,
          extraPushUrls: 0,
          promisor: true,
          partialCloneFilter: 'blob:none',
          customRefspec: true,
          otherSettings: 0,
        },
      ],
    };

    (mod.renderGitRemotes as () => void)();
    const list = $('git-remotes-list')!;
    expect($('git-remote-add-card')!.hidden).toBe(false);
    expect(list.querySelectorAll('img').length).toBe(0);
    expect(list.textContent).toContain('promisor (blob:none)');
    expect(list.textContent).toContain('custom refspec');
    expect(list.textContent).toContain('push: ssh://git@example.com/push.git');
    expect(list.textContent).toContain('Remove');
  });

  it('shows Grant workspace trust button for OWNER on untrusted folder-trust-enabled workspace and posts /rc/workspace/trust/grant', async () => {
    const dom = new JSDOM(
      `<!doctype html><html><body>
      <div id="ws-trust-body"></div>
      <div id="ws-perm-rules"></div>
      <div id="ws-perm-decisions"></div>
      <div id="ws-perm-overlays"></div>
    </body></html>`,
      { url: 'http://localhost/' },
    );
    const doc = dom.window.document;
    const $ = (id: string) => doc.getElementById(id);

    let trusted = false;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/rc/workspace/trust/grant') && init?.method === 'POST') {
        trusted = true;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            v: 1,
            folderTrustEnabled: true,
            effective: { state: 'trusted', trusted: true },
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          v: 1,
          folderTrustEnabled: true,
          effective: { state: trusted ? 'trusted' : 'untrusted', trusted },
        }),
      };
    });

    const mod = loadModule(
      permsJs,
      'permissions',
      dom,
      {
        $,
        token: () => 'owner-tok',
        setStatus: () => {},
        wsLastData: {},
        caps: { remoteControl: { ownerScope: true, workspaceTrustGrant: true } },
        wsTargetCwd: '/repo/untrusted',
        wsKnownWorkspaces: ['/repo/untrusted'],
        permRules: null,
        permScope: 'workspace',
        daemonHasFeature: () => false,
        renderList: () => {},
      },
      { fetch: fetchMock, confirm: () => true },
    );

    await (mod.loadWorkspaceTrust as (notify: boolean) => Promise<void>)(false);
    const grantBtn = $('ws-trust-grant-btn') as HTMLButtonElement | null;
    expect(grantBtn).not.toBeNull();
    expect(grantBtn!.textContent).toBe('Grant workspace trust');

    grantBtn!.click();
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock).toHaveBeenCalledWith(
      '/rc/workspace/trust/grant',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ workspace: '/repo/untrusted' }),
      }),
    );
    // After refresh, workspace is trusted so grant button disappears
    expect($('ws-trust-grant-btn')).toBeNull();
  });

  it('renders Registered Workspaces list, suggestion chips, and 409 workspace_busy force-remove guidance safely (XSS-proof)', async () => {
    const dom = new JSDOM(
      `<!doctype html><html><body>
      <div id="daemons-rows"></div>
      <div id="daemons-empty"></div>
      <div id="daemons-body"></div>
      <button id="daemons-refresh-sessions"></button>
      <button id="daemons-refresh-gpus"></button>
      <div id="daemons-sessions"></div>
      <div id="daemons-gpus"></div>
      <span id="daemons-updated"></span>
      <input id="search-all-daemons" />
      <div id="llama-swap-empty"></div>
      <div id="llama-swap-rows"></div>
      <button id="llama-swap-refresh"></button>
      <section id="ws-manage" hidden>
        <div id="ws-manage-note" hidden></div>
        <form id="ws-manage-add-form">
          <input id="ws-manage-cwd" />
          <div id="ws-manage-suggestions" hidden></div>
          <input id="ws-manage-display-name" />
          <input id="ws-manage-persist" type="checkbox" checked />
          <button id="ws-manage-add-btn" type="submit">Add</button>
          <button id="ws-manage-scratch-btn" type="button">Scratch</button>
        </form>
        <div id="ws-manage-list"></div>
        <div id="ws-manage-empty" hidden></div>
      </section>
    </body></html>`,
      { url: 'http://localhost/' },
    );
    const doc = dom.window.document;
    const $ = (id: string) => doc.getElementById(id);

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/rc/workspaces' && init?.method === 'DELETE') {
        return {
          ok: false,
          status: 409,
          json: async () => ({
            error: 'Workspace busy',
            code: 'workspace_busy',
            activity: { sessions: 2, activePrompts: 1 },
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    });

    const mod = loadModule(
      daemonsJs,
      'daemons',
      dom,
      {
        $,
        token: () => 'owner-tok',
        panelAuthHeaders: () => ({ Authorization: 'Bearer owner-tok' }),
        describeFailure: () => 'failed',
        failureDetailLine: () => 'failed',
        failureOf: () => 'failed',
        loadWorkspaceList: vi.fn(async () => {}),
        noteConversationSwitch: () => {},
        openConversationById: () => {},
        openOnDaemonUrl: () => '',
        peerErrorLabel: () => '',
        caps: {
          remoteControl: { workspaceManagement: true, ownerScope: true },
        },
      },
      { fetch: fetchMock },
    );

    const wsState = mod.wsManageState as Record<string, unknown>;
    wsState.workspaces = [
      {
        id: 'ws-1',
        cwd: '/repo/main',
        displayName: `Main ${XSS}`,
        primary: true,
        trusted: true,
      },
      {
        id: 'ws-2',
        cwd: '/repo/extra',
        displayName: 'Extra',
        primary: false,
        trusted: false,
        removable: true,
      },
    ];
    wsState.suggestions = [{ name: `dir-${XSS}`, path: '/repo/dir' }];

    (mod.renderWorkspaceManagement as () => void)();
    expect($('ws-manage')!.hidden).toBe(false);
    expect($('ws-manage-list')!.querySelectorAll('img').length).toBe(0);
    expect($('ws-manage-suggestions')!.querySelectorAll('img').length).toBe(0);
    expect($('ws-manage-list')!.textContent).toContain('primary');
    expect($('ws-manage-list')!.textContent).toContain('untrusted');

    // Click Remove -> Confirm remove on non-primary workspace -> triggers 409 workspace_busy
    const buttons = Array.from(
      $('ws-manage-list')!.querySelectorAll('button'),
    );
    const removeBtn = buttons.find((b) => b.textContent === 'Remove');
    expect(removeBtn).toBeDefined();
    removeBtn!.click();

    const confirmBtn = Array.from(
      $('ws-manage-list')!.querySelectorAll('button'),
    ).find((b) => b.textContent === 'Confirm remove');
    expect(confirmBtn).toBeDefined();
    confirmBtn!.click();
    await new Promise((r) => setTimeout(r, 20));

    expect($('ws-manage-list')!.textContent).toContain('2 active session(s)');
    expect($('ws-manage-list')!.textContent).toContain('1 active prompt(s)');
    expect($('ws-manage-list')!.textContent).toContain('Force remove');
  });
});
