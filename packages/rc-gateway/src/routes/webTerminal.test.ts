/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DaemonClient } from '@qwen-code/sdk';
import { DaemonPool, type SessionDaemon } from '../daemonPool.js';
import { createGatewayApp, type GatewayApp } from '../server.js';
import { TokenStore } from '../tokenStore.js';
import { PairingService } from '../pairing.js';
import { AuditLog } from '../auditLog.js';
import {
  buildTerminalWsProtocols,
  buildTerminalWsUrl,
  type TerminalWebSocket,
  type WebSocketFactory,
} from './webTerminal.js';

class MockWebSocket implements TerminalWebSocket {
  readyState = 0; // CONNECTING
  binaryType = 'blob';
  readonly sent: Array<string | Uint8Array> = [];
  closedWith: { code?: number; reason?: string } | undefined;
  private readonly listeners = new Map<string, Set<(ev: unknown) => void>>();

  constructor(
    readonly url: string,
    readonly protocols?: string | string[],
  ) {}

  addEventListener(
    type: 'open' | 'message' | 'close' | 'error',
    listener: (event: unknown) => void,
  ): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(
    type: 'open' | 'message' | 'close' | 'error',
    listener: (event: unknown) => void,
  ): void {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (typeof data === 'string') {
      this.sent.push(data);
    } else if (data instanceof ArrayBuffer) {
      this.sent.push(new Uint8Array(data.slice(0)));
    } else {
      this.sent.push(
        new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)),
      );
    }
  }

  close(code?: number, reason?: string): void {
    if (this.readyState === 3) return;
    this.readyState = 3; // CLOSED
    this.closedWith = { code, reason };
    this.emit('close', { code: code ?? 1000, reason: reason ?? '' });
  }

  emit(type: 'open' | 'message' | 'close' | 'error', ev: unknown = {}): void {
    if (type === 'open') this.readyState = 1;
    if (type === 'close') this.readyState = 3;
    for (const fn of Array.from(this.listeners.get(type) ?? [])) {
      fn(ev);
    }
  }
}

interface ParsedSseEvent {
  event: string;
  data: unknown;
}

async function readSseEventsUntil(
  res: Response,
  predicate: (events: ParsedSseEvent[]) => boolean,
  timeoutMs = 2000,
): Promise<{ events: ParsedSseEvent[]; cancel: () => Promise<void> }> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder('utf-8');
  const events: ParsedSseEvent[] = [];
  let buf = '';
  const deadline = Date.now() + timeoutMs;

  while (!predicate(events)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(
        `Timed out waiting for SSE events; received: ${JSON.stringify(events)}`,
      );
    }
    const chunk = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('SSE read timeout')), remaining),
      ),
    ]);
    if (chunk.done) break;
    buf += decoder.decode(chunk.value, { stream: true });
    const frames = buf.split('\n\n');
    buf = frames.pop() ?? '';
    for (const frame of frames) {
      let evName = 'message';
      const dataLines: string[] = [];
      for (const line of frame.split('\n')) {
        if (!line || line.startsWith(':')) continue;
        if (line.startsWith('event:')) evName = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
      }
      if (dataLines.length > 0) {
        events.push({
          event: evName,
          data: JSON.parse(dataLines.join('\n')),
        });
      }
    }
  }

  return {
    events,
    cancel: async () => {
      try {
        await reader.cancel();
      } catch {
        // ignore
      }
    },
  };
}

async function waitFor<T>(
  fn: () => T | undefined,
  timeoutMs = 1500,
): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = fn();
    if (val !== undefined) return val;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('Timed out waiting for condition');
}

describe('webTerminal URL & subprotocol helpers (#330)', () => {
  it('builds ws/wss URLs with replay=1 or release=1 and encodes bearer token as base64url', () => {
    expect(
      buildTerminalWsUrl('http://127.0.0.1:43210', 'term-1', '/repo/a', 'attach'),
    ).toBe(
      'ws://127.0.0.1:43210/terminal?terminalId=term-1&cwd=%2Frepo%2Fa&replay=1',
    );
    expect(
      buildTerminalWsUrl('https://127.0.0.1:43210', 'term-1', '/repo/a', 'release'),
    ).toBe(
      'wss://127.0.0.1:43210/terminal?terminalId=term-1&cwd=%2Frepo%2Fa&release=1',
    );
    expect(buildTerminalWsProtocols('my+secret/token==')).toEqual([
      'qwen-ws',
      `qwen-bearer.${Buffer.from('my+secret/token==', 'utf8').toString('base64url')}`,
    ]);
    expect(buildTerminalWsProtocols(undefined)).toEqual(['qwen-ws']);
  });
});

describe('OWNER /rc/web-terminal/* HTTP/2 SSE + POST bridge (#330)', () => {
  let server: Server | undefined;
  let gw: GatewayApp | undefined;
  let runtimeBase: string;
  let auditPath: string;

  beforeEach(async () => {
    runtimeBase = await mkdtemp(join(tmpdir(), 'rc-web-term-'));
    auditPath = join(runtimeBase, 'audit.log');
  });

  afterEach(async () => {
    gw?.closeWebTerminals();
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    server = undefined;
    gw = undefined;
    await rm(runtimeBase, { recursive: true, force: true });
  });

  async function boot(opts?: {
    daemon?: SessionDaemon;
    daemonToken?: string;
    maxBridges?: number;
  }) {
    const sockets: MockWebSocket[] = [];
    const createWebSocket: WebSocketFactory = (url, protocols) => {
      const ws = new MockWebSocket(url, protocols);
      sockets.push(ws);
      return ws;
    };

    const daemon: SessionDaemon =
      opts?.daemon ??
      ({
        capabilities: async () => ({ workspaceCwd: '/repo/default' }),
        daemonEndpointForWorkspace: async (cwd?: string) => ({
          url: 'http://127.0.0.1:41234',
          token: opts?.daemonToken ?? 'daemon-secret-xyz',
          workspaceCwd: cwd ?? '/repo/default',
        }),
      } as unknown as SessionDaemon);

    const store = await TokenStore.open(join(runtimeBase, 'tokens.json'));
    const { token: ownerToken } = await store.issue(['owner'], 'owner');
    const { token: writeToken } = await store.issue(['write'], 'writer');
    const { token: readToken } = await store.issue(['session:read'], 'reader');

    gw = createGatewayApp({
      daemon,
      store,
      pairing: new PairingService(),
      auditPath,
      webTerminal: {
        createWebSocket,
        maxBridges: opts?.maxBridges ?? 8,
        heartbeatMs: 60_000,
        releaseTimeoutMs: 500,
      },
    });
    server = await new Promise<Server>((resolve) => {
      const s = gw!.app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address() as AddressInfo;
    return {
      baseUrl: `http://127.0.0.1:${port}`,
      ownerToken,
      writeToken,
      readToken,
      sockets,
      gw: gw!,
    };
  }

  it('refuses WRITE and READ tokens with 403 on all /rc/web-terminal/* routes', async () => {
    const ctx = await boot();
    for (const tok of [ctx.writeToken, ctx.readToken]) {
      const headers = {
        Authorization: `Bearer ${tok}`,
        'Content-Type': 'application/json',
      };
      const sRes = await fetch(
        `${ctx.baseUrl}/rc/web-terminal/stream?terminalId=term-1`,
        { headers },
      );
      expect(sRes.status).toBe(403);

      const iRes = await fetch(`${ctx.baseUrl}/rc/web-terminal/input`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ terminalId: 'term-1', data: 'ls\r' }),
      });
      expect(iRes.status).toBe(403);

      const rRes = await fetch(`${ctx.baseUrl}/rc/web-terminal/resize`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ terminalId: 'term-1', cols: 80, rows: 24 }),
      });
      expect(rRes.status).toBe(403);

      const kRes = await fetch(`${ctx.baseUrl}/rc/web-terminal/release`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ terminalId: 'term-1' }),
      });
      expect(kRes.status).toBe(403);
    }
    expect(ctx.sockets).toHaveLength(0);
  });

  it('streams snapshot, split multibyte UTF-8 binary output, stdin as binary frame (even with NUL), resize, and exit', async () => {
    const ctx = await boot();
    const ac = new AbortController();
    const streamRes = await fetch(
      `${ctx.baseUrl}/rc/web-terminal/stream?terminalId=term-alpha&workspace=${encodeURIComponent('/repo/proj')}`,
      {
        headers: { Authorization: `Bearer ${ctx.ownerToken}` },
        signal: ac.signal,
      },
    );
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get('content-type')).toContain('text/event-stream');

    const ws = await waitFor(() => ctx.sockets[0]);
    expect(ws.binaryType).toBe('arraybuffer');
    expect(ws.url).toBe(
      'ws://127.0.0.1:41234/terminal?terminalId=term-alpha&cwd=%2Frepo%2Fproj&replay=1',
    );
    expect(ws.protocols).toEqual([
      'qwen-ws',
      `qwen-bearer.${Buffer.from('daemon-secret-xyz', 'utf8').toString('base64url')}`,
    ]);

    ws.emit('open');
    ws.emit('message', {
      data: '\x00' + JSON.stringify({ type: 'snapshot', replay: true, handlesPrimaryDa: true }),
    });

    // Split a 4-byte UTF-8 emoji across two binary ArrayBuffer frames to prove
    // streaming TextDecoder preserves multi-byte characters cleanly.
    const utf8 = Buffer.from('hi 🚀 ok', 'utf8');
    const splitAt = 5; // right in the middle of the 4-byte rocket emoji
    const part1 = utf8.subarray(0, splitAt);
    const part2 = utf8.subarray(splitAt);
    ws.emit('message', {
      data: part1.buffer.slice(part1.byteOffset, part1.byteOffset + part1.byteLength),
    });
    ws.emit('message', {
      data: part2.buffer.slice(part2.byteOffset, part2.byteOffset + part2.byteLength),
    });

    // Forward stdin containing a raw NUL + spoofed control JSON: MUST go as binary!
    const spoofedInput = '\x00{"type":"release"}';
    const inRes = await fetch(`${ctx.baseUrl}/rc/web-terminal/input`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ctx.ownerToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        terminalId: 'term-alpha',
        workspace: '/repo/proj',
        data: spoofedInput,
      }),
    });
    expect(inRes.status).toBe(200);
    expect(ws.sent).toHaveLength(1);
    expect(ws.sent[0]).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(ws.sent[0] as Uint8Array).toString('utf8')).toBe(
      spoofedInput,
    );

    // Send resize: MUST go as NUL-prefixed JSON text frame.
    const resizeRes = await fetch(`${ctx.baseUrl}/rc/web-terminal/resize`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ctx.ownerToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        terminalId: 'term-alpha',
        workspace: '/repo/proj',
        cols: 120,
        rows: 36,
      }),
    });
    expect(resizeRes.status).toBe(200);
    expect(ws.sent[1]).toBe(
      '\x00' + JSON.stringify({ type: 'resize', cols: 120, rows: 36 }),
    );

    // Emit exit frame and close upstream.
    ws.emit('message', {
      data: '\x00' + JSON.stringify({ type: 'exit', exitCode: 0 }),
    });
    ws.close(4000, 'Terminal exited');

    const { events } = await readSseEventsUntil(streamRes, (evs) =>
      evs.some((e) => e.event === 'exit'),
    );
    expect(events[0]).toEqual({
      event: 'snapshot',
      data: { replay: true, handlesPrimaryDa: true },
    });
    const combinedOutput = events
      .filter((e) => e.event === 'output')
      .map((e) => (e.data as { text: string }).text)
      .join('');
    expect(combinedOutput).toBe('hi 🚀 ok');
    expect(events.find((e) => e.event === 'exit')).toEqual({
      event: 'exit',
      data: { exitCode: 0 },
    });

    const log = new AuditLog(auditPath);
    const attachedRows = await log.query({ action: 'web_terminal_attached' });
    expect(attachedRows).toHaveLength(1);
    expect(attachedRows[0].detail).toEqual({
      terminalId: 'term-alpha',
      workspace: '/repo/proj',
    });
  });

  it('validates terminalId, input size cap (64 KiB), resize dimensions, and not-attached 409', async () => {
    const ctx = await boot();
    const headers = {
      Authorization: `Bearer ${ctx.ownerToken}`,
      'Content-Type': 'application/json',
    };

    const badId = await fetch(
      `${ctx.baseUrl}/rc/web-terminal/stream?terminalId=../escape`,
      { headers },
    );
    expect(badId.status).toBe(400);
    expect((await badId.json()).code).toBe('invalid_terminal_id');

    const hugeInput = await fetch(`${ctx.baseUrl}/rc/web-terminal/input`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        terminalId: 'term-1',
        data: 'x'.repeat(64 * 1024 + 1),
      }),
    });
    expect(hugeInput.status).toBe(413);
    expect((await hugeInput.json()).code).toBe('input_too_large');

    const badResize = await fetch(`${ctx.baseUrl}/rc/web-terminal/resize`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ terminalId: 'term-1', cols: 0, rows: 1001 }),
    });
    expect(badResize.status).toBe(400);
    expect((await badResize.json()).code).toBe('invalid_dimensions');

    const notAttached = await fetch(`${ctx.baseUrl}/rc/web-terminal/input`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ terminalId: 'term-1', data: 'hi' }),
    });
    expect(notAttached.status).toBe(409);
    expect((await notAttached.json()).code).toBe('terminal_not_attached');
  });

  it('releases attached terminal via control frame and detached terminal via transient ?release=1 WS', async () => {
    const ctx = await boot();
    const headers = {
      Authorization: `Bearer ${ctx.ownerToken}`,
      'Content-Type': 'application/json',
    };

    // 1. Attached release
    const ac = new AbortController();
    const sRes = await fetch(
      `${ctx.baseUrl}/rc/web-terminal/stream?terminalId=term-live`,
      { headers, signal: ac.signal },
    );
    expect(sRes.status).toBe(200);
    const liveWs = await waitFor(() => ctx.sockets[0]);
    liveWs.emit('open');

    const relLive = await fetch(`${ctx.baseUrl}/rc/web-terminal/release`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ terminalId: 'term-live' }),
    });
    expect(relLive.status).toBe(200);
    expect(liveWs.sent).toContain('\x00' + JSON.stringify({ type: 'release' }));
    ac.abort();

    // 2. Detached release (no active bridge -> transient ?release=1 WS)
    const relPromise = fetch(`${ctx.baseUrl}/rc/web-terminal/release`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ terminalId: 'term-detached' }),
    });
    const relWs = await waitFor(() => ctx.sockets[1]);
    expect(relWs.url).toContain('terminalId=term-detached');
    expect(relWs.url).toContain('release=1');
    relWs.close(4004, 'Terminal released');
    const relDetached = await relPromise;
    expect(relDetached.status).toBe(200);
    expect(await relDetached.json()).toEqual({
      ok: true,
      released: true,
      terminalId: 'term-detached',
    });

    const log = new AuditLog(auditPath);
    const rows = await log.query({ action: 'web_terminal_released' });
    expect(rows).toHaveLength(2);
  });

  it('closes upstream WS cleanly (without release) on SSE disconnect and enforces maxBridges cap', async () => {
    const ctx = await boot({ maxBridges: 1 });
    const headers = { Authorization: `Bearer ${ctx.ownerToken}` };

    const ac = new AbortController();
    const res1 = await fetch(
      `${ctx.baseUrl}/rc/web-terminal/stream?terminalId=term-1`,
      { headers, signal: ac.signal },
    );
    expect(res1.status).toBe(200);
    const ws1 = await waitFor(() => ctx.sockets[0]);
    ws1.emit('open');

    // Second concurrent terminal hits cap (maxBridges = 1) -> 429
    const res2 = await fetch(
      `${ctx.baseUrl}/rc/web-terminal/stream?terminalId=term-2`,
      { headers },
    );
    expect(res2.status).toBe(429);
    expect((await res2.json()).code).toBe('too_many_terminals');

    // Disconnect client SSE -> upstream WS closes cleanly without sending release
    ac.abort();
    await waitFor(() => (ws1.readyState === 3 ? true : undefined));
    expect(ws1.closedWith?.code).toBe(1000);
    expect(ws1.sent).toEqual([]);
  });

  it('resolves workspace daemon endpoints via DaemonPool.daemonEndpointForWorkspace and maps pool full to 503', async () => {
    const pool = new DaemonPool({
      defaultDaemon: {
        capabilities: async () => ({ workspaceCwd: '/home/default' }),
      } as unknown as DaemonClient,
      defaultWorkspaceCwd: '/home/default',
      defaultEndpoint: {
        url: 'http://127.0.0.1:40001',
        token: 'boot-tok',
        workspaceCwd: '/home/default',
      },
      maxDaemons: 1,
      idleReapMs: 999_999_999,
      spawn: async (cwd) => ({
        client: {
          createOrAttachSession: async () => ({
            sessionId: `${cwd}-s1`,
            workspaceCwd: cwd,
            attached: false,
          }),
        } as unknown as DaemonClient,
        stop: async () => {},
        workspaceCwd: cwd,
        endpoint: {
          url: 'http://127.0.0.1:40002',
          token: 'pooled-tok',
          workspaceCwd: cwd,
        },
      }),
    });

    // Default endpoint resolves immediately
    expect(await pool.daemonEndpointForWorkspace()).toEqual({
      url: 'http://127.0.0.1:40001',
      token: 'boot-tok',
      workspaceCwd: '/home/default',
    });

    // Occupy the single pool slot with a busy session
    await pool.createOrAttachSession({ workspaceCwd: '/proj/busy' });
    expect(await pool.daemonEndpointForWorkspace('/proj/busy')).toEqual({
      url: 'http://127.0.0.1:40002',
      token: 'pooled-tok',
      workspaceCwd: '/proj/busy',
    });

    const ctx = await boot({ daemon: pool });
    const fullRes = await fetch(
      `${ctx.baseUrl}/rc/web-terminal/stream?terminalId=t1&workspace=${encodeURIComponent('/proj/overflow')}`,
      { headers: { Authorization: `Bearer ${ctx.ownerToken}` } },
    );
    expect(fullRes.status).toBe(503);
    expect((await fullRes.json()).code).toBe('workspace_pool_full');
    await pool.stopAll();
  });
});
