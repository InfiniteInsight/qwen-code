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
const settingsPermsJs = readFileSync(
  join(here, '..', 'public', 'modules', 'panel-settings-perms.js'),
  'utf8',
);
const terminalJs = readFileSync(
  join(here, '..', 'public', 'modules', 'panel-terminal.js'),
  'utf8',
);

function loadModule(
  code: string,
  filename: string,
  doc: Document,
  ctxOverrides: Record<string, unknown>,
  fetchImpl: (...args: unknown[]) => Promise<unknown>,
) {
  const registered: Record<
    string,
    (ctx: Record<string, unknown>) => Record<string, unknown>
  > = Object.create(null);

  const sandbox: Record<string, unknown> = {
    window: {
      __rcModules: registered,
      __rcRegisterModule: (
        name: string,
        factory: (ctx: Record<string, unknown>) => Record<string, unknown>,
      ) => {
        registered[name] = factory;
      },
      addEventListener: () => {},
    },
    document: doc,
    fetch: fetchImpl,
    AbortController,
    URLSearchParams,
    TextDecoder,
    Uint8Array,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (cb: () => void) => cb(),
  };

  vm.runInNewContext(code, sandbox, { filename });
  const names = Object.keys(registered);
  expect(names).toHaveLength(1);
  const baseCtx = {
    $: (id: string) => doc.getElementById(id),
    token: () => 'tok-owner',
    panelAuthHeaders: (isJson: boolean) => ({
      Authorization: 'Bearer tok-owner',
      ...(isJson ? { 'Content-Type': 'application/json' } : {}),
    }),
    activePanelWorkspaceCwd: () => '/repo/main',
    describeFailure: (_res: unknown, body: { error?: string } | null, action: string) =>
      body?.error ?? `Failed ${action}`,
    failureOf: (e: unknown, action: string) =>
      `${action}: ${e instanceof Error ? e.message : String(e)}`,
    wsKnownWorkspaces: ['/repo/main', '/repo/other'],
    openPanelKey: 'settings',
  };
  Object.defineProperties(
    baseCtx,
    Object.getOwnPropertyDescriptors(ctxOverrides),
  );
  return registered[names[0]]!(baseCtx);
}

describe('public/index.html #panel-settings and #panel-terminal UI (#330)', () => {
  it('has valid JS syntax and declares #panel-settings, #panel-terminal, and module scripts', () => {
    const scriptMatches = [
      ...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi),
    ];
    expect(scriptMatches.length).toBeGreaterThan(0);
    for (const match of scriptMatches) {
      const code = match[1] ?? '';
      if (!code.trim()) continue;
      expect(() => new vm.Script(code)).not.toThrow();
    }
    expect(() => new vm.Script(settingsPermsJs)).not.toThrow();
    expect(() => new vm.Script(terminalJs)).not.toThrow();

    expect(html).toContain('/ui/modules/panel-settings-perms.js');
    expect(html).toContain('/ui/modules/panel-terminal.js');

    const dom = new JSDOM(html);
    const doc = dom.window.document;

    expect(doc.getElementById('more-settings')?.getAttribute('data-panel')).toBe(
      'settings',
    );
    expect(doc.getElementById('panel-settings')?.getAttribute('data-panel')).toBe(
      'settings',
    );
    expect(doc.getElementById('sp-tab-settings')).not.toBeNull();
    expect(doc.getElementById('sp-tab-permissions')).not.toBeNull();
    expect(doc.getElementById('sp-settings-search')).not.toBeNull();
    expect(doc.getElementById('sp-perm-scope')).not.toBeNull();

    expect(doc.getElementById('more-terminal')?.getAttribute('data-panel')).toBe(
      'terminal',
    );
    expect(doc.getElementById('panel-terminal')?.getAttribute('data-panel')).toBe(
      'terminal',
    );
    expect(doc.getElementById('term-output')).not.toBeNull();
    expect(doc.getElementById('term-keys')).not.toBeNull();
    expect(doc.getElementById('term-input-form')).not.toBeNull();

    const keyButtons = Array.from(
      doc.querySelectorAll('#term-keys button[data-term-key]'),
    ).map((b) => b.getAttribute('data-term-key'));
    expect(keyButtons).toEqual([
      'ctrl-c',
      'ctrl-d',
      'ctrl-z',
      'esc',
      'tab',
      'up',
      'down',
    ]);
  });

  it('renders settings safely, enforces read-only for non-OWNER, saves/unsets settings, and handles 409 permission conflicts', async () => {
    const dom = new JSDOM(html);
    const doc = dom.window.document;

    let caps: Record<string, unknown> = {
      remoteControl: {
        ownerScope: false,
        writeScope: true,
        workspaceSettingsWrite: true,
        workspaceControl: { permissions: true },
      },
    };

    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    let permPostStatus = 200;
    let permPostBody: Record<string, unknown> = {
      isTrusted: true,
      version: 'v2',
      user: { rules: { allow: [], ask: [], deny: [] } },
      workspace: { rules: { allow: ['ShellTool(git status)'], ask: [], deny: [] } },
      merged: { rules: { allow: ['ShellTool(git status)'], ask: [], deny: [] } },
    };

    const fetchMock = vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? 'GET';
      const parsedBody = init?.body ? JSON.parse(init.body) : undefined;
      calls.push({ url, method, body: parsedBody });

      if (url.startsWith('/rc/workspace/settings') && method === 'GET') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            v: 1,
            settings: [
              {
                key: 'general.vimMode',
                type: 'boolean',
                label: 'Vim mode <img src=x onerror=alert(1)>',
                category: 'General',
                description: 'Enable vim bindings',
                requiresRestart: true,
                writableScopes: ['workspace', 'user'],
                default: false,
                values: { effective: false, workspace: false },
              },
              {
                key: 'security.locked',
                type: 'string',
                label: 'Locked policy',
                category: 'Security',
                requiresRestart: false,
                scopePolicy: 'user-only',
                writableScopes: [],
                default: 'strict',
                values: { effective: 'strict', user: 'strict' },
              },
            ],
          }),
        };
      }
      if (url === '/rc/workspace/settings' && method === 'POST') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            key: parsedBody.key,
            scope: parsedBody.scope,
            value: parsedBody.value,
            requiresRestart: true,
          }),
        };
      }
      if (url === '/rc/workspace/settings' && method === 'DELETE') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            key: parsedBody.key,
            scope: parsedBody.scope,
            unset: true,
            requiresRestart: false,
          }),
        };
      }
      if (url.startsWith('/rc/workspace/permissions') && method === 'GET') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            isTrusted: true,
            version: 'v1',
            user: { rules: { allow: [], ask: [], deny: [] } },
            workspace: {
              rules: {
                allow: ['<script>alert(1)</script>'],
                ask: [],
                deny: [],
              },
            },
            merged: {
              rules: {
                allow: ['<script>alert(1)</script>'],
                ask: [],
                deny: [],
              },
            },
          }),
        };
      }
      if (url === '/rc/workspace/permissions' && method === 'POST') {
        return {
          ok: permPostStatus >= 200 && permPostStatus < 300,
          status: permPostStatus,
          json: async () => permPostBody,
        };
      }
      return { ok: false, status: 404, json: async () => ({ error: 'not found' }) };
    });

    const api = loadModule(
      settingsPermsJs,
      'panel-settings-perms.js',
      doc,
      {
        get caps() {
          return caps;
        },
      },
      fetchMock,
    );

    // Non-OWNER WRITE token: panel is enabled in read-only mode
    expect((api['settingsPanelOn'] as () => boolean)()).toBe(true);
    expect((api['settingsIsOwner'] as () => boolean)()).toBe(false);
    (api['openSettingsPermsPanel'] as () => void)();
    await new Promise((r) => setTimeout(r, 20));

    expect(doc.getElementById('sp-readonly-note')?.hidden).toBe(false);
    expect(doc.querySelectorAll('#sp-settings-list .sp-btn-save')).toHaveLength(0);
    // XSS payload in setting label is escaped as text, never parsed as an <img>
    expect(doc.querySelectorAll('#sp-settings-list img')).toHaveLength(0);
    expect(doc.getElementById('sp-settings-list')?.textContent).toContain(
      '<img src=x onerror=alert(1)>',
    );

    // Upgrade to OWNER token
    caps = {
      remoteControl: {
        ownerScope: true,
        writeScope: true,
        workspaceSettingsWrite: true,
        workspaceControl: { permissions: true },
      },
    };
    (api['openSettingsPermsPanel'] as () => void)();
    await new Promise((r) => setTimeout(r, 20));
    expect(doc.getElementById('sp-readonly-note')?.hidden).toBe(true);

    // Locked setting has Read-only badge and no Save button; editable setting has Save + Reset
    const editableCard = doc.querySelector(
      '.sp-item[data-setting-key="general.vimMode"]',
    )!;
    const lockedCard = doc.querySelector(
      '.sp-item[data-setting-key="security.locked"]',
    )!;
    expect(lockedCard.textContent).toContain('Read-only');
    expect(lockedCard.querySelector('.sp-btn-save')).toBeNull();

    const checkbox = editableCard.querySelector(
      'input[type="checkbox"]',
    ) as HTMLInputElement;
    checkbox.checked = true;
    (editableCard.querySelector('.sp-btn-save') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 20));

    const postCall = calls.find(
      (c) => c.url === '/rc/workspace/settings' && c.method === 'POST',
    );
    expect(postCall?.body).toEqual({
      scope: 'workspace',
      key: 'general.vimMode',
      value: true,
      workspace: '/repo/main',
    });
    expect(doc.getElementById('sp-restart-banner')?.hidden).toBe(false);

    // Reset/Unset calls DELETE /rc/workspace/settings
    const resetBtn = doc.querySelector(
      '.sp-item[data-setting-key="general.vimMode"] .sp-btn-reset',
    ) as HTMLButtonElement;
    resetBtn.click();
    await new Promise((r) => setTimeout(r, 20));
    const delCall = calls.find(
      (c) => c.url === '/rc/workspace/settings' && c.method === 'DELETE',
    );
    expect(delCall?.body).toEqual({
      scope: 'workspace',
      key: 'general.vimMode',
      workspace: '/repo/main',
    });

    // Switch to Permissions tab
    (doc.getElementById('sp-tab-permissions') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 20));
    expect(doc.querySelectorAll('#sp-perm-sections script')).toHaveLength(0);
    expect(doc.getElementById('sp-perm-sections')?.textContent).toContain(
      '<script>alert(1)</script>',
    );

    // Simulate 409 stale_base on Save -> shows conflict banner with Reload button
    permPostStatus = 409;
    permPostBody = {
      error: 'Stale permission rules',
      code: 'stale_base',
      currentVersion: 'v9',
    };
    const allowSaveBtn = doc.querySelector(
      '.sp-perm-card[data-rule-type="allow"] .sp-btn-save',
    ) as HTMLButtonElement;
    allowSaveBtn.click();
    await new Promise((r) => setTimeout(r, 20));

    const permPostCall = calls.find(
      (c) => c.url === '/rc/workspace/permissions' && c.method === 'POST',
    );
    expect(permPostCall?.body).toMatchObject({
      scope: 'workspace',
      ruleType: 'allow',
      baseVersion: 'v1',
      workspace: '/repo/main',
    });
    const conflictBanner = doc.getElementById('sp-perm-conflict')!;
    expect(conflictBanner.hidden).toBe(false);
    expect(conflictBanner.textContent).toContain('Reload permissions');
  });

  it('gates #panel-terminal to OWNER, renders ANSI safely, and sends mobile special keys & commands', async () => {
    const dom = new JSDOM(html);
    const doc = dom.window.document;

    let caps: Record<string, unknown> = {
      remoteControl: { ownerScope: false, writeScope: true, webTerminal: true },
    };
    const sentRequests: Array<{ url: string; method: string; body?: unknown }> = [];

    const fetchMock = vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? 'GET';
      sentRequests.push({
        url,
        method,
        body: init?.body ? JSON.parse(init.body) : undefined,
      });
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    });

    const api = loadModule(
      terminalJs,
      'panel-terminal.js',
      doc,
      {
        get caps() {
          return caps;
        },
        openPanelKey: 'terminal',
      },
      fetchMock,
    );

    // WRITE token must NOT see terminal
    expect((api['webTerminalOn'] as () => boolean)()).toBe(false);

    // OWNER token enables terminal
    caps = {
      remoteControl: { ownerScope: true, writeScope: true, webTerminal: true },
    };
    expect((api['webTerminalOn'] as () => boolean)()).toBe(true);

    // Test safe ANSI SGR + carriage return + clear screen + bounded scrollback
    const createBuf = api['createTerminalBuffer'] as (maxLines?: number) => {
      write: (s: string) => void;
      clear: () => void;
      renderInto: (el: HTMLElement) => void;
      plainText: () => string;
      lineCount: number;
    };
    const buf = createBuf(20);
    buf.write('\x1b[1;32mOK\x1b[0m <script>alert(1)</script>\r\nprogress 10%\rprogress 99%');
    const pre = doc.getElementById('term-output')!;
    buf.renderInto(pre);

    // Zero injected <script> elements!
    expect(pre.querySelectorAll('script')).toHaveLength(0);
    const greenBold = pre.querySelector('span.ansi-bold.ansi-fg-2');
    expect(greenBold?.textContent).toBe('OK');
    expect(pre.textContent).toContain('<script>alert(1)</script>');
    expect(buf.plainText()).toBe('OK <script>alert(1)</script>\nprogress 99%');

    // Clear screen sequence (\x1b[2J\x1b[H) clears previous output
    buf.write('\x1b[2J\x1b[Hfresh');
    expect(buf.plainText()).toBe('fresh');

    // Bounded scrollback caps lines at maxLines (20)
    buf.write('\n'.repeat(50) + 'tail');
    expect(buf.lineCount).toBeLessThanOrEqual(20);
    expect(buf.plainText()).toContain('tail');

    // Mobile special-key buttons send exact control sequences
    const ctrlCBtn = doc.querySelector(
      '#term-keys button[data-term-key="ctrl-c"]',
    ) as HTMLButtonElement;
    const upBtn = doc.querySelector(
      '#term-keys button[data-term-key="up"]',
    ) as HTMLButtonElement;
    ctrlCBtn.click();
    upBtn.click();
    await new Promise((r) => setTimeout(r, 10));

    expect(sentRequests[0]).toMatchObject({
      url: '/rc/web-terminal/input',
      method: 'POST',
      body: { terminalId: 'term-1', data: '\x03' },
    });
    expect(sentRequests[1]).toMatchObject({
      url: '/rc/web-terminal/input',
      method: 'POST',
      body: { terminalId: 'term-1', data: '\x1b[A' },
    });

    // Submitting input form sends command + '\r'
    const inp = doc.getElementById('term-input') as HTMLInputElement;
    inp.value = 'git status';
    const form = doc.getElementById('term-input-form') as HTMLFormElement;
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 10));

    expect(sentRequests[2]).toMatchObject({
      url: '/rc/web-terminal/input',
      method: 'POST',
      body: { terminalId: 'term-1', data: 'git status\r' },
    });
    expect(inp.value).toBe('');

    // Kill button calls POST /rc/web-terminal/release
    (doc.getElementById('term-kill') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 10));
    expect(sentRequests[3]).toMatchObject({
      url: '/rc/web-terminal/release',
      method: 'POST',
      body: { terminalId: 'term-1' },
    });
  });
});
