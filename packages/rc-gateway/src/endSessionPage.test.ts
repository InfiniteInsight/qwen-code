/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The page's half of #294 (InfiniteInsight/Qwen-Code-Remote): ending a session
 * sticks, and End session is offered on any live row. The functions are taken
 * out of public/index.html and run in a sandbox whose globals stand in for the
 * rest of the page, the way sessionRestartDaemon.test.ts checks its formatters.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(here, '..', 'public', 'index.html'), 'utf8');
const coreComposerJs = readFileSync(
  join(here, '..', 'public', 'modules', 'core-composer.js'),
  'utf8',
);
const moduleSources = [
  readFileSync(
    join(here, '..', 'public', 'modules', 'core-stream.js'),
    'utf8',
  ),
  readFileSync(
    join(here, '..', 'public', 'modules', 'core-shell-nav.js'),
    'utf8',
  ),
  readFileSync(
    join(here, '..', 'public', 'modules', 'core-sessions.js'),
    'utf8',
  ),
  coreComposerJs,
];

/** A top-level function of the page's script or extracted module, through its closing brace. */
function extract(name: string): string {
  for (const modJs of moduleSources) {
    const modStart = modJs.search(
      new RegExp(`\\n {2}(async )?function ${name}\\(`),
    );
    if (modStart > -1) {
      const end = modJs.indexOf('\n  }\n', modStart);
      expect(end).toBeGreaterThan(modStart);
      return modJs.slice(modStart, end + '\n  }\n'.length);
    }
  }
  const start = html.search(new RegExp(`\\n {6}(async )?function ${name}\\(`));
  expect(start, `function ${name} in index.html or core modules`).toBeGreaterThan(-1);
  const end = html.indexOf('\n      }\n', start);
  expect(end).toBeGreaterThan(start);
  return html.slice(start, end + '\n      }\n'.length);
}

/** Run the named functions in a sandbox and hand back the sandbox. */
function load(
  names: string[],
  globals: Record<string, unknown>,
): Record<string, unknown> {
  const sandbox = { ...globals } as Record<string, unknown>;
  if (!('ctx' in sandbox)) {
    sandbox['ctx'] = new Proxy(sandbox, {
      get(target, prop) {
        return target[prop as string];
      },
      set(target, prop, value) {
        target[prop as string] = value;
        return true;
      },
    });
  }
  vm.runInNewContext(
    names.map(extract).join('\n') +
      names.map((n) => `\nthis.${n} = ${n};`).join(''),
    sandbox,
  );
  return sandbox;
}

const SID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

describe('the page script still parses (#294)', () => {
  it('compiles every inline script', () => {
    const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
    expect(scripts.length).toBeGreaterThan(0);
    for (const [, code] of scripts) {
      expect(() => new vm.Script(code)).not.toThrow();
    }
  });
});

describe('autoResumeGoneSession and a session ended on purpose (#294)', () => {
  function sandbox(ended: string[]) {
    const resumes: unknown[][] = [];
    const sb = load(['autoResumeGoneSession'], {
      resumeInFlight: null,
      endedOnPurpose: new Set(ended),
      lastResumeRetryable: false,
      goneResumed: new Set(),
      watchedSessionId: SID,
      tokenCanResume: () => true,
      resolveWatchedSessionCwd: () => '/srv/w',
      loadRecentWorkspaces: () => [],
      switchGen: 0,
      resumeConversation: async (...args: unknown[]) => {
        resumes.push(args);
        return true;
      },
    });
    return {
      sb,
      resumes,
      run: sb['autoResumeGoneSession'] as (
        id: string,
        title: string,
      ) => Promise<boolean>,
    };
  }

  it('does not bring back a session this page ended', async () => {
    const { sb, resumes, run } = sandbox([SID]);
    sb['lastResumeRetryable'] = true; // left over from an earlier resume
    expect(await run(SID, 'T')).toBe(false);
    expect(resumes).toEqual([]);
    expect(sb['lastResumeRetryable']).toBe(false);
  });

  it('still self-heals a session nobody ended, with a resume that is not explicit', async () => {
    const { resumes, run } = sandbox([]);
    expect(await run(SID, 'T')).toBe(true);
    expect(resumes).toEqual([[SID, '/srv/w', 'T']]);
  });
});

describe('resumeConversation sends explicit and remembers a 409 session_ended (#294)', () => {
  function sandbox(status: number, body: unknown) {
    const sent: Array<{ url: string; body: unknown }> = [];
    const sb = load(['resumeConversation'], {
      token: () => 'tok',
      setStatus: () => {},
      lastResumeRetryable: false,
      noteConversationSwitch: () => {},
      switchGen: 0,
      resumeInFlight: null,
      goneResumed: new Set(),
      endedOnPurpose: new Set(),
      describeFailure: () => 'resume failed',
      fetch: async (url: string, init: { body: string }) => {
        sent.push({ url, body: JSON.parse(init.body) });
        return {
          status,
          ok: status >= 200 && status < 300,
          json: async () => body,
        };
      },
    });
    return {
      sb,
      sent,
      run: sb['resumeConversation'] as (
        id: string,
        cwd: string,
        title: string,
        opts?: { explicit?: boolean; hostTerminal?: boolean },
      ) => Promise<boolean>,
    };
  }

  it('puts explicit: true in the body only for a resume a person asked for', async () => {
    const tap = sandbox(200, { sessionId: SID });
    await tap.run(SID, '/srv/w', 'T', { explicit: true }).catch(() => {});
    expect(tap.sent[0]!.body).toEqual({ cwd: '/srv/w', explicit: true });

    for (const opts of [undefined, { hostTerminal: true }]) {
      const auto = sandbox(409, { code: 'session_ended' });
      await auto.run(SID, '/srv/w', 'T', opts);
      expect(auto.sent[0]!.body).toEqual({ cwd: '/srv/w' });
    }
  });

  it('a 409 session_ended is final, not retryable, and remembered', async () => {
    const { sb, run } = sandbox(409, {
      code: 'session_ended',
      error: 'Session was ended',
    });
    expect(await run(SID, '/srv/w', 'T')).toBe(false);
    expect(sb['lastResumeRetryable']).toBe(false);
    expect((sb['endedOnPurpose'] as Set<string>).has(SID)).toBe(true);
  });
});

describe('resyncWarmSlotInBackground and a session ended on purpose (#294)', () => {
  function sandbox(ended: string[], resumeStatus = 409) {
    const evicted: string[] = [];
    const sent: unknown[] = [];
    const sb = load(['resyncWarmSlotInBackground'], {
      token: () => 'tok',
      watchedSessionId: null,
      endedOnPurpose: new Set(ended),
      evictWarmSession: (id: string) => void evicted.push(id),
      rcCall: async () => ({ ok: false, status: 404, body: null }),
      liveRowMeta: () => ({}),
      tokenCanResume: () => true,
      markSessionError: () => {},
      fetch: async (_url: string, init: { body: string }) => {
        sent.push(JSON.parse(init.body));
        return {
          status: resumeStatus,
          ok: false,
          json: async () => ({ code: 'session_ended' }),
        };
      },
    });
    return {
      sb,
      evicted,
      sent,
      run: sb['resyncWarmSlotInBackground'] as (
        slot: unknown,
      ) => Promise<boolean>,
    };
  }
  const slot = () => ({ sessionId: SID, cwd: '/srv/w', resyncing: false });

  it('drops the slot of a session this page ended without asking the gateway', async () => {
    const { evicted, sent, run } = sandbox([SID]);
    expect(await run(slot())).toBe(false);
    expect(evicted).toEqual([SID]);
    expect(sent).toEqual([]);
  });

  it('asks without explicit, and drops the slot when the gateway says session_ended', async () => {
    const { sb, evicted, sent, run } = sandbox([]);
    expect(await run(slot())).toBe(false);
    expect(sent).toEqual([{ cwd: '/srv/w' }]);
    expect(evicted).toEqual([SID]);
    expect((sb['endedOnPurpose'] as Set<string>).has(SID)).toBe(true);
  });
});

describe('endSession (#294)', () => {
  function sandbox(opts: { watched: string | null; ok: boolean }) {
    const said: string[] = [];
    const calls: Array<{ path: string; markedAtCall: boolean }> = [];
    const evicted: string[] = [];
    let stopped = 0;
    let rendered = 0;
    const live = new Map([[SID, { sessionId: SID }]]);
    const endedOnPurpose = new Set<string>();
    const asked: string[] = [];
    const sb = load(['endSession'], {
      token: () => 'tok',
      setStatus: () => {},
      window: {
        confirm: (q: string) => {
          asked.push(q);
          return true;
        },
      },
      switchGen: 3,
      watchedSessionId: opts.watched,
      endedOnPurpose,
      rcCall: async (path: string) => {
        calls.push({ path, markedAtCall: endedOnPurpose.has(SID) });
        return opts.ok
          ? { ok: true, status: 200, body: {} }
          : { ok: false, status: 502, body: { code: 'daemon_unavailable' } };
      },
      rcDetail: () => 'HTTP 502 daemon_unavailable',
      pendingFor: () => [],
      abandonUpload: () => {},
      clearPendingAttachmentsForSession: () => {},
      pendingAttachmentsBySession: new Map(),
      evictWarmSession: (id: string) => void evicted.push(id),
      $: (id: string) =>
        id === 'stop' ? { onclick: () => void stopped++ } : undefined,
      folderRows: new Map([['/srv/w', { live }]]),
      listFolders: () => ['/srv/w'],
      mergeFolderRows: () => [{ sessionId: SID, live: live.has(SID) }],
      withCatalog: (rows: unknown) => rows,
      pastConvos: [{ sessionId: SID, live: true }],
      renderList: () => void rendered++,
      renderLiveStrip: () => {},
    });
    return {
      sb,
      said,
      asked,
      calls,
      evicted,
      live,
      endedOnPurpose,
      stopped: () => stopped,
      rendered: () => rendered,
      run: (id: string, label = '') =>
        (
          sb['endSession'] as (
            id: string,
            label: string,
            say: (t: string) => void,
          ) => Promise<void>
        )(id, label, (t) => void said.push(t)),
    };
  }

  it('marks the session ended before it asks, so the self-heal racing the call stays out', async () => {
    const t = sandbox({ watched: SID, ok: true });
    await t.run(SID);
    expect(t.calls).toEqual([
      { path: `/session/${SID}/end`, markedAtCall: true },
    ]);
    expect(t.endedOnPurpose.has(SID)).toBe(true);
    expect(t.said.at(-1)).toBe('session ended');
  });

  it('on the conversation on screen, drops the watch and immediately strips live state (#305)', async () => {
    const t = sandbox({ watched: SID, ok: true });
    await t.run(SID);
    expect(t.stopped()).toBe(1);
    expect(t.evicted).toEqual([SID]);
    expect(t.live.has(SID)).toBe(false);
    expect(t.sb['pastConvos']).toEqual([{ sessionId: SID, live: false }]);
  });

  it('on a row that is not on screen, leaves the watch and takes the row off live now', async () => {
    const t = sandbox({ watched: 'other-session', ok: true });
    await t.run(SID, '"Fix the parser"');
    expect(t.stopped()).toBe(0);
    expect(t.live.has(SID)).toBe(false);
    expect(t.sb['pastConvos']).toEqual([{ sessionId: SID, live: false }]);
    expect(t.rendered()).toBe(1);
    expect(t.evicted).toEqual([SID]);
  });

  it('asks first, naming the row and saying a tap brings it back', async () => {
    const t = sandbox({ watched: 'other-session', ok: true });
    await t.run(SID, '"Fix the parser"');
    expect(t.asked).toHaveLength(1);
    expect(t.asked[0]).toContain('End "Fix the parser"?');
    expect(t.asked[0]).toContain('tap it to resume');
    expect(t.asked[0]).not.toContain('cannot be undone');
  });

  it('forgets the mark when the end failed', async () => {
    const t = sandbox({ watched: SID, ok: false });
    await t.run(SID);
    expect(t.endedOnPurpose.has(SID)).toBe(false);
    expect(t.stopped()).toBe(0);
    expect(t.said.at(-1)).toBe('end failed: HTTP 502 daemon_unavailable');
  });
});

describe('the row menu offers End session on any live row (#294)', () => {
  function itemsFor(
    row: Record<string, unknown>,
    watched: string | null,
  ): { labels: string[]; click: (label: string) => void } {
    const buttons: Array<{ textContent: string; onclick: () => void }> = [];
    const menu = {
      textContent: '',
      hidden: true,
      setAttribute: () => {},
      appendChild: (b: { textContent: string; onclick: () => void }) =>
        void buttons.push(b),
      querySelector: () => ({ focus: () => {} }),
    };
    const ended: unknown[][] = [];
    const sb = load(['toggleRowMenu'], {
      rowMenuFor: null,
      closeRowMenu: () => {},
      convoTitle: (s: { title?: string }) => s.title ?? 'untitled',
      hostTabsOn: () => false,
      hostTabs: { liveSessions: new Set() },
      watchedSessionId: watched,
      rowMenu: () => menu,
      placeRowMenu: () => {},
      renameFromList: () => {},
      openHostTabForSession: () => {},
      archivePastConversation: () => {},
      deletePastConversation: () => {},
      rowFolder: () => '/srv/w',
      setStatus: () => {},
      endSession: (...args: unknown[]) => void ended.push(args),
      document: {
        createElement: () => ({
          setAttribute: () => {},
          textContent: '',
          className: '',
          onclick: null,
        }),
      },
    });
    const anchor = { setAttribute: () => {} };
    (sb['toggleRowMenu'] as (a: unknown, s: unknown) => void)(anchor, row);
    return {
      labels: buttons.map((b) => b.textContent),
      click: (label) => {
        buttons.find((b) => b.textContent === label)!.onclick();
        expect(ended.at(-1)?.[0]).toBe(row['sessionId']);
        expect(ended.at(-1)?.[1]).toBe('"' + String(row['title']) + '"');
      },
    };
  }

  it('on a live row that is not the conversation on screen', () => {
    const got = itemsFor(
      { sessionId: SID, title: 'Fix the parser', live: true },
      'some-other-session',
    );
    expect(got.labels).toContain('End session');
    got.click('End session');
  });

  it('on the live conversation on screen, as before', () => {
    const got = itemsFor({ sessionId: SID, title: 'T', live: true }, SID);
    expect(got.labels).toContain('End session');
  });

  it('never on a row that is not running', () => {
    const got = itemsFor({ sessionId: SID, title: 'T', live: false }, SID);
    expect(got.labels).not.toContain('End session');
    expect(got.labels).toEqual(['Archive', 'Delete']);
  });
});

describe('a tap on a conversation (switchToConversation, #294)', () => {
  function sandbox(opts: { ended: boolean; warm?: boolean; live?: boolean }) {
    const resumes: unknown[][] = [];
    const watches: string[] = [];
    const activated: string[] = [];
    const evicted: string[] = [];
    const warmSessions = new Map<string, unknown>();
    if (opts.warm) {
      warmSessions.set(SID, {
        needsResync: false,
        model: { items: [{}] },
        lastSeenEventId: 4,
      });
    }
    const sb = load(['switchToConversation'], {
      closeListToChat: () => {},
      watchedSessionId: null,
      watchStreamAlive: false,
      transcriptModel: { items: [] },
      requestHostTerminal: async () => {},
      warmSessions,
      endedOnPurpose: new Set(opts.ended ? [SID] : []),
      evictWarmSession: (id: string) => {
        evicted.push(id);
        warmSessions.delete(id);
      },
      activateWarmSession: (id: string) => void activated.push(id),
      liveRowMeta: () => ({ live: opts.live === true, cwd: '/srv/w' }),
      strOr: (v: unknown, d: string) => (typeof v === 'string' && v ? v : d),
      parkCurrentSession: () => {},
      lastSeenEventId: null,
      watchedSessionCwd: null,
      startWatch: async (id: string) => void watches.push(id),
      renderLiveStrip: () => {},
      resumeConversation: async (...args: unknown[]) => {
        resumes.push(args);
        return true;
      },
    });
    const run = sb['switchToConversation'] as (
      id: string,
      cwd: string,
      title: string,
      opts?: Record<string, unknown>,
    ) => void;
    return { resumes, watches, activated, evicted, run };
  }

  it('on one ended on purpose, passes over its warm slot and live row and resumes it explicitly', () => {
    const t = sandbox({ ended: true, warm: true, live: true });
    t.run(SID, '/srv/w', 'T', { hostTerminal: true, live: true });
    expect(t.evicted).toEqual([SID]);
    expect(t.activated).toEqual([]);
    expect(t.watches).toEqual([]);
    expect(t.resumes).toEqual([
      [SID, '/srv/w', 'T', { hostTerminal: true, live: true, explicit: true }],
    ]);
  });

  it('on a cold conversation nobody ended, resumes it explicitly (a tap)', () => {
    const t = sandbox({ ended: false });
    t.run(SID, '/srv/w', 'T');
    expect(t.resumes).toEqual([[SID, '/srv/w', 'T', { explicit: true }]]);
  });

  it('on a warm or live one nobody ended, switches as before without a resume', () => {
    const warm = sandbox({ ended: false, warm: true });
    warm.run(SID, '/srv/w', 'T');
    expect(warm.activated).toEqual([SID]);
    expect(warm.evicted).toEqual([]);

    const live = sandbox({ ended: false, live: true });
    live.run(SID, '/srv/w', 'T');
    expect(live.watches).toEqual([SID]);
    expect(live.resumes).toEqual([]);
  });
});

describe('a queued message going out on its own (drainOutbox, #294)', () => {
  function sandbox(ended: boolean) {
    let clicks = 0;
    const prompt = { value: '' };
    const send = {
      disabled: false,
      click: () => {
        clicks++;
        // What the send handler sees as it starts.
        clickSawFromOutbox = sb['sendFromOutbox'] === true;
      },
    };
    let clickSawFromOutbox = false;
    const sb: Record<string, unknown> = load(['drainOutbox'], {
      drainOutboxTimer: null,
      clearTimeout: () => {},
      setTimeout: () => 0,
      outbox: ['queued follow-up'],
      $: (id: string) => (id === 'prompt' ? prompt : send),
      setStatus: () => {},
      switchGen: 0,
      watchedSessionId: SID,
      endedOnPurpose: new Set(ended ? [SID] : []),
      pendingFor: () => [],
      saveOutbox: () => {},
      renderQueued: () => {},
      saveDraft: () => {},
      sendFromOutbox: false,
    });
    return {
      sb,
      clicks: () => clicks,
      clickSawFromOutbox: () => clickSawFromOutbox,
      run: () => (sb['drainOutbox'] as (attempt: number) => void)(0),
    };
  }

  it('keeps the message queued for a conversation ended on purpose', () => {
    const t = sandbox(true);
    t.run();
    expect(t.clicks()).toBe(0);
    expect(t.sb['outbox']).toEqual(['queued follow-up']);
  });

  it('otherwise presses Send marked as coming from the queue, so its resume is not explicit', () => {
    const t = sandbox(false);
    t.run();
    expect(t.clicks()).toBe(1);
    expect(t.clickSawFromOutbox()).toBe(true);
    expect(t.sb['outbox']).toEqual([]);
  });
});

describe('the send handler reads the queue mark (#294)', () => {
  it('resumes an unloaded conversation explicitly only for a person pressing Send', () => {
    const start = coreComposerJs.indexOf("$('send').onclick = async () => {");
    expect(start).toBeGreaterThan(-1);
    const head = coreComposerJs.slice(start, start + 200);
    expect(head).toMatch(
      /const fromOutbox = sendFromOutbox;[^\n]*\n\s*sendFromOutbox = false;/,
    );
    const handler = coreComposerJs.slice(
      start,
      coreComposerJs.indexOf('\n  };\n', start),
    );
    expect(handler).toContain('{ explicit: !fromOutbox }');
    expect(handler).not.toContain('{ explicit: true }');
  });
});
