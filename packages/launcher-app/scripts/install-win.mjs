/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Install or verify the unpacked Windows launcher build from WSL (issue #210).
 *
 * Usage:
 *   node scripts/install-win.mjs                   # stop, back up, copy, verify, start
 *   node scripts/install-win.mjs --check           # verify installed stamp matches fork HEAD
 *   node scripts/install-win.mjs --no-process-control --install-dir=/tmp/test
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const EXE_NAME = 'Qwen Remote Launcher.exe';
const INSTALL_BASENAME = 'QwenRemoteLauncher';
// Interactive logon task that starts the tray app in Session 1 detached from
// any WSL/terminal Job Object (#338).
const DEFAULT_SCHEDULED_TASK = 'qwen-rc gateway';
// Non-interactive WSL shells frequently omit Windows System32 / PowerShell
// directories from $PATH, causing bare *.exe lookups to fail ENOENT (#327).
const WIN_TOOL_FALLBACKS = {
  'cmd.exe': '/mnt/c/Windows/System32/cmd.exe',
  'taskkill.exe': '/mnt/c/Windows/System32/taskkill.exe',
  'tasklist.exe': '/mnt/c/Windows/System32/tasklist.exe',
  'schtasks.exe': '/mnt/c/Windows/System32/schtasks.exe',
  'powershell.exe':
    '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe',
};
// Windows releases the exe's file locks some time after taskkill /F returns, so
// the rename below would otherwise hit EACCES on the first attempt (#300).
const LAUNCHER_STOP_TIMEOUT_MS = 15_000;
const LAUNCHER_STOP_POLL_MS = 250;

function isEnoent(err) {
  return Boolean(err && typeof err === 'object' && err.code === 'ENOENT');
}

function resolveWinTool(
  name,
  fallbackPath = WIN_TOOL_FALLBACKS[name],
  { envPath = process.env['PATH'] ?? '', exists = fs.existsSync } = {},
) {
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    if (exists(path.join(dir, name))) {
      return name;
    }
  }
  if (fallbackPath && exists(fallbackPath)) {
    return fallbackPath;
  }
  return name;
}

function runWinTool(
  name,
  args,
  execOpts,
  {
    run = execFileSync,
    fallbackPath = WIN_TOOL_FALLBACKS[name],
    exists = fs.existsSync,
  } = {},
) {
  try {
    return run(name, args, execOpts);
  } catch (err) {
    if (isEnoent(err)) {
      const resolved = resolveWinTool(name, fallbackPath, {
        envPath: '',
        exists,
      });
      if (resolved !== name) {
        return run(resolved, args, execOpts);
      }
    }
    throw err;
  }
}

function flag(name, fallback = undefined) {
  const prefix = `--${name}=`;
  const found = process.argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : fallback;
}

function commitsMatch(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const la = a.trim().toLowerCase();
  const lb = b.trim().toLowerCase();
  if (!/^[0-9a-f]{7,40}$/.test(la) || !/^[0-9a-f]{7,40}$/.test(lb)) {
    return false;
  }
  return la.startsWith(lb) || lb.startsWith(la);
}

function readForkCommit() {
  const override = flag('expected-commit');
  if (override) return override.trim();
  try {
    const out = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out || 'unknown';
  } catch {
    return 'unknown';
  }
}

function resolveInstallDir() {
  const explicit =
    flag('install-dir') ?? process.env['QWEN_LAUNCHER_WIN_INSTALL_DIR'];
  if (explicit) return path.resolve(explicit);

  try {
    const winLocalAppData = runWinTool(
      'cmd.exe',
      ['/d', '/c', 'echo %LOCALAPPDATA%'],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    )
      .replace(/\r/g, '')
      .trim();
    if (winLocalAppData && !winLocalAppData.includes('%LOCALAPPDATA%')) {
      const wslLocalAppData = execFileSync('wslpath', ['-u', winLocalAppData], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (wslLocalAppData) {
        return path.join(wslLocalAppData, 'Programs', INSTALL_BASENAME);
      }
    }
  } catch {
    // Fall back to scanning /mnt/c/Users below.
  }

  const usersRoot = '/mnt/c/Users';
  if (fs.existsSync(usersRoot)) {
    for (const entry of fs.readdirSync(usersRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (
        ['Public', 'Default', 'Default User', 'All Users'].includes(entry.name)
      ) {
        continue;
      }
      const candidate = path.join(
        usersRoot,
        entry.name,
        'AppData',
        'Local',
        'Programs',
        INSTALL_BASENAME,
      );
      if (fs.existsSync(candidate)) return candidate;
    }
  }

  throw new Error(
    'Could not locate Windows %LOCALAPPDATA%\\Programs\\QwenRemoteLauncher; pass --install-dir=<path> or set QWEN_LAUNCHER_WIN_INSTALL_DIR.',
  );
}

function readStampFile(dir) {
  const stampPath = path.join(dir, 'resources', 'build-stamp.json');
  if (!fs.existsSync(stampPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(stampPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      commit: typeof parsed.commit === 'string' ? parsed.commit : 'unknown',
      builtAt: typeof parsed.builtAt === 'string' ? parsed.builtAt : 'unknown',
    };
  } catch {
    return null;
  }
}

function checkInstalled(installDir, expectedCommit) {
  const exePath = path.join(installDir, EXE_NAME);
  if (!fs.existsSync(exePath)) {
    return {
      ok: false,
      message: `launcher-app check failed: ${exePath} does not exist`,
    };
  }
  const stamp = readStampFile(installDir);
  if (!stamp) {
    return {
      ok: false,
      message:
        `launcher-app check failed: ${path.join(installDir, 'resources', 'build-stamp.json')} is missing ` +
        `(installed copy predates #210; fork HEAD is ${expectedCommit}). Run: npm --prefix packages/launcher-app run install:win`,
    };
  }
  if (
    expectedCommit !== 'unknown' &&
    !commitsMatch(stamp.commit, expectedCommit)
  ) {
    return {
      ok: false,
      message:
        `launcher-app check failed: installed launcher at ${installDir} is at ${stamp.commit} (built ${stamp.builtAt}), ` +
        `but fork HEAD is ${expectedCommit}. Run: npm --prefix packages/launcher-app run install:win`,
    };
  }
  return {
    ok: true,
    message: `launcher-app check ok: ${installDir} matches fork (${stamp.commit}, built ${stamp.builtAt})`,
  };
}

function backupSuffix(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return [
    now.getUTCFullYear(),
    pad(now.getUTCMonth() + 1),
    pad(now.getUTCDate()),
    '-',
    pad(now.getUTCHours()),
    pad(now.getUTCMinutes()),
    pad(now.getUTCSeconds()),
  ].join('');
}

function sleepSync(ms, wait = Atomics.wait) {
  wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isLauncherRunning({
  run = execFileSync,
  exeName = EXE_NAME,
  exists = fs.existsSync,
} = {}) {
  let out;
  try {
    out = runWinTool(
      'tasklist.exe',
      ['/FI', `IMAGENAME eq ${exeName}`, '/NH'],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      },
      { run, exists },
    );
  } catch {
    // No tasklist.exe means no Windows process to wait for.
    return false;
  }
  return String(out).toLowerCase().includes(exeName.toLowerCase());
}

function waitForLauncherExit({
  isRunning = isLauncherRunning,
  sleep = sleepSync,
  deadlineMs = LAUNCHER_STOP_TIMEOUT_MS,
  pollMs = LAUNCHER_STOP_POLL_MS,
  now = Date.now,
} = {}) {
  const deadline = now() + deadlineMs;
  while (isRunning({ now })) {
    if (now() >= deadline) {
      throw new Error(
        `taskkill /F did not clear "${EXE_NAME}" within ${deadlineMs}ms, so ` +
          `${INSTALL_BASENAME} is still locked and the backup rename would fail ` +
          `EACCES (#300). Close the launcher and re-run.`,
      );
    }
    sleep(pollMs);
  }
}

function stopRunningLauncher({
  kill = execFileSync,
  wait = waitForLauncherExit,
  exists = fs.existsSync,
  warn = console.warn,
} = {}) {
  try {
    runWinTool(
      'taskkill.exe',
      ['/IM', EXE_NAME, '/F'],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
      },
      { run: kill, exists },
    );
  } catch (err) {
    if (isEnoent(err)) {
      warn(
        `warning: taskkill.exe was not found on PATH or at ${WIN_TOOL_FALLBACKS['taskkill.exe']} (ENOENT); ` +
          `"${EXE_NAME}" could not be stopped automatically and may lock ${INSTALL_BASENAME}.`,
      );
    }
    // Exit code 128 when not running is normal.
  }
  wait();
}

function startInstalledLauncher(
  installDir,
  { run = execFileSync, exists = fs.existsSync, scheduledTask } = {},
) {
  const rawTask =
    scheduledTask !== undefined
      ? scheduledTask
      : (flag('scheduled-task') ??
        process.env['QWEN_LAUNCHER_WIN_TASK'] ??
        DEFAULT_SCHEDULED_TASK);
  const taskName = typeof rawTask === 'string' ? rawTask.trim() : '';
  if (
    taskName &&
    taskName.toLowerCase() !== 'none' &&
    taskName.toLowerCase() !== 'false'
  ) {
    try {
      runWinTool(
        'schtasks.exe',
        ['/Run', '/TN', taskName],
        { stdio: ['ignore', 'pipe', 'pipe'] },
        { run, exists },
      );
      return { method: 'scheduled-task', taskName };
    } catch {
      // Task may not exist on a fresh dev machine; fall back to direct launch.
    }
  }

  const exeWslPath = path.join(installDir, EXE_NAME);
  const winExePath = run('wslpath', ['-w', exeWslPath], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  const escaped = winExePath.replace(/'/g, "''");
  runWinTool(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Start-Process -FilePath '${escaped}' -ArgumentList '--hidden'`,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
    { run, exists },
  );
  return { method: 'direct', exePath: winExePath };
}

function main() {
  const checkOnly = process.argv.includes('--check');
  const noProcessControl = process.argv.includes('--no-process-control');
  const expectedCommit = readForkCommit();
  const installDir = resolveInstallDir();

  if (checkOnly) {
    const verdict = checkInstalled(installDir, expectedCommit);
    if (!verdict.ok) {
      console.error(verdict.message);
      process.exit(1);
    }
    console.log(verdict.message);
    process.exit(0);
  }

  const unpackedDir = path.resolve(
    flag('unpacked-dir', path.join(root, 'release', 'win-unpacked')),
  );
  const unpackedCheck = checkInstalled(unpackedDir, expectedCommit);
  if (!unpackedCheck.ok) {
    console.error(
      `Refusing to install invalid unpacked build from ${unpackedDir}: ${unpackedCheck.message}`,
    );
    process.exit(1);
  }

  if (!noProcessControl) {
    stopRunningLauncher();
  }

  fs.mkdirSync(path.dirname(installDir), { recursive: true });
  if (fs.existsSync(installDir)) {
    const backup = `${installDir}.bak-${backupSuffix()}`;
    fs.renameSync(installDir, backup);
    console.log(`backed up previous install to ${backup}`);
  }

  fs.cpSync(unpackedDir, installDir, { recursive: true });

  const postCheck = checkInstalled(installDir, expectedCommit);
  if (!postCheck.ok) {
    console.error(postCheck.message);
    process.exit(1);
  }
  console.log(postCheck.message);

  if (!noProcessControl && !process.argv.includes('--no-start')) {
    const launched = startInstalledLauncher(installDir);
    if (launched.method === 'scheduled-task') {
      console.log(
        `triggered scheduled task "${launched.taskName}" to start ${EXE_NAME} in interactive Session 1`,
      );
    } else {
      console.log(`started ${EXE_NAME} from ${installDir}`);
    }
  }
}

export {
  EXE_NAME,
  DEFAULT_SCHEDULED_TASK,
  LAUNCHER_STOP_TIMEOUT_MS,
  LAUNCHER_STOP_POLL_MS,
  WIN_TOOL_FALLBACKS,
  resolveWinTool,
  runWinTool,
  isLauncherRunning,
  waitForLauncherExit,
  stopRunningLauncher,
  startInstalledLauncher,
};

// Imported by installWin.test.ts for the #300 stop-wait cases, and run directly
// by `npm run install:win` / `check:install:win`.
if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
