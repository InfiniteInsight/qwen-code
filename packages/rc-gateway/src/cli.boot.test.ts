/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer as createHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DaemonHandle } from './daemonSupervisor.js';
import type { AuditEntry } from './auditLog.js';
import { SessionWal } from './wal.js';

// cli.ts ends with a top level dispatch on process.argv, so pin argv away from
// every subcommand before the module is evaluated. Nothing here needs a boot to
// actually run; the pieces under test are pure.
process.argv[2] = '';
const {
  parseServeFlags,
  claimBootDaemon,
  releaseBootDaemon,
  stopBootOwnedDaemon,
  bootDaemonPoolOptions,
  resolveSessionWalDir,
  prepareSessionWalDir,
  formatSessionWalLine,
  resolveWalRetention,
  sweepWalDir,
  formatHostTabsLine,
  resolveGatewayHeapMb,
  buildGatewayServeCmd,
  formatHeapCeilingsLine,
  runServe,
} = await import('./cli.js');

/**
 * Every variable `parseServeFlags` falls back to. A developer shell or a
 * systemd drop-in can set any of them, and a test that expects the unset
 * default then reads the host instead of the parser: on a gateway host that
 * exports QWEN_RC_QWEN_BIN, `parseServeFlags([]).qwenBin` came back as a real
 * path and a `toBeUndefined()` with nothing wrong with it went red. Hold the
 * whole surface down for the suite instead of leaving each test to clear the
 * ones it happens to think about.
 */
const PARSE_SERVE_FLAGS_ENV = [
  'QWEN_RC_WAL_DIR',
  'QWEN_RC_QWEN_BIN',
  'QWEN_RC_LOOPBACK_BIND',
  'QWEN_RC_DAEMON_URL',
  'QWEN_RC_DAEMON_TOKEN',
  'QWEN_RC_LLAMA_SWAP_URL',
  'QWEN_RC_MAX_ATTACHMENT_BYTES',
  'QWEN_RC_MAX_DAEMONS',
  'QWEN_RC_DAEMON_HEAP_MB',
  'QWEN_RC_GATEWAY_HEAP_MB',
  'QWEN_RC_PROMPT_TIMEOUT_SEC',
  'QWEN_RC_NO_WAL',
  'QWEN_RC_REOPEN_CRASHED_TABS',
  'QWEN_RC_WAL_RETENTION_DAYS',
  'QWEN_RC_WAL_MAX_MB',
];

let hostEnv: Record<string, string | undefined> = {};
beforeEach(() => {
  hostEnv = {};
  for (const name of PARSE_SERVE_FLAGS_ENV) {
    hostEnv[name] = process.env[name];
    delete process.env[name];
  }
});
afterEach(() => {
  for (const [name, value] of Object.entries(hostEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

/** A handle that only records that it was stopped, plus a call counter. */
function fakeHandle(onStop?: () => Promise<void> | void): {
  handle: DaemonHandle;
  calls: () => number;
} {
  let n = 0;
  const handle = {
    attached: false,
    stop: async () => {
      n += 1;
      await onStop?.();
    },
  } as unknown as DaemonHandle;
  return { handle, calls: () => n };
}

describe('parseServeFlags', () => {
  it('reads the space and equals forms of the numeric flags', () => {
    expect(
      parseServeFlags(['--port', '8443', '--daemon-port=4180']),
    ).toMatchObject({ gatewayPort: 8443, daemonPort: 4180 });
  });

  it('leaves the ports unset when the flags are absent, so the defaults stand', () => {
    const opts = parseServeFlags(['--no-mdns']);
    expect(opts.gatewayPort).toBeUndefined();
    expect(opts.daemonPort).toBeUndefined();
    expect(opts.noMdns).toBe(true);
  });

  it('reads --max-daemons in both forms and from QWEN_RC_MAX_DAEMONS, flag over env (#214)', () => {
    // Unset means "use the pool's default", so it must stay undefined rather
    // than become a number here.
    expect(parseServeFlags([]).maxDaemons).toBeUndefined();
    expect(parseServeFlags(['--max-daemons', '6'])).toMatchObject({
      maxDaemons: 6,
    });
    expect(parseServeFlags(['--max-daemons=12'])).toMatchObject({
      maxDaemons: 12,
    });
    const saved = process.env.QWEN_RC_MAX_DAEMONS;
    process.env.QWEN_RC_MAX_DAEMONS = '9';
    try {
      expect(parseServeFlags([]).maxDaemons).toBe(9);
      expect(parseServeFlags(['--max-daemons', '4']).maxDaemons).toBe(4);
    } finally {
      if (saved === undefined) delete process.env.QWEN_RC_MAX_DAEMONS;
      else process.env.QWEN_RC_MAX_DAEMONS = saved;
    }
  });

  it('reads --prompt-timeout-sec in both forms and from QWEN_RC_PROMPT_TIMEOUT_SEC, flag over env (#237)', () => {
    // Unset stays unset: the routes then read the shared ceiling, which is the
    // whole point of collapsing three literals into one (#237).
    expect(parseServeFlags([]).promptTimeoutSec).toBeUndefined();
    expect(parseServeFlags(['--prompt-timeout-sec', '90'])).toMatchObject({
      promptTimeoutSec: 90,
    });
    expect(parseServeFlags(['--prompt-timeout-sec=180'])).toMatchObject({
      promptTimeoutSec: 180,
    });
    const saved = process.env.QWEN_RC_PROMPT_TIMEOUT_SEC;
    process.env.QWEN_RC_PROMPT_TIMEOUT_SEC = '300';
    try {
      expect(parseServeFlags([]).promptTimeoutSec).toBe(300);
      expect(
        parseServeFlags(['--prompt-timeout-sec', '4']).promptTimeoutSec,
      ).toBe(4);
    } finally {
      if (saved === undefined) delete process.env.QWEN_RC_PROMPT_TIMEOUT_SEC;
      else process.env.QWEN_RC_PROMPT_TIMEOUT_SEC = saved;
    }
  });

  it('reads --prompt-silence-sec in both forms (including 0 to disable) and from QWEN_RC_PROMPT_SILENCE_SEC (#244)', () => {
    expect(parseServeFlags([]).promptSilenceSec).toBeUndefined();
    expect(parseServeFlags(['--prompt-silence-sec', '120'])).toMatchObject({
      promptSilenceSec: 120,
      promptSilenceSecFrom: '--prompt-silence-sec',
    });
    expect(parseServeFlags(['--prompt-silence-sec=0'])).toMatchObject({
      promptSilenceSec: 0,
      promptSilenceSecFrom: '--prompt-silence-sec',
    });
    const saved = process.env.QWEN_RC_PROMPT_SILENCE_SEC;
    process.env.QWEN_RC_PROMPT_SILENCE_SEC = '0';
    try {
      expect(parseServeFlags([])).toMatchObject({
        promptSilenceSec: 0,
        promptSilenceSecFrom: 'QWEN_RC_PROMPT_SILENCE_SEC',
      });
      expect(
        parseServeFlags(['--prompt-silence-sec', '45']).promptSilenceSec,
      ).toBe(45);
    } finally {
      if (saved === undefined) delete process.env.QWEN_RC_PROMPT_SILENCE_SEC;
      else process.env.QWEN_RC_PROMPT_SILENCE_SEC = saved;
    }
    expect(() => parseServeFlags(['--prompt-silence-sec', '-1'])).toThrow(
      /--prompt-silence-sec: expected a non-negative whole number, got "-1"/,
    );
  });

  it('refuses a --max-daemons that is not a positive whole number, before any daemon is spawned (#214)', () => {
    expect(() => parseServeFlags(['--max-daemons', '0'])).toThrow(
      /--max-daemons: expected a positive whole number, got "0"/,
    );
    expect(() => parseServeFlags(['--max-daemons=abc'])).toThrow(
      /--max-daemons/,
    );
  });

  it('reads --host-actions in both forms, and leaves it unset so the default path stands', () => {
    expect(parseServeFlags(['--host-actions', '/x/a.json'])).toMatchObject({
      hostActionsPath: '/x/a.json',
    });
    expect(parseServeFlags(['--host-actions=/x/b.json'])).toMatchObject({
      hostActionsPath: '/x/b.json',
    });
    expect(parseServeFlags([]).hostActionsPath).toBeUndefined();
  });

  it('reads --qwen-bin in both forms and from QWEN_RC_QWEN_BIN, flag over env (daemon binary)', () => {
    expect(parseServeFlags([]).qwenBin).toBeUndefined();
    expect(parseServeFlags(['--qwen-bin', process.execPath]).qwenBin).toBe(
      process.execPath,
    );
    expect(parseServeFlags([`--qwen-bin=${process.execPath}`]).qwenBin).toBe(
      process.execPath,
    );
    const prior = process.env['QWEN_RC_QWEN_BIN'];
    try {
      process.env['QWEN_RC_QWEN_BIN'] = '/bin/sh';
      expect(parseServeFlags([]).qwenBin).toBe('/bin/sh');
      expect(parseServeFlags(['--qwen-bin', process.execPath]).qwenBin).toBe(
        process.execPath,
      );
      // An empty env value is the same as unset.
      process.env['QWEN_RC_QWEN_BIN'] = '';
      expect(parseServeFlags([]).qwenBin).toBeUndefined();
    } finally {
      if (prior === undefined) delete process.env['QWEN_RC_QWEN_BIN'];
      else process.env['QWEN_RC_QWEN_BIN'] = prior;
    }
  });

  it('keeps a bare --qwen-bin name for PATH resolution at boot', () => {
    expect(parseServeFlags(['--qwen-bin', 'qwen-dev']).qwenBin).toBe(
      'qwen-dev',
    );
  });

  it('fails fast on a --qwen-bin path that is missing or not executable', () => {
    expect(() => parseServeFlags(['--qwen-bin', '/nonexistent/qwen'])).toThrow(
      /--qwen-bin: "\/nonexistent\/qwen" does not exist/,
    );
    expect(() => parseServeFlags(['--qwen-bin', '/etc/hostname'])).toThrow(
      /--qwen-bin: .* is not executable/,
    );
    expect(() => parseServeFlags(['--qwen-bin'])).toThrow(/needs a path/);
    expect(() => parseServeFlags(['--qwen-bin', '--no-mdns'])).toThrow(
      /needs a path/,
    );
  });

  it('names the environment variable when the bad value came from it', () => {
    const prior = process.env['QWEN_RC_QWEN_BIN'];
    try {
      process.env['QWEN_RC_QWEN_BIN'] = '/nonexistent/qwen';
      expect(() => parseServeFlags([])).toThrow(
        /QWEN_RC_QWEN_BIN: "\/nonexistent\/qwen" does not exist/,
      );
    } finally {
      if (prior === undefined) delete process.env['QWEN_RC_QWEN_BIN'];
      else process.env['QWEN_RC_QWEN_BIN'] = prior;
    }
  });

  it('reads --max-attachment-bytes in both forms and from the environment (#196)', () => {
    expect(parseServeFlags(['--max-attachment-bytes', '1000'])).toMatchObject({
      maxAttachmentBytes: 1000,
    });
    expect(parseServeFlags(['--max-attachment-bytes=2000'])).toMatchObject({
      maxAttachmentBytes: 2000,
    });
    expect(parseServeFlags([]).maxAttachmentBytes).toBeUndefined();
    const prior = process.env['QWEN_RC_MAX_ATTACHMENT_BYTES'];
    try {
      process.env['QWEN_RC_MAX_ATTACHMENT_BYTES'] = '3000';
      expect(parseServeFlags([]).maxAttachmentBytes).toBe(3000);
      // The flag wins over the environment, like the other pairs.
      expect(parseServeFlags(['--max-attachment-bytes', '4000'])).toMatchObject(
        { maxAttachmentBytes: 4000 },
      );
    } finally {
      if (prior === undefined)
        delete process.env['QWEN_RC_MAX_ATTACHMENT_BYTES'];
      else process.env['QWEN_RC_MAX_ATTACHMENT_BYTES'] = prior;
    }
  });

  it('rejects a bad --max-attachment-bytes before anything is spawned (#196)', () => {
    for (const bad of ['0', '-1', 'abc', '104857601', '2.5']) {
      expect(() => parseServeFlags(['--max-attachment-bytes', bad])).toThrow(
        /--max-attachment-bytes/,
      );
    }
  });

  it('reads --wal-dir in both forms and from QWEN_RC_WAL_DIR, flag over env, and --no-wal (#174)', () => {
    expect(parseServeFlags(['--wal-dir', '/w/a'])).toMatchObject({
      walDir: '/w/a',
    });
    expect(parseServeFlags(['--wal-dir=/w/b'])).toMatchObject({
      walDir: '/w/b',
    });
    const priorDir = process.env['QWEN_RC_WAL_DIR'];
    const priorOff = process.env['QWEN_RC_NO_WAL'];
    try {
      delete process.env['QWEN_RC_WAL_DIR'];
      delete process.env['QWEN_RC_NO_WAL'];
      expect(parseServeFlags([]).walDir).toBeUndefined();
      expect(parseServeFlags([]).noWal).toBe(false);
      process.env['QWEN_RC_WAL_DIR'] = '/w/env';
      expect(parseServeFlags([]).walDir).toBe('/w/env');
      expect(parseServeFlags(['--wal-dir', '/w/flag']).walDir).toBe('/w/flag');
      expect(parseServeFlags(['--no-wal']).noWal).toBe(true);
      process.env['QWEN_RC_NO_WAL'] = '1';
      expect(parseServeFlags([]).noWal).toBe(true);
    } finally {
      if (priorDir === undefined) delete process.env['QWEN_RC_WAL_DIR'];
      else process.env['QWEN_RC_WAL_DIR'] = priorDir;
      if (priorOff === undefined) delete process.env['QWEN_RC_NO_WAL'];
      else process.env['QWEN_RC_NO_WAL'] = priorOff;
    }
    expect(() => parseServeFlags(['--wal-dir', ''])).toThrow(/--wal-dir/);
  });

  it('reads the WAL retention bounds from flags and the environment, and rejects bad ones (#174)', () => {
    expect(
      parseServeFlags(['--wal-retention-days', '3', '--wal-max-mb=64']),
    ).toMatchObject({ walRetentionDays: 3, walMaxMb: 64 });
    const priorDays = process.env['QWEN_RC_WAL_RETENTION_DAYS'];
    const priorMb = process.env['QWEN_RC_WAL_MAX_MB'];
    try {
      delete process.env['QWEN_RC_WAL_RETENTION_DAYS'];
      delete process.env['QWEN_RC_WAL_MAX_MB'];
      expect(parseServeFlags([]).walRetentionDays).toBeUndefined();
      expect(parseServeFlags([]).walMaxMb).toBeUndefined();
      process.env['QWEN_RC_WAL_RETENTION_DAYS'] = '2';
      process.env['QWEN_RC_WAL_MAX_MB'] = '100';
      expect(parseServeFlags([])).toMatchObject({
        walRetentionDays: 2,
        walMaxMb: 100,
      });
    } finally {
      if (priorDays === undefined)
        delete process.env['QWEN_RC_WAL_RETENTION_DAYS'];
      else process.env['QWEN_RC_WAL_RETENTION_DAYS'] = priorDays;
      if (priorMb === undefined) delete process.env['QWEN_RC_WAL_MAX_MB'];
      else process.env['QWEN_RC_WAL_MAX_MB'] = priorMb;
    }
    for (const bad of ['0', '-1', 'abc', '2.5']) {
      expect(() => parseServeFlags(['--wal-retention-days', bad])).toThrow(
        /--wal-retention-days/,
      );
      expect(() => parseServeFlags(['--wal-max-mb', bad])).toThrow(
        /--wal-max-mb/,
      );
    }
  });

  it('keeps 0 legal, because that is the pick a free port request', () => {
    expect(parseServeFlags(['--port', '0'])).toMatchObject({ gatewayPort: 0 });
  });

  // The bug: `Number('abc')` is NaN, which used to survive the whole boot and
  // only die at listen() with ERR_SOCKET_BAD_PORT, by which point the gateway had
  // already spawned a `qwen serve` it then abandoned on its port.
  it('rejects a non numeric port instead of carrying NaN into the boot', () => {
    expect(() => parseServeFlags(['--port', 'abc'])).toThrow(/--port/);
    expect(() => parseServeFlags(['--port', 'abc'])).toThrow(/got "abc"/);
    expect(() => parseServeFlags(['--daemon-port', '1e99'])).toThrow(
      /--daemon-port/,
    );
    expect(() => parseServeFlags(['--port', '70000'])).toThrow(/--port/);
  });
});

describe('boot daemon ownership', () => {
  it('stops the claimed daemon and clears the claim', async () => {
    const { handle, calls } = fakeHandle();
    claimBootDaemon(handle);
    expect(await stopBootOwnedDaemon(1000)).toBe(true);
    expect(calls()).toBe(1);
    // A second unwind must not stop it twice.
    expect(await stopBootOwnedDaemon(1000)).toBe(false);
    expect(calls()).toBe(1);
  });

  it('stops nothing once the signal handlers have taken the claim back', async () => {
    const { handle, calls } = fakeHandle();
    claimBootDaemon(handle);
    releaseBootDaemon();
    expect(await stopBootOwnedDaemon(1000)).toBe(false);
    expect(calls()).toBe(0);
  });

  it('survives a stop that throws, because this runs while the process is failing', async () => {
    const { handle, calls } = fakeHandle(() => {
      throw new Error('EIO on the deferred writeback');
    });
    claimBootDaemon(handle);
    expect(await stopBootOwnedDaemon(1000)).toBe(true);
    expect(calls()).toBe(1);
  });

  // A wedged daemon stop must not hold the exit hostage: without the bound this
  // await never settles and the gateway hangs instead of exiting 1.
  it('gives up on a wedged stop at the timeout', async () => {
    const { handle, calls } = fakeHandle(() => new Promise<void>(() => {}));
    claimBootDaemon(handle);
    const started = Date.now();
    expect(await stopBootOwnedDaemon(50)).toBe(true);
    expect(calls()).toBe(1);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('rejects runServe before releaseBootDaemon when gateway port fails to bind with EADDRINUSE (#479)', async () => {
    const blocker = createHttpServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      if (req.url === '/capabilities') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ v: 1, workspaceCwd: '/tmp' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([]));
    });
    await new Promise<void>((resolve) =>
      blocker.listen(0, '127.0.0.1', () => resolve()),
    );
    const occupiedPort = (blocker.address() as AddressInfo).port;
    const priorHome = process.env['HOME'];
    const priorLoopGuard = process.env['QWEN_RC_LOOP_GUARD_MS'];
    process.env['HOME'] = mkdtempSync(join(tmpdir(), 'rc-boot-479-'));
    process.env['QWEN_RC_LOOP_GUARD_MS'] = '0';
    try {
      await expect(
        runServe({
          host: '127.0.0.1',
          gatewayPort: occupiedPort,
          attachDaemonUrl: `http://127.0.0.1:${occupiedPort}`,
          attachDaemonToken: 'tok',
          noWal: true,
          noMdns: true,
          qwenBin: process.execPath,
        }),
      ).rejects.toThrow(/EADDRINUSE/);
      // Boot daemon is still claimed because releaseBootDaemon was not reached.
      expect(await stopBootOwnedDaemon(1000)).toBe(true);
    } finally {
      if (priorHome === undefined) delete process.env['HOME'];
      else process.env['HOME'] = priorHome;
      if (priorLoopGuard === undefined)
        delete process.env['QWEN_RC_LOOP_GUARD_MS'];
      else process.env['QWEN_RC_LOOP_GUARD_MS'] = priorLoopGuard;
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it('cleans up boot timers (including hostTabSweepTimer and bridgeReaper) when runServe fails before listen (#493)', async () => {
    const fakeDaemon = createHttpServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      if (req.url === '/capabilities') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ v: 1, workspaceCwd: '/tmp' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([]));
    });
    await new Promise<void>((resolve) =>
      fakeDaemon.listen(0, '127.0.0.1', () => resolve()),
    );
    const daemonPort = (fakeDaemon.address() as AddressInfo).port;
    const tempHome = mkdtempSync(join(tmpdir(), 'rc-boot-493-'));
    const rcDir = join(tempHome, '.qwen', 'rc');
    mkdirSync(rcDir, { recursive: true });
    // Write a malformed user policy so loadLayeredPolicy throws after
    // bridgeReaper, hostTabSweepTimer, startWalRetention, and startLoopGuard start.
    writeFileSync(join(rcDir, 'policy.yaml'), 'rules: [unterminated\n', 'utf8');

    const priorHome = process.env['HOME'];
    const priorLoopGuard = process.env['QWEN_RC_LOOP_GUARD_MS'];
    process.env['HOME'] = tempHome;
    process.env['QWEN_RC_LOOP_GUARD_MS'] = '5000';

    const activeIntervals = new Set<ReturnType<typeof setInterval>>();
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    const setIntervalSpy = vi
      .spyOn(globalThis, 'setInterval')
      .mockImplementation(((...args: Parameters<typeof setInterval>) => {
        const handle = origSetInterval(...args);
        activeIntervals.add(handle);
        return handle;
      }) as typeof setInterval);
    const clearIntervalSpy = vi
      .spyOn(globalThis, 'clearInterval')
      .mockImplementation(((handle?: ReturnType<typeof setInterval>) => {
        if (handle !== undefined) activeIntervals.delete(handle);
        return origClearInterval(handle);
      }) as typeof clearInterval);

    try {
      await expect(
        runServe({
          host: '127.0.0.1',
          gatewayPort: 0,
          attachDaemonUrl: `http://127.0.0.1:${daemonPort}`,
          attachDaemonToken: 'tok',
          reopenCrashedTabs: true,
          noMdns: true,
          qwenBin: process.execPath,
        }),
      ).rejects.toThrow();
      expect(setIntervalSpy).toHaveBeenCalled();
      expect(activeIntervals.size).toBe(0);
      expect(await stopBootOwnedDaemon(1000)).toBe(true);
    } finally {
      setIntervalSpy.mockRestore();
      clearIntervalSpy.mockRestore();
      for (const h of activeIntervals) origClearInterval(h);
      if (priorHome === undefined) delete process.env['HOME'];
      else process.env['HOME'] = priorHome;
      if (priorLoopGuard === undefined)
        delete process.env['QWEN_RC_LOOP_GUARD_MS'];
      else process.env['QWEN_RC_LOOP_GUARD_MS'] = priorLoopGuard;
      await new Promise<void>((resolve) => fakeDaemon.close(() => resolve()));
    }
  });
});

describe('boot daemon pool options (#203)', () => {
  it('attach mode turns off the respawn of the default workspace daemon', () => {
    const { handle } = fakeHandle();
    const attached = { ...handle, attached: true } as DaemonHandle;
    expect(bootDaemonPoolOptions(attached)).toEqual({
      respawnDefaultDaemon: false,
    });
  });

  it('a daemon this gateway spawned is respawned after it dies, and the pool may stop it once replaced', () => {
    const { handle } = fakeHandle();
    expect(bootDaemonPoolOptions(handle)).toEqual({
      respawnDefaultDaemon: true,
      stopDefaultDaemon: handle.stop,
    });
  });
});

describe('session WAL directory (#174)', () => {
  it('defaults to the rc root ~/.qwen/rc, takes --wal-dir (tilde too), and --no-wal turns it off', () => {
    // The root, not the WAL itself: segments go to <root>/wal/, so the
    // default WAL is ~/.qwen/rc/wal/ and not a doubled ~/.qwen/rc/wal/wal/.
    expect(resolveSessionWalDir({}, '/h')).toBe(join('/h', '.qwen', 'rc'));
    expect(resolveSessionWalDir({ walDir: '/x/w' }, '/h')).toBe('/x/w');
    expect(resolveSessionWalDir({ walDir: '~/w' }, '/h')).toBe(join('/h', 'w'));
    expect(
      resolveSessionWalDir({ walDir: '/x/w', noWal: true }, '/h'),
    ).toBeUndefined();
  });

  it('creates the wal subdirectory owner-only (0700), and accepts one that exists', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'rc-wal-dir-')), 'a', 'rc');
    prepareSessionWalDir(dir);
    const wal = join(dir, 'wal');
    expect(statSync(wal).isDirectory()).toBe(true);
    expect(statSync(wal).mode & 0o777).toBe(0o700);
    expect(() => prepareSessionWalDir(dir)).not.toThrow();
  });

  it('refuses a path that is not a directory before anything is spawned', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'rc-wal-dir-')), 'f');
    writeFileSync(file, 'x');
    expect(() => prepareSessionWalDir(file)).toThrow(/--wal-dir/);
  });

  it('says at boot where the WAL lives (the wal subdirectory of the root), or that it is off', () => {
    const line = formatSessionWalLine('/h/.qwen/rc');
    expect(line).toContain('session WAL: /h/.qwen/rc/wal ');
    expect(line).toContain('--wal-dir /h/.qwen/rc');
    expect(line).not.toContain('/wal/wal');
    expect(formatSessionWalLine(undefined)).toMatch(/off/);
  });
});

describe('session WAL retention (#174)', () => {
  const DAY = 86_400_000;

  it('defaults to 7 days and 512 MiB, and takes the configured bounds', () => {
    expect(resolveWalRetention({})).toEqual({
      maxAgeMs: 7 * DAY,
      maxBytes: 512 * 1024 * 1024,
    });
    expect(resolveWalRetention({ walRetentionDays: 2, walMaxMb: 10 })).toEqual({
      maxAgeMs: 2 * DAY,
      maxBytes: 10 * 1024 * 1024,
    });
  });

  it('writes one audit row for a sweep that removed something, and none for one that did not', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rc-wal-sweep-'));
    const old = 'd0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0';
    const wal = new SessionWal({ dir, sessionId: old });
    wal.append({ id: 1, v: 1, type: 'session_update', data: {} });
    wal.close();
    const now = Date.now();
    const at = new Date(now - 10 * DAY);
    for (const name of readdirSync(join(dir, 'wal'))) {
      utimesSync(join(dir, 'wal', name), at, at);
    }
    const rows: AuditEntry[] = [];
    const audit = { record: async (e: AuditEntry) => void rows.push(e) };
    const retention = { maxAgeMs: 7 * DAY, maxBytes: 512 * 1024 * 1024 };

    sweepWalDir({ dir, retention, audit, now: () => now });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: 'wal_pruned',
      detail: {
        sessionsRemoved: 1,
        removedForAge: 1,
        removedForSize: 0,
        maxAgeDays: 7,
        maxBytes: 512 * 1024 * 1024,
      },
    });
    // The audit row carries counts and bounds, never a session id or a path.
    expect(JSON.stringify(rows[0])).not.toContain(old);
    expect(JSON.stringify(rows[0])).not.toContain(dir);

    sweepWalDir({ dir, retention, audit, now: () => now });
    expect(rows).toHaveLength(1);
  });
});

describe('--reopen-crashed-tabs (#212)', () => {
  it('is off by default, on with the flag or QWEN_RC_REOPEN_CRASHED_TABS=1, and the boot line says which', () => {
    const prior = process.env['QWEN_RC_REOPEN_CRASHED_TABS'];
    try {
      delete process.env['QWEN_RC_REOPEN_CRASHED_TABS'];
      expect(parseServeFlags([]).reopenCrashedTabs).toBe(false);
      expect(parseServeFlags(['--reopen-crashed-tabs']).reopenCrashedTabs).toBe(
        true,
      );
      process.env['QWEN_RC_REOPEN_CRASHED_TABS'] = '0';
      expect(parseServeFlags([]).reopenCrashedTabs).toBe(false);
      process.env['QWEN_RC_REOPEN_CRASHED_TABS'] = '1';
      expect(parseServeFlags([]).reopenCrashedTabs).toBe(true);
    } finally {
      if (prior === undefined)
        delete process.env['QWEN_RC_REOPEN_CRASHED_TABS'];
      else process.env['QWEN_RC_REOPEN_CRASHED_TABS'] = prior;
    }
    expect(formatHostTabsLine(false)).toContain(
      '--reopen-crashed-tabs to reopen automatically',
    );
    expect(formatHostTabsLine(true)).toContain('reopened automatically once');
  });
});

describe('gateway and pooled daemon heap ceilings (#291)', () => {
  it('reads --daemon-heap-mb in both forms and from QWEN_RC_DAEMON_HEAP_MB, flag over env', () => {
    expect(parseServeFlags([]).daemonHeapMb).toBeUndefined();
    expect(parseServeFlags(['--daemon-heap-mb', '8192'])).toMatchObject({
      daemonHeapMb: 8192,
      daemonHeapMbFrom: '--daemon-heap-mb',
    });
    expect(parseServeFlags(['--daemon-heap-mb=12288'])).toMatchObject({
      daemonHeapMb: 12288,
      daemonHeapMbFrom: '--daemon-heap-mb',
    });
    process.env.QWEN_RC_DAEMON_HEAP_MB = '6144';
    expect(parseServeFlags([])).toMatchObject({
      daemonHeapMb: 6144,
      daemonHeapMbFrom: 'QWEN_RC_DAEMON_HEAP_MB',
    });
    expect(parseServeFlags(['--daemon-heap-mb', '10240']).daemonHeapMb).toBe(
      10240,
    );
  });

  it('rejects invalid --daemon-heap-mb and QWEN_RC_GATEWAY_HEAP_MB values', () => {
    expect(() => parseServeFlags(['--daemon-heap-mb', '0'])).toThrow(
      /--daemon-heap-mb: expected a positive whole number, got "0"/,
    );
    expect(() => resolveGatewayHeapMb('nope')).toThrow(
      /QWEN_RC_GATEWAY_HEAP_MB: expected a positive whole number, got "nope"/,
    );
  });

  it('builds gateway serveCmd with explicit --max-old-space-size for systemd-run', () => {
    expect(resolveGatewayHeapMb(undefined)).toBe(8192);
    expect(resolveGatewayHeapMb('12288')).toBe(12288);
    expect(buildGatewayServeCmd('/usr/bin/node', '/app/cli.js')).toEqual([
      '/usr/bin/node',
      '--max-old-space-size=8192',
      '/app/cli.js',
    ]);
    expect(buildGatewayServeCmd('/usr/bin/node', '/app/cli.js', 16384)).toEqual(
      ['/usr/bin/node', '--max-old-space-size=16384', '/app/cli.js'],
    );
  });

  it('formats the boot heap-ceiling line for both spawned and attached daemons', () => {
    expect(
      formatHeapCeilingsLine({
        gatewayHeapLimitBytes: 8240 * 1024 * 1024,
      }),
    ).toBe(
      'qwen-rc serve: heap ceiling gateway 8240 MiB (V8 heap_size_limit); pooled daemons 8192 MiB (default)',
    );
    expect(
      formatHeapCeilingsLine({
        gatewayHeapLimitBytes: 8240 * 1024 * 1024,
        daemonHeapMb: 12288,
        daemonHeapMbFrom: '--daemon-heap-mb',
      }),
    ).toBe(
      'qwen-rc serve: heap ceiling gateway 8240 MiB (V8 heap_size_limit); pooled daemons 12288 MiB (--daemon-heap-mb)',
    );
    expect(
      formatHeapCeilingsLine({
        gatewayHeapLimitBytes: 4137 * 1024 * 1024,
        attached: true,
      }),
    ).toBe(
      'qwen-rc serve: heap ceiling gateway 4137 MiB (V8 heap_size_limit); daemon attached (external)',
    );
  });
});
