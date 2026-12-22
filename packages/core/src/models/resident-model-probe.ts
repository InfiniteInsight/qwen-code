/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const DEFAULT_TIMEOUT_MS = 1500;
const DEFAULT_TTL_MS = 4000;

export interface ResidentModelProbeOptions {
  apiKey?: string;
  timeoutMs?: number;
  ttlMs?: number;
  fetchFn?: typeof fetch;
}

interface ProbeCacheEntry {
  readonly expiresAt: number;
  readonly result: ReadonlySet<string> | null;
}

interface LlamaSwapModelEntry {
  id?: unknown;
  aliases?: unknown;
  status?: { value?: unknown } | null;
}

interface ModelsListPayload {
  data?: unknown;
}

const probeCache = new Map<string, ProbeCacheEntry>();

export function clearResidentModelProbeCache(): void {
  probeCache.clear();
}

function normalizeModelsUrl(baseUrl: string): string | null {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (!trimmed) {
    return null;
  }
  return `${trimmed}/models`;
}

function parseLlamaSwapResidentModels(
  payload: unknown,
): ReadonlySet<string> | null {
  if (!payload || typeof payload !== 'object') {
    return null;
  }
  const { data } = payload as ModelsListPayload;
  if (!Array.isArray(data)) {
    return null;
  }

  // Only treat the endpoint as llama-swap when at least one entry carries a
  // structured `status.value` string (e.g. "loaded" / "unloaded"). Standard
  // OpenAI, vLLM, SGLang, and non-evicting routers omit this field and must
  // return `null` so we never falsely report zero resident models.
  const isLlamaSwap = data.some((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    const status = (entry as LlamaSwapModelEntry).status;
    return (
      status !== null &&
      typeof status === 'object' &&
      typeof status.value === 'string'
    );
  });
  if (!isLlamaSwap) {
    return null;
  }

  const loaded = new Set<string>();
  for (const rawEntry of data) {
    if (!rawEntry || typeof rawEntry !== 'object') continue;
    const entry = rawEntry as LlamaSwapModelEntry;
    if (
      !entry.status ||
      typeof entry.status !== 'object' ||
      entry.status.value !== 'loaded'
    ) {
      continue;
    }
    if (typeof entry.id === 'string' && entry.id.trim()) {
      loaded.add(entry.id);
    }
    if (Array.isArray(entry.aliases)) {
      for (const alias of entry.aliases) {
        if (typeof alias === 'string' && alias.trim()) {
          loaded.add(alias);
        }
      }
    }
  }

  return loaded;
}

/**
 * Probe an OpenAI-compatible `/models` endpoint to detect whether it is a
 * llama-swap server and, if so, which model IDs (and aliases) are currently
 * loaded in VRAM.
 *
 * Returns:
 * - `ReadonlySet<string>` of loaded model IDs & aliases when llama-swap is detected.
 * - `null` when the server is not llama-swap, `baseUrl` is empty, or the probe
 *   fails / times out (fail-open so callers never break on probe errors).
 */
export async function probeResidentModels(
  baseUrl: string,
  opts: ResidentModelProbeOptions = {},
): Promise<ReadonlySet<string> | null> {
  const modelsUrl = normalizeModelsUrl(baseUrl);
  if (!modelsUrl) {
    return null;
  }

  const ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchFn = opts.fetchFn ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    return null;
  }

  const cacheKey = `${modelsUrl}\0${opts.apiKey ?? ''}`;
  const now = Date.now();
  if (ttlMs > 0) {
    const cached = probeCache.get(cacheKey);
    if (cached && now < cached.expiresAt) {
      return cached.result;
    }
  }

  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  if (opts.apiKey) {
    headers['Authorization'] = `Bearer ${opts.apiKey}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let result: ReadonlySet<string> | null = null;
  try {
    const response = await fetchFn(modelsUrl, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    if (response.ok) {
      const payload: unknown = await response.json();
      result = parseLlamaSwapResidentModels(payload);
    }
  } catch {
    result = null;
  } finally {
    clearTimeout(timer);
  }

  if (ttlMs > 0) {
    probeCache.set(cacheKey, {
      expiresAt: Date.now() + ttlMs,
      result,
    });
  }

  return result;
}
