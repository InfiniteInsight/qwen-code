/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, afterEach } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DaemonRestoredSession } from '@qwen-code/sdk';
import { createSessionResumeRoute } from './sessionResume.js';
import { WorkspacePoolFullError, type SessionDaemon } from '../daemonPool.js';
import type { AuditEntry, AuditRecorder } from '../auditLog.js';
import { EndedSessions } from '../endedSessions.js';

const SID = 'a'.repeat(36);

let gateway: Server | undefined;
const tmpDirs: string[] = [];

/** Real existing directory for tests that exercise the cwd-must-exist check. */
function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  if (gateway) await new Promise<void>((r) => gateway!.close(() => r()));
  gateway = undefined;
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function fakeAudit(): AuditRecorder & { calls: AuditEntry[] } {
  const calls: AuditEntry[] = [];
  return { calls, record: async (e: AuditEntry) => void calls.push(e) };
}

async function mountGateway(
  daemon: Pick<SessionDaemon, 'resumeSession'> &
    Partial<Pick<SessionDaemon, 'closeSession'>>,
  audit?: AuditRecorder,
  ended?: EndedSessions,
): Promise<string> {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as { rcClient?: unknown }).rcClient = {
      id: 'tkn-owner',
      scopes: ['write', 'session:read'],
    };
    next();
  });
  app.post(
    '/session/:id/resume',
    createSessionResumeRoute(daemon, audit, ended),
  );
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  gateway = server;
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

async function pollAudit(
  audit: ReturnType<typeof fakeAudit>,
  action: string,
): Promise<AuditEntry | undefined> {
  const deadline = Date.now() + 2000;
  while (
    !audit.calls.some((c) => c.action === action) &&
    Date.now() < deadline
  ) {
    await new Promise((r) => setTimeout(r, 10));
  }
  return audit.calls.find((c) => c.action === action);
}

function post(body: unknown): RequestInit {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

/** A fake pool whose resumeSession echoes back a restored session. */
function fakePool(): Pick<SessionDaemon, 'resumeSession'> & {
  calls: Array<{
    sessionId: string;
    workspaceCwd: string;
    historyPageSize?: number;
  }>;
} {
  const calls: Array<{
    sessionId: string;
    workspaceCwd: string;
    historyPageSize?: number;
  }> = [];
  return {
    calls,
    async resumeSession(sessionId, req) {
      calls.push({
        sessionId,
        workspaceCwd: req.workspaceCwd,
        ...(req.historyPageSize !== undefined
          ? { historyPageSize: req.historyPageSize }
          : {}),
      });
      return {
        sessionId,
        workspaceCwd: req.workspaceCwd,
        attached: true,
        state: {},
      } satisfies DaemonRestoredSession;
    },
  };
}

/** A pool whose resumeSession must never be called (used to prove the
 * cwd-validation 400 fires before any daemon call). */
function unreachablePool(): Pick<SessionDaemon, 'resumeSession'> {
  return {
    async resumeSession() {
      throw new Error('resumeSession must not be called');
    },
  };
}

describe('POST /session/:id/resume', () => {
  it('resumes and returns the reactivated session id + workspace', async () => {
    const projDir = makeTmpDir('qwen-session-resume-proj-');
    const pool = fakePool();
    const url = await mountGateway(pool);

    const res = await fetch(
      `${url}/session/${SID}/resume`,
      post({ cwd: projDir }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      sessionId: string;
      workspaceCwd: string;
    };
    expect(body).toMatchObject({ sessionId: SID, workspaceCwd: projDir });
    expect(pool.calls).toEqual([{ sessionId: SID, workspaceCwd: projDir }]);
  });

  it('rejects a malformed session id with 404 session_not_found before any pool call', async () => {
    const pool = unreachablePool();
    const url = await mountGateway(pool);

    const res = await fetch(
      `${url}/session/${encodeURIComponent('../etc/passwd')}/resume`,
      post({ cwd: '/tmp' }),
    );
    expect(res.status).toBe(404);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe('session_not_found');
  });

  it('rejects a non-existent cwd with 400 invalid_workspace before any pool call', async () => {
    const pool = unreachablePool();
    const url = await mountGateway(pool);

    const res = await fetch(
      `${url}/session/${SID}/resume`,
      post({ cwd: '/does/not/exist' }),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe('invalid_workspace');
  });

  it('rejects a missing cwd with 400 invalid_workspace before any pool call', async () => {
    const pool = unreachablePool();
    const url = await mountGateway(pool);

    const res = await fetch(`${url}/session/${SID}/resume`, post({}));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe('invalid_workspace');
  });

  it('maps WorkspacePoolFullError to 503 workspace_pool_full', async () => {
    const dir = makeTmpDir('qwen-session-resume-full-');
    const fullPool: Pick<SessionDaemon, 'resumeSession'> = {
      async resumeSession() {
        throw new WorkspacePoolFullError(3);
      },
    };
    const url = await mountGateway(fullPool);

    const res = await fetch(`${url}/session/${SID}/resume`, post({ cwd: dir }));
    expect(res.status).toBe(503);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe('workspace_pool_full');
  });

  it('maps a daemon "not found" error to 404 session_not_found', async () => {
    const dir = makeTmpDir('qwen-session-resume-missing-');
    const notFoundPool: Pick<SessionDaemon, 'resumeSession'> = {
      async resumeSession() {
        const err = new Error('session not found') as Error & {
          status?: number;
        };
        err.status = 404;
        throw err;
      },
    };
    const url = await mountGateway(notFoundPool);

    const res = await fetch(`${url}/session/${SID}/resume`, post({ cwd: dir }));
    expect(res.status).toBe(404);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe('session_not_found');
  });

  it('returns 502 daemon_unavailable for any other pool failure', async () => {
    const dir = makeTmpDir('qwen-session-resume-err-');
    const brokenPool: Pick<SessionDaemon, 'resumeSession'> = {
      async resumeSession() {
        throw new Error('boom');
      },
    };
    const url = await mountGateway(brokenPool);

    const res = await fetch(`${url}/session/${SID}/resume`, post({ cwd: dir }));
    expect(res.status).toBe(502);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe('daemon_unavailable');
  });

  it('a write token is told what the daemon said when the resume fails (#211), in `daemon`, with the sentence unchanged', async () => {
    const dir = makeTmpDir('qwen-session-resume-detail-');
    const url = await mountGateway({
      async resumeSession() {
        throw Object.assign(new Error('HTTP 500'), {
          name: 'DaemonHttpError',
          status: 500,
          body: {
            error: 'could not load the transcript',
            code: 'transcript_unreadable',
          },
        });
      },
    });
    const res = await fetch(`${url}/session/${SID}/resume`, post({ cwd: dir }));
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({
      error: 'Daemon unavailable',
      code: 'daemon_unavailable',
      daemon: {
        status: 500,
        code: 'transcript_unreadable',
        message: 'could not load the transcript',
      },
    });
  });

  it('audits session_resumed with the id + never the cwd path', async () => {
    const secretDir = makeTmpDir('qwen-session-resume-secret-');
    const pool = fakePool();
    const audit = fakeAudit();
    const url = await mountGateway(pool, audit);

    await fetch(`${url}/session/${SID}/resume`, post({ cwd: secretDir }));

    const row = await pollAudit(audit, 'session_resumed');
    expect(row).toBeDefined();
    expect(row!.actorTokenId).toBe('tkn-owner');
    expect(row!.target).toBe(SID);
    // Path hygiene: the cwd must never reach the audit record.
    expect(JSON.stringify(row)).not.toContain(secretDir);
  });

  it('forwards the in-band replay frames + watermark from the daemon load (#39)', async () => {
    // issue #39: since upstream e23c8e845 the daemon's load action returns the
    // transcript in-band (compactedReplay + liveJournal) and clears the bus
    // ring after seeding it, so a cursor-0 watch replays nothing. The route
    // must forward every in-band field so the UI can render the frames and
    // start its watch at the lastEventId watermark.
    const dir = makeTmpDir('qwen-session-resume-replay-');
    const replayPool: Pick<SessionDaemon, 'resumeSession'> = {
      async resumeSession(sessionId, req) {
        return {
          sessionId,
          workspaceCwd: req.workspaceCwd,
          attached: true,
          state: {},
          compactedReplay: [
            { id: 1, v: 1, type: 'session_update', data: { text: 'early' } },
          ],
          liveJournal: [
            { id: 2, v: 1, type: 'session_update', data: { text: 'late' } },
          ],
          lastEventId: 2,
          eventEpoch: 'epoch-7',
          historyHasMore: true,
          historyAnchorRecordId: 'rec-0001',
          replayDegraded: false,
        } satisfies DaemonRestoredSession;
      },
    };
    const url = await mountGateway(replayPool);

    const res = await fetch(`${url}/session/${SID}/resume`, post({ cwd: dir }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    // The in-band transcript must be forwarded verbatim.
    expect(body.compactedReplay).toEqual([
      { id: 1, v: 1, type: 'session_update', data: { text: 'early' } },
    ]);
    expect(body.liveJournal).toEqual([
      { id: 2, v: 1, type: 'session_update', data: { text: 'late' } },
    ]);
    // The watermark + epoch the UI watches from.
    expect(body.lastEventId).toBe(2);
    expect(body.eventEpoch).toBe('epoch-7');
    // Pagination / degradation metadata.
    expect(body.historyHasMore).toBe(true);
    expect(body.historyAnchorRecordId).toBe('rec-0001');
  });

  it('omits replay fields the daemon did not return (older daemon)', async () => {
    // A daemon that returns a bare restored session (no in-band replay) must
    // not surface `undefined` keys - the route spreads conditionally.
    const dir = makeTmpDir('qwen-session-resume-bare-');
    const pool = fakePool();
    const url = await mountGateway(pool);

    const res = await fetch(`${url}/session/${SID}/resume`, post({ cwd: dir }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect('compactedReplay' in body).toBe(false);
    expect('liveJournal' in body).toBe(false);
    expect('lastEventId' in body).toBe(false);
    expect('eventEpoch' in body).toBe(false);
  });

  it('forwards optional valid historyPageSize and rejects out-of-range values (#277)', async () => {
    const dir = makeTmpDir('qwen-session-resume-pagesize-');
    const pool = fakePool();
    const url = await mountGateway(pool);

    const bad = await fetch(
      `${url}/session/${SID}/resume`,
      post({ cwd: dir, historyPageSize: 0 }),
    );
    expect(bad.status).toBe(400);
    expect(pool.calls).toHaveLength(0);

    const ok = await fetch(
      `${url}/session/${SID}/resume`,
      post({ cwd: dir, historyPageSize: 120 }),
    );
    expect(ok.status).toBe(200);
    expect(pool.calls).toEqual([
      { sessionId: SID, workspaceCwd: dir, historyPageSize: 120 },
    ]);
  });
});

describe('POST /session/:id/resume and a session ended on purpose (#294)', () => {
  it('409s session_ended to any resume not marked explicit, without asking the daemon', async () => {
    const projDir = makeTmpDir('qwen-session-resume-ended-');
    const ended = new EndedSessions();
    ended.mark(SID);
    const url = await mountGateway(unreachablePool(), undefined, ended);

    // The page's self-heal and an older client (the Android background
    // service, a page opened before the change) send no flag at all.
    for (const body of [{ cwd: projDir }, { cwd: projDir, explicit: false }]) {
      const res = await fetch(`${url}/session/${SID}/resume`, post(body));
      expect(res.status).toBe(409);
      expect(((await res.json()) as { code: string }).code).toBe(
        'session_ended',
      );
    }
    expect(ended.has(SID)).toBe(true);
  });

  it('resumes on an explicit resume (a tap) and forgets the end', async () => {
    const projDir = makeTmpDir('qwen-session-resume-ended-');
    const ended = new EndedSessions();
    ended.mark(SID);
    const pool = fakePool();
    const url = await mountGateway(pool, undefined, ended);

    const res = await fetch(
      `${url}/session/${SID}/resume`,
      post({ cwd: projDir, explicit: true }),
    );
    expect(res.status).toBe(200);
    expect(pool.calls).toHaveLength(1);
    expect(ended.has(SID)).toBe(false);
  });

  it('keeps the end when an explicit resume fails', async () => {
    const ended = new EndedSessions();
    ended.mark(SID);
    const url = await mountGateway(unreachablePool(), undefined, ended);

    // No cwd: refused 400 before the daemon is asked.
    const res = await fetch(
      `${url}/session/${SID}/resume`,
      post({ explicit: true }),
    );
    expect(res.status).toBe(400);
    expect(ended.has(SID)).toBe(true);
  });

  it('lets any resume through for a session nobody ended (the #39 self-heal)', async () => {
    const projDir = makeTmpDir('qwen-session-resume-ended-');
    const pool = fakePool();
    const url = await mountGateway(pool, undefined, new EndedSessions());

    const res = await fetch(
      `${url}/session/${SID}/resume`,
      post({ cwd: projDir }),
    );
    expect(res.status).toBe(200);
    expect(pool.calls).toHaveLength(1);
  });

  it('an automatic resume already under way when End lands closes the session again and keeps the end', async () => {
    const projDir = makeTmpDir('qwen-session-resume-ended-');
    const ended = new EndedSessions();
    const closed: string[] = [];
    const pool = fakePool();
    const resume = pool.resumeSession.bind(pool);
    const racing = {
      resumeSession: async (
        id: string,
        req: Parameters<typeof pool.resumeSession>[1],
      ) => {
        ended.mark(id); // End pressed while the daemon was loading it
        return resume(id, req);
      },
      closeSession: async (id: string) => void closed.push(id),
    };
    const url = await mountGateway(racing, undefined, ended);

    const res = await fetch(
      `${url}/session/${SID}/resume`,
      post({ cwd: projDir }),
    );
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe('session_ended');
    expect(closed).toEqual([SID]);
    expect(ended.has(SID)).toBe(true);
  });
});
