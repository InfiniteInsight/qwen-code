/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const scriptPath = path.resolve(here, '../../scripts/install-win.mjs');
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

function plantUnpacked(dir: string, commit: string, builtAt: string): void {
  fs.mkdirSync(path.join(dir, 'resources'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'Qwen Remote Launcher.exe'), 'fake-exe');
  fs.writeFileSync(
    path.join(dir, 'resources', 'build-stamp.json'),
    JSON.stringify({ commit, builtAt }, null, 2),
  );
}

describe('scripts/install-win.mjs (#210)', () => {
  it('backs up an existing drifted install, copies win-unpacked, and passes --check', () => {
    const base = makeTempDir('launcher-install-210-');
    const unpacked = path.join(base, 'win-unpacked');
    const installDir = path.join(base, 'QwenRemoteLauncher');

    // Existing pre-#210 install with no build-stamp.json -> --check fails.
    fs.mkdirSync(path.join(installDir, 'resources'), { recursive: true });
    fs.writeFileSync(path.join(installDir, 'Qwen Remote Launcher.exe'), 'old');

    let failedMsg = '';
    try {
      execFileSync(
        process.execPath,
        [
          scriptPath,
          '--check',
          `--install-dir=${installDir}`,
          '--expected-commit=abc1234567',
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
    } catch (err) {
      failedMsg = String((err as { stderr?: string }).stderr ?? '');
    }
    expect(failedMsg).toContain('predates #210');

    // Fresh unpacked build -> install backs up old dir and installs new one.
    plantUnpacked(unpacked, 'abc1234567', '2026-11-16T14:00:00.000Z');
    const installOut = execFileSync(
      process.execPath,
      [
        scriptPath,
        '--no-process-control',
        `--unpacked-dir=${unpacked}`,
        `--install-dir=${installDir}`,
        '--expected-commit=abc1234567',
      ],
      { encoding: 'utf8' },
    );
    expect(installOut).toContain('backed up previous install to');
    expect(installOut).toContain('matches fork (abc1234567');

    const entries = fs.readdirSync(base);
    expect(entries.some((e) => e.startsWith('QwenRemoteLauncher.bak-'))).toBe(
      true,
    );

    // --check passes on matching commit and fails when fork advances.
    const checkOk = execFileSync(
      process.execPath,
      [
        scriptPath,
        '--check',
        `--install-dir=${installDir}`,
        '--expected-commit=abc1234',
      ],
      { encoding: 'utf8' },
    );
    expect(checkOk).toContain('launcher-app check ok');

    let driftedMsg = '';
    try {
      execFileSync(
        process.execPath,
        [
          scriptPath,
          '--check',
          `--install-dir=${installDir}`,
          '--expected-commit=def9876543',
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
    } catch (err) {
      driftedMsg = String((err as { stderr?: string }).stderr ?? '');
    }
    expect(driftedMsg).toContain('is at abc1234567');
    expect(driftedMsg).toContain('fork HEAD is def9876543');
  });
});

const scriptUrl = new URL('../../scripts/install-win.mjs', import.meta.url)
  .href;

type InstallWinModule = {
  EXE_NAME: string;
  DEFAULT_SCHEDULED_TASK: string;
  LAUNCHER_STOP_TIMEOUT_MS: number;
  LAUNCHER_STOP_POLL_MS: number;
  WIN_TOOL_FALLBACKS: Record<string, string>;
  resolveWinTool: (
    name: string,
    fallbackPath?: string,
    opts?: {
      envPath?: string;
      exists?: (candidate: string) => boolean;
    },
  ) => string;
  runWinTool: (
    name: string,
    args: string[],
    execOpts?: Record<string, unknown>,
    opts?: {
      run?: (...args: unknown[]) => unknown;
      fallbackPath?: string;
      exists?: (candidate: string) => boolean;
    },
  ) => unknown;
  isLauncherRunning: (opts?: {
    run?: (...args: unknown[]) => string;
    exeName?: string;
    exists?: (candidate: string) => boolean;
  }) => boolean;
  waitForLauncherExit: (opts?: {
    isRunning?: (o: { now: () => number }) => boolean;
    sleep?: (ms: number) => void;
    deadlineMs?: number;
    pollMs?: number;
    now?: () => number;
  }) => void;
  stopRunningLauncher: (opts?: {
    kill?: (...args: unknown[]) => unknown;
    wait?: () => void;
    exists?: (candidate: string) => boolean;
    warn?: (message: string) => void;
  }) => void;
  startInstalledLauncher: (
    installDir: string,
    opts?: {
      run?: (...args: unknown[]) => string;
      exists?: (candidate: string) => boolean;
      scheduledTask?: string;
    },
  ) => {
    method: 'scheduled-task' | 'direct';
    taskName?: string;
    exePath?: string;
  };
};

// Non-literal specifier: tsc does not resolve it, so the untyped .mjs stays out
// of `npm run typecheck` (tsconfig includes only src/).
async function loadInstallWin(): Promise<InstallWinModule> {
  return (await import(scriptUrl)) as InstallWinModule;
}

describe('scripts/install-win.mjs stop wait (#300)', () => {
  it('returns only once tasklist stops reporting the exe', async () => {
    const m = await loadInstallWin();
    let polls = 0;
    const sleeps: number[] = [];
    m.waitForLauncherExit({
      isRunning: () => {
        polls += 1;
        return polls <= 2;
      },
      sleep: (ms) => {
        sleeps.push(ms);
      },
      now: () => 0,
      deadlineMs: 10_000,
      pollMs: 250,
    });
    expect(polls).toBe(3);
    expect(sleeps).toEqual([250, 250]);
  });

  it('names the locked exe and EACCES when taskkill never clears it', async () => {
    const m = await loadInstallWin();
    let elapsed = 0;
    let message = '';
    try {
      m.waitForLauncherExit({
        isRunning: () => true,
        sleep: () => {
          elapsed += 250;
        },
        now: () => elapsed,
        deadlineMs: 1_000,
        pollMs: 250,
      });
    } catch (err) {
      message = String((err as Error).message);
    }
    expect(message).toContain('Qwen Remote Launcher.exe');
    expect(message).toContain('within 1000ms');
    expect(message).toContain('EACCES');
    expect(elapsed).toBe(1000);
  });

  it('kills then waits exactly once, even when taskkill exits 128', async () => {
    const m = await loadInstallWin();
    const killArgs: unknown[][] = [];
    let waits = 0;
    m.stopRunningLauncher({
      kill: (cmd, args) => {
        killArgs.push([cmd, ...(args as string[])]);
        throw Object.assign(new Error('not found'), { status: 128 });
      },
      wait: () => {
        waits += 1;
      },
    });
    expect(killArgs).toEqual([
      ['taskkill.exe', '/IM', 'Qwen Remote Launcher.exe', '/F'],
    ]);
    expect(waits).toBe(1);
  });

  it('reads tasklist case-insensitively and treats a missing tool as stopped', async () => {
    const m = await loadInstallWin();
    expect(
      m.isLauncherRunning({
        run: () => '"Qwen Remote Launcher.exe","1234","Console"',
      }),
    ).toBe(true);
    expect(
      m.isLauncherRunning({ run: () => 'INFO: No Tasks are running.' }),
    ).toBe(false);
    expect(
      m.isLauncherRunning({
        run: () => {
          throw new Error('spawn tasklist.exe ENOENT');
        },
      }),
    ).toBe(false);
  });
});

describe('scripts/install-win.mjs WSL System32 PATH fallback (#327)', () => {
  it('resolves bare name when found on PATH, otherwise falls back to System32/PowerShell path when present', async () => {
    const m = await loadInstallWin();

    expect(
      m.resolveWinTool('taskkill.exe', '/mnt/c/Windows/System32/taskkill.exe', {
        envPath: '/usr/bin:/mnt/c/Windows/System32',
        exists: (p) => p === '/mnt/c/Windows/System32/taskkill.exe',
      }),
    ).toBe('taskkill.exe');

    expect(
      m.resolveWinTool('taskkill.exe', '/mnt/c/Windows/System32/taskkill.exe', {
        envPath: '/usr/local/bin:/usr/bin',
        exists: (p) => p === '/mnt/c/Windows/System32/taskkill.exe',
      }),
    ).toBe('/mnt/c/Windows/System32/taskkill.exe');

    expect(
      m.resolveWinTool('powershell.exe', undefined, {
        envPath: '/usr/bin',
        exists: (p) =>
          p === '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe',
      }),
    ).toBe('/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe');

    expect(
      m.resolveWinTool('taskkill.exe', '/mnt/c/Windows/System32/taskkill.exe', {
        envPath: '/usr/bin',
        exists: () => false,
      }),
    ).toBe('taskkill.exe');
  });

  it('retries isLauncherRunning with /mnt/c/Windows/System32/tasklist.exe on ENOENT', async () => {
    const m = await loadInstallWin();
    const calls: string[] = [];
    const running = m.isLauncherRunning({
      exists: (p) => p === '/mnt/c/Windows/System32/tasklist.exe',
      run: (cmd) => {
        calls.push(String(cmd));
        if (cmd === 'tasklist.exe') {
          throw Object.assign(new Error('spawn tasklist.exe ENOENT'), {
            code: 'ENOENT',
          });
        }
        return '"Qwen Remote Launcher.exe","4321","Console"';
      },
    });
    expect(running).toBe(true);
    expect(calls).toEqual([
      'tasklist.exe',
      '/mnt/c/Windows/System32/tasklist.exe',
    ]);
  });

  it('retries stopRunningLauncher with /mnt/c/Windows/System32/taskkill.exe on ENOENT without warning when fallback succeeds', async () => {
    const m = await loadInstallWin();
    const calls: unknown[][] = [];
    const warnings: string[] = [];
    let waits = 0;

    m.stopRunningLauncher({
      exists: (p) => p === '/mnt/c/Windows/System32/taskkill.exe',
      kill: (cmd, args) => {
        calls.push([cmd, ...(args as string[])]);
        if (cmd === 'taskkill.exe') {
          throw Object.assign(new Error('spawn taskkill.exe ENOENT'), {
            code: 'ENOENT',
          });
        }
        return '';
      },
      wait: () => {
        waits += 1;
      },
      warn: (msg) => {
        warnings.push(msg);
      },
    });

    expect(calls).toEqual([
      ['taskkill.exe', '/IM', 'Qwen Remote Launcher.exe', '/F'],
      [
        '/mnt/c/Windows/System32/taskkill.exe',
        '/IM',
        'Qwen Remote Launcher.exe',
        '/F',
      ],
    ]);
    expect(warnings).toEqual([]);
    expect(waits).toBe(1);
  });

  it('logs a warning instead of silently swallowing ENOENT when taskkill.exe is unavailable', async () => {
    const m = await loadInstallWin();
    const warnings: string[] = [];
    let waits = 0;

    m.stopRunningLauncher({
      exists: () => false,
      kill: () => {
        throw Object.assign(new Error('spawn taskkill.exe ENOENT'), {
          code: 'ENOENT',
        });
      },
      wait: () => {
        waits += 1;
      },
      warn: (msg) => {
        warnings.push(msg);
      },
    });

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('taskkill.exe');
    expect(warnings[0]).toContain('ENOENT');
    expect(waits).toBe(1);
  });

  it('triggers the interactive scheduled task via schtasks.exe (with System32 fallback) to stay in Session 1 (#338)', async () => {
    const m = await loadInstallWin();
    const calls: unknown[][] = [];

    const launched = m.startInstalledLauncher(
      '/mnt/c/Users/evan/AppData/Local/Programs/QwenRemoteLauncher',
      {
        exists: (p) => p === '/mnt/c/Windows/System32/schtasks.exe',
        run: (cmd, args) => {
          calls.push([cmd, ...(args as string[])]);
          if (cmd === 'schtasks.exe') {
            throw Object.assign(new Error('spawn schtasks.exe ENOENT'), {
              code: 'ENOENT',
            });
          }
          return 'SUCCESS: Attempted to run the scheduled task "qwen-rc gateway".';
        },
      },
    );

    expect(launched).toEqual({
      method: 'scheduled-task',
      taskName: m.DEFAULT_SCHEDULED_TASK,
    });
    expect(calls).toEqual([
      ['schtasks.exe', '/Run', '/TN', 'qwen-rc gateway'],
      [
        '/mnt/c/Windows/System32/schtasks.exe',
        '/Run',
        '/TN',
        'qwen-rc gateway',
      ],
    ]);
  });

  it('falls back to WindowsPowerShell Start-Process --hidden when the scheduled task is absent (#327, #338)', async () => {
    const m = await loadInstallWin();
    const calls: string[] = [];

    const launched = m.startInstalledLauncher(
      '/mnt/c/Users/evan/AppData/Local/Programs/QwenRemoteLauncher',
      {
        exists: (p) =>
          p === '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe',
        run: (cmd) => {
          calls.push(String(cmd));
          if (cmd === 'schtasks.exe') {
            throw Object.assign(
              new Error('ERROR: The system cannot find the file specified.'),
              {
                status: 1,
              },
            );
          }
          if (cmd === 'wslpath') {
            return 'C:\\Users\\evan\\AppData\\Local\\Programs\\QwenRemoteLauncher\\Qwen Remote Launcher.exe\n';
          }
          if (cmd === 'powershell.exe') {
            throw Object.assign(new Error('spawn powershell.exe ENOENT'), {
              code: 'ENOENT',
            });
          }
          return '';
        },
      },
    );

    expect(launched.method).toBe('direct');
    expect(calls).toEqual([
      'schtasks.exe',
      'wslpath',
      'powershell.exe',
      '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe',
    ]);
  });
});
