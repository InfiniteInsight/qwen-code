/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearResidentModelProbeCache,
  probeResidentModels,
} from './resident-model-probe.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('probeResidentModels', () => {
  beforeEach(() => {
    clearResidentModelProbeCache();
  });

  afterEach(() => {
    clearResidentModelProbeCache();
    vi.useRealTimers();
  });

  it('returns loaded model IDs and aliases when llama-swap status entries are present', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse({
        object: 'list',
        data: [
          {
            id: 'qwen3-coder-next',
            aliases: ['coder-next', 'qwen-coder'],
            status: { value: 'loaded' },
          },
          {
            id: 'qwen3-30b-a3b',
            aliases: ['fast-30b'],
            status: { value: 'unloaded' },
          },
          {
            id: 'qwen3-14b',
            status: { value: 'loaded' },
          },
        ],
      }),
    );

    const resident = await probeResidentModels('http://lovelace:8090/v1/', {
      apiKey: 'secret-token',
      fetchFn,
    });

    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe('http://lovelace:8090/v1/models');
    expect(init?.headers).toEqual({
      Accept: 'application/json',
      Authorization: 'Bearer secret-token',
    });

    expect(resident).not.toBeNull();
    expect(resident?.has('qwen3-coder-next')).toBe(true);
    expect(resident?.has('coder-next')).toBe(true);
    expect(resident?.has('qwen-coder')).toBe(true);
    expect(resident?.has('qwen3-14b')).toBe(true);
    expect(resident?.has('qwen3-30b-a3b')).toBe(false);
    expect(resident?.has('fast-30b')).toBe(false);
  });

  it('returns an empty Set when llama-swap reports all models unloaded', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse({
        object: 'list',
        data: [
          { id: 'model-a', status: { value: 'unloaded' } },
          { id: 'model-b', status: { value: 'unloaded' } },
        ],
      }),
    );

    const resident = await probeResidentModels('http://lovelace:8090/v1', {
      fetchFn,
    });

    expect(resident).not.toBeNull();
    expect(resident?.size).toBe(0);
  });

  it('returns null for standard OpenAI / vLLM / non-llama-swap servers without status.value', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse({
        object: 'list',
        data: [
          { id: 'gpt-4o', object: 'model', owned_by: 'openai' },
          { id: 'gpt-4o-mini', object: 'model', owned_by: 'openai' },
        ],
      }),
    );

    const resident = await probeResidentModels('http://lovelace:9091/v1', {
      fetchFn,
    });

    expect(resident).toBeNull();
  });

  it('returns null without fetching when baseUrl is empty', async () => {
    const fetchFn = vi.fn<typeof fetch>();

    expect(await probeResidentModels('   ', { fetchFn })).toBeNull();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('caches probe results for ttlMs and re-probes after expiry', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-22T00:00:00Z'));

    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          data: [{ id: 'model-a', status: { value: 'loaded' } }],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          data: [{ id: 'model-b', status: { value: 'loaded' } }],
        }),
      );

    const first = await probeResidentModels('http://lovelace:8090/v1', {
      ttlMs: 4000,
      fetchFn,
    });
    expect(first?.has('model-a')).toBe(true);
    expect(fetchFn).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(3999);
    const cached = await probeResidentModels('http://lovelace:8090/v1', {
      ttlMs: 4000,
      fetchFn,
    });
    expect(cached?.has('model-a')).toBe(true);
    expect(fetchFn).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(2);
    const refreshed = await probeResidentModels('http://lovelace:8090/v1', {
      ttlMs: 4000,
      fetchFn,
    });
    expect(refreshed?.has('model-b')).toBe(true);
    expect(refreshed?.has('model-a')).toBe(false);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('fails open (returns null) on network error, non-2xx status, invalid JSON, or timeout', async () => {
    const networkErrFetch = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new Error('ECONNREFUSED'));
    expect(
      await probeResidentModels('http://down:8090/v1', {
        fetchFn: networkErrFetch,
        ttlMs: 0,
      }),
    ).toBeNull();

    const http500Fetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('oops', { status: 500 }));
    expect(
      await probeResidentModels('http://err:8090/v1', {
        fetchFn: http500Fetch,
        ttlMs: 0,
      }),
    ).toBeNull();

    const badJsonFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('not-json', { status: 200 }));
    expect(
      await probeResidentModels('http://badjson:8090/v1', {
        fetchFn: badJsonFetch,
        ttlMs: 0,
      }),
    ).toBeNull();

    vi.useFakeTimers();
    const hangingFetch = vi.fn<typeof fetch>(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        }),
    );
    const promise = probeResidentModels('http://slow:8090/v1', {
      fetchFn: hangingFetch,
      timeoutMs: 250,
      ttlMs: 0,
    });
    await vi.advanceTimersByTimeAsync(250);
    expect(await promise).toBeNull();
  });
});
