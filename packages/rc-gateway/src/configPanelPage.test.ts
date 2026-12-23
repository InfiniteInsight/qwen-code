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
const configModuleJs = readFileSync(
  join(here, '..', 'public', 'modules', 'panel-config.js'),
  'utf8',
);

function extract(name: string): string {
  const start = configModuleJs.search(
    new RegExp(`\\n {2}(async )?function ${name}\\(`),
  );
  expect(start, `function ${name} in panel-config.js`).toBeGreaterThan(-1);
  const end = configModuleJs.indexOf('\n  }\n', start);
  expect(end).toBeGreaterThan(start);
  return configModuleJs.slice(start, end + '\n  }\n'.length);
}

describe('public/index.html #panel-config UI (#325)', () => {
  it('has valid JavaScript syntax in inline <script> blocks and preserves #ws-inventory', () => {
    const scriptMatches = [
      ...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi),
    ];
    expect(scriptMatches.length).toBeGreaterThan(0);
    for (const match of scriptMatches) {
      const code = match[1] ?? '';
      if (!code.trim()) continue;
      expect(() => new vm.Script(code)).not.toThrow();
    }
    expect(() => new vm.Script(configModuleJs)).not.toThrow();
    expect(html).toContain('/ui/modules/panel-config.js');

    const dom = new JSDOM(html);
    const doc = dom.window.document;

    // Preserves #panel-memory and #ws-inventory untouched
    expect(doc.getElementById('panel-memory')).not.toBeNull();
    expect(doc.getElementById('ws-inventory')).not.toBeNull();

    // New #panel-config with 4 sub-tabs
    expect(doc.getElementById('more-config')).not.toBeNull();
    expect(doc.getElementById('panel-config')).not.toBeNull();
    expect(doc.getElementById('cfg-tab-models')).not.toBeNull();
    expect(doc.getElementById('cfg-tab-prefs')).not.toBeNull();
    expect(doc.getElementById('cfg-tab-extensions')).not.toBeNull();
    expect(doc.getElementById('cfg-tab-skills')).not.toBeNull();

    // Archive file upload input exists with .zip accept
    const fileInput = doc.getElementById('cfg-skill-file') as HTMLInputElement;
    expect(fileInput).not.toBeNull();
    expect(fileInput.type).toBe('file');
    expect(fileInput.accept).toContain('.zip');
  });

  it('renders models, locked preferences, extensions, and skills using safe DOM construction', () => {
    const dom = new JSDOM(`<!doctype html><html><body>
      <div id="cfg-note" hidden></div>
      <div id="cfg-models-owner-note" hidden></div>
      <div id="cfg-models-list"></div>
      <div id="cfg-models-empty" hidden></div>
      <button id="cfg-models-reload"></button>
      <div id="cfg-prefs-owner-note" hidden></div>
      <div id="cfg-prefs-writable-note" hidden></div>
      <div id="cfg-prefs-list"></div>
      <div id="cfg-prefs-empty" hidden></div>
      <button id="cfg-prefs-save"></button>
      <div id="cfg-ext-readonly-note" hidden></div>
      <div id="cfg-ext-op" hidden></div>
      <div id="cfg-ext-list"></div>
      <div id="cfg-ext-empty" hidden></div>
      <button id="cfg-ext-check-updates"></button>
      <button id="cfg-ext-refresh-runtime"></button>
      <section id="cfg-ext-install-card"></section>
      <div id="cfg-skills-readonly-note" hidden></div>
      <div id="cfg-skills-list"></div>
      <div id="cfg-skills-empty" hidden></div>
      <button id="cfg-skills-refresh-runtime"></button>
      <section id="cfg-skill-install-card"></section>
    </body></html>`);
    const doc = dom.window.document;
    const $ = (id: string) => doc.getElementById(id);

    const fns = [
      'configIsOwner',
      'configPanelOn',
      'setCfgNote',
      'syncConfigOwnerControls',
      'renderConfigModels',
      'renderConfigPreferences',
      'renderExtensionOpBanner',
      'renderConfigExtensions',
      'renderConfigSkills',
    ];
    const cfgState = {
      tab: 'models',
      note: '',
      modelsLoading: false,
      models: [
        {
          key: 'a'.repeat(64),
          authType: 'openai',
          modelId: 'qwen3-coder',
          name: '<img src=x onerror=alert(1)>',
          baseUrl: 'http://127.0.0.1:8080/v1',
          envKey: 'OPENAI_API_KEY',
          contextWindowSize: 131072,
          purpose: 'chat',
        },
      ],
      editingModelKey: null,
      confirmDeleteModelKey: null,
      modelTestResults: {
        ['a'.repeat(64)]: {
          ok: true,
          code: 'ok',
          httpStatus: 200,
          latencyMs: 38,
          message: 'Healthy <script>x</script>',
        },
      },
      modelBusyKey: null,
      prefsLoading: false,
      prefsScope: 'workspace',
      prefsWritable: true,
      prefsModels: [
        {
          key: 'a'.repeat(64),
          modelId: 'qwen3-coder',
          authType: 'openai',
          name: 'Qwen3 Coder',
          isCurrent: true,
          contextLimit: 131072,
          reasoning: {
            canEnable: true,
            canDisable: true,
            efforts: ['low', 'medium', 'high'],
            effortEnablesThinking: true,
          },
          locked: ['contextWindow', 'effort'],
          values: {
            workspace: { contextWindow: 65536, reasoning: { enabled: true } },
            effective: {
              contextWindow: 65536,
              reasoning: { enabled: true, effort: 'high' },
            },
          },
        },
      ],
      prefsDrafts: {},
      prefsSaving: false,
      extLoading: false,
      extensions: [
        {
          extensionId: 'ext-1',
          name: '<b>evil-ext</b>',
          version: '2.0.0',
          defaultActivation: 'enabled',
          workspaceActivation: null,
          effectiveActivation: 'enabled',
          activationSource: 'default',
        },
      ],
      extBusyId: null,
      confirmUninstallExtId: null,
      extOpTimer: null,
      extOpId: null,
      extOpStatus: {
        operationId: 'op-1',
        operation: 'install',
        status: 'running',
        phase: 'committing',
      },
      skillsLoading: false,
      skills: [
        {
          name: 'skill-<svg onload=alert(1)>',
          description: 'Helpful skill',
          level: 'project',
          status: 'ok',
        },
      ],
      skillBusyName: null,
      confirmDeleteSkillKey: null,
    };

    const capsObj = {
      remoteControl: {
        ownerScope: true,
        writeScope: true,
        workspaceModels: true,
        workspaceExtensions: true,
        workspaceSkillsManage: true,
      },
    };
    const sandbox: Record<string, unknown> = {
      document: doc,
      $,
      caps: capsObj,
      ctx: {
        get caps() {
          return capsObj;
        },
      },
      cfgState,
      testConfigModel: () => {},
      deleteConfigModel: () => {},
      saveConfigModel: () => {},
      setConfigExtensionActivation: () => {},
      updateConfigExtension: () => {},
      uninstallConfigExtension: () => {},
      toggleConfigSkill: () => {},
      deleteConfigSkill: () => {},
    };

    vm.runInNewContext(
      fns.map(extract).join('\n') +
        fns.map((n) => `\nthis.${n} = ${n};`).join(''),
      sandbox,
    );

    expect((sandbox['configPanelOn'] as () => boolean)()).toBe(true);
    (sandbox['syncConfigOwnerControls'] as () => void)();
    (sandbox['renderConfigModels'] as () => void)();
    (sandbox['renderConfigPreferences'] as () => void)();
    (sandbox['renderConfigExtensions'] as () => void)();
    (sandbox['renderConfigSkills'] as () => void)();

    // Safe DOM: zero injected <img>, <script>, <b>, <svg>
    expect(doc.querySelector('#cfg-models-list img')).toBeNull();
    expect(doc.querySelector('#cfg-models-list script')).toBeNull();
    expect(doc.querySelector('#cfg-ext-list b')).toBeNull();
    expect(doc.querySelector('#cfg-skills-list svg')).toBeNull();

    // Test connection badge rendered
    expect(
      doc.querySelector('#cfg-models-list .cfg-badge.ok')?.textContent,
    ).toContain('HTTP 200 - 38ms');

    // Locked preference fields are disabled and badged
    const prefBadges = Array.from(
      doc.querySelectorAll('#cfg-prefs-list .cfg-badge.locked'),
      (b) => b.textContent,
    );
    expect(prefBadges).toContain('locked: contextWindow');
    expect(prefBadges).toContain('locked: effort');
    const cwInput = doc.querySelector(
      '#cfg-prefs-list input[type="number"]',
    ) as HTMLInputElement;
    expect(cwInput.disabled).toBe(true);
    const selects = doc.querySelectorAll(
      '#cfg-prefs-list select',
    ) as NodeListOf<HTMLSelectElement>;
    expect(selects[0]!.disabled).toBe(false); // reasoning enabled is unlocked
    expect(selects[1]!.disabled).toBe(true); // reasoning effort is locked

    // Extension op banner rendered
    expect($('cfg-ext-op')!.hidden).toBe(false);
    expect($('cfg-ext-op')!.textContent).toContain('running');

    // Non-owner hides mutation cards & shows read-only notes
    (
      sandbox['caps'] as { remoteControl: { ownerScope: boolean } }
    ).remoteControl.ownerScope = false;
    (sandbox['syncConfigOwnerControls'] as () => void)();
    (sandbox['renderConfigExtensions'] as () => void)();
    expect($('cfg-ext-install-card')!.hidden).toBe(true);
    expect($('cfg-skill-install-card')!.hidden).toBe(true);
    expect($('cfg-ext-readonly-note')!.hidden).toBe(false);
    expect(doc.querySelectorAll('#cfg-ext-list .cfg-actions').length).toBe(0);
  });

  it('wires skill .zip archive upload to POST /rc/workspace/skills/install-archive with application/octet-stream', async () => {
    const dom = new JSDOM(`<!doctype html><html><body>
      <div id="cfg-note" hidden></div>
      <form id="cfg-skill-install-form">
        <input id="cfg-skill-name" value="my-zip-skill" />
        <select id="cfg-skill-scope"><option value="workspace" selected>Workspace</option></select>
        <select id="cfg-skill-source-type"><option value="archive" selected>Archive</option></select>
        <div id="cfg-skill-url-wrap" hidden><input id="cfg-skill-url" value="" /></div>
        <div id="cfg-skill-file-wrap"><input id="cfg-skill-file" type="file" /></div>
        <button id="cfg-skill-install-btn" type="submit">Install</button>
      </form>
    </body></html>`);
    const doc = dom.window.document;
    const $ = (id: string) => doc.getElementById(id);

    const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04]).buffer;
    Object.defineProperty($('cfg-skill-file'), 'files', {
      value: [{ arrayBuffer: async () => bytes }],
    });

    const fetchSpy = vi.fn(async () => ({
      ok: true,
      json: async () => ({ skillName: 'my-zip-skill', scope: 'workspace' }),
    }));
    const loadSkillsSpy = vi.fn(async () => {});

    const fns = [
      'configIsOwner',
      'setCfgNote',
      'installConfigSkillFromForm',
    ];
    const capsObj = { remoteControl: { ownerScope: true } };
    const sandbox: Record<string, unknown> = {
      document: doc,
      $,
      URLSearchParams,
      fetch: fetchSpy,
      token: () => 'tok-owner',
      activePanelWorkspaceCwd: () => '/proj/a',
      panelAuthHeaders: () => ({ Authorization: 'Bearer tok-owner' }),
      describeFailure: () => 'failed',
      failureOf: () => 'failed',
      loadConfigSkills: loadSkillsSpy,
      cfgState: { note: '' },
      caps: capsObj,
      ctx: {
        get caps() {
          return capsObj;
        },
      },
    };

    vm.runInNewContext(
      fns.map(extract).join('\n') +
        fns.map((n) => `\nthis.${n} = ${n};`).join(''),
      sandbox,
    );

    await (
      sandbox['installConfigSkillFromForm'] as () => Promise<void>
    )();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe(
      '/rc/workspace/skills/install-archive?name=my-zip-skill&scope=workspace&workspace=%2Fproj%2Fa',
    );
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['Content-Type']).toBe(
      'application/octet-stream',
    );
    expect(init.body).toBe(bytes);
    expect(loadSkillsSpy).toHaveBeenCalledTimes(1);
  });
});
