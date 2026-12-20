/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Runs the real cli.ts entry through tsx so the fall-through at the end of the
// subcommand dispatch is exercised, not just its pure helper.
const require_ = createRequire(import.meta.url);
let tsxImport: string | undefined;
try {
  tsxImport = require_.resolve('tsx');
} catch {
  tsxImport = undefined;
}
const CLI = fileURLToPath(new URL('./cli.ts', import.meta.url));

function run(...args: string[]) {
  return spawnSync(
    process.execPath,
    ['--import', tsxImport as string, CLI, ...args],
    { encoding: 'utf8', timeout: 60_000 },
  );
}

/** Run with a throwaway HOME (nothing under the real ~/.qwen/rc is touched) and stdin at EOF. */
function runIsolated(home: string, ...args: string[]) {
  return spawnSync(
    process.execPath,
    ['--import', tsxImport as string, CLI, ...args],
    {
      encoding: 'utf8',
      timeout: 60_000,
      input: '',
      env: { ...process.env, HOME: home },
    },
  );
}

function runIsolatedAsync(
  home: string,
  ...args: string[]
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--import', tsxImport as string, CLI, ...args],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, HOME: home },
      },
    );
    child.stdin.end();
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (status) => {
      resolve({ status, stdout, stderr });
    });
  });
}

describe.skipIf(!tsxImport)(
  'qwen-rc top-level dispatch fall-through',
  { timeout: 30_000 },
  () => {
    it('exits 2 with usage on stderr for an unknown subcommand', () => {
      const r = run('sever');
      expect(r.status).toBe(2);
      expect(r.stderr).toContain("unknown command 'sever'");
      expect(r.stderr).toContain('usage: qwen-rc');
    });

    it('exits 2 for bare qwen-rc and for a command missing its subcommand', () => {
      expect(run().status).toBe(2);
      const r = run('audit');
      expect(r.status).toBe(2);
      expect(r.stderr).toContain("'audit' needs a subcommand");
    });

    it('prints usage on stdout and exits 0 for help', () => {
      const r = run('help');
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('usage: qwen-rc');
    });

    it('prints the package version and exits 0 for --version', () => {
      const r = run('--version');
      expect(r.status).toBe(0);
      expect(r.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
    });

    describe('audit verify', () => {
      it('fails on a directory that does not exist, in both --dir forms', () => {
        const missing = join(tmpdir(), 'qwen-rc-no-such-audit-dir-167');
        for (const args of [['--dir', missing], [`--dir=${missing}`]]) {
          const r = run('audit', 'verify', ...args);
          expect(r.status).toBe(2);
          expect(r.stderr).toContain('not a directory');
        }
      });

      it('honours the documented --dir <path> form and catches a tampered chain there', () => {
        const d = mkdtempSync(join(tmpdir(), 'qwen-rc-audit-'));
        try {
          writeFileSync(
            join(d, 'audit-2026-07-09.log'),
            JSON.stringify({ prevHash: 'not-the-genesis-hash' }) + '\n',
          );
          const r = run('audit', 'verify', '--dir', d);
          expect(r.status).toBe(1);
          expect(r.stderr).toContain('FAILED');
        } finally {
          rmSync(d, { recursive: true, force: true });
        }
      });

      it('rejects a dangling --dir with a usage error', () => {
        const r = run('audit', 'verify', '--dir');
        expect(r.status).toBe(2);
        expect(r.stderr).toContain('--dir needs');
      });
    });

    it('usage prune under a closed stdin exits nonzero instead of silently exiting 0', () => {
      const home = mkdtempSync(join(tmpdir(), 'qwen-rc-home-'));
      try {
        const r = runIsolated(home, 'usage', 'prune', '--before', '2020-01-01');
        if (/cost tracking unavailable/.test(r.stderr)) return; // no sqlite here
        expect(r.status).toBe(1);
        expect(r.stderr).toContain('no answer');
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });

    it('daemons add --force cleans up stale token and token metadata files', async () => {
      const home = mkdtempSync(join(tmpdir(), 'qwen-rc-home-'));
      const server = createServer((req, res) => {
        if (req.url === '/rc/capabilities') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (req.url === '/rc/pair/redeem' && req.method === 'POST') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'tok-paired-1',
              token: 'secret-paired-token',
              scopes: ['read', 'write'],
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', () => resolve()),
      );
      const port = (server.address() as AddressInfo).port;
      const url = `http://127.0.0.1:${port}`;
      const tokensDir = join(home, '.qwen', 'rc', 'tokens');

      try {
        // 1. Initial paired add creates both .tok and .meta.json under default key.
        const first = await runIsolatedAsync(
          home,
          'daemons',
          'add',
          'work-a',
          url,
          '--code',
          'PAIR123',
          '--yes',
        );
        expect(first.status).toBe(0);
        expect(existsSync(join(tokensDir, 'work-a.tok'))).toBe(true);
        expect(existsSync(join(tokensDir, 'work-a.meta.json'))).toBe(true);

        // 2. Replacing with --token under the same key removes stale .meta.json.
        const withToken = await runIsolatedAsync(
          home,
          'daemons',
          'add',
          'work-a',
          url,
          '--force',
          '--token',
          'manual-token',
          '--yes',
        );
        expect(withToken.status).toBe(0);
        expect(readFileSync(join(tokensDir, 'work-a.tok'), 'utf8')).toBe(
          'manual-token',
        );
        expect(existsSync(join(tokensDir, 'work-a.meta.json'))).toBe(false);

        // 3. Re-pair with a custom --token-storage-key removes old key files.
        const customKey = await runIsolatedAsync(
          home,
          'daemons',
          'add',
          'work-a',
          url,
          '--force',
          '--token-storage-key',
          'custom-key',
          '--code',
          'PAIR456',
          '--yes',
        );
        expect(customKey.status).toBe(0);
        expect(existsSync(join(tokensDir, 'work-a.tok'))).toBe(false);
        expect(existsSync(join(tokensDir, 'work-a.meta.json'))).toBe(false);
        expect(existsSync(join(tokensDir, 'custom-key.tok'))).toBe(true);
        expect(existsSync(join(tokensDir, 'custom-key.meta.json'))).toBe(true);

        // 4. Replacing under the same custom key with --no-pair removes both .tok and .meta.json.
        const noPair = await runIsolatedAsync(
          home,
          'daemons',
          'add',
          'work-a',
          url,
          '--force',
          '--token-storage-key',
          'custom-key',
          '--no-pair',
          '--yes',
        );
        expect(noPair.status).toBe(0);
        expect(existsSync(join(tokensDir, 'custom-key.tok'))).toBe(false);
        expect(existsSync(join(tokensDir, 'custom-key.meta.json'))).toBe(false);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(home, { recursive: true, force: true });
      }
    });

    it('keeps heavy server modules out of top-level static imports so qwen-rc attach stays lightweight (#313)', () => {
      const src = readFileSync(CLI, 'utf8');
      const staticValueImports = [
        ...src.matchAll(
          /^import\s+(?!type\b)[\s\S]*?from\s+['"]([^'"]+)['"]/gm,
        ),
      ].map((m) => m[1]);
      for (const heavy of [
        '@qwen-code/qwen-code-core',
        './server.js',
        './bridges/start.js',
        './routes/github.js',
        './policy/enforcer.js',
        './policy/evaluator.js',
        './daemonSupervisor.js',
        './daemonPool.js',
        './antigravity/antigravityBridge.js',
      ]) {
        expect(staticValueImports).not.toContain(heavy);
      }

      const r = run('attach', '--unknown-option');
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('unknown option --unknown-option');
    });
  },
);
