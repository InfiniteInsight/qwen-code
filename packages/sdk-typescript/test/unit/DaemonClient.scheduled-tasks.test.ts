/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  DaemonClient,
  DaemonHttpError,
} from '../../src/daemon/DaemonClient.js';
import type { DaemonTransport } from '../../src/daemon/DaemonTransport.js';
import type {
  DaemonScheduledTask,
  DaemonScheduledTaskListResponse,
} from '../../src/daemon/index.js';

const sampleTask: DaemonScheduledTask = {
  id: 'task-1',
  name: 'Morning check',
  cron: '0 9 * * *',
  prompt: 'Summarize overnight CI failures',
  recurring: true,
  enabled: true,
  createdAt: 1_700_000_000_000,
  lastFiredAt: 1_700_000_060_000,
  nextRunAt: 1_700_086_400_000,
  sessionId: 'sess-1',
  sessionMode: 'persistent',
  modelServiceId: null,
  groupId: null,
  runs: [],
  deliveries: [],
  gate: null,
  gateStatus: null,
};

function makeClient(reply: unknown, status = 200) {
  const fetch = vi.fn(
    async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(JSON.stringify(reply), {
        status,
        headers: { 'Content-Type': 'application/json' },
      }),
  );
  const transport: DaemonTransport = {
    type: 'acp-ws',
    supportsReplay: false,
    connected: true,
    fetch: vi
      .fn()
      .mockRejectedValue(new Error('Scheduled tasks must use REST')),
    async *subscribeEvents() {},
    dispose: vi.fn(),
  };
  const client = new DaemonClient({
    baseUrl: 'http://daemon',
    token: 'secret',
    fetch,
    transport,
  });
  return { client, fetch, transport };
}

describe('DaemonClient scheduled tasks', () => {
  it('lists scheduled tasks via GET /scheduled-tasks over REST', async () => {
    const payload: DaemonScheduledTaskListResponse = {
      v: 1,
      tasks: [sampleTask],
    };
    const { client, fetch, transport } = makeClient(payload);
    const controller = new AbortController();

    await expect(
      client.listScheduledTasks({ signal: controller.signal }),
    ).resolves.toEqual(payload);

    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('http://daemon/scheduled-tasks');
    expect(init?.method).toBeUndefined();
    expect(new Headers(init?.headers).get('Authorization')).toBe(
      'Bearer secret',
    );
    controller.abort();
    expect(init?.signal?.aborted).toBe(true);
    expect(transport.fetch).not.toHaveBeenCalled();
    client.dispose();
  });

  it('creates, updates, runs, and deletes scheduled tasks on the primary workspace', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(sampleTask), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ...sampleTask, enabled: false }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(sampleTask), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ deleted: true, id: 'task-1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    const created = await client.createScheduledTask({
      name: 'Morning check',
      cron: '0 9 * * *',
      prompt: 'Summarize overnight CI failures',
      recurring: true,
    });
    expect(created.id).toBe('task-1');
    expect(fetch.mock.calls[0]?.[0]).toBe('http://daemon/scheduled-tasks');
    expect(fetch.mock.calls[0]?.[1]?.method).toBe('POST');
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
      name: 'Morning check',
      cron: '0 9 * * *',
      prompt: 'Summarize overnight CI failures',
      recurring: true,
    });

    const updated = await client.updateScheduledTask(
      'task-1',
      { enabled: false },
      { expectedSessionId: 'sess-1' },
    );
    expect(updated.enabled).toBe(false);
    expect(fetch.mock.calls[1]?.[0]).toBe(
      'http://daemon/scheduled-tasks/task-1?expectedSessionId=sess-1',
    );
    expect(fetch.mock.calls[1]?.[1]?.method).toBe('PATCH');
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toEqual({
      enabled: false,
    });

    const ran = await client.runScheduledTask('task-1');
    expect(ran.id).toBe('task-1');
    expect(fetch.mock.calls[2]?.[0]).toBe(
      'http://daemon/scheduled-tasks/task-1/run',
    );
    expect(fetch.mock.calls[2]?.[1]?.method).toBe('POST');

    const deleted = await client.deleteScheduledTask('task-1', {
      expectedSessionId: null,
    });
    expect(deleted).toEqual({ deleted: true, id: 'task-1' });
    expect(fetch.mock.calls[3]?.[0]).toBe(
      'http://daemon/scheduled-tasks/task-1?expectedSessionId=',
    );
    expect(fetch.mock.calls[3]?.[1]?.method).toBe('DELETE');
    client.dispose();
  });

  it('targets workspace-qualified scheduled task routes on WorkspaceDaemonClient', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ v: 1, tasks: [sampleTask] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(sampleTask), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ...sampleTask, name: 'Renamed' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(sampleTask), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ deleted: true, id: 'task/1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const ws = client.workspaceByCwd('/work/repo');

    await expect(ws.listScheduledTasks()).resolves.toEqual({
      v: 1,
      tasks: [sampleTask],
    });
    expect(fetch.mock.calls[0]?.[0]).toBe(
      'http://daemon/workspaces/%2Fwork%2Frepo/scheduled-tasks',
    );

    await ws.createScheduledTask({
      cron: '0 * * * *',
      prompt: 'Check status',
    });
    expect(fetch.mock.calls[1]?.[0]).toBe(
      'http://daemon/workspaces/%2Fwork%2Frepo/scheduled-tasks',
    );
    expect(fetch.mock.calls[1]?.[1]?.method).toBe('POST');

    await ws.updateScheduledTask('task/1', { name: 'Renamed' });
    expect(fetch.mock.calls[2]?.[0]).toBe(
      'http://daemon/workspaces/%2Fwork%2Frepo/scheduled-tasks/task%2F1',
    );
    expect(fetch.mock.calls[2]?.[1]?.method).toBe('PATCH');

    await ws.runScheduledTask('task/1');
    expect(fetch.mock.calls[3]?.[0]).toBe(
      'http://daemon/workspaces/%2Fwork%2Frepo/scheduled-tasks/task%2F1/run',
    );
    expect(fetch.mock.calls[3]?.[1]?.method).toBe('POST');

    await ws.deleteScheduledTask('task/1');
    expect(fetch.mock.calls[4]?.[0]).toBe(
      'http://daemon/workspaces/%2Fwork%2Frepo/scheduled-tasks/task%2F1',
    );
    expect(fetch.mock.calls[4]?.[1]?.method).toBe('DELETE');
    client.dispose();
  });

  it('propagates DaemonHttpError codes from scheduled task routes', async () => {
    const { client } = makeClient(
      { error: 'Invalid cron expression', code: 'invalid_cron' },
      400,
    );
    const err = await client
      .createScheduledTask({ cron: 'bad', prompt: 'hi' })
      .catch((e) => e);
    expect(err).toBeInstanceOf(DaemonHttpError);
    expect(err.status).toBe(400);
    expect((err.body as { code?: string }).code).toBe('invalid_cron');
    client.dispose();
  });
});
