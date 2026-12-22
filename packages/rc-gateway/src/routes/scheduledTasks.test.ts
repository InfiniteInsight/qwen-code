/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { DaemonScheduledTask } from '@qwen-code/sdk/daemon';
import type { AuditEntry, AuditRecorder } from '../auditLog.js';
import {
  createScheduledTaskRoutes,
  type ScheduledTasksDaemon,
} from './scheduledTasks.js';

const sampleTask: DaemonScheduledTask = {
  id: 'task-abc',
  name: 'Daily summary',
  cron: '0 9 * * *',
  prompt: 'Summarize overnight issues',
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

async function mount(daemon: ScheduledTasksDaemon) {
  const auditRows: AuditEntry[] = [];
  const audit: AuditRecorder = {
    record: async (entry) => {
      auditRows.push(entry);
    },
  };
  const routes = createScheduledTaskRoutes(daemon, audit);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as { rcClient?: unknown }).rcClient = {
      id: 'owner-tok',
      scopes: ['owner'],
    };
    next();
  });
  app.get('/rc/scheduled-tasks', routes.list);
  app.post('/rc/scheduled-tasks', routes.create);
  app.patch('/rc/scheduled-tasks/:id', routes.update);
  app.delete('/rc/scheduled-tasks/:id', routes.remove);
  app.post('/rc/scheduled-tasks/:id/run', routes.run);

  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const port = (server.address() as AddressInfo).port;
  return {
    base: `http://127.0.0.1:${port}`,
    auditRows,
    close: () => new Promise((r) => server.close(r)),
  };
}

describe('scheduled tasks routes (#320)', () => {
  it('lists scheduled tasks and forwards optional workspace query', async () => {
    const listScheduledTasks = vi.fn(async () => ({
      v: 1 as const,
      tasks: [sampleTask],
    }));
    const { base, close } = await mount({ listScheduledTasks });
    try {
      const res = await fetch(
        `${base}/rc/scheduled-tasks?workspace=${encodeURIComponent('/repo/a')}`,
      );
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toEqual({ v: 1, tasks: [sampleTask] });
      expect(listScheduledTasks).toHaveBeenCalledWith({
        workspaceCwd: '/repo/a',
      });
    } finally {
      await close();
    }
  });

  it('creates a scheduled task, validates input, and records an audit entry without prompt text', async () => {
    const createScheduledTask = vi.fn(async () => sampleTask);
    const { base, auditRows, close } = await mount({ createScheduledTask });
    try {
      const bad = await fetch(`${base}/rc/scheduled-tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cron: '', prompt: 'hello' }),
      });
      expect(bad.status).toBe(400);
      expect((await bad.json()).code).toBe('invalid_cron');
      expect(createScheduledTask).not.toHaveBeenCalled();

      const badPrompt = await fetch(`${base}/rc/scheduled-tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cron: '0 * * * *', prompt: '   ' }),
      });
      expect(badPrompt.status).toBe(400);
      expect((await badPrompt.json()).code).toBe('invalid_prompt');

      const res = await fetch(`${base}/rc/scheduled-tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Daily summary',
          cron: '0 9 * * *',
          prompt: 'Summarize overnight issues',
          recurring: true,
          workspace: '/repo/a',
        }),
      });
      expect(res.status).toBe(201);
      await expect(res.json()).resolves.toEqual(sampleTask);
      expect(createScheduledTask).toHaveBeenCalledWith(
        {
          name: 'Daily summary',
          cron: '0 9 * * *',
          prompt: 'Summarize overnight issues',
          recurring: true,
        },
        { workspaceCwd: '/repo/a' },
      );
      expect(auditRows).toHaveLength(1);
      expect(auditRows[0]).toMatchObject({
        action: 'scheduled_task_created',
        actorTokenId: 'owner-tok',
        target: 'task-abc',
        detail: {
          cron: '0 9 * * *',
          recurring: true,
          enabled: true,
          workspace: '/repo/a',
        },
      });
      expect(JSON.stringify(auditRows[0])).not.toContain(
        'Summarize overnight issues',
      );
    } finally {
      await close();
    }
  });

  it('updates, runs, and deletes scheduled tasks with strict id validation and auditing', async () => {
    const updateScheduledTask = vi.fn(async () => ({
      ...sampleTask,
      enabled: false,
    }));
    const runScheduledTask = vi.fn(async () => sampleTask);
    const deleteScheduledTask = vi.fn(async () => ({
      deleted: true as const,
      id: 'task-abc',
    }));
    const { base, auditRows, close } = await mount({
      updateScheduledTask,
      runScheduledTask,
      deleteScheduledTask,
    });
    try {
      // Traversal / malformed ids rejected with 400 before daemon call
      for (const encodedBadId of [
        '..foo',
        'a..b',
        encodeURIComponent('task$bad'),
        '-leading',
        encodeURIComponent('foo/bar'),
        '%20',
      ]) {
        const r = await fetch(`${base}/rc/scheduled-tasks/${encodedBadId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: false }),
        });
        expect(r.status).toBe(400);
        expect((await r.json()).code).toBe('invalid_task_id');
      }
      expect(updateScheduledTask).not.toHaveBeenCalled();

      // Empty patch rejected
      const emptyPatch = await fetch(`${base}/rc/scheduled-tasks/task-abc`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(emptyPatch.status).toBe(400);
      expect((await emptyPatch.json()).code).toBe('empty_patch');

      // Valid PATCH
      const patched = await fetch(`${base}/rc/scheduled-tasks/task-abc`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      });
      expect(patched.status).toBe(200);
      expect((await patched.json()).enabled).toBe(false);

      // Valid POST /run
      const ran = await fetch(`${base}/rc/scheduled-tasks/task-abc/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(ran.status).toBe(200);
      expect((await ran.json()).id).toBe('task-abc');

      // Valid DELETE
      const deleted = await fetch(`${base}/rc/scheduled-tasks/task-abc`, {
        method: 'DELETE',
      });
      expect(deleted.status).toBe(200);
      await expect(deleted.json()).resolves.toEqual({
        deleted: true,
        id: 'task-abc',
      });

      expect(auditRows.map((a) => a.action)).toEqual([
        'scheduled_task_updated',
        'scheduled_task_triggered',
        'scheduled_task_deleted',
      ]);
    } finally {
      await close();
    }
  });

  it('returns 502 scheduled_tasks_unsupported when daemon lacks methods and relays 4xx errors', async () => {
    const { base, close } = await mount({});
    try {
      const r = await fetch(`${base}/rc/scheduled-tasks`);
      expect(r.status).toBe(502);
      expect((await r.json()).code).toBe('scheduled_tasks_unsupported');
    } finally {
      await close();
    }

    const daemonErr = Object.assign(new Error('invalid cron'), {
      status: 400,
      body: { code: 'invalid_cron', error: 'Bad cron syntax' },
    });
    const m2 = await mount({
      createScheduledTask: vi.fn().mockRejectedValue(daemonErr),
    });
    try {
      const r = await fetch(`${m2.base}/rc/scheduled-tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cron: '99 * * * *', prompt: 'hi' }),
      });
      expect(r.status).toBe(400);
      expect(await r.json()).toEqual({
        code: 'invalid_cron',
        error: 'Bad cron syntax',
      });
    } finally {
      await m2.close();
    }
  });
});
