/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * `#302`: the SIGTERM drain must be self-initiated and bounded.
 *
 * Under `KillMode=mixed`, systemd gives the main process `TimeoutStopUSec`
 * (90 s on the live unit) to exit after SIGTERM, then SIGKILLs the whole cgroup
 * and records `Result=timeout` with `ExecMainStatus=9` - so every stop reads as
 * a crash and the unit lands `failed` instead of `inactive`. Each case below
 * pins one way the unbounded handler used to reach that outcome.
 */

import { describe, it, expect } from 'vitest';
import { drainWithinBudget, SHUTDOWN_DRAIN_BUDGET_MS } from './cli.js';

interface ExitCall {
  code: number;
}

function tracker() {
  const exits: ExitCall[] = [];
  const logs: string[] = [];
  return {
    exits,
    logs,
    exit: (code: number) => void exits.push({ code }),
    log: (line: string) => void logs.push(line),
  };
}

describe('drainWithinBudget (#302)', () => {
  it('declares a budget shorter than the unit TimeoutStopUSec', () => {
    // The live unit runs TimeoutStopUSec=1min 30s (90 000 ms). The whole point
    // is that the gateway beats systemd's escalation, so the default must be
    // well inside it.
    expect(SHUTDOWN_DRAIN_BUDGET_MS).toBeGreaterThan(0);
    expect(SHUTDOWN_DRAIN_BUDGET_MS).toBeLessThan(90_000);
  });

  it('exits 0 once the drain completes, with nothing logged', async () => {
    const t = tracker();
    let drained = false;
    await drainWithinBudget({
      drain: async () => {
        drained = true;
      },
      budgetMs: 5_000,
      exit: t.exit,
      log: t.log,
    });
    expect(drained).toBe(true);
    expect(t.exits).toEqual([{ code: 0 }]);
    expect(t.logs).toEqual([]);
  });

  it('exits 0 at the deadline when the drain never settles', async () => {
    const t = tracker();
    const started = Date.now();
    await drainWithinBudget({
      // The #302 shape: `server.close()` waiting on a live SSE socket, so the
      // drain never resolves and the old handler never reached process.exit.
      drain: () => new Promise<void>(() => {}),
      budgetMs: 40,
      exit: t.exit,
      log: t.log,
    });
    const elapsed = Date.now() - started;
    expect(t.exits).toEqual([{ code: 0 }]);
    expect(elapsed).toBeGreaterThanOrEqual(30);
    // Bounded far below the 90 s systemd would otherwise wait.
    expect(elapsed).toBeLessThan(2_000);
    expect(t.logs).toHaveLength(1);
    expect(t.logs[0]).toContain('drain exceeded 40ms');
  });

  it('exits 0 when the drain rejects, so a teardown error is not a failed unit', async () => {
    const t = tracker();
    await drainWithinBudget({
      // The ACP path measured the same day: `AggregateError: ACP child process
      // shutdown failed` rejecting the drain. The old handler propagated it, so
      // `process.exit(0)` was never reached.
      drain: () =>
        Promise.reject(new Error('ACP child process shutdown failed')),
      budgetMs: 5_000,
      exit: t.exit,
      log: t.log,
    });
    expect(t.exits).toEqual([{ code: 0 }]);
    expect(t.logs).toHaveLength(1);
    expect(t.logs[0]).toContain('drain reported an error');
  });

  it('does not exit twice when the drain settles after the deadline', async () => {
    const t = tracker();
    let release!: () => void;
    await drainWithinBudget({
      drain: () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
      budgetMs: 20,
      exit: t.exit,
      log: t.log,
    });
    expect(t.exits).toEqual([{ code: 0 }]);
    // The late resolution must not fire a second exit.
    release();
    await new Promise((r) => setTimeout(r, 20));
    expect(t.exits).toEqual([{ code: 0 }]);
  });
});
