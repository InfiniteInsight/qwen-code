/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes } from 'node:crypto';
import { spawn, type SpawnOptions } from 'node:child_process';
import { DaemonClient } from '@qwen-code/sdk';

/**
 * Default V8 old-space heap ceiling (in MiB) for the gateway and for spawned
 * `qwen serve` daemons (#291). Unflagged 64-bit Node defaults to ~4 GiB
 * (`heap_size_limit` ~4137 MiB), which both the gateway main process and
 * pooled `qwen serve` daemons hit under multi-session load on a 78 GiB host.
 */
export const DEFAULT_GATEWAY_HEAP_MB = 8192;
export const DEFAULT_DAEMON_HEAP_MB = 8192;

export interface SpawnedDaemon {
  baseUrl: string;
  token: string | undefined;
  /**
   * Signal the daemon process. Defaults to `SIGTERM`; `stop()` escalates to
   * `SIGKILL` if the process ignores `SIGTERM` (e.g. mid-turn).
   */
  kill: (signal?: NodeJS.Signals) => void;
  /**
   * Optional: settles (resolves - never rejects, to avoid stray unhandled
   * rejections) when the child terminates, carrying a human-readable reason.
   * `startDaemon` races this against the health poll so a daemon that crashes
   * at startup fails fast with the REAL cause (`spawn ENOENT`, `exited code 1:
   * <stderr>`) instead of a generic "did not become healthy" timeout - the gap
   * that made a supervisor crash look like a "WSL timeout".
   */
  whenExited?: Promise<DaemonExit>;
}

export interface DaemonExit {
  /** Human-readable reason the daemon process ended (for diagnostics). */
  reason: string;
  /** Exit code, when the process exited with a code (absent/undefined on a
   * signal kill or a spawn failure; injected spawners may omit both). */
  code?: number | null;
  /** Signal name, when the process was killed by a signal. */
  signal?: NodeJS.Signals | null;
}

export interface StartDaemonOptions {
  /** qwen binary to launch; defaults to "qwen" on PATH. */
  qwenBin?: string;
  /** Loopback port for the daemon; 0 = ephemeral (default). */
  port?: number;
  /** Override how the daemon process is launched (tests inject a stub). */
  spawner?: (token: string) => SpawnedDaemon;
  /** Health-poll budget in ms (default 10000). */
  readyTimeoutMs?: number;
  /**
   * Grace period in ms between `SIGTERM` and the escalation `SIGKILL` in
   * `stop()` (default 3000). A daemon running a turn may ignore `SIGTERM`;
   * after this window `stop()` force-kills so no daemon is leaked.
   */
  stopGraceMs?: number;
  /**
   * Attach to an ALREADY-RUNNING daemon instead of spawning one (the handoff
   * Phase-1 path: a terminal session's `qwen serve` that the gateway shares, so
   * mobile clients see the SAME sessions). When set, no process is spawned and
   * `stop()` is a NO-OP - the gateway never kills a daemon it did not start.
   * `url` is the daemon's base URL; `token` its `QWEN_SERVER_TOKEN`.
   */
  attach?: { url: string; token: string };
  /**
   * Bind the spawned `qwen serve` to a specific project workspace (`--workspace
   * <cwd>`), used by the `DaemonPool`'s per-workspace spawner (add-
   * multi-workspace-daemon-pool). Undefined → the daemon binds to its own
   * process cwd (the boot daemon's default, unchanged).
   */
  workspaceCwd?: string;
  /**
   * The gateway's own `--max-attachment-bytes`. Handed to the spawned daemon
   * as `QWEN_SESSION_ATTACHMENT_MAX_ITEM_BYTES` so one flag controls the whole
   * upload path. Unset leaves whatever the daemon would inherit untouched.
   */
  maxAttachmentBytes?: number;
  /**
   * V8 old-space heap ceiling in MiB passed to spawned `qwen serve` daemons
   * via `NODE_OPTIONS=--max-old-space-size=<mb>` (#291). Defaults to
   * `DEFAULT_DAEMON_HEAP_MB` (8192). Works across `node` binaries, shebang
   * scripts, and bash shims (`qwen-fork`); `qwen serve` scrubs inherited
   * `NODE_OPTIONS` after boot so ACP children and tool subprocesses do not
   * inherit the daemon's ceiling.
   */
  daemonHeapMb?: number;
}

export interface DaemonHandle {
  daemon: DaemonClient;
  stop: (opts?: { force?: boolean }) => Promise<void>;
  /** True when attached to an externally-managed daemon (`stop()` is a no-op). */
  attached: boolean;
  /**
   * Settles (resolves - never rejects) when the spawned daemon process
   * terminates, carrying code/signal (add-mid-turn-recovery: the pool wires
   * this into its death detection). Undefined in attach mode - the gateway
   * does not own the lifecycle of a daemon it did not start.
   */
  whenExited?: Promise<DaemonExit>;
  /**
   * Loopback base URL this handle talks to. The host-terminal launcher
   * (issue #49) hands it to a terminal that attaches to the same daemon.
   */
  url: string;
  /**
   * The daemon's `QWEN_SERVER_TOKEN`. Undefined when the daemon was reached
   * without one (attach mode against a tokenless daemon) or an injected
   * spawner omitted it - callers that must authenticate a new client treat
   * that as unavailable rather than guessing.
   */
  token: string | undefined;
}

/**
 * Build the argv for `qwen serve`. Extracted as a pure function so the exact
 * flag names (which `qwen serve` validates with yargs `.strict()`) are unit
 * tested - a wrong flag would otherwise only fail at real-process spawn time,
 * which no hermetic test exercises.
 */
export function buildServeArgs(port: number, workspaceCwd?: string): string[] {
  // The daemon defines `--hostname` (NOT `--host`) and `--port`; under
  // `.strict()` an unknown flag aborts startup. See packages/cli/src/commands/serve.ts.
  const args = [
    'serve',
    '--hostname',
    '127.0.0.1',
    '--port',
    String(port),
    '--require-auth',
  ];
  if (workspaceCwd) args.push('--workspace', workspaceCwd);
  return args;
}

/**
 * Return `NODE_OPTIONS` with any prior `--max-old-space-size` /
 * `--max_old_space_size` token replaced by `--max-old-space-size=<heapMb>`,
 * preserving unrelated options (#291).
 */
export function withNodeMaxOldSpaceSize(
  existingNodeOptions: string | undefined,
  heapMb: number,
): string {
  const stripped = (existingNodeOptions ?? '')
    .replace(/--max[-_]old[-_]space[-_]size(?:=\S+|\s+\S+)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const flag = `--max-old-space-size=${heapMb}`;
  return stripped ? `${stripped} ${flag}` : flag;
}

/**
 * The environment a spawned daemon runs with: the gateway's own, the daemon
 * token, an explicit V8 old-space ceiling (#291), and (when the gateway has a
 * configured attachment limit) that limit as the daemon's per-attachment cap.
 */
export function buildDaemonEnv(
  base: NodeJS.ProcessEnv,
  token: string,
  maxAttachmentBytes?: number,
  daemonHeapMb: number = DEFAULT_DAEMON_HEAP_MB,
): NodeJS.ProcessEnv {
  return {
    ...base,
    QWEN_SERVER_TOKEN: token,
    ...(maxAttachmentBytes !== undefined
      ? { QWEN_SESSION_ATTACHMENT_MAX_ITEM_BYTES: String(maxAttachmentBytes) }
      : {}),
    ...(daemonHeapMb > 0
      ? {
          NODE_OPTIONS: withNodeMaxOldSpaceSize(
            base['NODE_OPTIONS'],
            daemonHeapMb,
          ),
        }
      : {}),
  };
}

/** Default spawner: launch `qwen serve` on loopback with QWEN_SERVER_TOKEN. */
function defaultSpawner(
  token: string,
  qwenBin: string,
  port: number,
  workspaceCwd?: string,
  maxAttachmentBytes?: number,
  daemonHeapMb?: number,
): SpawnedDaemon {
  // Ephemeral-port (0) read-back from the daemon's stdout is not implemented;
  // polling http://127.0.0.1:0 would never connect. Fail loudly instead of
  // silently hanging until the health timeout.
  if (port === 0) {
    throw new Error(
      'startDaemon: a non-zero port is required when spawning the daemon ' +
        '(ephemeral-port read-back is not implemented). Pass { port } or { spawner }.',
    );
  }
  // Pipe (not inherit) stdout/stderr so we can BOTH preserve the daemon's
  // console output AND capture a stderr tail to explain a startup crash. With
  // `inherit` the child's failure reason is printed but unreachable in-process,
  // so a crash is indistinguishable from a hang.
  //
  // `detached: true` puts the child in its OWN process group so we can reap the
  // whole subtree with `process.kill(-pid, …)`. This is essential because the
  // `qwen` entry (`cli-entry.js`) `spawnSync`s the real `cli.js` - the daemon is
  // a GRANDCHILD. Signalling only the tracked child (the shim) orphans the
  // daemon, which reparents to init and survives. Group-kill reaches both. We do
  // NOT `unref()` - we keep tracking the child.
  const spawnOpts: SpawnOptions = {
    env: buildDaemonEnv(
      process.env,
      token,
      maxAttachmentBytes,
      daemonHeapMb ?? DEFAULT_DAEMON_HEAP_MB,
    ),
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
    ...(workspaceCwd && { cwd: workspaceCwd }),
  };
  const child = spawn(qwenBin, buildServeArgs(port, workspaceCwd), spawnOpts);

  const TAIL_MAX = 4000;
  let stderrTail = '';
  child.stdout?.on('data', (chunk: Buffer) => process.stdout.write(chunk));
  child.stderr?.on('data', (chunk: Buffer) => {
    process.stderr.write(chunk);
    stderrTail = (stderrTail + chunk.toString()).slice(-TAIL_MAX);
  });

  // Signal the daemon's whole process group; fall back to the bare child.
  const killGroup = (signal: NodeJS.Signals = 'SIGTERM') => {
    if (child.pid !== undefined) {
      try {
        process.kill(-child.pid, signal);
        return;
      } catch {
        /* group gone or unsupported - fall through */
      }
    }
    try {
      child.kill(signal);
    } catch {
      /* already gone */
    }
  };

  // True only when EVERY process in the group is gone (signal 0 = liveness
  // probe). The grandchild daemon can outlive the shim, so the shim's `exit`
  // event alone does NOT mean the daemon died.
  const groupGone = (): boolean => {
    if (child.pid === undefined) return true;
    try {
      process.kill(-child.pid, 0);
      return false;
    } catch {
      return true;
    }
  };

  let settled = false;
  const whenExited = new Promise<DaemonExit>((resolve) => {
    const finish = (
      reason: string,
      code: number | null = null,
      signal: NodeJS.Signals | null = null,
    ) => {
      if (settled) return;
      settled = true;
      resolve({ reason, code, signal });
    };
    child.on('error', (err: Error) =>
      // e.g. ENOENT when `qwen` is not on PATH.
      finish(`failed to spawn "${qwenBin}": ${err.message}`),
    );
    child.on('exit', (code, signal) => {
      const how = signal ? `signal ${signal}` : `code ${code}`;
      const tail = stderrTail.trim();
      const where = workspaceCwd ? ` [workspace=${workspaceCwd}]` : '';
      const reason =
        `"${qwenBin} serve"${where} exited with ${how}` +
        (tail ? `: ${tail.slice(-500)}` : '');
      // The shim exited; the daemon grandchild (or an orphaned MCP/tool
      // descendant after an unexpected daemon crash) may linger. Reap any
      // surviving group members after a short grace window and bound the wait
      // so `whenExited` can never hang forever on an orphaned descendant.
      const exitedAt = Date.now();
      let sentSigterm = false;
      let sentSigkill = false;
      const waitGroup = () => {
        if (groupGone()) {
          finish(reason, code, signal);
          return;
        }
        const elapsed = Date.now() - exitedAt;
        if (!sentSigterm && elapsed >= 200) {
          sentSigterm = true;
          killGroup('SIGTERM');
        }
        if (elapsed >= 2000) {
          if (!sentSigkill) {
            sentSigkill = true;
            killGroup('SIGKILL');
          }
          finish(reason, code, signal);
          return;
        }
        setTimeout(waitGroup, 50).unref?.();
      };
      waitGroup();
    });
  });

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    token,
    kill: killGroup,
    whenExited,
  };
}

export async function startDaemon(
  opts: StartDaemonOptions = {},
): Promise<DaemonHandle> {
  const attached = opts.attach !== undefined;
  // Attach: point at an existing daemon, never spawn, never kill. Spawn: launch
  // `qwen serve` with a fresh token and own its lifecycle. Both then share the
  // SAME health-poll + DaemonClient handle below.
  let daemon: DaemonClient;
  let kill: (signal?: NodeJS.Signals) => void;
  // Endpoint material for the host-terminal launcher (issue #49); set by
  // whichever branch below builds `daemon`.
  let url: string;
  let token: string | undefined;
  // Set once the spawned daemon process terminates before we deem it healthy;
  // `exitSignal` resolves to 'exited' so we can RACE it against a (possibly
  // slow) health attempt rather than wait for health to return first.
  let exitReason: string | undefined;
  let exitSignal: Promise<'exited'> | undefined;
  // Hoisted so the returned handle can expose `whenExited` (add-mid-turn-
  // recovery: the pool wires the child's exit into death detection).
  // Undefined in attach mode - no owned process.
  let spawned: SpawnedDaemon | undefined;
  if (opts.attach) {
    daemon = new DaemonClient({
      baseUrl: opts.attach.url,
      token: opts.attach.token,
    });
    url = opts.attach.url;
    token = opts.attach.token;
    kill = () => {}; // never kill a daemon we did not start
  } else {
    const freshToken = randomBytes(32).toString('base64url');
    const port = opts.port ?? 0;
    spawned = opts.spawner
      ? opts.spawner(freshToken)
      : defaultSpawner(
          freshToken,
          opts.qwenBin ?? 'qwen',
          port,
          opts.workspaceCwd,
          opts.maxAttachmentBytes,
          opts.daemonHeapMb,
        );
    daemon = new DaemonClient({
      baseUrl: spawned.baseUrl,
      token: spawned.token,
    });
    url = spawned.baseUrl;
    token = spawned.token;
    kill = spawned.kill;
    // `whenExited` resolves (never rejects), so this can't leak an unhandled
    // rejection even when the daemon exits long after startup.
    exitSignal = spawned.whenExited?.then((e) => {
      exitReason = e.reason;
      return 'exited' as const;
    });
  }

  const failExited = () => {
    kill();
    return new Error(
      `Daemon process ended before becoming healthy: ${exitReason}`,
    );
  };

  const deadline = Date.now() + (opts.readyTimeoutMs ?? 10000);
  // Poll health until ready, the child dies, or the budget is exhausted.
  for (;;) {
    // `.then(ok, fail)` makes the health attempt never reject, so a dangling
    // attempt (when the exit signal wins the race) can't leak a rejection.
    const healthAttempt = daemon.health().then(
      () => 'healthy' as const,
      () => 'unhealthy' as const,
    );
    const outcome = exitSignal
      ? await Promise.race([healthAttempt, exitSignal])
      : await healthAttempt;

    if (outcome === 'healthy') break;
    if (outcome === 'exited' || exitReason !== undefined) throw failExited();
    if (Date.now() > deadline) {
      kill(); // no-op in attach mode
      throw new Error(
        attached
          ? `Could not reach the daemon at ${opts.attach!.url} before timeout (URL/token/--require-auth?)`
          : 'Daemon did not become healthy before timeout',
      );
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  const stopGraceMs = opts.stopGraceMs ?? 3000;
  return {
    daemon,
    stop: async (stopOpts?: { force?: boolean }) => {
      const force = stopOpts?.force === true;
      kill(force ? 'SIGKILL' : 'SIGTERM'); // no-op in attach mode
      // Attach mode (or a spawner without exit tracking) has nothing to await
      // or escalate.
      if (attached || !exitSignal) return;
      if (force) {
        await settledWithin(exitSignal, 1000);
        return;
      }
      // A daemon mid-turn can ignore SIGTERM. If it hasn't exited within the
      // grace window, escalate to SIGKILL so we never leak the process (the
      // Phase-3 launcher reaps through this same path).
      if (!(await settledWithin(exitSignal, stopGraceMs))) {
        kill('SIGKILL');
        await settledWithin(exitSignal, 1000);
      }
    },
    attached,
    whenExited: spawned?.whenExited,
    url,
    token,
  };
}

/** Resolve true if `p` settles within `ms`, false on timeout (timer unref'd). */
function settledWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    if (typeof timer.unref === 'function') timer.unref();
    void p.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}
