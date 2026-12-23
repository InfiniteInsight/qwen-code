#!/usr/bin/env node

/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// --- Global Entry Point ---

// Disable V8 inspector console.timeStamp / console.createTask before any React
// or Ink module is loaded so React 19 dev mode does not accumulate unbounded
// PerformanceMeasure entries in Node's global PerformanceEntry buffer.
delete (console as { timeStamp?: unknown }).timeStamp;
delete (console as { createTask?: unknown }).createTask;
import('./src/utils/react-dev-memory-guard.js')
  .then(({ installReactDevMemoryGuard }) => installReactDevMemoryGuard())
  .catch(() => {});

// The private worker roles bypass the normal CLI module graph.
const startup = import('@qwen-code/serve/worker-roles.js').then(
  async ({ resolveWorkerRole }) => {
    const role = resolveWorkerRole(process.argv.slice(2));
    if (role?.skipsStartup) {
      const { installCliServeHost } = await import('./src/serve-host.js');
      installCliServeHost();
      await role.run();
      return;
    }
    const { runCliEntryPoint } = await import('./src/cli.js');
    await runCliEntryPoint();
  },
);

void startup.catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? error.message : 'CLI startup failed.'}\n`,
    () => process.exit(1),
  );
});
