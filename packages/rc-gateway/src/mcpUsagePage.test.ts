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
const usageModuleJs = readFileSync(
  join(here, '..', 'public', 'modules', 'panel-usage.js'),
  'utf8',
);
const configModuleJs = readFileSync(
  join(here, '..', 'public', 'modules', 'panel-config.js'),
  'utf8',
);
const panelsCss = readFileSync(
  join(here, '..', 'public', 'styles', 'panels.css'),
  'utf8',
);

function loadModule(
  code: string,
  filename: string,
  dom: JSDOM,
  ctx: Record<string, unknown>,
  extraGlobals: Record<string, unknown> = {},
): Record<string, unknown> {
  const registered: Record<
    string,
    (c: Record<string, unknown>) => Record<string, unknown>
  > = Object.create(null);
  const sandbox: Record<string, unknown> = {
    window: {
      __rcModules: registered,
      __rcRegisterModule: (
        name: string,
        factory: (c: Record<string, unknown>) => Record<string, unknown>,
      ) => {
        registered[name] = factory;
      },
    },
    document: dom.window.document,
    URLSearchParams,
    Date,
    setTimeout,
    clearTimeout,
    ...extraGlobals,
  };
  vm.runInNewContext(code, sandbox, { filename });
  const names = Object.keys(registered);
  expect(names.length).toBe(1);
  return registered[names[0]!]!(ctx);
}

describe('public/index.html #panel-usage & #cfg-tab-mcp UI (#329)', () => {
  it('validates JS syntax, DOM hooks, module script tag, and mobile-safe CSS', () => {
    const scriptMatches = [
      ...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi),
    ];
    expect(scriptMatches.length).toBeGreaterThan(0);
    for (const match of scriptMatches) {
      const code = match[1] ?? '';
      if (!code.trim()) continue;
      expect(() => new vm.Script(code)).not.toThrow();
    }
    expect(() => new vm.Script(usageModuleJs)).not.toThrow();
    expect(() => new vm.Script(configModuleJs)).not.toThrow();
    expect(html).toContain('/ui/modules/panel-usage.js');

    const dom = new JSDOM(html);
    const doc = dom.window.document;

    // #panel-usage + #more-usage hooks
    expect(doc.getElementById('more-usage')).not.toBeNull();
    expect(doc.getElementById('panel-usage')).not.toBeNull();
    expect(doc.getElementById('usage-range-today')).not.toBeNull();
    expect(doc.getElementById('usage-range-week')).not.toBeNull();
    expect(doc.getElementById('usage-range-month')).not.toBeNull();
    expect(doc.getElementById('usage-kpis')).not.toBeNull();
    expect(doc.getElementById('usage-models-list')).not.toBeNull();
    expect(doc.getElementById('usage-activity-chart')).not.toBeNull();
    expect(doc.getElementById('usage-heatmap-grid')).not.toBeNull();
    expect(doc.getElementById('usage-skills-list')).not.toBeNull();

    // #cfg-tab-mcp 5th sub-tab inside #panel-config
    expect(doc.getElementById('cfg-tab-mcp')).not.toBeNull();
    expect(doc.getElementById('cfg-panel-mcp')).not.toBeNull();
    expect(doc.getElementById('cfg-mcp-list')).not.toBeNull();
    expect(doc.getElementById('cfg-mcp-add-form')).not.toBeNull();
    expect(doc.getElementById('cfg-mcp-reload')).not.toBeNull();
    expect(doc.getElementById('cfg-mcp-force-reconnect')).not.toBeNull();

    // Responsive 5-tab layout & usage chart CSS rules exist
    expect(panelsCss).toContain('.usage-kpis');
    expect(panelsCss).toContain('.usage-heatmap-grid');
    expect(panelsCss).toContain('flex-wrap: wrap');
  });

  it('renders KPIs, per-model bars, hourly/daily charts, heatmap, and top skills safely in panel-usage.js', async () => {
    const dom = new JSDOM(html);
    const doc = dom.window.document;

    const payload = {
      generatedAt: '2026-12-23T12:30:00.000Z',
      range: 'today',
      hourly: {
        date: '2026-12-23',
        partial: false,
        hours: [
          {
            hour: 0,
            status: 'past',
            totalTokens: 5000,
            inputTokens: 4000,
            outputTokens: 1000,
            cachedTokens: 2000,
            requests: 2,
            sessions: 1,
            models: [],
          },
          {
            hour: 12,
            status: 'current',
            totalTokens: 25000,
            inputTokens: 20000,
            outputTokens: 5000,
            cachedTokens: 15000,
            requests: 8,
            sessions: 2,
            models: [],
          },
        ],
      },
      summary: {
        totalTokens: 1_500_000,
        inputTokens: 1_200_000,
        outputTokens: 300_000,
        cachedTokens: 900_000,
        thoughtsTokens: 50_000,
        requests: 42,
        sessions: 5,
        toolCalls: 120,
        linesAdded: 450,
        linesRemoved: 110,
        cacheReadRate: 0.75,
      },
      models: [
        {
          model: 'qwen3-coder-<img src=x onerror=alert(1)>',
          totalTokens: 1_200_000,
          cacheReadRate: 0.8,
          share: 0.8,
        },
      ],
      skills: [{ name: '<script>evil()</script>', count: 7 }],
      daily: [
        { date: '2026-12-22', tokens: 600_000, sessions: 2 },
        { date: '2026-12-23', tokens: 1_500_000, sessions: 5 },
      ],
      heatmap: {
        '2026-12-22': { tokens: 600_000, cacheReadRate: 0.5 },
        '2026-12-23': { tokens: 1_500_000, cacheReadRate: 0.75 },
      },
      heatmapDays: 183,
    };

    const fetchSpy = vi.fn(async () => ({
      ok: true,
      json: async () => payload,
    }));

    const capsObj = {
      remoteControl: {
        writeScope: true,
        ownerScope: false,
        usageDashboard: true,
      },
    };
    const api = loadModule(
      usageModuleJs,
      'panel-usage.js',
      dom,
      {
        $: (id: string) => doc.getElementById(id),
        token: () => 'tok-w',
        panelAuthHeaders: () => ({ Authorization: 'Bearer tok-w' }),
        describeFailure: () => 'err',
        failureOf: () => 'err',
        get caps() {
          return capsObj;
        },
      },
      { fetch: fetchSpy },
    );

    expect((api['usageDashboardOn'] as () => boolean)()).toBe(true);
    await (api['loadUsageDashboard'] as (refresh?: boolean) => Promise<void>)(
      false,
    );

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String((fetchSpy.mock.calls[0] as unknown as [string])[0])).toContain(
      '/rc/usage/dashboard?range=today&heatmapDays=183',
    );

    // 6 KPI cards rendered
    expect(doc.querySelectorAll('#usage-kpis .usage-kpi').length).toBe(6);
    expect(doc.getElementById('usage-kpis')?.textContent).toContain('1.50M');
    expect(doc.getElementById('usage-kpis')?.textContent).toContain('75.0%');

    // Safe DOM construction: zero injected <img> or <script>
    expect(doc.querySelector('#usage-models-list img')).toBeNull();
    expect(doc.querySelector('#usage-skills-list script')).toBeNull();
    expect(doc.querySelectorAll('#usage-models-list .usage-model-row').length).toBe(1);
    expect(doc.querySelectorAll('#usage-activity-chart .usage-bar-col').length).toBe(2);
    expect(doc.querySelectorAll('#usage-heatmap-grid .usage-hm-cell').length).toBe(2);
    expect(doc.querySelectorAll('#usage-skills-list .usage-skill-row').length).toBe(1);

    // Switching to week renders daily bars instead of hourly
    (api['setUsageRange'] as (r: string) => void)('week');
    await new Promise((r) => setTimeout(r, 10));
    expect(doc.getElementById('usage-activity-title')?.textContent).toContain(
      'Daily activity (7d)',
    );
    expect(
      doc.querySelectorAll('#usage-activity-chart .usage-bars-daily .usage-bar-col')
        .length,
    ).toBe(2);
  });

  it('renders MCP servers, tools/resources drawer, owner vs non-owner controls, and 409 handling in panel-config.js', async () => {
    const dom = new JSDOM(html);
    const doc = dom.window.document;

    const fetchSpy = vi.fn(async (url: string) => {
      if (url.startsWith('/rc/workspace/mcp?')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            v: 1,
            initialized: true,
            discoveryState: 'completed',
            clientCount: 1,
            clientBudget: 10,
            version: 'v-etag-1',
            servers: [
              {
                name: 'mem-<svg onload=alert(1)>',
                mcpStatus: 'connected',
                transport: 'stdio',
                disabled: false,
                configOrigin: 'workspace_settings',
                resourceCount: 2,
                config: { command: 'npx', args: ['-y', 'memory'] },
              },
              {
                name: 'blocked-srv',
                mcpStatus: 'disconnected',
                transport: 'http',
                disabled: true,
                disabledReason: 'config',
                configOrigin: 'user_settings',
              },
            ],
          }),
        };
      }
      if (url.includes('/tools')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            tools: [
              {
                name: 'get_note',
                description: 'Reads a note <b>safely</b>',
                isValid: true,
              },
            ],
          }),
        };
      }
      if (url.includes('/resources')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            resources: [
              { uri: 'mem://doc1', name: 'Doc 1', mimeType: 'text/plain' },
            ],
          }),
        };
      }
      if (url.includes('/action')) {
        return {
          ok: false,
          status: 409,
          json: async () => ({
            code: 'mcp_excluded_by_pattern',
            error: 'Excluded',
            patterns: ['blocked-*'],
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    });

    const capsObj = {
      remoteControl: {
        ownerScope: true,
        writeScope: true,
        workspaceMcpControl: true,
      },
    };

    const api = loadModule(
      configModuleJs,
      'panel-config.js',
      dom,
      {
        $: (id: string) => doc.getElementById(id),
        token: () => 'tok-owner',
        activePanelWorkspaceCwd: () => '/repo',
        panelAuthHeaders: () => ({ Authorization: 'Bearer tok-owner' }),
        describeFailure: (_res: unknown, body: { error?: string } | null) =>
          (body && body.error) || 'err',
        failureOf: () => 'err',
        get caps() {
          return capsObj;
        },
      },
      { fetch: fetchSpy },
    );

    expect((api['configPanelOn'] as () => boolean)()).toBe(true);
    await (api['loadConfigMcp'] as () => Promise<void>)();

    expect(doc.querySelectorAll('#cfg-mcp-list .cfg-item').length).toBe(2);
    expect(doc.querySelector('#cfg-mcp-list svg')).toBeNull();
    expect(doc.getElementById('cfg-mcp-summary')?.textContent).toContain(
      'Live clients: 1 / 10',
    );

    // Load Tools / Resources drawer
    const cfgState = api['cfgState'] as {
      mcpExpanded: Record<string, boolean>;
    };
    cfgState.mcpExpanded['mem-<svg onload=alert(1)>'] = true;
    await (api['loadConfigMcpInspect'] as (s: string) => Promise<void>)(
      'mem-<svg onload=alert(1)>',
    );
    expect(doc.querySelector('#cfg-mcp-list .cfg-mcp-drawer')).not.toBeNull();
    expect(doc.querySelector('#cfg-mcp-list b')).toBeNull();
    expect(doc.getElementById('cfg-mcp-list')?.textContent).toContain(
      'get_note',
    );
    expect(doc.getElementById('cfg-mcp-list')?.textContent).toContain(
      'mem://doc1',
    );

    // 409 mcp_excluded_by_pattern renders patterns cleanly
    await (
      api['runConfigMcpAction'] as (s: string, a: string) => Promise<void>
    )('blocked-srv', 'enable');
    expect(doc.getElementById('cfg-note')?.textContent).toContain('blocked-*');

    // Non-owner hides Add form & shows read-only note, keeps Tools/Resources button
    capsObj.remoteControl.ownerScope = false;
    (api['syncConfigOwnerControls'] as () => void)();
    (api['renderConfigMcp'] as () => void)();
    expect(doc.getElementById('cfg-mcp-add-card')?.hidden).toBe(true);
    expect(doc.getElementById('cfg-mcp-readonly-note')?.hidden).toBe(false);
    const btnTexts = Array.from(
      doc.querySelectorAll('#cfg-mcp-list .cfg-actions button'),
      (b) => b.textContent,
    );
    expect(btnTexts.some((t) => t?.includes('tools / resources') || t?.includes('Tools / resources'))).toBe(true);
    expect(btnTexts).not.toContain('Restart');
    expect(btnTexts).not.toContain('Remove');
  });
});
