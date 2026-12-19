/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SpawnSyncReturns } from 'node:child_process';
import express from 'express';
import {
  classifyReattach,
  DEFAULT_GATEWAY_PORT,
  hostAttachTokenPath,
  leaveTabEnd,
  parseAttachArgs,
  postHostAttach,
  resolveGatewayLoopback,
  runHostAttach,
  TAB_END_REPORT_TIMEOUT_MS,
  type GatewayLoopbackTarget,
  type HostAttachRunDeps,
} from './hostAttachClient.js';
import { loadOrCreateLocalToken } from './localCredential.js';
import { createHttp2Front, type FrontListener } from './tls/http2Front.js';
import { getFreePort } from './freePort.js';
import {
  GW_TEST_LEAF_CERT,
  GW_TEST_LEAF_KEY,
  OTHER_TEST_LEAF_CERT,
  TEST_INTERMEDIATE_CERT,
} from './testing/tlsChainFixture.js';
import {
  createHostAttachRoutes,
  type HostAttachDaemon,
} from './routes/hostAttach.js';
import { UnknownSessionError } from './daemonPool.js';
import type { TerminalGuard } from './terminalGuard.js';
import { writeAntigravitySyncState } from './antigravity/antigravityBridge.js';

const SESSION = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

let rcDir: string;
let front: FrontListener | undefined;

beforeEach(async () => {
  rcDir = await mkdtemp(join(tmpdir(), 'rc-attach-cli-'));
});

afterEach(async () => {
  if (front) await front.close();
  front = undefined;
  await rm(rcDir, { recursive: true, force: true });
});

async function writeLauncherState(state: Record<string, unknown>) {
  await writeFile(join(rcDir, 'launcher-state.json'), JSON.stringify(state));
}

async function writeCert(name: string, pem: string, mtimeSec?: number) {
  await mkdir(join(rcDir, 'tls'), { recursive: true });
  const p = join(rcDir, 'tls', name);
  await writeFile(p, pem);
  if (mtimeSec !== undefined) await utimes(p, mtimeSec, mtimeSec);
  return p;
}

describe('resolveGatewayLoopback', () => {
  it('reads the port from launcher state and pins the cert named for its host', async () => {
    await writeLauncherState({
      unit: 'u',
      url: 'x',
      host: 'gw.test',
      port: 9443,
    });
    const pin = GW_TEST_LEAF_CERT + TEST_INTERMEDIATE_CERT;
    const certPath = await writeCert('gw.test.crt', pin);
    // A newer, unrelated cert must not win over the one launcher state names.
    await writeCert('other.test.crt', OTHER_TEST_LEAF_CERT, 4_000_000_000);
    expect(resolveGatewayLoopback(rcDir)).toEqual({
      host: '127.0.0.1',
      port: 9443,
      ca: pin,
      certPath,
      servername: 'gw.test',
    });
  });

  it(`falls back to port ${DEFAULT_GATEWAY_PORT} without launcher state`, async () => {
    const certPath = await writeCert('gw.test.crt', GW_TEST_LEAF_CERT);
    const t = resolveGatewayLoopback(rcDir);
    expect(t.port).toBe(DEFAULT_GATEWAY_PORT);
    // With no state to name the host, the cert's own SAN does.
    expect(t.servername).toBe('gw.test');
    expect(t.certPath).toBe(certPath);
  });

  it('falls back to the default port when the state port is unusable', async () => {
    for (const port of ['8443', 0, 70000, 1.5, null]) {
      await writeLauncherState({ host: 'gw.test', port });
      expect(resolveGatewayLoopback(rcDir).port).toBe(DEFAULT_GATEWAY_PORT);
    }
  });

  it('picks the newest cert when the state names none that exists', async () => {
    await writeLauncherState({ host: 'gone.test', port: 9443 });
    await writeCert('gw.test.crt', GW_TEST_LEAF_CERT, 1_000_000_000);
    const newer = await writeCert(
      'other.test.crt',
      OTHER_TEST_LEAF_CERT,
      2_000_000_000,
    );
    const t = resolveGatewayLoopback(rcDir);
    expect(t.certPath).toBe(newer);
    expect(t.servername).toBe('other.test');
  });

  it('answers no pin, only the state host, when there is no cert', async () => {
    await writeLauncherState({ host: 'gw.test', port: 9443 });
    expect(resolveGatewayLoopback(rcDir)).toEqual({
      host: '127.0.0.1',
      port: 9443,
      servername: 'gw.test',
    });
  });

  it('answers the bare default with nothing on disk', () => {
    expect(resolveGatewayLoopback(rcDir)).toEqual({
      host: '127.0.0.1',
      port: DEFAULT_GATEWAY_PORT,
    });
  });
});

describe('parseAttachArgs', () => {
  it('defaults the folder to the current directory', () => {
    expect(parseAttachArgs([], '/home/u/proj')).toEqual({
      ok: true,
      cwd: '/home/u/proj',
    });
  });

  it('resolves a relative folder against the current directory', () => {
    expect(parseAttachArgs(['../other'], '/home/u/proj')).toEqual({
      ok: true,
      cwd: '/home/u/other',
    });
  });

  it('reads --session in both spellings', () => {
    expect(parseAttachArgs(['--session', SESSION], '/p')).toEqual({
      ok: true,
      cwd: '/p',
      sessionId: SESSION,
    });
    expect(parseAttachArgs([`--session=${SESSION}`, '/q'], '/p')).toEqual({
      ok: true,
      cwd: '/q',
      sessionId: SESSION,
    });
  });

  it('refuses unknown flags, a missing session value and two folders', () => {
    expect(parseAttachArgs(['--bogus'], '/p').ok).toBe(false);
    expect(parseAttachArgs(['--session'], '/p').ok).toBe(false);
    expect(parseAttachArgs(['--session='], '/p').ok).toBe(false);
    expect(parseAttachArgs(['/a', '/b'], '/p').ok).toBe(false);
  });
});

/**
 * A real front (TLS + HTTP/2 + the loopback hop that attests the peer) in
 * front of the real route, over a fake pool. This is the path `qwen-rc
 * attach` takes, short of the live gateway.
 */
async function bootFront(token: string, known: string[] = []) {
  const workspace = join(rcDir, 'proj');
  await mkdir(workspace, { recursive: true });
  const tracked = new Set(known);
  const daemon = {
    createOrAttachSession: async () => {
      tracked.add(SESSION);
      return { sessionId: SESSION, workspaceCwd: workspace, attached: false };
    },
    resumeSession: async (id: string) => {
      tracked.add(id);
      return { sessionId: id };
    },
    daemonEndpointForSession: (id: string) => {
      if (!tracked.has(id)) throw new UnknownSessionError(id);
      return {
        url: 'http://127.0.0.1:46135',
        token: 'daemon-secret',
        workspaceCwd: workspace,
      };
    },
  } as unknown as HostAttachDaemon;
  const routes = createHostAttachRoutes({
    daemon,
    token,
    planOpts: { qwenArgv: ['fake-qwen'] },
  });
  const app = express();
  app.use(express.json());
  app.post('/rc/host/attach', routes.create);
  app.post('/rc/host/attach/:sessionId', routes.attach);
  const port = await getFreePort();
  front = createHttp2Front(app, {
    cert: GW_TEST_LEAF_CERT + TEST_INTERMEDIATE_CERT,
    key: GW_TEST_LEAF_KEY,
  });
  await new Promise<void>((r) => front!.listen(port, '127.0.0.1', r));
  return { port, workspace };
}

describe('postHostAttach over the pinned loopback front', () => {
  it('reaches the route through a leaf-only pin and the cert host as servername', async () => {
    const { port, workspace } = await bootFront('tok');
    const target: GatewayLoopbackTarget = {
      host: '127.0.0.1',
      port,
      ca: GW_TEST_LEAF_CERT,
      servername: 'gw.test',
    };
    const res = await postHostAttach(target, 'tok', '/rc/host/attach', {
      cwd: workspace,
    });
    expect(res.status).toBe(200);
    expect(res.body.sessionId).toBe(SESSION);
  });

  it('refuses a server whose cert the pin does not cover', async () => {
    const { port, workspace } = await bootFront('tok');
    const target: GatewayLoopbackTarget = {
      host: '127.0.0.1',
      port,
      ca: OTHER_TEST_LEAF_CERT,
      servername: 'gw.test',
    };
    await expect(
      postHostAttach(target, 'tok', '/rc/host/attach', { cwd: workspace }),
    ).rejects.toMatchObject({ code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' });
  });

  it('refuses a pinned cert presented under the wrong name', async () => {
    const { port, workspace } = await bootFront('tok');
    const target: GatewayLoopbackTarget = {
      host: '127.0.0.1',
      port,
      ca: GW_TEST_LEAF_CERT,
      servername: 'other.test',
    };
    await expect(
      postHostAttach(target, 'tok', '/rc/host/attach', { cwd: workspace }),
    ).rejects.toMatchObject({ code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
  });
});

function fakeSpawn(
  status: number | null,
  extra: Partial<SpawnSyncReturns<Buffer>> = {},
) {
  const calls: Array<{
    cmd: string;
    args: string[];
    cwd?: string;
    stdio?: unknown;
  }> = [];
  const spawn = ((
    cmd: string,
    args: string[],
    opts: { cwd?: string; stdio?: unknown },
  ) => {
    calls.push({ cmd, args, cwd: opts.cwd, stdio: opts.stdio });
    return {
      status,
      signal: null,
      pid: 1,
      output: [],
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      ...extra,
    };
  }) as unknown as HostAttachRunDeps['spawn'];
  return { spawn, calls };
}

async function run(
  argv: string[],
  over: Partial<HostAttachRunDeps> = {},
): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  const code = await runHostAttach({
    argv,
    cwd: rcDir,
    rcDir,
    stderr: (l) => lines.push(l),
    spawn: fakeSpawn(0).spawn,
    shieldSignals: () => () => {},
    ...over,
  });
  return { code, lines };
}

describe('runHostAttach', () => {
  it('says what is missing and how to fix it when there is no token file', async () => {
    const { code, lines } = await run([]);
    expect(code).toBe(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(hostAttachTokenPath(rcDir));
    expect(lines[0]).toContain('systemctl --user start qwen-rc-gateway');
  });

  it('says no gateway is answering, with the fix, when the port is closed', async () => {
    await loadOrCreateLocalToken(hostAttachTokenPath(rcDir));
    const port = await getFreePort();
    await writeLauncherState({ host: 'gw.test', port });
    const { code, lines } = await run([]);
    expect(code).toBe(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`https://127.0.0.1:${port}`);
    expect(lines[0]).toContain('systemctl --user start qwen-rc-gateway');
  });

  it('attaches end to end: one stderr line, then the TUI in the workspace, its exit code passed on', async () => {
    const token = await loadOrCreateLocalToken(hostAttachTokenPath(rcDir));
    const { port, workspace } = await bootFront(token);
    await writeLauncherState({ host: 'gw.test', port });
    await writeCert('gw.test.crt', GW_TEST_LEAF_CERT + TEST_INTERMEDIATE_CERT);
    const { spawn, calls } = fakeSpawn(7);
    let shielded = 0;
    let restored = 0;
    const { code, lines } = await run([workspace], {
      spawn,
      shieldSignals: () => {
        shielded++;
        return () => void restored++;
      },
    });
    expect(lines).toEqual([`attached ${SESSION} in ${workspace}`]);
    expect(calls).toEqual([
      {
        cmd: 'fake-qwen',
        args: [
          '--attach-daemon',
          'http://127.0.0.1:46135',
          '--daemon-token=daemon-secret',
          '--attach-session',
          SESSION,
        ],
        cwd: workspace,
        stdio: 'inherit',
      },
    ]);
    expect(code).toBe(7);
    // Ctrl-C belongs to the TUI while it runs, and only while it runs.
    expect([shielded, restored]).toEqual([1, 1]);
  });

  it('re-attaches by id with --session', async () => {
    const token = await loadOrCreateLocalToken(hostAttachTokenPath(rcDir));
    const { port, workspace } = await bootFront(token, [SESSION]);
    await writeLauncherState({ host: 'gw.test', port });
    await writeCert('gw.test.crt', GW_TEST_LEAF_CERT);
    const { spawn, calls } = fakeSpawn(0);
    const { code, lines } = await run(['--session', SESSION, workspace], {
      spawn,
    });
    expect(code).toBe(0);
    expect(lines).toEqual([`attached ${SESSION} in ${workspace}`]);
    expect(calls[0]?.args.slice(-1)).toEqual([SESSION]);
  });

  it('reports a refused token in one line and never spawns', async () => {
    await writeFile(hostAttachTokenPath(rcDir), 'stale-token\n');
    const { port, workspace } = await bootFront('the-real-token');
    await writeLauncherState({ host: 'gw.test', port });
    await writeCert('gw.test.crt', GW_TEST_LEAF_CERT);
    const { spawn, calls } = fakeSpawn(0);
    const { code, lines } = await run([workspace], { spawn });
    expect(code).toBe(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('refused');
    expect(lines[0]).toContain('systemctl --user restart qwen-rc-gateway');
    expect(calls).toHaveLength(0);
  });

  it('reports a session the gateway cannot find in one line', async () => {
    const token = await loadOrCreateLocalToken(hostAttachTokenPath(rcDir));
    const { port, workspace } = await bootFront(token);
    await writeLauncherState({ host: 'gw.test', port });
    await writeCert('gw.test.crt', GW_TEST_LEAF_CERT);
    const lines: string[] = [];
    const code = await runHostAttach({
      argv: ['--session', SESSION, workspace],
      cwd: rcDir,
      rcDir,
      stderr: (l) => lines.push(l),
      spawn: fakeSpawn(0).spawn,
      shieldSignals: () => () => {},
      request: async () => ({
        status: 404,
        body: { error: 'Session not found', code: 'session_not_found' },
      }),
    });
    expect(code).toBe(1);
    expect(lines).toEqual([
      `qwen-rc attach: no conversation ${SESSION} in ${workspace} (session_not_found)`,
    ]);
  });

  it('reports a TUI that could not start', async () => {
    const token = await loadOrCreateLocalToken(hostAttachTokenPath(rcDir));
    const { port, workspace } = await bootFront(token);
    await writeLauncherState({ host: 'gw.test', port });
    await writeCert('gw.test.crt', GW_TEST_LEAF_CERT);
    const { spawn } = fakeSpawn(null, {
      error: Object.assign(new Error('spawnSync fake-qwen ENOENT'), {
        code: 'ENOENT',
      }),
    });
    const { code, lines } = await run([workspace], { spawn });
    expect(code).toBe(1);
    expect(lines[1]).toContain('could not run fake-qwen');
  });

  it('exits 2 with usage on bad arguments', async () => {
    const { code, lines } = await run(['--bogus']);
    expect(code).toBe(2);
    expect(lines.join('\n')).toContain('qwen-rc attach [cwd] [--session <id>]');
  });

  it('retries transient 502/503 on initial attach before succeeding', async () => {
    await loadOrCreateLocalToken(hostAttachTokenPath(rcDir));
    const answers: HostAttachResponse[] = [
      { status: 503, body: { error: 'daemon starting' } },
      { status: 502, body: { error: 'bad gateway' } },
      {
        status: 200,
        body: {
          sessionId: SESSION,
          workspaceCwd: '/srv/w',
          linuxArgv: ['fake-qwen', '--ok'],
        },
      },
    ];
    const slept: number[] = [];
    const { code, lines } = await run(['/srv/w'], {
      sleep: async (ms) => {
        slept.push(ms);
      },
      request: async () => answers.shift()!,
    });
    expect(code).toBe(0);
    expect(slept).toEqual([1000, 2000]);
    expect(lines).toEqual([`attached ${SESSION} in /srv/w`]);
  });
});

describe('classifyReattach', () => {
  const args = { cwd: '/srv/w', sessionId: SESSION };
  const target: GatewayLoopbackTarget = { host: '127.0.0.1', port: 8443 };
  const res = (status: number, body: Record<string, unknown> = {}) => ({
    res: { status, body },
  });

  it('is ready on a 200 that names a session and an argv', () => {
    expect(
      classifyReattach(
        res(200, {
          sessionId: SESSION,
          workspaceCwd: '/srv/canon',
          linuxArgv: ['qwen', '--x'],
        }),
        args,
        target,
      ),
    ).toEqual({
      kind: 'ready',
      linuxArgv: ['qwen', '--x'],
      workspaceCwd: '/srv/canon',
    });
  });

  it('retries 502 and 503', () => {
    for (const status of [502, 503]) {
      expect(classifyReattach(res(status), args, target).kind).toBe('retry');
    }
  });

  it('retries when no gateway is answering yet', () => {
    for (const code of ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT']) {
      const err = Object.assign(new Error('x'), { code });
      expect(classifyReattach({ err }, args, target).kind).toBe('retry');
    }
  });

  it('stops on a 404 with the session_not_found line', () => {
    const got = classifyReattach(
      res(404, { code: 'session_not_found', error: 'Session not found' }),
      args,
      target,
    );
    expect(got).toEqual({
      kind: 'stop',
      message: `qwen-rc attach: no conversation ${SESSION} in /srv/w (session_not_found)`,
    });
  });

  it('stops cleanly (exit 0) on a 410 session_ended: the session was ended on purpose (#294)', () => {
    const got = classifyReattach(
      res(410, { code: 'session_ended', error: 'Session was ended' }),
      args,
      target,
    );
    expect(got).toEqual({
      kind: 'stop',
      message: `qwen-rc attach: conversation ${SESSION} was ended; closing this tab`,
      exitCode: 0,
    });
  });

  it('stops on 401, 403, 400 and 409', () => {
    for (const status of [401, 403, 400, 409]) {
      expect(classifyReattach(res(status), args, target).kind).toBe('stop');
    }
  });

  it('stops on a 200 with no session in it', () => {
    expect(classifyReattach(res(200, {}), args, target).kind).toBe('stop');
  });

  it('stops on a TLS verification failure rather than waiting on it', () => {
    const err = Object.assign(new Error('bad cert'), {
      code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
    });
    const got = classifyReattach({ err }, args, target);
    expect(got.kind).toBe('stop');
  });
});

describe('runHostAttach re-attach', () => {
  const READY = (tag: string) => ({
    status: 200,
    body: {
      sessionId: SESSION,
      workspaceCwd: '/srv/w',
      linuxArgv: ['fake-qwen', `--${tag}`],
    },
  });

  async function reattachRun(opts: {
    statuses: Array<number | null>;
    answers: Array<{ status: number; body: Record<string, unknown> } | Error>;
    deps?: Partial<HostAttachRunDeps>;
  }) {
    await loadOrCreateLocalToken(hostAttachTokenPath(rcDir));
    const statuses = [...opts.statuses];
    const answers = [...opts.answers];
    const spawned: string[][] = [];
    const paths: string[] = [];
    const bodies: unknown[] = [];
    const slept: number[] = [];
    const lines: string[] = [];
    let clock = 0;
    const code = await runHostAttach({
      argv: ['--session', SESSION, '/srv/w'],
      cwd: rcDir,
      rcDir,
      stderr: (l) => lines.push(l),
      spawn: ((cmd: string, args: string[]) => {
        spawned.push([cmd, ...args]);
        clock += 60_000;
        return {
          status: statuses.shift() ?? 0,
          signal: null,
          pid: 1,
          output: [],
          stdout: Buffer.alloc(0),
          stderr: Buffer.alloc(0),
        };
      }) as unknown as HostAttachRunDeps['spawn'],
      request: (async (
        _t: unknown,
        _tok: string,
        path: string,
        body: unknown,
      ) => {
        paths.push(path);
        bodies.push(body);
        const a = answers.shift();
        if (a === undefined) throw new Error('unscripted request');
        if (a instanceof Error) throw a;
        return a;
      }) as unknown as HostAttachRunDeps['request'],
      shieldSignals: () => () => {},
      sleep: async (ms) => {
        slept.push(ms);
        clock += ms;
      },
      now: () => clock,
      watchInterrupt: () => () => {},
      ...opts.deps,
    });
    return { code, spawned, paths, bodies, slept, lines };
  }

  it('relaunches the TUI with the new argv after it exits 75', async () => {
    const out = await reattachRun({
      statuses: [75, 0],
      answers: [READY('first'), READY('second')],
    });
    expect(out.code).toBe(0);
    expect(out.spawned).toEqual([
      ['fake-qwen', '--first'],
      ['fake-qwen', '--second'],
    ]);
    // The re-attach asks by id with the workspace it already has.
    expect(out.paths).toEqual([
      `/rc/host/attach/${SESSION}`,
      `/rc/host/attach/${SESSION}`,
    ]);
    // #294: marked as a re-attach, so a session ended on purpose is refused.
    expect(out.bodies[1]).toEqual({ cwd: '/srv/w', reattach: true });
    expect(out.lines).toEqual([
      `attached ${SESSION} in /srv/w`,
      `daemon gone, re-attaching ${SESSION}…`,
    ]);
  });

  it('re-attaches to the switched-to session when the TUI updated QWEN_RC_TAB_SESSION_FILE (#284)', async () => {
    const SWITCHED = 'cccccccc-dddd-4eee-8fff-000000000284';
    let firstRun = true;
    const out = await reattachRun({
      statuses: [75, 0],
      answers: [
        READY('first'),
        {
          status: 200,
          body: {
            sessionId: SWITCHED,
            workspaceCwd: '/srv/w',
            linuxArgv: ['fake-qwen', '--switched'],
          },
        },
      ],
      deps: {
        pid: 8284,
        spawn: (async (
          cmd: string,
          args: string[],
          opts: { env?: NodeJS.ProcessEnv },
        ) => {
          if (firstRun) {
            firstRun = false;
            const sessionFile = opts.env?.['QWEN_RC_TAB_SESSION_FILE'];
            expect(sessionFile).toBeTruthy();
            await writeFile(sessionFile!, `${SWITCHED}\n`);
            return { status: 75, signal: null };
          }
          expect([cmd, ...args]).toEqual(['fake-qwen', '--switched']);
          return { status: 0, signal: null };
        }) as unknown as HostAttachRunDeps['spawn'],
      },
    });
    expect(out.code).toBe(0);
    expect(out.paths).toEqual([
      `/rc/host/attach/${SESSION}`,
      `/rc/host/attach/${SWITCHED}`,
    ]);
    expect(out.lines).toEqual([
      `attached ${SESSION} in /srv/w`,
      `daemon gone, re-attaching ${SWITCHED}…`,
    ]);
  });

  it('waits through 503s, 502s and a closed port, then relaunches', async () => {
    const out = await reattachRun({
      statuses: [75, 3],
      answers: [
        READY('first'),
        { status: 503, body: { code: 'workspace_pool_full' } },
        { status: 502, body: { code: 'daemon_unavailable' } },
        Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }),
        READY('second'),
      ],
    });
    expect(out.code).toBe(3);
    expect(out.slept).toEqual([1000, 2000, 4000]);
    expect(out.spawned[1]).toEqual(['fake-qwen', '--second']);
  });

  it('exits 1 with the reason when the session is gone (404)', async () => {
    const out = await reattachRun({
      statuses: [75],
      answers: [
        READY('first'),
        { status: 404, body: { code: 'session_not_found' } },
      ],
    });
    expect(out.code).toBe(1);
    expect(out.lines.at(-1)).toBe(
      `qwen-rc attach: no conversation ${SESSION} in /srv/w (session_not_found)`,
    );
    expect(out.spawned).toHaveLength(1);
  });

  it('exits 1 when the gateway refuses the token (401) mid-wait', async () => {
    const out = await reattachRun({
      statuses: [75],
      answers: [READY('first'), { status: 401, body: {} }],
    });
    expect(out.code).toBe(1);
    expect(out.lines.at(-1)).toContain('refused the host-attach token');
  });

  it('passes a non-75 TUI exit straight through without asking the gateway again', async () => {
    const out = await reattachRun({
      statuses: [7],
      answers: [READY('first')],
    });
    expect(out.code).toBe(7);
    expect(out.paths).toHaveLength(1);
  });

  it('exits 130 on Ctrl-C during the wait', async () => {
    let interrupt: (() => void) | undefined;
    const out = await reattachRun({
      statuses: [75],
      answers: [READY('first'), { status: 503, body: {} }],
      deps: {
        watchInterrupt: (fn) => {
          interrupt = fn;
          return () => {};
        },
        sleep: async () => interrupt?.(),
      },
    });
    expect(out.code).toBe(130);
    expect(out.spawned).toHaveLength(1);
  });

  describe('when the terminal goes away (#207)', () => {
    /** A guard that is alive until `close()`, then fires what is registered. */
    function closableGuard(): { guard: TerminalGuard; close: () => void } {
      let gone = false;
      const callbacks = new Set<() => void>();
      const guard: TerminalGuard = {
        gone: () => gone,
        reason: () => (gone ? 'fd 0 is /dev/pts/9 (deleted)' : undefined),
        onGone: (cb) => {
          if (gone) {
            cb();
            return () => {};
          }
          callbacks.add(cb);
          return () => void callbacks.delete(cb);
        },
        stop: () => {},
      };
      return {
        guard,
        close: () => {
          gone = true;
          for (const cb of [...callbacks]) cb();
        },
      };
    }

    it('exits 129 when the terminal goes while the TUI runs, and does not ask the gateway again', async () => {
      const t = closableGuard();
      const out = await reattachRun({
        statuses: [],
        answers: [READY('first')],
        deps: {
          terminalGuard: t.guard,
          // The TUI is ended by the guard, as the real spawnTui does: it
          // exits 75 (or any code) once the tab is closed.
          spawn: (async () => {
            t.close();
            return { status: 75, signal: null };
          }) as unknown as HostAttachRunDeps['spawn'],
        },
      });
      expect(out.code).toBe(129);
      expect(out.paths).toHaveLength(1);
      expect(out.lines.some((l) => l.includes('re-attaching'))).toBe(false);
    });

    it('exits 129 when the terminal goes during the re-attach wait, without spawning again', async () => {
      const t = closableGuard();
      const out = await reattachRun({
        statuses: [75],
        answers: [READY('first'), { status: 503, body: {} }],
        deps: {
          terminalGuard: t.guard,
          sleep: async () => t.close(),
        },
      });
      expect(out.code).toBe(129);
      expect(out.spawned).toHaveLength(1);
    });

    it('does not re-spawn when the terminal went just as the gateway answered ready', async () => {
      const t = closableGuard();
      let calls = 0;
      const out = await reattachRun({
        statuses: [75],
        answers: [],
        deps: {
          terminalGuard: t.guard,
          // The first call is the attach; the tab closes while the second
          // (the re-attach) is in flight, and its answer is "ready".
          request: (async () => {
            calls++;
            if (calls === 2) t.close();
            return READY(calls === 1 ? 'first' : 'second');
          }) as unknown as HostAttachRunDeps['request'],
        },
      });
      expect(calls).toBe(2);
      expect(out.code).toBe(129);
      expect(out.spawned).toEqual([['fake-qwen', '--first']]);
    });

    it('a live terminal changes no exit code', async () => {
      const t = closableGuard();
      const out = await reattachRun({
        statuses: [7],
        answers: [READY('first')],
        deps: { terminalGuard: t.guard },
      });
      expect(out.code).toBe(7);
    });
  });
});

describe('the end report (#212)', () => {
  const TAB = '00000000-0000-4000-8000-000000000212';
  const READY = (tag: string, withTab = true) => ({
    status: 200,
    body: {
      sessionId: SESSION,
      workspaceCwd: '/srv/w',
      linuxArgv: ['fake-qwen', `--${tag}`],
      ...(withTab ? { tabId: TAB } : {}),
    },
  });

  type Answer = { status: number; body: Record<string, unknown> } | Error;

  /**
   * Run the wrapper with a scripted gateway: `answers` for the attach calls in
   * order, and `end` for the end report. Records every call's path, body and
   * timeout, and how often the exit signals were held.
   */
  async function endRun(opts: {
    statuses: Array<number | null>;
    answers: Answer[];
    end?: Answer;
    deps?: Partial<HostAttachRunDeps>;
  }) {
    await loadOrCreateLocalToken(hostAttachTokenPath(rcDir));
    const statuses = [...opts.statuses];
    const answers = [...opts.answers];
    const calls: Array<{ path: string; body: unknown; timeoutMs?: number }> =
      [];
    let held = 0;
    let released = 0;
    const code = await runHostAttach({
      argv: ['--session', SESSION, '/srv/w'],
      cwd: rcDir,
      rcDir,
      stderr: () => {},
      pid: 4242,
      spawn: (() => ({
        status: statuses.shift() ?? 0,
        signal: null,
        pid: 1,
        output: [],
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
      })) as unknown as HostAttachRunDeps['spawn'],
      request: (async (
        _t: unknown,
        _tok: string,
        path: string,
        body: unknown,
        timeoutMs?: number,
      ) => {
        calls.push({ path, body, timeoutMs });
        const a = path.endsWith('/end') ? opts.end : answers.shift();
        if (a === undefined) throw new Error('unscripted request');
        if (a instanceof Error) throw a;
        return a;
      }) as unknown as HostAttachRunDeps['request'],
      shieldSignals: () => () => {},
      holdSignals: () => {
        held++;
        return () => void released++;
      },
      sleep: async () => {},
      now: () => 0,
      watchInterrupt: () => () => {},
      ...opts.deps,
    });
    return { code, calls, held, released };
  }

  it('sends the pid on the first attach and the tabId on each re-attach', async () => {
    const out = await endRun({
      statuses: [75, 0],
      answers: [READY('first'), READY('second')],
      end: { status: 200, body: {} },
    });
    expect(out.calls.map((c) => c.body)).toEqual([
      { cwd: '/srv/w', pid: 4242 },
      { cwd: '/srv/w', tabId: TAB, reattach: true },
      { exitCode: 0 },
    ]);
  });

  it("posts the TUI's exit code to the tab's end route with the short timeout, holding the exit signals", async () => {
    const out = await endRun({
      statuses: [137],
      answers: [READY('first')],
      end: { status: 200, body: { state: 'crashed' } },
    });
    expect(out.code).toBe(137);
    expect(out.calls.at(-1)).toEqual({
      path: `/rc/host/tabs/${TAB}/end`,
      body: { exitCode: 137 },
      timeoutMs: TAB_END_REPORT_TIMEOUT_MS,
    });
    expect(TAB_END_REPORT_TIMEOUT_MS).toBeLessThanOrEqual(2_000);
    expect([out.held, out.released]).toEqual([1, 1]);
    expect(await leftEnds()).toEqual([]);
  });

  it('reports 129 when the terminal went, and 130 for a Ctrl-C during the wait', async () => {
    let gone = false;
    const guard: TerminalGuard = {
      gone: () => gone,
      reason: () => (gone ? 'SIGHUP' : undefined),
      onGone: () => () => {},
      stop: () => {},
    };
    const closed = await endRun({
      statuses: [],
      answers: [READY('first')],
      end: { status: 200, body: {} },
      deps: {
        terminalGuard: guard,
        spawn: (async () => {
          gone = true;
          return { status: 75, signal: null };
        }) as unknown as HostAttachRunDeps['spawn'],
      },
    });
    expect(closed.code).toBe(129);
    expect(closed.calls.at(-1)?.body).toEqual({ exitCode: 129 });

    let interrupt: (() => void) | undefined;
    const ctrlC = await endRun({
      statuses: [75],
      answers: [READY('first'), { status: 503, body: {} }],
      end: { status: 200, body: {} },
      deps: {
        watchInterrupt: (fn) => {
          interrupt = fn;
          return () => {};
        },
        sleep: async () => interrupt?.(),
      },
    });
    expect(ctrlC.code).toBe(130);
    expect(ctrlC.calls.at(-1)?.body).toEqual({ exitCode: 130 });
  });

  async function leftEnds(): Promise<string[]> {
    try {
      return await readdir(join(rcDir, 'host-tab-ends'));
    } catch {
      return [];
    }
  }

  it('leaves the end on disk, 0600, when the gateway does not answer or refuses it', async () => {
    const down = await endRun({
      statuses: [143],
      answers: [READY('first')],
      end: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }),
    });
    expect(down.code).toBe(143);
    const file = join(rcDir, 'host-tab-ends', `${TAB}.json`);
    const left = JSON.parse(await readFile(file, 'utf8')) as Record<
      string,
      unknown
    >;
    expect(left).toEqual({
      tabId: TAB,
      exitCode: 143,
      endedAt: expect.any(Number),
    });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(join(rcDir, 'host-tab-ends'))).mode & 0o777).toBe(0o700);
    await rm(file);
    await endRun({
      statuses: [1],
      answers: [READY('first')],
      end: { status: 503, body: {} },
    });
    expect(await leftEnds()).toEqual([`${TAB}.json`]);
  });

  it('leaves nothing for a 404: the record was removed from the phone', async () => {
    await endRun({
      statuses: [1],
      answers: [READY('first')],
      end: { status: 404, body: { code: 'tab_not_found' } },
    });
    expect(await leftEnds()).toEqual([]);
  });

  it('exits 0 and reports 0 (quit, not crashed) when the re-attach says the session was ended (#294)', async () => {
    const out = await endRun({
      statuses: [75],
      answers: [
        READY('first'),
        {
          status: 410,
          body: { code: 'session_ended', error: 'Session was ended' },
        },
      ],
      end: { status: 200, body: {} },
    });
    expect(out.code).toBe(0);
    expect(out.calls.at(-1)?.body).toEqual({ exitCode: 0 });
  });

  it('reports nothing to a gateway that keeps no tab record (no tabId)', async () => {
    const out = await endRun({
      statuses: [137],
      answers: [READY('first', false)],
    });
    expect(out.code).toBe(137);
    expect(out.calls).toHaveLength(1);
    expect(out.held).toBe(0);
  });

  it('leaveTabEnd refuses a tab id that is not one', async () => {
    expect(await leaveTabEnd(rcDir, '../escape', 1, 1)).toBe(false);
    expect(await leftEnds()).toEqual([]);
  });

  it('hot-reloads an Antigravity TUI in-place only after agySyncQuietMs has elapsed on the injected clock', async () => {
    await loadOrCreateLocalToken(hostAttachTokenPath(rcDir));
    const agyArgv = [
      '/home/evan/.local/bin/agy',
      '--dangerously-skip-permissions',
      '--resume',
      SESSION,
    ];
    let spawnCount = 0;
    let clock = 10_000;
    let abortedWhileInsideQuietWindow = false;
    const code = await runHostAttach({
      argv: ['--session', SESSION, '/srv/work'],
      cwd: '/srv/work',
      rcDir,
      agySyncPollMs: 10,
      agySyncQuietMs: 500,
      now: () => clock,
      stderr: () => {},
      shieldSignals: () => () => {},
      holdSignals: () => () => {},
      request: async (_t, _tok, path) => {
        if (path.endsWith('/end')) return { status: 200, body: {} };
        return {
          status: 200,
          body: {
            sessionId: SESSION,
            workspaceCwd: '/srv/work',
            linuxArgv: agyArgv,
            tabId: TAB,
          },
        };
      },
      spawn: (async (_cmd, _args, _opts, reloadSignal) => {
        spawnCount++;
        if (spawnCount === 1) {
          // Write sync marker at t = 10_000; advance clock to 10_200 (< 500ms quiet window)
          writeAntigravitySyncState(rcDir, {
            sessionId: SESSION,
            epoch: 2,
            updatedAt: 10_000,
            hasActivePrompt: false,
            turnId: 'turn-1',
          });
          clock = 10_200;
          await new Promise<void>((r) => setTimeout(r, 35));
          abortedWhileInsideQuietWindow = reloadSignal?.aborted === true;
          // Now advance clock past the 500ms quiet settle window
          clock = 10_550;
          await new Promise<void>((resolve) => {
            if (reloadSignal?.aborted) {
              resolve();
              return;
            }
            reloadSignal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          });
          return { status: null, signal: 'SIGTERM' };
        }
        return { status: 0, signal: null };
      }) as unknown as HostAttachRunDeps['spawn'],
    });
    expect(abortedWhileInsideQuietWindow).toBe(false);
    expect(code).toBe(0);
    expect(spawnCount).toBe(2);
  });

  it('exits 0 (quit) and closes an Antigravity WSL tab cleanly when agy-sync signals ended: true (#305)', async () => {
    await loadOrCreateLocalToken(hostAttachTokenPath(rcDir));
    const agyArgv = [
      '/home/evan/.local/bin/agy',
      '--dangerously-skip-permissions',
      '--resume',
      SESSION,
    ];
    let spawnCount = 0;
    const endReports: Array<Record<string, unknown>> = [];
    const lines: string[] = [];
    const code = await runHostAttach({
      argv: ['--session', SESSION, '/srv/work'],
      cwd: '/srv/work',
      rcDir,
      agySyncPollMs: 10,
      agySyncQuietMs: 500,
      stderr: (line) => void lines.push(line),
      shieldSignals: () => () => {},
      holdSignals: () => () => {},
      request: async (_t, _tok, path, body) => {
        if (path.endsWith('/end')) {
          endReports.push(body as Record<string, unknown>);
          return { status: 200, body: {} };
        }
        return {
          status: 200,
          body: {
            sessionId: SESSION,
            workspaceCwd: '/srv/work',
            linuxArgv: agyArgv,
            tabId: TAB,
          },
        };
      },
      spawn: (async (_cmd, _args, _opts, reloadSignal) => {
        spawnCount++;
        writeAntigravitySyncState(rcDir, {
          sessionId: SESSION,
          epoch: 3,
          updatedAt: Date.now(),
          hasActivePrompt: false,
          ended: true,
        });
        await new Promise<void>((resolve) => {
          if (reloadSignal?.aborted) {
            resolve();
            return;
          }
          reloadSignal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
        return { status: null, signal: 'SIGTERM' };
      }) as unknown as HostAttachRunDeps['spawn'],
    });
    expect(code).toBe(0);
    expect(spawnCount).toBe(1);
    expect(endReports).toEqual([{ exitCode: 0 }]);
    expect(lines.some((l) => l.includes('was ended; closing this tab'))).toBe(
      true,
    );
  });
});
