/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import {
  DEFAULT_SESSION_ATTACHMENT_MAX_ITEM_BYTES,
  SESSION_ATTACHMENT_MAX_ITEM_BYTES_ENV,
} from '@qwen-code/acp-bridge/sessionAttachments';
import { createBootstrapServeApp } from './run-qwen-serve.js';
import type { DaemonLogger } from './daemon-logger.js';
import type { ChannelWorkerSupervisor } from './channel-worker-supervisor.js';

type BootstrapInput = Parameters<typeof createBootstrapServeApp>[0];

function makeBootstrapInput(): BootstrapInput {
  const daemonLog = {
    getStatus: () => ({
      runId: 'run-test',
      mode: 'stable',
      health: 'ok',
      issues: [],
      droppedRecords: 0,
      droppedBytes: 0,
    }),
    getDaemonId: () => undefined,
    getLogPath: () => undefined,
    warn: () => {},
  } as unknown as DaemonLogger;

  return {
    opts: {
      hostname: '127.0.0.1',
      port: 0,
      mode: 'http-bridge',
      workspace: '/work/bootstrap',
      maxRegisteredWorkspaces: 1,
      eventRingMaxBytes: 8 * 1024 * 1024,
    },
    getPort: () => 0,
    boundWorkspace: '/work/bootstrap',
    hostCapabilities: {
      nativeDirectoryPickerAvailable: false,
      localPathOpenAvailable: false,
      localTerminalOpenAvailable: false,
    },
    startup: {
      processStartedAt: '2026-12-23T00:00:00.000Z',
      preheat: { status: 'not_scheduled' },
    },
    daemonLog,
    qwenCodeVersion: 'test-version',
    sessionShellCommandEnabled: false,
    sessionArtifactsPersistenceAvailable: false,
    workspaceRuntimeAvailable: true,
    currentSessionSchedulingAvailable: true,
    getWorkspaceGenerationOptionsAvailable: async () => false,
    permissionPolicy: undefined,
    multiWorkspaceCapabilitiesRequireRuntime: false,
    getRuntimeError: () => undefined,
    getChannelWorkerSnapshot: () =>
      ({
        enabled: false,
        state: 'disabled',
        channels: [],
      }) as unknown as ReturnType<ChannelWorkerSupervisor['snapshot']>,
    getChannelWorkerSnapshots: () => [],
    getChannelRestoreFailures: () => [],
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('bootstrap /capabilities limits.maxSessionAttachmentItemBytes', () => {
  it('advertises the default 32 MiB attachment cap when session_attachments is enabled', async () => {
    vi.stubEnv(SESSION_ATTACHMENT_MAX_ITEM_BYTES_ENV, '');
    const app = createBootstrapServeApp(makeBootstrapInput());
    const res = await request(app)
      .get('/capabilities')
      .set('Host', '127.0.0.1:0');

    expect(res.status).toBe(200);
    expect(res.body.features).toContain('session_attachments');
    expect(res.body.limits.maxSessionAttachmentItemBytes).toBe(
      DEFAULT_SESSION_ATTACHMENT_MAX_ITEM_BYTES,
    );
  });

  it('reflects QWEN_SESSION_ATTACHMENT_MAX_ITEM_BYTES overrides matching runtime /capabilities', async () => {
    const customCap = 12 * 1024 * 1024;
    vi.stubEnv(SESSION_ATTACHMENT_MAX_ITEM_BYTES_ENV, String(customCap));
    const app = createBootstrapServeApp(makeBootstrapInput());
    const res = await request(app)
      .get('/capabilities')
      .set('Host', '127.0.0.1:0');

    expect(res.status).toBe(200);
    expect(res.body.features).toContain('session_attachments');
    expect(res.body.limits.maxSessionAttachmentItemBytes).toBe(customCap);
  });

  it('handles an invalid QWEN_SESSION_ATTACHMENT_MAX_ITEM_BYTES without failing bootstrap /capabilities', async () => {
    vi.stubEnv(SESSION_ATTACHMENT_MAX_ITEM_BYTES_ENV, 'not-a-valid-size');
    const app = createBootstrapServeApp(makeBootstrapInput());
    const res = await request(app)
      .get('/capabilities')
      .set('Host', '127.0.0.1:0');

    expect(res.status).toBe(200);
    expect(res.body.features).toContain('session_attachments');
    expect(res.body.limits.maxSessionAttachmentItemBytes).toBeUndefined();
  });
});
