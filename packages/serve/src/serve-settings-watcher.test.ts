/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetHomeEnvBootstrapForTesting } from '@qwen-code/settings/config/settings.js';
import type { AcpSessionBridge } from './acp-session-bridge.js';
import { getServeAppLifecycle } from './serve-app-lifecycle.js';
import { createServeApp } from './server.js';

describe('createServeApp settings.json modelProviders hot-reload', () => {
  let tmpDir: string;
  let workspace: string;
  let qwenHome: string;
  const origQwenHome = process.env['QWEN_HOME'];

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'serve-settings-watch-'));
    workspace = path.join(tmpDir, 'workspace');
    qwenHome = path.join(tmpDir, 'qwen-home');
    await fs.mkdir(workspace, { recursive: true });
    await fs.mkdir(qwenHome, { recursive: true });
    await fs.writeFile(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({ modelProviders: { openai: [{ id: 'm1' }] } }),
      'utf8',
    );
    process.env['QWEN_HOME'] = qwenHome;
    resetHomeEnvBootstrapForTesting();
  });

  afterEach(async () => {
    if (origQwenHome === undefined) {
      delete process.env['QWEN_HOME'];
    } else {
      process.env['QWEN_HOME'] = origQwenHome;
    }
    resetHomeEnvBootstrapForTesting();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('broadcasts settings_changed when modelProviders changes on disk and stops on close', async () => {
    const publishWorkspaceEvent = vi.fn();
    const bridge = {
      sessionCount: 0,
      listSessions: () => [],
      publishWorkspaceEvent,
      async shutdown() {},
      killAllSync() {},
    } as unknown as AcpSessionBridge;

    const daemonLog = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    };
    const app = createServeApp(
      {
        hostname: '127.0.0.1',
        port: 4170,
        mode: 'http-bridge',
        workspace,
      },
      daemonLog as unknown as Parameters<typeof createServeApp>[1],
      {
        bridge,
        primaryWorkspaceTrusted: true,
        watchSettingsOnDisk: true,
      },
    );
    const lifecycle = getServeAppLifecycle(app);

    try {
      // Allow chokidar to finish initial directory registration before writing.
      await new Promise((r) => setTimeout(r, 150));
      await fs.writeFile(
        path.join(qwenHome, 'settings.json'),
        JSON.stringify({
          modelProviders: { openai: [{ id: 'm1' }, { id: 'm2' }] },
        }),
        'utf8',
      );

      await vi.waitFor(
        () => {
          expect(publishWorkspaceEvent).toHaveBeenCalledWith(
            expect.objectContaining({
              type: 'settings_changed',
              data: expect.objectContaining({
                key: 'modelProviders',
                value: { openai: [{ id: 'm1' }, { id: 'm2' }] },
              }),
            }),
          );
        },
        { timeout: 5000 },
      );
    } finally {
      await lifecycle?.close();
    }
  });

  it('hot-reloads and broadcasts settings_changed for agents when exploreModel, modelGrades, or preferResidentModel change on disk', async () => {
    const publishWorkspaceEvent = vi.fn();
    const bridge = {
      sessionCount: 0,
      listSessions: () => [],
      publishWorkspaceEvent,
      async shutdown() {},
      killAllSync() {},
    } as unknown as AcpSessionBridge;

    const daemonLog = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    };
    const app = createServeApp(
      {
        hostname: '127.0.0.1',
        port: 4170,
        mode: 'http-bridge',
        workspace,
      },
      daemonLog as unknown as Parameters<typeof createServeApp>[1],
      {
        bridge,
        primaryWorkspaceTrusted: true,
        watchSettingsOnDisk: true,
      },
    );
    const lifecycle = getServeAppLifecycle(app);

    try {
      await new Promise((r) => setTimeout(r, 150));
      const updatedAgents = {
        builtin: { exploreModel: 'inherit' },
        modelGrades: { fast: 'm1' },
        allowedGrades: ['fast'],
        preferResidentModel: true,
      };
      await fs.writeFile(
        path.join(qwenHome, 'settings.json'),
        JSON.stringify({
          modelProviders: { openai: [{ id: 'm1' }] },
          agents: updatedAgents,
        }),
        'utf8',
      );

      await vi.waitFor(
        () => {
          expect(publishWorkspaceEvent).toHaveBeenCalledWith(
            expect.objectContaining({
              type: 'settings_changed',
              data: expect.objectContaining({
                key: 'agents',
                value: expect.objectContaining(updatedAgents),
              }),
            }),
          );
        },
        { timeout: 5000 },
      );
      expect(publishWorkspaceEvent).not.toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'settings_changed',
          data: expect.objectContaining({
            key: 'modelProviders',
          }),
        }),
      );
    } finally {
      await lifecycle?.close();
    }
  });
});
