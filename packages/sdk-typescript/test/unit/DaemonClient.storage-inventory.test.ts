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
import type { DaemonStorageInventory } from '../../src/daemon/index.js';

const sampleInventory: DaemonStorageInventory = {
  generatedAt: '2026-12-22T00:00:00.000Z',
  truncated: false,
  qwenHome: '/home/user/.qwen',
  topLevelDirs: [
    {
      name: 'projects',
      path: '/home/user/.qwen/projects',
      exists: true,
      bytes: 12_345_678,
      files: 42,
    },
    {
      name: 'updates',
      path: '/home/user/.qwen/updates',
      exists: true,
      bytes: 4_096,
      files: 1,
    },
  ],
  worktrees: [
    {
      workspaceCwd: '/home/user/repo',
      path: '/home/user/repo/.qwen/worktrees/wt-1',
      bytes: 20_000_000,
      reclaimableBytes: 15_000_000,
      inUse: false,
      inUseReasons: [],
    },
  ],
  largeTranscripts: [
    {
      workspaceCwd: '/home/user/repo',
      path: '/home/user/.qwen/projects/repo/chats/big.jsonl',
      bytes: 60_000_000,
      mtimeMs: 1_766_000_000_000,
    },
  ],
  backups: [
    {
      path: '/home/user/.qwen/backups/backup.tar',
      bytes: 1_048_576,
      mtimeMs: 1_766_000_000_000,
    },
  ],
  reclaimableSummary: {
    totalWorktreeBytes: 20_000_000,
    reclaimableWorktreeBytes: 15_000_000,
    inUseWorktreeBytes: 0,
    worktreeCount: 1,
    inUseWorktreeCount: 0,
    topLevelDirsBytes: 12_349_774,
    largeTranscriptsBytes: 60_000_000,
    backupBytes: 1_048_576,
  },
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
      .mockRejectedValue(new Error('Storage inventory must use REST')),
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

describe('daemon storage inventory client', () => {
  it('fetches default inventory through authenticated REST without query params', async () => {
    const { client, fetch, transport } = makeClient(sampleInventory);
    const result = await client.getDaemonStorageInventory();
    expect(result).toEqual(sampleInventory);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('http://daemon/daemon/storage/inventory');
    expect(init?.method).toBeUndefined();
    expect(new Headers(init?.headers).get('Authorization')).toBe(
      'Bearer secret',
    );
    expect(transport.fetch).not.toHaveBeenCalled();
    client.dispose();
  });

  it('encodes topN and maxDurationMs query params and forwards AbortSignal', async () => {
    const { client, fetch } = makeClient(sampleInventory);
    const controller = new AbortController();
    const result = await client.getDaemonStorageInventory({
      topN: 5,
      maxDurationMs: 1500,
      signal: controller.signal,
    });
    expect(result).toEqual(sampleInventory);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(
      'http://daemon/daemon/storage/inventory?topN=5&maxDurationMs=1500',
    );
    controller.abort();
    expect(init?.signal?.aborted).toBe(true);
    client.dispose();
  });

  it('preserves HTTP error status and code for callers', async () => {
    const { client } = makeClient(
      {
        error: 'Daemon storage inventory requires primary connection',
        code: 'storage_inventory_connection_unsupported',
      },
      403,
    );
    const caught = await client.getDaemonStorageInventory().catch((err) => err);
    expect(caught).toBeInstanceOf(DaemonHttpError);
    expect(caught.status).toBe(403);
    expect((caught.body as { code?: string }).code).toBe(
      'storage_inventory_connection_unsupported',
    );
    client.dispose();
  });
});
