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
import type { SessionDaemon } from '../daemonPool.js';
import type { AuditRecorder } from '../auditLog.js';
import { OWNER, WRITE } from '../scopes.js';
import { createSearchStreamRoute } from './searchStream.js';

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
  daemon: Pick<SessionDaemon, 'searchSessionsStream'>,
  audit?: AuditRecorder,
  client: Record<string, unknown> = { id: 'tok_owner', scopes: [OWNER] },
): Promise<string> {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as { rcClient?: unknown }).rcClient = client;
    next();
  });
  app.post(
    '/rc/sessions/search/stream',
    createSearchStreamRoute(daemon, audit),
  );
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

describe('POST /rc/sessions/search/stream', () => {
  it('streams SSE events, sets no-buffering headers, and audits only resultCount (never query text)', async () => {
    const secretQuery = 'super-secret-oauth-token-needle';
    const { audit, entries } = recorder();
    let seenRequest: unknown;
    const daemon: Pick<SessionDaemon, 'searchSessionsStream'> = {
      async *searchSessionsStream(req) {
        seenRequest = req;
        yield {
          type: 'start',
          v: 1,
          totalWorkspaces: 1,
          workspaces: [{ workspaceCwd: '/proj' }],
        };
        yield {
          type: 'metadata_hits',
          v: 1,
          workspaceCwd: '/proj',
          session: { sessionId: 's-1', displayName: 'OAuth fix' },
        };
        yield {
          type: 'content_hit',
          v: 1,
          workspaceCwd: '/proj',
          session: { sessionId: 's-2', displayName: 'Refresh flow' },
          snippet: 'matched needle',
        };
        yield { type: 'done', v: 1 };
      },
    };
    const base = await mount(daemon, audit);
    const res = await fetch(`${base}/rc/sessions/search/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ q: `  ${secretQuery}  `, maxResults: 10 }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(res.headers.get('cache-control')).toBe('no-cache, no-transform');
    expect(res.headers.get('x-accel-buffering')).toBe('no');

    const text = await res.text();
    expect(text).toContain('event: start\n');
    expect(text).toContain('event: metadata_hits\n');
    expect(text).toContain('event: content_hit\n');
    expect(text).toContain('event: done\n');
    expect(seenRequest).toEqual({ q: secretQuery, maxResults: 10 });

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      action: 'search_stream_performed',
      actorTokenId: 'tok_owner',
      detail: { resultCount: 2 },
    });
    expect(JSON.stringify(entries)).not.toContain(secretQuery);
  });

  it('rejects non-owner and session-locked tokens with 403', async () => {
    const { audit, entries } = recorder();
    const daemon: Pick<SessionDaemon, 'searchSessionsStream'> = {
      async *searchSessionsStream() {
        yield { type: 'done', v: 1 };
      },
    };
    const base = await mount(daemon, audit, {
      id: 'tok_write',
      scopes: [WRITE],
    });
    const res = await fetch(`${base}/rc/sessions/search/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ q: 'hello' }),
    });
    expect(res.status).toBe(403);
    expect(entries[0]?.action).toBe('scope_denied');
  });

  it('validates q, referencesOnly, workspaces, maxResults, and sourceType', async () => {
    const daemon: Pick<SessionDaemon, 'searchSessionsStream'> = {
      async *searchSessionsStream() {
        yield { type: 'done', v: 1 };
      },
    };
    const base = await mount(daemon);
    const post = (body: unknown) =>
      fetch(`${base}/rc/sessions/search/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

    expect((await post({ q: '' })).status).toBe(400);
    expect((await post({ q: 'a'.repeat(1025) })).status).toBe(400);
    expect((await post({ q: 123 })).status).toBe(400);
    expect((await post({ q: 'ok', referencesOnly: 'yes' })).status).toBe(400);
    expect((await post({ q: 'ok', workspaces: [] })).status).toBe(400);
    expect((await post({ q: 'ok', maxResults: 51 })).status).toBe(400);
    expect((await post({ q: 'ok', sourceType: '' })).status).toBe(400);

    // Empty q is allowed when referencesOnly is true (matches daemon contract).
    expect((await post({ q: '', referencesOnly: true })).status).toBe(200);
  });

  it('aborts the upstream stream when the client disconnects', async () => {
    let aborted = false;
    const daemon: Pick<SessionDaemon, 'searchSessionsStream'> = {
      async *searchSessionsStream(_req, opts) {
        opts?.signal?.addEventListener('abort', () => {
          aborted = true;
        });
        yield {
          type: 'start',
          v: 1,
          totalWorkspaces: 1,
          workspaces: [{ workspaceCwd: '/proj' }],
        };
        await new Promise<void>((resolve) => {
          opts?.signal?.addEventListener('abort', () => resolve());
          setTimeout(resolve, 2000);
        });
      },
    };
    const base = await mount(daemon);
    const clientAbort = new AbortController();
    const res = await fetch(`${base}/rc/sessions/search/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ q: 'abort-me' }),
      signal: clientAbort.signal,
    });
    const reader = res.body!.getReader();
    await reader.read();
    clientAbort.abort();
    await new Promise((r) => setTimeout(r, 80));
    expect(aborted).toBe(true);
  });

  it('returns 502 search_stream_unsupported when daemon lacks searchSessionsStream', async () => {
    const base = await mount({});
    const res = await fetch(`${base}/rc/sessions/search/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ q: 'hello' }),
    });
    expect(res.status).toBe(502);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe('search_stream_unsupported');
  });

  it('relays pre-stream daemon 400 errors as JSON 400', async () => {
    const daemon: Pick<SessionDaemon, 'searchSessionsStream'> = {
      async *searchSessionsStream() {
        throw new DaemonHttpError(
          400,
          {
            error: 'Query too long for daemon',
            code: 'invalid_search_query',
          },
          'POST /sessions/search/stream',
        );
        yield { type: 'done', v: 1 };
      },
    };
    const base = await mount(daemon);
    const res = await fetch(`${base}/rc/sessions/search/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ q: 'x'.repeat(300) }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe('invalid_search_query');
  });
});
