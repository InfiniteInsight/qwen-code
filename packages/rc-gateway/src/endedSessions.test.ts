/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EndedSessions } from './endedSessions.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
async function tmp(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'rc-ended-'));
  dirs.push(d);
  return d;
}

describe('EndedSessions (#294)', () => {
  it('remembers a marked id until it is cleared', () => {
    const ended = new EndedSessions();
    expect(ended.has('a')).toBe(false);
    ended.mark('a');
    expect(ended.has('a')).toBe(true);
    ended.clear('a');
    expect(ended.has('a')).toBe(false);
  });

  it('drops the oldest end first past its bound, and a re-mark counts as new', () => {
    const ended = new EndedSessions(2);
    ended.mark('a');
    ended.mark('b');
    ended.mark('a'); // a is now the newest
    ended.mark('c');
    expect(ended.has('b')).toBe(false);
    expect(ended.has('a')).toBe(true);
    expect(ended.has('c')).toBe(true);
  });

  it('clearing an id it never held is a no-op', () => {
    const ended = new EndedSessions();
    expect(() => ended.clear('nope')).not.toThrow();
    expect(ended.has('nope')).toBe(false);
  });
});

describe('EndedSessions on disk (#294)', () => {
  it('keeps the ends across a restart, in age order', async () => {
    const file = join(await tmp(), 'ended-sessions.json');
    const first = await EndedSessions.open(file, 2);
    first.mark('a');
    first.mark('b');
    first.clear('b');
    first.mark('c');
    await first.flush();

    const again = await EndedSessions.open(file, 2);
    expect(again.has('a')).toBe(true);
    expect(again.has('b')).toBe(false);
    expect(again.has('c')).toBe(true);
    again.mark('d'); // past the bound of 2: the oldest (a) goes
    expect(again.has('a')).toBe(false);
    await again.flush();
  });

  it('starts empty, without throwing, on a missing or corrupt file (the corrupt one kept aside)', async () => {
    const dir = await tmp();
    const missing = await EndedSessions.open(join(dir, 'none.json'));
    expect(missing.has('a')).toBe(false);

    const file = join(dir, 'ended-sessions.json');
    await writeFile(file, '{not json');
    const corrupt = await EndedSessions.open(file);
    expect(corrupt.has('a')).toBe(false);
    expect(
      (await readdir(dir)).some((n) =>
        n.startsWith('ended-sessions.json.corrupt-'),
      ),
    ).toBe(true);
  });

  it('ignores entries that are not session ids it could have written', async () => {
    const file = join(await tmp(), 'ended-sessions.json');
    await writeFile(file, JSON.stringify({ v: 1, ended: ['ok', 7, null, ''] }));
    const ended = await EndedSessions.open(file);
    expect(ended.has('ok')).toBe(true);
    expect(ended.has('')).toBe(false);
  });

  it('writes the file 0600', async () => {
    const file = join(await tmp(), 'ended-sessions.json');
    const ended = await EndedSessions.open(file);
    ended.mark('a');
    await ended.flush();
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
      v: 1,
      ended: ['a'],
    });
    const { stat } = await import('node:fs/promises');
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });
});
