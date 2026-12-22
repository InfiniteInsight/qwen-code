/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, afterEach } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import { UnknownSessionError, type SessionDaemon } from '../daemonPool.js';
import type { AuditRecorder } from '../auditLog.js';
import {
  createSessionBookmarkDeleteRoute,
  createSessionBookmarkPutRoute,
} from './sessionBookmarks.js';

const SID = '11111111-1111-1111-1111-111111111111';
let server: Server | undefined;

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
});

function recorder() {
  const entries: Array<Record<string, unknown>> = [];
  const audit = {
    record: async (e: Record<string, unknown>) => {
      entries.push(e);
    },
  } as unknown as AuditRecorder;
  return { audit, entries };
}

async function mount(
  daemon: Pick<
    SessionDaemon,
    'addSessionTurnBookmark' | 'removeSessionTurnBookmark'
  >,
  audit?: AuditRecorder,
): Promise<string> {
  const app = express();
  app.use((req, _res, next) => {
    (req as { rcClient?: unknown }).rcClient = { id: 'tok_write' };
    next();
  });
  app.put(
    '/session/:id/bookmarks/:turnId',
    createSessionBookmarkPutRoute(daemon, audit),
  );
  app.delete(
    '/session/:id/bookmarks/:turnId',
    createSessionBookmarkDeleteRoute(daemon, audit),
  );
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

describe('PUT & DELETE /session/:id/bookmarks/:turnId', () => {
  it('adds and removes a turn bookmark and audits both mutations', async () => {
    const { audit, entries } = recorder();
    const calls: string[] = [];
    const daemon: Pick<
      SessionDaemon,
      'addSessionTurnBookmark' | 'removeSessionTurnBookmark'
    > = {
      addSessionTurnBookmark: async (sid, turnId) => {
        calls.push(`add:${sid}:${turnId}`);
        return {
          bookmarks: [
            {
              turnId,
              ordinal: 0,
              label: 'First turn',
              createdAt: '2026-12-22T00:00:00.000Z',
            },
          ],
        };
      },
      removeSessionTurnBookmark: async (sid, turnId) => {
        calls.push(`rm:${sid}:${turnId}`);
        return { bookmarks: [] };
      },
    };
    const base = await mount(daemon, audit);

    const putRes = await fetch(`${base}/session/${SID}/bookmarks/turn-1`, {
      method: 'PUT',
    });
    expect(putRes.status).toBe(200);
    expect(await putRes.json()).toMatchObject({
      bookmarks: [{ turnId: 'turn-1' }],
    });

    const delRes = await fetch(`${base}/session/${SID}/bookmarks/turn-1`, {
      method: 'DELETE',
    });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ bookmarks: [] });

    expect(calls).toEqual([`add:${SID}:turn-1`, `rm:${SID}:turn-1`]);
    expect(entries).toMatchObject([
      {
        action: 'turn_bookmarked',
        actorTokenId: 'tok_write',
        target: SID,
        detail: { turnId: 'turn-1' },
      },
      {
        action: 'turn_bookmark_removed',
        actorTokenId: 'tok_write',
        target: SID,
        detail: { turnId: 'turn-1' },
      },
    ]);
  });

  it('rejects invalid sessionId with 404 and invalid turnId with 400', async () => {
    const daemon: Pick<
      SessionDaemon,
      'addSessionTurnBookmark' | 'removeSessionTurnBookmark'
    > = {
      addSessionTurnBookmark: async () => ({ bookmarks: [] }),
      removeSessionTurnBookmark: async () => ({ bookmarks: [] }),
    };
    const base = await mount(daemon);

    expect(
      (
        await fetch(`${base}/session/not-a-valid-id!!/bookmarks/turn-1`, {
          method: 'PUT',
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await fetch(`${base}/session/${SID}/bookmarks/turn..evil`, {
          method: 'PUT',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(
          `${base}/session/${SID}/bookmarks/${encodeURIComponent('a/b')}`,
          { method: 'PUT' },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(`${base}/session/${SID}/bookmarks/${'x'.repeat(201)}`, {
          method: 'DELETE',
        })
      ).status,
    ).toBe(400);
  });

  it('maps UnknownSessionError to 409 session_not_loaded', async () => {
    const daemon: Pick<
      SessionDaemon,
      'addSessionTurnBookmark' | 'removeSessionTurnBookmark'
    > = {
      addSessionTurnBookmark: async () => {
        throw new UnknownSessionError(SID);
      },
      removeSessionTurnBookmark: async () => {
        throw new UnknownSessionError(SID);
      },
    };
    const base = await mount(daemon);

    const res = await fetch(`${base}/session/${SID}/bookmarks/turn-1`, {
      method: 'PUT',
    });
    expect(res.status).toBe(409);
    expect((await res.json()) as { code: string }).toMatchObject({
      code: 'session_not_loaded',
    });
  });

  it('maps daemon JSON 404 to 404 and plain-text 404 or missing method to 502 bookmarks_unsupported', async () => {
    const json404Daemon: Pick<
      SessionDaemon,
      'addSessionTurnBookmark' | 'removeSessionTurnBookmark'
    > = {
      addSessionTurnBookmark: async () => {
        throw new DaemonHttpError(
          404,
          {
            code: 'turn_not_found',
            error: 'Unknown turn',
          },
          'PUT /session/:id/bookmarks/:turnId',
        );
      },
      removeSessionTurnBookmark: async () => {
        throw new DaemonHttpError(
          404,
          'Cannot DELETE /session/...',
          'DELETE /session/:id/bookmarks/:turnId',
        );
      },
    };
    const base = await mount(json404Daemon);

    const r1 = await fetch(`${base}/session/${SID}/bookmarks/u-missing`, {
      method: 'PUT',
    });
    expect(r1.status).toBe(404);
    expect(await r1.json()).toMatchObject({ code: 'turn_not_found' });

    const r2 = await fetch(`${base}/session/${SID}/bookmarks/u-1`, {
      method: 'DELETE',
    });
    expect(r2.status).toBe(502);
    expect(await r2.json()).toMatchObject({ code: 'bookmarks_unsupported' });

    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;

    const bareBase = await mount({});
    const r3 = await fetch(`${bareBase}/session/${SID}/bookmarks/u-1`, {
      method: 'PUT',
    });
    expect(r3.status).toBe(502);
    expect(await r3.json()).toMatchObject({ code: 'bookmarks_unsupported' });
  });
});
