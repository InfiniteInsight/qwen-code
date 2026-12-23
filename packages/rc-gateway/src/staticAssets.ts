/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import {
  brotliCompressSync,
  constants as zlibConstants,
  gzipSync,
} from 'node:zlib';
import type { NextFunction, Request, RequestHandler, Response } from 'express';

export type ContentEncoding = 'br' | 'gzip' | 'identity';

export const COMPRESS_THRESHOLD_BYTES = 1024;
export const DEFAULT_MAX_CACHE_ENTRIES = 64;

interface MimeInfo {
  readonly mime: string;
  readonly compressible: boolean;
}

const MIME_BY_EXT: Readonly<Record<string, MimeInfo>> = {
  '.html': { mime: 'text/html; charset=utf-8', compressible: true },
  '.css': { mime: 'text/css; charset=utf-8', compressible: true },
  '.js': { mime: 'text/javascript; charset=utf-8', compressible: true },
  '.mjs': { mime: 'text/javascript; charset=utf-8', compressible: true },
  '.json': { mime: 'application/json; charset=utf-8', compressible: true },
  '.webmanifest': {
    mime: 'application/manifest+json; charset=utf-8',
    compressible: true,
  },
  '.svg': { mime: 'image/svg+xml', compressible: true },
  '.txt': { mime: 'text/plain; charset=utf-8', compressible: true },
  '.png': { mime: 'image/png', compressible: false },
  '.ico': { mime: 'image/x-icon', compressible: false },
  '.webp': { mime: 'image/webp', compressible: false },
  '.jpg': { mime: 'image/jpeg', compressible: false },
  '.jpeg': { mime: 'image/jpeg', compressible: false },
  '.gif': { mime: 'image/gif', compressible: false },
  '.woff2': { mime: 'font/woff2', compressible: false },
  '.woff': { mime: 'font/woff', compressible: false },
  '.wasm': { mime: 'application/wasm', compressible: false },
};

const DEFAULT_MIME: MimeInfo = {
  mime: 'application/octet-stream',
  compressible: false,
};

export function contentTypeForPath(filePath: string): MimeInfo {
  const ext = extname(filePath).toLowerCase();
  return MIME_BY_EXT[ext] ?? DEFAULT_MIME;
}

/**
 * Parse an HTTP `Accept-Encoding` header according to RFC 9110 quality rules.
 * Prefers `br` over `gzip` when both are acceptable with equal q-values;
 * honors explicit higher q-values and ignores `q=0`.
 */
export function parseAcceptEncoding(
  header: string | undefined,
): ContentEncoding {
  if (!header || !header.trim()) return 'identity';

  let explicitBr: number | undefined;
  let explicitGzip: number | undefined;
  let wildcardQ: number | undefined;

  for (const rawPart of header.split(',')) {
    const trimmed = rawPart.trim();
    if (!trimmed) continue;

    const segments = trimmed.split(';');
    const coding = (segments[0] ?? '').trim().toLowerCase();
    if (!coding) continue;

    let q = 1;
    let valid = true;
    for (let i = 1; i < segments.length; i++) {
      const param = (segments[i] ?? '').trim();
      if (!param) continue;
      const eq = param.indexOf('=');
      if (eq === -1) continue;
      const key = param.slice(0, eq).trim().toLowerCase();
      if (key !== 'q') continue;
      const valStr = param.slice(eq + 1).trim();
      if (!/^(?:0(?:\.\d{1,3})?|1(?:\.0{1,3})?)$/.test(valStr)) {
        valid = false;
        break;
      }
      q = Number(valStr);
    }
    if (!valid) continue;

    if (coding === 'br') {
      explicitBr = explicitBr === undefined ? q : Math.max(explicitBr, q);
    } else if (coding === 'gzip' || coding === 'x-gzip') {
      explicitGzip = explicitGzip === undefined ? q : Math.max(explicitGzip, q);
    } else if (coding === '*') {
      wildcardQ = wildcardQ === undefined ? q : Math.max(wildcardQ, q);
    }
  }

  const brQ = explicitBr !== undefined ? explicitBr : (wildcardQ ?? 0);
  const gzipQ = explicitGzip !== undefined ? explicitGzip : (wildcardQ ?? 0);

  if (brQ <= 0 && gzipQ <= 0) return 'identity';
  if (brQ > 0 && brQ >= gzipQ) return 'br';
  if (gzipQ > 0) return 'gzip';
  return 'identity';
}

function normalizeEtagForWeakCompare(tag: string): string {
  const trimmed = tag.trim();
  return trimmed.startsWith('W/') ? trimmed.slice(2).trim() : trimmed;
}

/**
 * Evaluate `If-None-Match` using RFC 9110 weak comparison.
 */
export function matchesIfNoneMatch(
  header: string | undefined,
  etag: string,
): boolean {
  if (!header || !header.trim()) return false;
  const target = normalizeEtagForWeakCompare(etag);
  for (const part of header.split(',')) {
    const candidate = part.trim();
    if (!candidate) continue;
    if (candidate === '*') return true;
    if (normalizeEtagForWeakCompare(candidate) === target) return true;
  }
  return false;
}

export type SafePathResult =
  | { readonly ok: true; readonly filePath: string; readonly isIndex: boolean }
  | { readonly ok: false; readonly status: 400 | 404 };

/**
 * Safely resolve a static asset path under `rootDir`. Rejects malformed
 * percent-encoding, null bytes, backslashes, dot/dot-dot segments, hidden
 * dotfiles, and any path escaping `rootDir`.
 */
export function resolveSafeStaticPath(
  rootDir: string,
  requestPath: string,
): SafePathResult {
  if (requestPath.includes('\0')) {
    return { ok: false, status: 400 };
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(requestPath);
  } catch {
    return { ok: false, status: 400 };
  }

  if (decoded.includes('\0') || decoded.includes('\\')) {
    return { ok: false, status: 400 };
  }

  const rootResolved = resolve(rootDir);
  if (decoded === '' || decoded === '/') {
    return {
      ok: true,
      filePath: resolve(rootResolved, 'index.html'),
      isIndex: true,
    };
  }

  const segments = decoded.split('/').filter((seg) => seg.length > 0);
  if (segments.length === 0) {
    return {
      ok: true,
      filePath: resolve(rootResolved, 'index.html'),
      isIndex: true,
    };
  }

  for (const seg of segments) {
    if (seg === '.' || seg === '..' || seg.startsWith('.')) {
      return { ok: false, status: 404 };
    }
  }

  const resolvedPath = resolve(rootResolved, ...segments);
  if (
    resolvedPath !== rootResolved &&
    !resolvedPath.startsWith(rootResolved + sep)
  ) {
    return { ok: false, status: 404 };
  }

  return { ok: true, filePath: resolvedPath, isIndex: false };
}

interface CacheEntry {
  readonly mtimeMs: number;
  readonly size: number;
  readonly raw: Buffer;
  readonly hash16: string;
  readonly rawEtag: string;
  br?: Buffer | null;
  brEtag?: string;
  gzip?: Buffer | null;
  gzipEtag?: string;
}

export interface StaticAssetOptions {
  readonly maxCacheEntries?: number;
  readonly compressThresholdBytes?: number;
}

export interface StaticAssetServer {
  readonly middleware: RequestHandler;
  readonly serveFile: (
    req: Request,
    res: Response,
    absoluteFilePath: string,
    next?: NextFunction,
  ) => Promise<void>;
  readonly clearCache: () => void;
  readonly cacheSize: () => number;
}

export function createStaticAssetServer(
  rootDir: string,
  opts: StaticAssetOptions = {},
): StaticAssetServer {
  const maxCacheEntries = Math.max(
    1,
    opts.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES,
  );
  const compressThresholdBytes = Math.max(
    0,
    opts.compressThresholdBytes ?? COMPRESS_THRESHOLD_BYTES,
  );

  const rootResolved = resolve(rootDir);
  let rootRealPromise: Promise<string> | null = null;
  const cache = new Map<string, CacheEntry>();

  function getRootReal(): Promise<string> {
    if (!rootRealPromise) {
      rootRealPromise = realpath(rootResolved).catch(() => rootResolved);
    }
    return rootRealPromise;
  }

  function touchCache(key: string, entry: CacheEntry): void {
    cache.delete(key);
    cache.set(key, entry);
    while (cache.size > maxCacheEntries) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }
  }

  async function loadEntry(
    realFilePath: string,
    mtimeMs: number,
    size: number,
  ): Promise<CacheEntry> {
    const existing = cache.get(realFilePath);
    if (existing && existing.mtimeMs === mtimeMs && existing.size === size) {
      touchCache(realFilePath, existing);
      return existing;
    }

    const raw = await readFile(realFilePath);
    const hash16 = createHash('sha256').update(raw).digest('hex').slice(0, 16);
    const entry: CacheEntry = {
      mtimeMs,
      size,
      raw,
      hash16,
      rawEtag: `W/"${hash16}"`,
    };
    touchCache(realFilePath, entry);
    return entry;
  }

  function pickPayload(
    entry: CacheEntry,
    compressible: boolean,
    preferred: ContentEncoding,
  ): { body: Buffer; encoding: ContentEncoding; etag: string } {
    if (
      !compressible ||
      entry.raw.length < compressThresholdBytes ||
      preferred === 'identity'
    ) {
      return { body: entry.raw, encoding: 'identity', etag: entry.rawEtag };
    }

    if (preferred === 'br') {
      if (entry.br === undefined) {
        const compressed = brotliCompressSync(entry.raw, {
          params: {
            [zlibConstants.BROTLI_PARAM_QUALITY]: 5,
            [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
          },
        });
        if (compressed.length < entry.raw.length) {
          entry.br = compressed;
          entry.brEtag = `W/"${entry.hash16}-br"`;
        } else {
          entry.br = null;
        }
      }
      if (entry.br && entry.brEtag) {
        return { body: entry.br, encoding: 'br', etag: entry.brEtag };
      }
      return { body: entry.raw, encoding: 'identity', etag: entry.rawEtag };
    }

    if (entry.gzip === undefined) {
      const compressed = gzipSync(entry.raw, { level: 6 });
      if (compressed.length < entry.raw.length) {
        entry.gzip = compressed;
        entry.gzipEtag = `W/"${entry.hash16}-gzip"`;
      } else {
        entry.gzip = null;
      }
    }
    if (entry.gzip && entry.gzipEtag) {
      return { body: entry.gzip, encoding: 'gzip', etag: entry.gzipEtag };
    }
    return { body: entry.raw, encoding: 'identity', etag: entry.rawEtag };
  }

  function fail(
    res: Response,
    status: 400 | 404,
    next?: NextFunction,
  ): void {
    if (res.headersSent) return;
    if (next) {
      const err = Object.assign(
        new Error(status === 400 ? 'Bad Request' : 'Not Found'),
        { status, statusCode: status, expose: true },
      );
      next(err);
      return;
    }
    res.status(status).json(
      status === 400
        ? { error: 'bad_request', code: 'bad_request' }
        : { error: 'not_found', code: 'not_found' },
    );
  }

  async function serveFile(
    req: Request,
    res: Response,
    absoluteFilePath: string,
    next?: NextFunction,
  ): Promise<void> {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      res.status(405).end();
      return;
    }

    let realFilePath: string;
    let fileStat;
    try {
      const rootReal = await getRootReal();
      realFilePath = await realpath(absoluteFilePath);
      if (
        realFilePath !== rootReal &&
        !realFilePath.startsWith(rootReal + sep)
      ) {
        fail(res, 404, next);
        return;
      }
      fileStat = await stat(realFilePath);
      if (!fileStat.isFile()) {
        fail(res, 404, next);
        return;
      }
    } catch {
      fail(res, 404, next);
      return;
    }

    let entry: CacheEntry;
    try {
      entry = await loadEntry(realFilePath, fileStat.mtimeMs, fileStat.size);
    } catch {
      fail(res, 404, next);
      return;
    }

    const { mime, compressible } = contentTypeForPath(realFilePath);
    const acceptEncoding =
      typeof req.headers['accept-encoding'] === 'string'
        ? req.headers['accept-encoding']
        : undefined;
    const preferred = compressible
      ? parseAcceptEncoding(acceptEncoding)
      : 'identity';
    const { body, encoding, etag } = pickPayload(
      entry,
      compressible,
      preferred,
    );

    const cacheControl = realFilePath.endsWith(`${sep}sw.js`)
      ? 'no-cache'
      : 'public, max-age=0';

    res.setHeader('Content-Type', mime);
    res.setHeader('Cache-Control', cacheControl);
    res.setHeader('ETag', etag);
    if (compressible) {
      res.setHeader('Vary', 'Accept-Encoding');
    }

    const ifNoneMatch =
      typeof req.headers['if-none-match'] === 'string'
        ? req.headers['if-none-match']
        : undefined;
    if (matchesIfNoneMatch(ifNoneMatch, etag)) {
      res.status(304).end();
      return;
    }

    if (encoding !== 'identity') {
      res.setHeader('Content-Encoding', encoding);
    }
    res.setHeader('Content-Length', String(body.length));

    if (req.method === 'HEAD') {
      res.status(200).end();
      return;
    }

    res.status(200).end(body);
  }

  const middleware: RequestHandler = (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      res.status(405).end();
      return;
    }

    // Preserve trailing-slash redirect when hitting mount root without `/`
    // (e.g. GET /ui -> 301 /ui/) so relative asset links resolve under /ui/.
    if (req.path === '/' && req.originalUrl) {
      const qIdx = req.originalUrl.indexOf('?');
      const rawPathname =
        qIdx === -1 ? req.originalUrl : req.originalUrl.slice(0, qIdx);
      const rawQuery = qIdx === -1 ? '' : req.originalUrl.slice(qIdx);
      if (rawPathname.length > 0 && !rawPathname.endsWith('/')) {
        res.redirect(301, `${rawPathname}/${rawQuery}`);
        return;
      }
    }

    // Use the raw unparsed path slice from req.url so encoded traversal like
    // %2e%2e is inspected by resolveSafeStaticPath before normalization.
    const urlPath = (req.url ?? '/').split('?')[0] ?? '/';
    const resolved = resolveSafeStaticPath(rootResolved, urlPath);
    if (!resolved.ok) {
      fail(res, resolved.status, next);
      return;
    }

    void serveFile(req, res, resolved.filePath, next);
  };

  return {
    middleware,
    serveFile,
    clearCache: () => cache.clear(),
    cacheSize: () => cache.size,
  };
}
