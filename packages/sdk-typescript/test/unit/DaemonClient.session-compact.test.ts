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
import type { DaemonSessionCompactResult } from '../../src/daemon/index.js';

const sampleResult: DaemonSessionCompactResult = {
  v: 1,
  sessionId: 'sess-1',
  status: 'compacted',
  beforeBytes: 24_000,
  afterBytes: 8_000,
  savedBytes: 16_000,
  removedRecords: {
    attributionSnapshots: 4,
    redundantReanchors: 2,
  },
  rewiredParentUuids: 3,
  migratedAttributionSidecar: true,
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
    fetch: vi.fn().mockRejectedValue(new Error('Compact must use REST')),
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

describe('DaemonClient.compactSessionTranscript', () => {
  it('posts to /session/:id/compact over REST with optional body fields and AbortSignal', async () => {
    const { client, fetch, transport } = makeClient(sampleResult);
    const controller = new AbortController();

    await expect(
      client.compactSessionTranscript('sess-1', {
        dryRun: true,
        workspace: 'ws-a',
        cwd: '/repo/a',
        signal: controller.signal,
      }),
    ).resolves.toEqual(sampleResult);

    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('http://daemon/session/sess-1/compact');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({
      dryRun: true,
      workspace: 'ws-a',
      cwd: '/repo/a',
    });
    expect(new Headers(init?.headers).get('Authorization')).toBe(
      'Bearer secret',
    );
    controller.abort();
    expect(init?.signal?.aborted).toBe(true);
    expect(transport.fetch).not.toHaveBeenCalled();
    client.dispose();
  });

  it('defaults to an empty JSON body when options are omitted', async () => {
    const { client, fetch } = makeClient(sampleResult);
    await expect(client.compactSessionTranscript('sess-1')).resolves.toEqual(
      sampleResult,
    );
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('http://daemon/session/sess-1/compact');
    expect(init?.method).toBe('POST');
    expect(init?.body).toBe('{}');
    client.dispose();
  });

  it('posts to /workspaces/:workspace/session/:id/compact via WorkspaceDaemonClient', async () => {
    const { client, fetch, transport } = makeClient({
      ...sampleResult,
      status: 'dry_run',
    });
    const ws = client.workspaceByCwd('/repo/a');
    const res = await ws.compactSessionTranscript('sess-1', { dryRun: true });
    expect(res.status).toBe('dry_run');
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(
      `http://daemon/workspaces/${encodeURIComponent('/repo/a')}/session/sess-1/compact`,
    );
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({ dryRun: true });
    expect(transport.fetch).not.toHaveBeenCalled();
    client.dispose();
  });

  it('propagates 409 session_busy and 422 transcript_compact_unsafe as DaemonHttpError', async () => {
    const busy = makeClient(
      { error: 'Session is live', code: 'session_busy', sessionId: 'sess-1' },
      409,
    );
    try {
      await busy.client.compactSessionTranscript('sess-1');
      expect.unreachable('should reject');
    } catch (err) {
      expect(err).toBeInstanceOf(DaemonHttpError);
      expect((err as DaemonHttpError).status).toBe(409);
      expect((err as DaemonHttpError).body).toMatchObject({
        code: 'session_busy',
      });
    } finally {
      busy.client.dispose();
    }

    const unsafe = makeClient(
      {
        error: 'Cannot compact losslessly',
        code: 'transcript_compact_unsafe',
        sessionId: 'sess-1',
      },
      422,
    );
    try {
      await unsafe.client.compactSessionTranscript('sess-1');
      expect.unreachable('should reject');
    } catch (err) {
      expect(err).toBeInstanceOf(DaemonHttpError);
      expect((err as DaemonHttpError).status).toBe(422);
      expect((err as DaemonHttpError).body).toMatchObject({
        code: 'transcript_compact_unsafe',
      });
    } finally {
      unsafe.client.dispose();
    }
  });
});
