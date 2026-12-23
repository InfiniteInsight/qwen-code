/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { TextDecoder } from 'node:util';
import type { RequestHandler, Response } from 'express';
import type { SessionDaemon, DaemonEndpoint } from '../daemonPool.js';
import { WorkspacePoolFullError } from '../daemonPool.js';
import { workspacePoolFullBody } from '../daemonHttpError.js';
import type { AuditRecorder } from '../auditLog.js';

const CONTROL_FRAME_PREFIX = '\x00';
const TERMINAL_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;
const DEFAULT_MAX_ACTIVE_BRIDGES = 8;
const MAX_INPUT_BYTES = 64 * 1024;
const MAX_TERMINAL_DIMENSION = 1000;
const DEFAULT_HEARTBEAT_MS = 20_000;
const DEFAULT_RELEASE_TIMEOUT_MS = 3_000;

const WS_CONNECTING = 0;
const WS_OPEN = 1;

/**
 * Minimal Web API WebSocket surface compatible with Node 22's built-in global
 * `WebSocket` and lightweight hermetic test doubles.
 */
export interface TerminalWebSocket {
  readonly readyState: number;
  binaryType: string;
  send(data: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
  addEventListener(
    type: 'open' | 'message' | 'close' | 'error',
    listener: (event: unknown) => void,
  ): void;
  removeEventListener(
    type: 'open' | 'message' | 'close' | 'error',
    listener: (event: unknown) => void,
  ): void;
}

export type WebSocketFactory = (
  url: string,
  protocols?: string | string[],
) => TerminalWebSocket;

export type WebTerminalDaemon = Pick<SessionDaemon, 'daemonEndpointForWorkspace'>;

export interface WebTerminalRouteDeps {
  audit?: AuditRecorder;
  /** Injectable WebSocket constructor seam (defaults to Node 22 global WebSocket). */
  createWebSocket?: WebSocketFactory;
  /** Max concurrent active terminal bridges across all workspaces (default 8). */
  maxBridges?: number;
  /** SSE keepalive comment interval in ms (default 20_000). */
  heartbeatMs?: number;
  /** Max wait for transient `?release=1` upstream close in ms (default 3_000). */
  releaseTimeoutMs?: number;
}

export interface WebTerminalRoutes {
  stream: RequestHandler;
  input: RequestHandler;
  resize: RequestHandler;
  release: RequestHandler;
  closeAll: () => void;
}

interface ActiveBridge {
  readonly key: string;
  readonly terminalId: string;
  readonly workspaceCwd: string;
  readonly ws: TerminalWebSocket;
  readonly res: Response;
  readonly decoder: TextDecoder;
  heartbeat: ReturnType<typeof setInterval> | undefined;
  pendingResize: { cols: number; rows: number } | undefined;
  pendingInputs: Uint8Array[];
  pendingInputBytes: number;
  closed: boolean;
  terminalEventSent: boolean;
  teardown: (opts?: { closeWs?: boolean; wsCode?: number; wsReason?: string }) => void;
}

function defaultCreateWebSocket(
  url: string,
  protocols?: string | string[],
): TerminalWebSocket {
  const Ctor = (
    globalThis as unknown as {
      WebSocket?: new (
        u: string,
        p?: string | string[],
      ) => TerminalWebSocket;
    }
  ).WebSocket;
  if (typeof Ctor !== 'function') {
    throw new Error('Global WebSocket client is unavailable in this Node runtime');
  }
  return new Ctor(url, protocols);
}

function parseWorkspaceTarget(
  raw: unknown,
): { ok: true; cwd: string | undefined } | { ok: false } {
  if (raw === undefined || (typeof raw === 'string' && raw.trim() === '')) {
    return { ok: true, cwd: undefined };
  }
  if (typeof raw === 'string') return { ok: true, cwd: raw.trim() };
  return { ok: false };
}

function parseTerminalId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!TERMINAL_ID_RE.test(trimmed)) return null;
  return trimmed;
}

function parseDimension(raw: unknown): number | null {
  if (
    typeof raw !== 'number' ||
    !Number.isInteger(raw) ||
    raw < 1 ||
    raw > MAX_TERMINAL_DIMENSION
  ) {
    return null;
  }
  return raw;
}

export function buildTerminalWsUrl(
  baseUrl: string,
  terminalId: string,
  workspaceCwd: string,
  mode: 'attach' | 'release',
): string {
  const u = new URL('/terminal', baseUrl);
  if (u.protocol === 'http:') u.protocol = 'ws:';
  else if (u.protocol === 'https:') u.protocol = 'wss:';
  u.searchParams.set('terminalId', terminalId);
  u.searchParams.set('cwd', workspaceCwd);
  if (mode === 'attach') {
    u.searchParams.set('replay', '1');
  } else {
    u.searchParams.set('release', '1');
  }
  return u.toString();
}

export function buildTerminalWsProtocols(token?: string): string[] {
  if (token && token.length > 0) {
    return [
      'qwen-ws',
      `qwen-bearer.${Buffer.from(token, 'utf8').toString('base64url')}`,
    ];
  }
  return ['qwen-ws'];
}

function writeSseEvent(res: Response, event: string, data: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch {
    // Client socket already closed.
  }
}

async function resolveEndpoint(
  daemon: WebTerminalDaemon,
  workspaceCwd: string | undefined,
  req: Parameters<RequestHandler>[0],
  res: Response,
): Promise<DaemonEndpoint | null> {
  if (typeof daemon.daemonEndpointForWorkspace !== 'function') {
    res.status(501).json({
      error: 'Web terminal is not supported by this daemon configuration',
      code: 'web_terminal_unsupported',
    });
    return null;
  }
  try {
    const endpoint = await daemon.daemonEndpointForWorkspace(workspaceCwd);
    if (!endpoint) {
      res.status(501).json({
        error: 'Daemon endpoint material is unavailable for this workspace',
        code: 'web_terminal_unsupported',
      });
      return null;
    }
    return endpoint;
  } catch (err) {
    if (err instanceof WorkspacePoolFullError) {
      res.status(503).json(workspacePoolFullBody(req, err));
      return null;
    }
    res.status(502).json({
      error: 'Daemon unavailable',
      code: 'daemon_unavailable',
    });
    return null;
  }
}

function extractBinaryBytes(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

/**
 * OWNER-only HTTP/2 SSE + POST bridge for `qwen serve`'s `WS /terminal` (#330).
 *
 * All four handlers MUST be mounted behind `requireScope(OWNER, audit)` in
 * server.ts. Stdin is forwarded to the daemon as binary WebSocket frames so
 * control bytes (including NUL `\x00` from Ctrl+Space / Ctrl+@) are never
 * misinterpreted as `\x00` JSON control frames.
 */
export function createWebTerminalRoutes(
  daemon: WebTerminalDaemon,
  deps: WebTerminalRouteDeps = {},
): WebTerminalRoutes {
  const createWs = deps.createWebSocket ?? defaultCreateWebSocket;
  const maxBridges = Math.max(1, deps.maxBridges ?? DEFAULT_MAX_ACTIVE_BRIDGES);
  const heartbeatMs = Math.max(500, deps.heartbeatMs ?? DEFAULT_HEARTBEAT_MS);
  const releaseTimeoutMs = Math.max(
    100,
    deps.releaseTimeoutMs ?? DEFAULT_RELEASE_TIMEOUT_MS,
  );
  const bridges = new Map<string, ActiveBridge>();

  const bridgeKeyFor = (workspaceCwd: string, terminalId: string): string =>
    `${workspaceCwd}::${terminalId}`;

  const closeAll = (): void => {
    for (const bridge of Array.from(bridges.values())) {
      bridge.teardown({
        closeWs: true,
        wsCode: 1001,
        wsReason: 'Gateway shutting down',
      });
    }
    bridges.clear();
  };

  const stream: RequestHandler = async (req, res) => {
    const terminalId = parseTerminalId(req.query.terminalId);
    if (!terminalId) {
      res.status(400).json({
        error: 'Invalid terminalId',
        code: 'invalid_terminal_id',
      });
      return;
    }
    const target = parseWorkspaceTarget(req.query.workspace);
    if (!target.ok) {
      res.status(400).json({
        error: 'Invalid workspace target',
        code: 'invalid_workspace',
      });
      return;
    }

    const endpoint = await resolveEndpoint(daemon, target.cwd, req, res);
    if (!endpoint) return;

    const key = bridgeKeyFor(endpoint.workspaceCwd, terminalId);
    const existing = bridges.get(key);
    if (!existing && bridges.size >= maxBridges) {
      res.status(429).json({
        error: `Too many active web terminals (max ${maxBridges})`,
        code: 'too_many_terminals',
      });
      return;
    }

    // If reattaching to the same workspace+terminalId, tear down the old
    // bridge first so the fresh upstream WS sends a complete replay snapshot.
    if (existing) {
      existing.teardown({
        closeWs: true,
        wsCode: 1000,
        wsReason: 'Superseded by reattach',
      });
    }

    const wsUrl = buildTerminalWsUrl(
      endpoint.url,
      terminalId,
      endpoint.workspaceCwd,
      'attach',
    );
    const protocols = buildTerminalWsProtocols(endpoint.token);

    let ws: TerminalWebSocket;
    try {
      ws = createWs(wsUrl, protocols);
      ws.binaryType = 'arraybuffer';
    } catch {
      res.status(502).json({
        error: 'Failed to open upstream terminal connection',
        code: 'upstream_connect_failed',
      });
      return;
    }

    const sseHeaders: Record<string, string> = {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    };
    if ((req.httpVersionMajor ?? 1) < 2) {
      sseHeaders['Connection'] = 'keep-alive';
    }
    res.writeHead(200, sseHeaders);
    res.flushHeaders?.();
    req.socket?.setNoDelay?.(true);
    res.write(': ok\n\n');

    void deps.audit?.record({
      action: 'web_terminal_attached',
      actorTokenId: req.rcClient?.id,
      subActor: req.rcClient?.subActor,
      detail: {
        terminalId,
        ...(target.cwd !== undefined
          ? { workspace: endpoint.workspaceCwd }
          : {}),
      },
    });

    const bridge: ActiveBridge = {
      key,
      terminalId,
      workspaceCwd: endpoint.workspaceCwd,
      ws,
      res,
      decoder: new TextDecoder('utf-8'),
      heartbeat: undefined,
      pendingResize: undefined,
      pendingInputs: [],
      pendingInputBytes: 0,
      closed: false,
      terminalEventSent: false,
      teardown: () => {},
    };

    const onOpen = () => {
      if (bridge.closed) return;
      if (bridge.pendingResize) {
        const r = bridge.pendingResize;
        bridge.pendingResize = undefined;
        try {
          ws.send(
            CONTROL_FRAME_PREFIX +
              JSON.stringify({ type: 'resize', cols: r.cols, rows: r.rows }),
          );
        } catch {
          // Handled by error/close listener.
        }
      }
      if (bridge.pendingInputs.length > 0) {
        const queued = bridge.pendingInputs.splice(0);
        bridge.pendingInputBytes = 0;
        for (const chunk of queued) {
          try {
            ws.send(chunk);
          } catch {
            break;
          }
        }
      }
    };

    const handleBinaryChunk = (bytes: Uint8Array) => {
      if (bridge.closed) return;
      const text = bridge.decoder.decode(bytes, { stream: true });
      if (text.length > 0) {
        writeSseEvent(res, 'output', { text });
      }
    };

    const onMessage = (event: unknown) => {
      if (bridge.closed) return;
      const data = (event as { data?: unknown })?.data;
      if (typeof data === 'string') {
        if (data.startsWith(CONTROL_FRAME_PREFIX)) {
          try {
            const msg = JSON.parse(
              data.slice(CONTROL_FRAME_PREFIX.length),
            ) as Record<string, unknown>;
            if (msg.type === 'snapshot') {
              writeSseEvent(res, 'snapshot', {
                replay: msg.replay === true,
                handlesPrimaryDa: msg.handlesPrimaryDa === true,
              });
            } else if (msg.type === 'exit') {
              const tail = bridge.decoder.decode();
              if (tail.length > 0) {
                writeSseEvent(res, 'output', { text: tail });
              }
              bridge.terminalEventSent = true;
              writeSseEvent(res, 'exit', {
                exitCode:
                  typeof msg.exitCode === 'number' ? msg.exitCode : null,
              });
            } else if (msg.type === 'error') {
              bridge.terminalEventSent = true;
              writeSseEvent(res, 'error', {
                message:
                  typeof msg.message === 'string' && msg.message.length > 0
                    ? msg.message
                    : 'Terminal error',
                code: 'terminal_error',
              });
            }
          } catch {
            // Ignore malformed control frames.
          }
        } else if (data.length > 0) {
          writeSseEvent(res, 'output', { text: data });
        }
        return;
      }

      const bytes = extractBinaryBytes(data);
      if (bytes) {
        handleBinaryChunk(bytes);
        return;
      }

      if (
        data &&
        typeof (data as { arrayBuffer?: unknown }).arrayBuffer === 'function'
      ) {
        void (data as { arrayBuffer: () => Promise<ArrayBuffer> })
          .arrayBuffer()
          .then((ab) => handleBinaryChunk(new Uint8Array(ab)))
          .catch(() => {});
      }
    };

    const onError = () => {
      if (bridge.closed) return;
      if (!bridge.terminalEventSent) {
        bridge.terminalEventSent = true;
        writeSseEvent(res, 'error', {
          message: 'Terminal upstream connection error',
          code: 'upstream_error',
        });
      }
    };

    const onClose = (event: unknown) => {
      if (bridge.closed) return;
      const closeEv = (event ?? {}) as { code?: unknown; reason?: unknown };
      const closeCode =
        typeof closeEv.code === 'number' ? closeEv.code : undefined;
      const closeReason =
        typeof closeEv.reason === 'string' ? closeEv.reason : '';

      const tail = bridge.decoder.decode();
      if (tail.length > 0) {
        writeSseEvent(res, 'output', { text: tail });
      }
      if (!bridge.terminalEventSent) {
        if (closeCode === 4004) {
          bridge.terminalEventSent = true;
          writeSseEvent(res, 'exit', { exitCode: null, released: true });
        } else if (closeCode !== 1000 && closeCode !== 4000) {
          bridge.terminalEventSent = true;
          writeSseEvent(res, 'error', {
            message: closeReason || 'Terminal connection closed',
            code: 'upstream_closed',
            ...(closeCode !== undefined ? { closeCode } : {}),
          });
        }
      }
      bridge.teardown({ closeWs: false });
    };

    const onClientClose = () => {
      // Closing the upstream WS without a release frame lets the daemon's
      // WebTerminalRegistry keep the PTY alive for reattach.
      bridge.teardown({
        closeWs: true,
        wsCode: 1000,
        wsReason: 'Client detached',
      });
    };

    bridge.teardown = (opts = {}) => {
      if (bridge.closed) return;
      bridge.closed = true;
      if (bridge.heartbeat) {
        clearInterval(bridge.heartbeat);
        bridge.heartbeat = undefined;
      }
      if (bridges.get(key) === bridge) {
        bridges.delete(key);
      }
      ws.removeEventListener('open', onOpen);
      ws.removeEventListener('message', onMessage);
      ws.removeEventListener('error', onError);
      ws.removeEventListener('close', onClose);
      req.removeListener('close', onClientClose);
      res.removeListener('close', onClientClose);
      if (opts.closeWs !== false) {
        try {
          if (ws.readyState === WS_CONNECTING || ws.readyState === WS_OPEN) {
            ws.close(opts.wsCode ?? 1000, opts.wsReason ?? 'Detached');
          }
        } catch {
          // Socket already closed.
        }
      }
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.end();
        } catch {
          // Response already ended.
        }
      }
    };

    bridges.set(key, bridge);
    ws.addEventListener('open', onOpen);
    ws.addEventListener('message', onMessage);
    ws.addEventListener('error', onError);
    ws.addEventListener('close', onClose);
    req.on('close', onClientClose);
    res.on('close', onClientClose);

    bridge.heartbeat = setInterval(() => {
      if (bridge.closed || res.writableEnded || res.destroyed) return;
      try {
        res.write(': keepalive\n\n');
      } catch {
        onClientClose();
      }
    }, heartbeatMs);
    if (typeof bridge.heartbeat.unref === 'function') {
      bridge.heartbeat.unref();
    }
  };

  const input: RequestHandler = async (req, res) => {
    const body = (req.body ?? {}) as {
      terminalId?: unknown;
      workspace?: unknown;
      data?: unknown;
    };
    const terminalId = parseTerminalId(body.terminalId);
    if (!terminalId) {
      res.status(400).json({
        error: 'Invalid terminalId',
        code: 'invalid_terminal_id',
      });
      return;
    }
    const target = parseWorkspaceTarget(body.workspace);
    if (!target.ok) {
      res.status(400).json({
        error: 'Invalid workspace target',
        code: 'invalid_workspace',
      });
      return;
    }
    if (typeof body.data !== 'string') {
      res.status(400).json({
        error: 'Input data must be a string',
        code: 'invalid_input',
      });
      return;
    }
    const payload = Buffer.from(body.data, 'utf8');
    if (payload.byteLength > MAX_INPUT_BYTES) {
      res.status(413).json({
        error: `Terminal input exceeds ${MAX_INPUT_BYTES} byte limit`,
        code: 'input_too_large',
      });
      return;
    }

    const endpoint = await resolveEndpoint(daemon, target.cwd, req, res);
    if (!endpoint) return;

    const key = bridgeKeyFor(endpoint.workspaceCwd, terminalId);
    const bridge = bridges.get(key);
    if (!bridge || bridge.closed) {
      res.status(409).json({
        error: 'Terminal stream is not attached',
        code: 'terminal_not_attached',
      });
      return;
    }

    if (bridge.ws.readyState === WS_CONNECTING) {
      if (bridge.pendingInputBytes + payload.byteLength > MAX_INPUT_BYTES) {
        res.status(413).json({
          error: 'Pending terminal input buffer full',
          code: 'input_too_large',
        });
        return;
      }
      bridge.pendingInputs.push(payload);
      bridge.pendingInputBytes += payload.byteLength;
      res.status(200).json({ ok: true, bytes: payload.byteLength });
      return;
    }

    if (bridge.ws.readyState !== WS_OPEN) {
      res.status(409).json({
        error: 'Terminal connection is not open',
        code: 'terminal_not_attached',
      });
      return;
    }

    try {
      // Send stdin as a BINARY frame so NUL (\x00) bytes in terminal input
      // (Ctrl+Space / Ctrl+@) are never interpreted as control frames.
      bridge.ws.send(payload);
    } catch {
      res.status(502).json({
        error: 'Failed to forward terminal input',
        code: 'upstream_send_failed',
      });
      return;
    }

    res.status(200).json({ ok: true, bytes: payload.byteLength });
  };

  const resize: RequestHandler = async (req, res) => {
    const body = (req.body ?? {}) as {
      terminalId?: unknown;
      workspace?: unknown;
      cols?: unknown;
      rows?: unknown;
    };
    const terminalId = parseTerminalId(body.terminalId);
    if (!terminalId) {
      res.status(400).json({
        error: 'Invalid terminalId',
        code: 'invalid_terminal_id',
      });
      return;
    }
    const target = parseWorkspaceTarget(body.workspace);
    if (!target.ok) {
      res.status(400).json({
        error: 'Invalid workspace target',
        code: 'invalid_workspace',
      });
      return;
    }
    const cols = parseDimension(body.cols);
    const rows = parseDimension(body.rows);
    if (cols === null || rows === null) {
      res.status(400).json({
        error: `cols and rows must be integers between 1 and ${MAX_TERMINAL_DIMENSION}`,
        code: 'invalid_dimensions',
      });
      return;
    }

    const endpoint = await resolveEndpoint(daemon, target.cwd, req, res);
    if (!endpoint) return;

    const key = bridgeKeyFor(endpoint.workspaceCwd, terminalId);
    const bridge = bridges.get(key);
    if (!bridge || bridge.closed) {
      res.status(409).json({
        error: 'Terminal stream is not attached',
        code: 'terminal_not_attached',
      });
      return;
    }

    if (bridge.ws.readyState === WS_CONNECTING) {
      bridge.pendingResize = { cols, rows };
      res.status(200).json({ ok: true, cols, rows });
      return;
    }

    if (bridge.ws.readyState !== WS_OPEN) {
      res.status(409).json({
        error: 'Terminal connection is not open',
        code: 'terminal_not_attached',
      });
      return;
    }

    try {
      bridge.ws.send(
        CONTROL_FRAME_PREFIX + JSON.stringify({ type: 'resize', cols, rows }),
      );
    } catch {
      res.status(502).json({
        error: 'Failed to send terminal resize',
        code: 'upstream_send_failed',
      });
      return;
    }

    res.status(200).json({ ok: true, cols, rows });
  };

  const release: RequestHandler = async (req, res) => {
    const body = (req.body ?? {}) as {
      terminalId?: unknown;
      workspace?: unknown;
    };
    const terminalId = parseTerminalId(body.terminalId);
    if (!terminalId) {
      res.status(400).json({
        error: 'Invalid terminalId',
        code: 'invalid_terminal_id',
      });
      return;
    }
    const target = parseWorkspaceTarget(body.workspace);
    if (!target.ok) {
      res.status(400).json({
        error: 'Invalid workspace target',
        code: 'invalid_workspace',
      });
      return;
    }

    const endpoint = await resolveEndpoint(daemon, target.cwd, req, res);
    if (!endpoint) return;

    const key = bridgeKeyFor(endpoint.workspaceCwd, terminalId);
    const bridge = bridges.get(key);
    let sentOverBridge = false;

    if (bridge && !bridge.closed) {
      if (bridge.ws.readyState === WS_OPEN) {
        try {
          bridge.ws.send(
            CONTROL_FRAME_PREFIX + JSON.stringify({ type: 'release' }),
          );
          sentOverBridge = true;
        } catch {
          sentOverBridge = false;
        }
      }
      bridge.teardown({
        closeWs: !sentOverBridge,
        wsCode: 1000,
        wsReason: 'Released',
      });
      if (sentOverBridge) {
        const wsRef = bridge.ws;
        const fallback = setTimeout(() => {
          try {
            if (wsRef.readyState === WS_OPEN) {
              wsRef.close(1000, 'Released');
            }
          } catch {
            // Already closed.
          }
        }, 500);
        if (typeof fallback.unref === 'function') fallback.unref();
      }
    }

    if (!sentOverBridge) {
      const wsUrl = buildTerminalWsUrl(
        endpoint.url,
        terminalId,
        endpoint.workspaceCwd,
        'release',
      );
      const protocols = buildTerminalWsProtocols(endpoint.token);
      await new Promise<void>((resolveRelease) => {
        let settled = false;
        let ws: TerminalWebSocket;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolveRelease();
        };
        const timer = setTimeout(() => {
          try {
            ws?.close(1000, 'Release timeout');
          } catch {
            // ignore
          }
          finish();
        }, releaseTimeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
        try {
          ws = createWs(wsUrl, protocols);
          ws.addEventListener('close', finish);
          ws.addEventListener('error', finish);
        } catch {
          finish();
        }
      });
    }

    void deps.audit?.record({
      action: 'web_terminal_released',
      actorTokenId: req.rcClient?.id,
      subActor: req.rcClient?.subActor,
      detail: {
        terminalId,
        ...(target.cwd !== undefined
          ? { workspace: endpoint.workspaceCwd }
          : {}),
      },
    });

    res.status(200).json({ ok: true, released: true, terminalId });
  };

  return { stream, input, resize, release, closeAll };
}
