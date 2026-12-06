/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The sessions ended on purpose, through `POST /session/:id/end`
 * (InfiniteInsight/Qwen-Code-Remote#294).
 *
 * Several paths bring a session back on their own after its daemon loses it,
 * built for crashes and restarts: a host tab's re-attach loop
 * (`qwen-rc attach`, `POST /rc/host/attach/:id`) and the page's self-heal
 * resume (`POST /session/:id/resume` after a 404). An end looks the same to
 * them as a loss (the daemon answers 404 for the session either way), so
 * without this record they resumed every session the user ended, within
 * seconds. The routes that serve those automatic paths refuse an id in here;
 * an explicit resume (a tap on the conversation, a first `qwen-rc attach
 * <id>`) clears it and works as before.
 *
 * In memory only: the record has to outlive the re-attach window and any page
 * still watching, not a gateway restart, which ends every pooled session
 * anyway. Bounded so a long-running gateway cannot grow it without limit; the
 * oldest ends are forgotten first.
 */

/** How many ended sessions are remembered before the oldest are dropped. */
export const ENDED_SESSIONS_MAX = 1000;

export class EndedSessions {
  /** Insertion order is age order: a re-mark moves an id to the end. */
  private readonly ids = new Set<string>();

  constructor(private readonly max: number = ENDED_SESSIONS_MAX) {}

  /** Remember that `sessionId` was ended on purpose. */
  mark(sessionId: string): void {
    this.ids.delete(sessionId);
    this.ids.add(sessionId);
    while (this.ids.size > this.max) {
      const oldest = this.ids.values().next().value;
      if (oldest === undefined) break;
      this.ids.delete(oldest);
    }
  }

  /** True when `sessionId` was ended on purpose and not brought back since. */
  has(sessionId: string): boolean {
    return this.ids.has(sessionId);
  }

  /** Forget the end: the session was brought back on purpose, or the end failed. */
  clear(sessionId: string): void {
    this.ids.delete(sessionId);
  }
}

/** The slice of {@link EndedSessions} the routes use. */
export type EndedSessionsView = Pick<EndedSessions, 'mark' | 'has' | 'clear'>;
