/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readJsonStore, writeFileAtomic } from './atomicWrite.js';

/**
 * The sessions ended on purpose, through `POST /session/:id/end`
 * (InfiniteInsight/Qwen-Code-Remote#294).
 *
 * Several paths bring a session back on their own after its daemon loses it,
 * built for crashes and restarts: a host tab's re-attach loop
 * (`qwen-rc attach`, `POST /rc/host/attach/:id`), the page's self-heal and
 * background resyncs, and the Android shell's background stream
 * (`POST /session/:id/resume` after a 404). An end looks the same to them as
 * a loss (the daemon answers 404 for the session either way), so without this
 * record they resumed every session the user ended, within seconds. The
 * routes refuse any revival of an id in here that is not marked as asked for
 * by a person (`explicit: true` on a resume, a first `qwen-rc attach <id>`);
 * such a request clears it and works as before. An automatic one that was
 * already loading the session when End landed closes it again. The
 * Antigravity bridge, which loads a session on any read, leaves an id in here
 * unloaded until a resume (antigravityBridge.ts).
 *
 * Kept on disk (`~/.qwen/rc/ended-sessions.json`) when opened with a path:
 * a gateway restart is exactly when everything still following an ended id
 * (a hidden tab with a saved watch, the Android service, which retries for as
 * long as the app watches) asks for it again. Bounded, oldest forgotten
 * first. A session brought back by a path that never reaches these routes (an
 * in-place `/resume` typed inside a TUI talks to its daemon directly) keeps
 * its mark; the next automatic revival of it is refused, and a tap or a fresh
 * `qwen-rc attach` brings it back.
 */

/** How many ended sessions are remembered before the oldest are dropped. */
export const ENDED_SESSIONS_MAX = 1000;

interface Persisted {
  v: 1;
  ended: string[];
}

export class EndedSessions {
  /** Insertion order is age order: a re-mark moves an id to the end. */
  private readonly ids = new Set<string>();
  private writing: Promise<void> = Promise.resolve();

  constructor(
    private readonly max: number = ENDED_SESSIONS_MAX,
    private readonly file?: string,
  ) {}

  /**
   * The record kept in `file`: what it held, or empty when it is missing or
   * does not parse (a corrupt file is set aside by readJsonStore, never
   * thrown). Every change is written back, atomically and 0600.
   */
  static async open(
    file: string,
    max: number = ENDED_SESSIONS_MAX,
  ): Promise<EndedSessions> {
    const ended = new EndedSessions(max, file);
    const parsed = (await readJsonStore(file)) as
      | Partial<Persisted>
      | undefined;
    if (parsed && Array.isArray(parsed.ended)) {
      for (const id of parsed.ended) {
        if (typeof id === 'string' && id.length > 0) ended.add(id);
      }
    }
    return ended;
  }

  /** Remember that `sessionId` was ended on purpose. */
  mark(sessionId: string): void {
    this.add(sessionId);
    this.save();
  }

  /** True when `sessionId` was ended on purpose and not brought back since. */
  has(sessionId: string): boolean {
    return this.ids.has(sessionId);
  }

  /** Forget the end: the session was brought back on purpose, or the end failed. */
  clear(sessionId: string): void {
    if (this.ids.delete(sessionId)) this.save();
  }

  /** Resolves once every change so far is on disk (tests, shutdown). */
  flush(): Promise<void> {
    return this.writing;
  }

  private add(sessionId: string): void {
    this.ids.delete(sessionId);
    this.ids.add(sessionId);
    while (this.ids.size > this.max) {
      const oldest = this.ids.values().next().value;
      if (oldest === undefined) break;
      this.ids.delete(oldest);
    }
  }

  /** Write the current set; best effort, a failed write keeps the memory copy. */
  private save(): void {
    const file = this.file;
    if (file === undefined) return;
    this.writing = writeFileAtomic(
      file,
      // Read when the write runs, so a burst of changes writes the last state.
      () => JSON.stringify({ v: 1, ended: [...this.ids] } satisfies Persisted),
      { mode: 0o600 },
    ).catch((err: unknown) => {
      // eslint-disable-next-line no-console
      console.warn(`ended sessions: could not write ${file}:`, err);
    });
  }
}

/** The slice of {@link EndedSessions} the routes use. */
export type EndedSessionsView = Pick<EndedSessions, 'mark' | 'has' | 'clear'>;
