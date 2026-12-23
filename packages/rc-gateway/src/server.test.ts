/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, afterEach } from 'vitest';
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  mkdirSync,
  writeFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DaemonClient } from '@qwen-code/sdk';
import { startStubDaemon, type StubDaemon } from './testing/stubDaemon.js';
import { TokenStore } from './tokenStore.js';
import { PairingService } from './pairing.js';
import { VapidStore } from './webpush/vapid.js';
import { PushStore } from './pushStore.js';
import { PushEndpointPolicy } from './webpush/endpointPolicy.js';
import { SnoozeStore } from './routing/snooze.js';
import { createGatewayApp } from './server.js';
import { decodeSegment, getSharedWal } from './wal.js';
import { resolveChatsDir } from './sessions/chatsPath.js';
import { ApnsStore } from './nativePush/apnsStore.js';
import type { PushNotifier } from './webpush/notifier.js';
import {
  OWNER,
  SESSION_READ,
  APPROVE,
  WRITE,
  SHARE,
  BRIDGE,
} from './scopes.js';

let gateway: Server | undefined;
let stub: StubDaemon | undefined;

afterEach(async () => {
  if (gateway) await new Promise<void>((r) => gateway!.close(() => r()));
  if (stub) await stub.close();
  gateway = undefined;
  stub = undefined;
});

async function boot(
  stubOpts?: Parameters<typeof startStubDaemon>[0],
  extraDeps?: Partial<Parameters<typeof createGatewayApp>[0]>,
): Promise<{
  url: string;
  pairing: PairingService;
  store: TokenStore;
  auditPath: string;
  vapid: VapidStore;
  pushStore: PushStore;
  notifier: PushNotifier | undefined;
}> {
  stub = await startStubDaemon(stubOpts);
  const daemon = new DaemonClient({ baseUrl: stub.baseUrl });
  const dir = mkdtempSync(join(tmpdir(), 'rc-srv-'));
  const auditPath = join(dir, 'audit.log');
  const store = await TokenStore.open(join(dir, 'tokens.json'));
  const pairing = new PairingService();
  const vapid = await VapidStore.open(join(dir, 'vapid.json'));
  const pushStore = await PushStore.open(join(dir, 'push.json'));
  const snooze = await SnoozeStore.open(join(dir, 'snooze.state'));
  // Isolate the loader's user-commands root from the real ~/.qwen/commands.
  const commandsUserDir = join(dir, 'user-commands');
  const { app, notifier } = createGatewayApp({
    daemon,
    store,
    pairing,
    auditPath,
    vapid,
    pushStore,
    snooze,
    commandsUserDir,
    // #165: registration-time DNS is stubbed so push tests stay offline.
    pushEndpointPolicy: new PushEndpointPolicy({
      resolve: async () => [{ address: '142.250.80.10', family: 4 }],
    }),
    ...extraDeps,
  }); // `audit` is also returned; boot() does not need it here.
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  gateway = server;
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    pairing,
    store,
    auditPath,
    vapid,
    pushStore,
    notifier,
  };
}

function readAudit(path: string): Array<Record<string, unknown>> {
  // With daily rotation, records land in audit-YYYY-MM-DD.log files in
  // dirname(path). Read all of them (the AuditLog dir = dirname(path)).
  const dir = path.endsWith('.log')
    ? path.slice(0, path.lastIndexOf('/'))
    : path;
  let files: string[];
  try {
    files = readdirSync(dir)
      .filter((f) => /^audit-.*\.log$/.test(f))
      .sort();
  } catch {
    return [];
  }
  const rows: Array<Record<string, unknown>> = [];
  for (const name of files) {
    try {
      const body = readFileSync(`${dir}/${name}`, 'utf8').trim();
      if (body)
        rows.push(
          ...body
            .split('\n')
            .map((l) => JSON.parse(l) as Record<string, unknown>),
        );
    } catch {
      // skip unreadable file
    }
  }
  return rows;
}

async function pollAudit(
  path: string,
  predicate: (rows: Array<Record<string, unknown>>) => boolean,
): Promise<Array<Record<string, unknown>>> {
  const deadline = Date.now() + 2000;
  let rows = readAudit(path);
  while (!predicate(rows) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
    rows = readAudit(path);
  }
  return rows;
}

describe('gateway app', () => {
  it('happy path: redeem a code then stream events', async () => {
    const { url, pairing } = await boot();
    const { code } = pairing.mint([SESSION_READ]);
    const redeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'phone' }),
    });
    expect(redeem.status).toBe(200);
    const { token, scopes } = (await redeem.json()) as {
      token: string;
      scopes: string[];
    };
    expect(scopes).toEqual([SESSION_READ]);

    const events = await fetch(
      `${url}/session/11111111111111111111111111111111/events`,
      {
        headers: { Authorization: `Bearer ${token}` },
      },
    );
    expect(events.status).toBe(200);
    const text = await events.text();
    expect(text).toContain('"text":"one"');
  });

  it("PROOF (stale-UI diagnosis): bare /session/:id/events routes; the UI's /rc/session/:id/events 404s", async () => {
    // The shipped public/index.html + sw.js call /rc/session/:id/{events,prompt,
    // permission,...}, but commit 6ae9154d4 (2026-07-09) migrated those routes
    // to the BARE /session/:id/* namespace and the web UI was never updated.
    // This locks the mismatch: authenticated, so a 404 is a *routing* miss (no
    // such route), not an auth rejection - proving the phone UI's per-session
    // calls are dead until repointed. See task #37.
    const { url, pairing } = await boot();
    const { code } = pairing.mint([SESSION_READ]);
    const redeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'phone' }),
    });
    const { token } = (await redeem.json()) as { token: string };
    const sid = '11111111111111111111111111111111';
    const auth = { Authorization: `Bearer ${token}` };

    // Bare namespace (server's real mount) → routed, streams.
    const bare = await fetch(`${url}/session/${sid}/events`, { headers: auth });
    expect(bare.status).toBe(200);
    await bare.text(); // drain the SSE body so the socket closes

    // The UI's stale prefix → no such route. 404 (not 401/403) confirms the
    // request got PAST auth and died at routing.
    const prefixed = await fetch(`${url}/rc/session/${sid}/events`, {
      headers: auth,
    });
    expect(prefixed.status).toBe(404);
  });

  it('POST /session (create): a WRITE token creates a session; read-only is denied', async () => {
    // add "New conversation": the gateway now mounts a bare create-session
    // route so a freshly-paired client has a session to drive.
    const { url, pairing } = await boot();

    // A WRITE token creates one (daemon stub returns stub-agent-N).
    const { code: wcode } = pairing.mint([WRITE, SESSION_READ]);
    const wredeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: wcode, label: 'phone' }),
    });
    const { token: wtoken } = (await wredeem.json()) as { token: string };
    const created = await fetch(`${url}/session`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${wtoken}`,
      },
      body: JSON.stringify({ cwd: '' }),
    });
    expect(created.status).toBe(200);
    const body = (await created.json()) as { sessionId: string };
    expect(body.sessionId).toBeTruthy();

    // A session:read-only token cannot create (WRITE required).
    const { code: rcode } = pairing.mint([SESSION_READ]);
    const rredeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: rcode, label: 'viewer' }),
    });
    const { token: rtoken } = (await rredeem.json()) as { token: string };
    const denied = await fetch(`${url}/session`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${rtoken}`,
      },
      body: JSON.stringify({}),
    });
    expect(denied.status).toBe(403);
  });

  it('POST /session/:id/resume: a WRITE token resumes via the daemon; read-only is denied', async () => {
    // add-resume-conversations: the gateway mounts a bare resume route so a
    // phone can reactivate a past conversation on its workspace's daemon.
    const dir = mkdtempSync(join(tmpdir(), 'rc-srv-resume-'));
    const { url, pairing } = await boot();

    // A WRITE token resumes (the stub daemon echoes back sessionId + the
    // posted cwd as workspaceCwd).
    const { code: wcode } = pairing.mint([WRITE, SESSION_READ]);
    const wredeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: wcode, label: 'phone' }),
    });
    const { token: wtoken } = (await wredeem.json()) as { token: string };
    const resumed = await fetch(
      `${url}/session/11111111111111111111111111111111/resume`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${wtoken}`,
        },
        body: JSON.stringify({ cwd: dir }),
      },
    );
    expect(resumed.status).toBe(200);
    const body = (await resumed.json()) as {
      sessionId: string;
      workspaceCwd: string;
    };
    expect(body).toMatchObject({
      sessionId: '11111111111111111111111111111111',
      workspaceCwd: dir,
    });
    expect(stub!.lastResumeSessionBody).toMatchObject({ cwd: dir });

    // A session:read-only token cannot resume (WRITE required).
    const { code: rcode } = pairing.mint([SESSION_READ]);
    const rredeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: rcode, label: 'viewer' }),
    });
    const { token: rtoken } = (await rredeem.json()) as { token: string };
    const denied = await fetch(
      `${url}/session/11111111111111111111111111111111/resume`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${rtoken}`,
        },
        body: JSON.stringify({ cwd: dir }),
      },
    );
    expect(denied.status).toBe(403);
  });

  it('a bridge-scope token can stream a session (the bundle includes session:read)', async () => {
    // add-bridge-protocol slice 1: a `bridge` grant expands to the concrete
    // {bridge, session:read, approve, write} bundle, so a bridge can subscribe
    // to the very stream it bridges - 200, not 403.
    const { url, pairing } = await boot();
    const { code } = pairing.mint([BRIDGE]);
    const redeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'tg-bridge' }),
    });
    expect(redeem.status).toBe(200);
    const { token, scopes } = (await redeem.json()) as {
      token: string;
      scopes: string[];
    };
    expect([...scopes].sort()).toEqual(
      [BRIDGE, SESSION_READ, APPROVE, WRITE].sort(),
    );
    const events = await fetch(
      `${url}/session/11111111111111111111111111111111/events`,
      {
        headers: { Authorization: `Bearer ${token}` },
      },
    );
    expect(events.status).toBe(200); // session:read satisfied by the bundle
  });

  it('rejects an invalid pairing code with 400', async () => {
    const { url } = await boot();
    const res = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'bogus', label: 'x' }),
    });
    expect(res.status).toBe(400);
  });

  it('401s the events route without a token', async () => {
    const { url } = await boot();
    const res = await fetch(
      `${url}/session/11111111111111111111111111111111/events`,
    );
    expect(res.status).toBe(401);
  });

  it('403s when the token lacks session:read', async () => {
    const { url, pairing } = await boot();
    const { code } = pairing.mint([]); // grant no scopes
    const redeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'weak' }),
    });
    const { token } = (await redeem.json()) as { token: string };
    const res = await fetch(
      `${url}/session/11111111111111111111111111111111/events`,
      {
        headers: { Authorization: `Bearer ${token}` },
      },
    );
    expect(res.status).toBe(403);
  });

  it('revoking a token evicts its open SSE stream', async () => {
    const { url, pairing } = await boot({ holdOpenMs: 5000 });

    const ownerCode = pairing.mint([OWNER, SESSION_READ]);
    const ownerRedeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: ownerCode.code, label: 'owner' }),
    });
    const ownerToken = ((await ownerRedeem.json()) as { token: string }).token;

    const victimCode = pairing.mint([SESSION_READ]);
    const victimRedeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: victimCode.code, label: 'victim' }),
    });
    const victim = (await victimRedeem.json()) as { id: string; token: string };

    const ac = new AbortController();
    const stream = await fetch(
      `${url}/session/11111111111111111111111111111111/events`,
      {
        headers: { Authorization: `Bearer ${victim.token}` },
        signal: ac.signal,
      },
    );
    await stream.body!.getReader().read();

    const del = await fetch(`${url}/rc/tokens/${victim.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    expect(del.status).toBe(204);

    const deadline = Date.now() + 5000;
    while (!stub!.eventsAbortedByClient && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(stub!.eventsAbortedByClient).toBe(true);
    ac.abort();
  });

  it('writes audit lines for redeem and a bad-token request', async () => {
    const { url, pairing, auditPath } = await boot();
    const { code } = pairing.mint([OWNER, SESSION_READ]);
    await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'owner' }),
    });
    await fetch(`${url}/session/11111111111111111111111111111111/events`, {
      headers: { Authorization: 'Bearer not-a-token' },
    });

    const rows = await pollAudit(
      auditPath,
      (r) =>
        r.some((x) => x.action === 'pairing_redeemed') &&
        r.some((x) => x.action === 'auth_failed'),
    );
    const actions = rows.map((r) => r.action);
    expect(actions).toContain('pairing_redeemed');
    expect(actions).toContain('auth_failed');
    // Read all daily audit files from the audit dir (daily rotation).
    const auditDir = auditPath.slice(0, auditPath.lastIndexOf('/'));
    const auditText = readdirSync(auditDir)
      .filter((f) => /^audit-.*\.log$/.test(f))
      .map((f) => readFileSync(`${auditDir}/${f}`, 'utf8'))
      .join('');
    expect(auditText).not.toContain('not-a-token');
    // Structural no-secret guarantee: no bearer material ever lands in audit.
    expect(auditText).not.toContain('Bearer');
  });

  it('serves owner GET /rc/audit with recorded events', async () => {
    const { url, pairing } = await boot();
    const { code } = pairing.mint([OWNER, SESSION_READ]);
    const redeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'owner' }),
    });
    const ownerToken = ((await redeem.json()) as { token: string }).token;

    const res = await fetch(`${url}/rc/audit`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    expect(res.status).toBe(200);
    const rows = (await res.json()) as Array<{ action: string }>;
    expect(rows.some((r) => r.action === 'pairing_redeemed')).toBe(true);
  });

  it('owner GET /rc/search?q=x returns 200 with a hits array (no transcripts → [])', async () => {
    const { url, pairing } = await boot();
    const { code } = pairing.mint([OWNER, SESSION_READ]);
    const redeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'owner' }),
    });
    const ownerToken = ((await redeem.json()) as { token: string }).token;

    const res = await fetch(`${url}/rc/search?q=x`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { hits: unknown[] };
    expect(Array.isArray(body.hits)).toBe(true);
    expect(body.hits).toHaveLength(0);
  });

  it('403s GET /rc/search for a non-owner token', async () => {
    const { url, pairing } = await boot();
    const { code } = pairing.mint([SESSION_READ]); // no owner
    const redeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'reader' }),
    });
    const token = ((await redeem.json()) as { token: string }).token;

    const res = await fetch(`${url}/rc/search?q=x`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(403);
  });

  it('a session-locked share token can GET /rc/search (200, confined to its session)', async () => {
    const { url, store, auditPath } = await boot();
    const share = await store.issueShare({
      scopes: [SHARE, SESSION_READ],
      label: 'guest',
      sessionLockId: 'locked-sess',
      ttlSec: 3600,
      parentId: 'owner',
    });
    // The mount (SESSION_READ) admits the share; the in-handler authz confines
    // it to its locked session (no transcripts → empty hits, but 200 not 403).
    const res = await fetch(`${url}/rc/search?q=x&sessionId=someone-else`, {
      headers: { Authorization: `Bearer ${share.token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { hits: unknown[] };
    expect(Array.isArray(body.hits)).toBe(true);
    // The guest search row is share-attributable (cycle 31 / L4).
    const rows = await pollAudit(auditPath, (r) =>
      r.some((x) => x.action === 'search_performed'),
    );
    const a = rows.find((x) => x.action === 'search_performed');
    expect(a).toBeDefined();
    expect(a!.shareId).toBe(share.id);
    expect(a!.shareLabel).toBe('guest');
  });

  it('400s GET /rc/search with a missing q for an owner token', async () => {
    const { url, pairing } = await boot();
    const { code } = pairing.mint([OWNER, SESSION_READ]);
    const redeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'owner' }),
    });
    const ownerToken = ((await redeem.json()) as { token: string }).token;

    const res = await fetch(`${url}/rc/search`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('invalid_query');
  });

  it('403s the non-spawning live-state read for a share token, as it does the plain one (#190)', async () => {
    // The `spawn=0` form names the same sessions as the plain read, so it
    // cannot sit at a looser scope. The plain DaemonClient here has no pool,
    // so a request that reached the handler would answer 501 unpooled: the
    // owner's 501 shows the mount is the same one, and the share's 403 that
    // the scope refused it first.
    const { url, store, pairing } = await boot();
    const share = await store.issueShare({
      scopes: [SHARE, SESSION_READ],
      label: 'guest',
      sessionLockId: 'locked-sess',
      ttlSec: 3600,
      parentId: 'owner',
    });
    const { code } = pairing.mint([OWNER, SESSION_READ]);
    const redeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'owner' }),
    });
    const ownerToken = ((await redeem.json()) as { token: string }).token;
    for (const q of ['', '&spawn=0']) {
      const res = await fetch(
        `${url}/rc/sessions/live-state?workspace=%2Fother${q}`,
        { headers: { Authorization: `Bearer ${share.token}` } },
      );
      expect(res.status).toBe(403);
    }
    const owner = await fetch(
      `${url}/rc/sessions/live-state?workspace=%2Fother&spawn=0`,
      { headers: { Authorization: `Bearer ${ownerToken}` } },
    );
    expect(owner.status).toBe(501);
    expect(((await owner.json()) as { code: string }).code).toBe(
      'live_state_unpooled',
    );
  });

  it('createGatewayApp returns a notifier when push stores are supplied', async () => {
    stub = await startStubDaemon();
    const daemon = new DaemonClient({ baseUrl: stub.baseUrl });
    const dir = mkdtempSync(join(tmpdir(), 'rc-srv-'));
    const store = await TokenStore.open(join(dir, 'tokens.json'));
    const pairing = new PairingService();
    const vapid = await VapidStore.open(join(dir, 'vapid.json'));
    const pushStore = await PushStore.open(join(dir, 'push.json'));

    const withStores = createGatewayApp({
      daemon,
      store,
      pairing,
      vapid,
      pushStore,
    });
    expect(withStores.notifier).toBeDefined();

    const withoutStores = createGatewayApp({ daemon, store, pairing });
    expect(withoutStores.notifier).toBeUndefined();

    // The opt-in coalescing window is accepted and still yields a notifier
    // (cycle 63; default 0 = disabled, so the unset case above is the no-op path).
    const withCoalesce = createGatewayApp({
      daemon,
      store,
      pairing,
      vapid,
      pushStore,
      coalesceWindowMs: 5000,
    });
    expect(withCoalesce.notifier).toBeDefined();
  });

  it('GET /rc/push/digest returns {digests:[]} for owner, 403 for non-owner (cycle 71)', async () => {
    const { url, pairing } = await boot();
    const owner = pairing.mint([OWNER, SESSION_READ]);
    const ownerToken = await (
      await fetch(`${url}/rc/pair/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: owner.code, label: 'owner' }),
      })
    ).json();
    const dr = await fetch(`${url}/rc/push/digest`, {
      headers: { Authorization: `Bearer ${ownerToken.token}` },
    });
    expect(dr.status).toBe(200);
    expect(await dr.json()).toEqual({ digests: [] });

    const reader = pairing.mint([SESSION_READ]);
    const readerToken = await (
      await fetch(`${url}/rc/pair/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: reader.code, label: 'reader' }),
      })
    ).json();
    const dr2 = await fetch(`${url}/rc/push/digest`, {
      headers: { Authorization: `Bearer ${readerToken.token}` },
    });
    expect(dr2.status).toBe(403);
  });

  it('createGatewayApp returns the audit instance', async () => {
    stub = await startStubDaemon();
    const daemon = new DaemonClient({ baseUrl: stub.baseUrl });
    const dir = mkdtempSync(join(tmpdir(), 'rc-srv-'));
    const store = await TokenStore.open(join(dir, 'tokens.json'));
    const pairing = new PairingService();

    const built = createGatewayApp({ daemon, store, pairing });
    expect(built.audit).toBeDefined();
    expect(typeof built.audit.record).toBe('function');
  });

  it('serves the web viewer at /ui/ without auth', async () => {
    const { url } = await boot();
    const res = await fetch(`${url}/ui/`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(await res.text()).toContain('qwen-rc viewer');
  });

  it('serves the push service worker at /ui/sw.js without auth', async () => {
    const { url } = await boot();
    const res = await fetch(`${url}/ui/sw.js`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/javascript/);
  });

  // #182. Served by the same static mount as sw.js. A browser ignores a
  // manifest it is not given as application/manifest+json (or JSON), so the
  // type is pinned here rather than left to whichever mime table ships.
  it('serves the web app manifest and its icon at /ui/ without auth', async () => {
    const { url } = await boot();
    const res = await fetch(`${url}/ui/manifest.webmanifest`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(
      /^application\/manifest\+json/,
    );
    const body = (await res.json()) as {
      display?: string;
      start_url?: string;
      icons?: Array<{ src: string; type?: string }>;
    };
    expect(body.display).toBe('standalone');
    expect(body.start_url).toBe('/ui/');
    const src = body.icons?.[0]?.src ?? '';
    expect(src).not.toBe('');
    const icon = await fetch(new URL(src, `${url}/ui/manifest.webmanifest`));
    expect(icon.status).toBe(200);
    expect(icon.headers.get('content-type')).toMatch(/^image\/svg\+xml/);
  });

  it('serves the vendored virtual-core at /ui/vendor/virtual-core.js without auth', async () => {
    const { url } = await boot();
    const res = await fetch(`${url}/ui/vendor/virtual-core.js`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/javascript/);
    expect(await res.text()).toContain('Virtualizer');
  });

  it('serves the transcript model at /ui/transcript-model.js without auth', async () => {
    const { url } = await boot();
    const res = await fetch(`${url}/ui/transcript-model.js`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/javascript/);
    expect(await res.text()).toContain('TranscriptModel');
  });

  it('serves the transcript view at /ui/transcript-view.js without auth', async () => {
    const { url } = await boot();
    const res = await fetch(`${url}/ui/transcript-view.js`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/javascript/);
    expect(await res.text()).toContain('TranscriptView');
  });

  it('serves the enrollment UI at /ui/index.html', async () => {
    const { url } = await boot();
    const res = await fetch(`${url}/ui/index.html`);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('id="enable"');
    expect(body).toContain('/ui/modules/core-auth-boot.js');
    const authBoot = await (
      await fetch(`${url}/ui/modules/core-auth-boot.js`)
    ).text();
    expect(authBoot).toContain('sw.js');
  });

  it('404s unknown /ui assets', async () => {
    const { url } = await boot();
    const res = await fetch(`${url}/ui/does-not-exist.js`);
    expect(res.status).toBe(404);
  });

  it('serves the share bootstrap page at /ui/share/<token> (dumb sendFile)', async () => {
    const { url } = await boot();
    const res = await fetch(`${url}/ui/share/any-token-value`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(await res.text()).toContain('qwen-rc shared session');
  });

  it('serves the share page at /ui/share too (reload after URL scrub)', async () => {
    const { url } = await boot();
    const res = await fetch(`${url}/ui/share`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('qwen-rc shared session');
  });

  it('the share route does not shadow other /ui static assets', async () => {
    const { url } = await boot();
    const res = await fetch(`${url}/ui/sw.js`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/javascript/);
  });

  it('routes an approve-scoped permission vote to the daemon', async () => {
    const { url, pairing } = await boot();
    const { code } = pairing.mint([SESSION_READ, OWNER, APPROVE]);
    const redeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'owner' }),
    });
    const ownerToken = ((await redeem.json()) as { token: string }).token;

    const mint = await fetch(`${url}/rc/tokens`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
      },
      body: JSON.stringify({
        scopes: [SESSION_READ, APPROVE],
        label: 'approver',
      }),
    });
    expect(mint.status).toBe(200);
    const approveToken = ((await mint.json()) as { token: string }).token;

    const vote = await fetch(`${url}/session/sess-1/permission/req-1`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${approveToken}`,
      },
      body: JSON.stringify({ outcome: 'cancelled' }),
    });
    expect(vote.status).toBe(200);
  });

  it('lets an APPROVE-scoped share vote on its locked session, 403s another (cycle 80 spine)', async () => {
    const { url, pairing } = await boot();
    const { code } = pairing.mint([SESSION_READ, OWNER]);
    const redeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'owner' }),
    });
    const ownerToken = ((await redeem.json()) as { token: string }).token;

    // Owner mints an APPROVE-scoped share locked to sess-1.
    const mint = await fetch(`${url}/rc/share`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
      },
      body: JSON.stringify({
        sessionId: 'sess-1',
        ttlSec: 3600,
        scope: 'approve',
      }),
    });
    expect(mint.status).toBe(201);
    const share = (await mint.json()) as { token: string };

    // Votes on its locked session → passes requireScope(APPROVE)+enforceSessionLock
    // and reaches the daemon (stub answers 200).
    const ok = await fetch(`${url}/session/sess-1/permission/req-1`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${share.token}`,
      },
      body: JSON.stringify({ outcome: 'cancelled' }),
    });
    expect(ok.status).toBe(200);

    // Votes on a DIFFERENT session → 403 session_locked (the lock backstop).
    const wrong = await fetch(`${url}/session/sess-2/permission/req-1`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${share.token}`,
      },
      body: JSON.stringify({ outcome: 'cancelled' }),
    });
    expect(wrong.status).toBe(403);
    expect(((await wrong.json()) as { code: string }).code).toBe(
      'session_locked',
    );
  });

  it('routes a write-scoped prompt to the daemon', async () => {
    const { url, pairing } = await boot();
    const { code } = pairing.mint([SESSION_READ, WRITE]);
    const redeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'writer' }),
    });
    const writeToken = ((await redeem.json()) as { token: string }).token;

    const res = await fetch(`${url}/session/s1/prompt`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${writeToken}`,
      },
      body: JSON.stringify({ prompt: 'hi' }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).stopReason).toBe('end_turn');
  });

  it("a bridge prompt with X-RC-SubActor stamps the audit row's subActor", async () => {
    const { url, pairing, auditPath } = await boot();
    const { code } = pairing.mint([BRIDGE]); // expands to the bridge bundle
    const redeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'tg-bridge' }),
    });
    const bridgeToken = ((await redeem.json()) as { token: string }).token;

    const res = await fetch(`${url}/session/s1/prompt`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bridgeToken}`,
        'X-RC-SubActor': 'telegram:alice',
      },
      body: JSON.stringify({ prompt: 'hi' }),
    });
    expect(res.status).toBe(200);
    const rows = await pollAudit(auditPath, (r) =>
      r.some((x) => x.action === 'prompt_sent'),
    );
    const sent = rows.find((x) => x.action === 'prompt_sent');
    expect(sent?.subActor).toBe('telegram:alice');
  });

  it('mints an invite (OWNER) and a bridge token redeems it (sole bind path)', async () => {
    const { url, pairing } = await boot();
    // Token-for helper inline: mint via pairing then redeem to a bearer token.
    const tokenFor = async (scopes: string[]) => {
      const { code } = pairing.mint(scopes);
      const r = await fetch(`${url}/rc/pair/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, label: 'x' }),
      });
      return ((await r.json()) as { token: string }).token;
    };
    const ownerToken = await tokenFor([OWNER]);
    const bridgeToken = await tokenFor([BRIDGE]);

    // Owner mints an invite for a session.
    const mint = await fetch(`${url}/rc/bridges/invites`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
      },
      body: JSON.stringify({ kind: 'telegram', sessionId: 'sess-1' }),
    });
    expect(mint.status).toBe(200);
    const { token } = (await mint.json()) as { token: string };
    expect(token.startsWith('inv_')).toBe(true);

    // A bridge token redeems it (BRIDGE scope) → learns the session.
    const redeem = await fetch(`${url}/rc/bridges/telegram/invite/redeem`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bridgeToken}`,
      },
      body: JSON.stringify({ token }),
    });
    expect(redeem.status).toBe(200);
    expect((await redeem.json()).sessionId).toBe('sess-1');

    // Single-use: a second redeem fails with the spec error text.
    const again = await fetch(`${url}/rc/bridges/telegram/invite/redeem`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bridgeToken}`,
      },
      body: JSON.stringify({ token }),
    });
    expect(again.status).toBe(400);
    expect((await again.json()).error).toBe('Invalid or expired invite token');
  });

  it('a non-OWNER token cannot mint an invite (403)', async () => {
    const { url, pairing } = await boot();
    const { code } = pairing.mint([SESSION_READ, WRITE]); // no owner
    const r = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'x' }),
    });
    const token = ((await r.json()) as { token: string }).token;
    const mint = await fetch(`${url}/rc/bridges/invites`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ kind: 'telegram', sessionId: 'sess-1' }),
    });
    expect(mint.status).toBe(403);
  });

  it('a non-BRIDGE token cannot redeem an invite (403)', async () => {
    const { url, pairing } = await boot();
    // session:read+approve (a plain phone), no bridge scope.
    const { code } = pairing.mint([SESSION_READ, APPROVE]);
    const r = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'x' }),
    });
    const token = ((await r.json()) as { token: string }).token;
    const redeem = await fetch(`${url}/rc/bridges/telegram/invite/redeem`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ token: 'inv_whatever' }),
    });
    expect(redeem.status).toBe(403);
  });

  it('a NON-bridge write token sending X-RC-SubActor gets 400 sub_actor_forbidden_scope', async () => {
    const { url, pairing } = await boot();
    const { code } = pairing.mint([SESSION_READ, WRITE]); // no bridge
    const redeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'writer' }),
    });
    const writeToken = ((await redeem.json()) as { token: string }).token;

    const res = await fetch(`${url}/session/s1/prompt`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${writeToken}`,
        'X-RC-SubActor': 'telegram:victim', // non-bridge scope → rejected
      },
      body: JSON.stringify({ prompt: 'hi' }),
    });
    expect(res.status).toBe(400);
    const json = (await res.json()) as { code: string };
    expect(json.code).toBe('sub_actor_forbidden_scope');
  });

  it('403s the fork route for a token lacking write', async () => {
    const { url, pairing } = await boot();
    const { code } = pairing.mint([SESSION_READ]); // no write
    const redeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'reader' }),
    });
    const token = ((await redeem.json()) as { token: string }).token;

    const res = await fetch(
      `${url}/session/11111111111111111111111111111111/fork`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({}),
      },
    );
    expect(res.status).toBe(403);
  });

  it('mounts the fork route: 404s a missing parent for a write token', async () => {
    const { url, pairing } = await boot();
    const { code } = pairing.mint([SESSION_READ, WRITE]);
    const redeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'forker' }),
    });
    const writeToken = ((await redeem.json()) as { token: string }).token;

    // A syntactically-valid but nonexistent parent id under the stub's
    // /stub/workspace chats dir → 404 parent_transcript_not_found.
    const res = await fetch(
      `${url}/session/22222222222222222222222222222222/fork`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${writeToken}`,
        },
        body: JSON.stringify({}),
      },
    );
    expect(res.status).toBe(404);
    expect((await res.json()).code).toBe('parent_transcript_not_found');
  });

  it('with a session WAL wired, a resume hands back its watermark in the gateway numbering (#174)', async () => {
    const walDir = mkdtempSync(join(tmpdir(), 'rc-srv-wal-'));
    const sid = '33333333333333333333333333333333';
    // A WAL whose newest relayed frame put the daemon's raw 1 (epoch e2) at
    // gateway id 5: that epoch's offset is 4.
    const wal = getSharedWal(walDir, sid);
    wal.append({
      id: 4,
      v: 1,
      type: 'session_update',
      data: {},
      _rc: { raw: 4, epoch: 'e1' },
    });
    wal.append({
      id: 5,
      v: 1,
      type: 'session_update',
      data: {},
      _rc: { raw: 1, epoch: 'e2' },
    });
    stub = await startStubDaemon();
    const client = new DaemonClient({ baseUrl: stub.baseUrl });
    const daemon = new Proxy(client, {
      get(target, prop) {
        if (prop === 'resumeSession') {
          return async (id: string, req: { workspaceCwd: string }) => ({
            sessionId: id,
            workspaceCwd: req.workspaceCwd,
            attached: true,
            state: {},
            lastEventId: 9,
            eventEpoch: 'e2',
          });
        }
        const v = Reflect.get(target, prop, target) as unknown;
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    await stub.close();
    stub = undefined;
    const { url, pairing } = await boot(undefined, { daemon, walDir });
    const { code } = pairing.mint([WRITE, SESSION_READ]);
    const redeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'phone' }),
    });
    const { token } = (await redeem.json()) as { token: string };
    const res = await fetch(`${url}/session/${sid}/resume`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ cwd: walDir }),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { lastEventId: number }).lastEventId).toBe(
      13,
    );
  });

  it('with a session WAL wired, a fork writes its markers to the parent and child WALs (#174)', async () => {
    const walDir = mkdtempSync(join(tmpdir(), 'rc-srv-wal-'));
    const runtime = mkdtempSync(join(tmpdir(), 'rc-srv-rt-'));
    const parentId = '44444444444444444444444444444444';
    const prior = process.env['QWEN_RUNTIME_DIR'];
    process.env['QWEN_RUNTIME_DIR'] = runtime;
    try {
      const chats = resolveChatsDir('/stub/workspace');
      mkdirSync(chats, { recursive: true });
      writeFileSync(
        join(chats, `${parentId}.jsonl`),
        JSON.stringify({
          uuid: 'p0',
          parentUuid: null,
          sessionId: parentId,
          cwd: '/stub/workspace',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'hello' }] },
        }) + '\n',
      );
      const { url, pairing } = await boot(undefined, { walDir });
      const { code } = pairing.mint([SESSION_READ, WRITE]);
      const redeem = await fetch(`${url}/rc/pair/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, label: 'forker' }),
      });
      const { token } = (await redeem.json()) as { token: string };
      const res = await fetch(`${url}/session/${parentId}/fork`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(200);
      const { sessionId: childId } = (await res.json()) as {
        sessionId: string;
      };
      const parentFrames = [
        ...decodeSegment(join(walDir, 'wal', `${parentId}.log`)),
      ];
      expect(parentFrames.map((f) => f.type)).toEqual(['session_forked']);
      const childFrames = [
        ...decodeSegment(join(walDir, 'wal', `${childId}.log`)),
      ];
      expect(childFrames.map((f) => f.type)).toEqual(['child_forked']);
    } finally {
      if (prior === undefined) delete process.env['QWEN_RUNTIME_DIR'];
      else process.env['QWEN_RUNTIME_DIR'] = prior;
      rmSync(runtime, { recursive: true, force: true });
    }
  });

  it('403s the rewind route for a write token (owner scope required)', async () => {
    const { url, pairing } = await boot();
    // owner ⊄ write: a write token is strictly weaker than owner, so the
    // OWNER-gated rewind route must reject it BEFORE the handler runs.
    const { code } = pairing.mint([SESSION_READ, WRITE]);
    const redeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'writer' }),
    });
    const writeToken = ((await redeem.json()) as { token: string }).token;

    const res = await fetch(
      `${url}/session/11111111111111111111111111111111/rewind`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${writeToken}`,
        },
        body: JSON.stringify({ toTurn: 0 }),
      },
    );
    expect(res.status).toBe(403);
  });

  it('mounts the rewind route: an owner token reaches the handler (not 403)', async () => {
    const { url, pairing } = await boot();
    const { code } = pairing.mint([OWNER]);
    const redeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'owner' }),
    });
    const ownerToken = ((await redeem.json()) as { token: string }).token;

    // No on-disk transcript was written for this id, so the handler answers
    // 404 (session/parent transcript not found). The assertion is that OWNER
    // scope reaches the handler at all - i.e. NOT 403.
    const res = await fetch(
      `${url}/session/11111111111111111111111111111111/rewind`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ownerToken}`,
        },
        body: JSON.stringify({ toTurn: 0 }),
      },
    );
    expect(res.status).not.toBe(403);
  });

  it('rewind shares the prompt route PromptQueue: 409 rewind_in_progress while a prompt holds the slot', async () => {
    // Behavioural proof that server.ts injects the SAME PromptQueue instance
    // into both the prompt route and the rewind route. The prompt route
    // acquires the per-session FIFO slot BEFORE calling the daemon and holds it
    // until the daemon responds; a long promptDelayMs keeps it held. The rewind
    // route's guard is a zero-wait acquire on that same session slot - if (and
    // only if) it is the same queue object, a held slot makes rewind fail
    // immediately with 409 rewind_in_progress (a separate queue would let the
    // rewind proceed to a 404 transcript-not-found instead). The delay is long
    // enough that the slot is provably held during the ~ms-scale rewind probe,
    // yet short enough that awaiting the prompt at the end keeps teardown quick.
    const sessionId = '33333333333333333333333333333333';
    const { url, pairing } = await boot({ promptDelayMs: 5000 });
    const { code } = pairing.mint([OWNER]); // owner ⊃ write: prompts AND rewinds
    const redeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'owner' }),
    });
    const token = ((await redeem.json()) as { token: string }).token;

    // Fire the prompt WITHOUT awaiting: it acquires and holds the session slot
    // while the stub daemon sits on the 5s delay.
    const promptPromise = fetch(`${url}/session/${sessionId}/prompt`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ prompt: 'hold the slot' }),
    }).catch(() => undefined);

    // The stub records the prompt body the instant the request arrives (before
    // the delay), which is strictly after the gateway has acquired the queue
    // slot - so this poll proves the slot is held before we probe the rewind.
    // The 5s deadline matches the prompt delay: a round-trip stalling longer
    // than that is a hard stall, not a slot race.
    const deadline = Date.now() + 5000;
    while (stub!.lastPromptBody === undefined && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(stub!.lastPromptBody).toBeDefined();

    const rewind = await fetch(`${url}/session/${sessionId}/rewind`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ toTurn: 0 }),
    });
    expect(rewind.status).toBe(409);
    expect((await rewind.json()).code).toBe('rewind_in_progress');

    await promptPromise; // let the in-flight prompt settle before teardown
  });

  it('records activity on a prompt POST without breaking the route (working-device middleware wired)', async () => {
    const { url, pairing } = await boot();
    const { code } = pairing.mint([SESSION_READ, APPROVE, WRITE]);
    const redeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'worker' }),
    });
    const token = ((await redeem.json()) as { token: string }).token;

    const res = await fetch(`${url}/session/s1/prompt`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ prompt: 'hi' }),
    });
    // The recordActivity middleware runs after requireScope and must not alter
    // the route's normal 200 response.
    expect(res.status).toBe(200);
    expect((await res.json()).stopReason).toBe('end_turn');
  });

  it('403s a prompt from a session:read-only token', async () => {
    const { url, pairing } = await boot();
    const { code } = pairing.mint([SESSION_READ]);
    const redeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'reader' }),
    });
    const readToken = ((await redeem.json()) as { token: string }).token;

    const res = await fetch(`${url}/session/s1/prompt`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${readToken}`,
      },
      body: JSON.stringify({ prompt: 'hi' }),
    });
    expect(res.status).toBe(403);
  });

  it('serves the push vapid + subscribe round-trip for a session:read token', async () => {
    const { url, pairing } = await boot();
    const { code } = pairing.mint([SESSION_READ]);
    const redeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'reader' }),
    });
    const token = ((await redeem.json()) as { token: string }).token;

    const vapidRes = await fetch(`${url}/rc/push/vapid`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(vapidRes.status).toBe(200);
    const vapidBody = (await vapidRes.json()) as {
      applicationServerKey: string;
    };
    expect(vapidBody.applicationServerKey.length).toBeGreaterThan(0);

    const sub = await fetch(`${url}/rc/push/subscribe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        subscription: {
          endpoint: 'https://fcm.googleapis.com/fcm/send/1',
          keys: { p256dh: 'p', auth: 'a' },
        },
      }),
    });
    expect(sub.status).toBe(201);

    const list = await fetch(`${url}/rc/push/subscriptions`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(list.status).toBe(200);
    const listBody = (await list.json()) as { subscriptions: unknown[] };
    expect(listBody.subscriptions).toHaveLength(1);
  });

  it('owner subscribes then POST /rc/push/test returns 200 {sent:1}', async () => {
    const { url, pairing } = await boot();
    const { code } = pairing.mint([SESSION_READ, OWNER]);
    const redeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'owner' }),
    });
    const token = ((await redeem.json()) as { token: string }).token;

    const sub = await fetch(`${url}/rc/push/subscribe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        subscription: {
          endpoint: 'https://fcm.googleapis.com/fcm/send/owner-test',
          keys: { p256dh: 'p', auth: 'a' },
        },
      }),
    });
    expect(sub.status).toBe(201);

    const test = await fetch(`${url}/rc/push/test`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ sessionId: 'sess-test' }),
    });
    expect(test.status).toBe(200);
    const body = (await test.json()) as { sent: number };
    expect(body.sent).toBe(1);
  });

  it('subscribe then PATCH /rc/push/subscriptions/:id prefs returns 200 via the mounted router', async () => {
    const { url, pairing } = await boot();
    const { code } = pairing.mint([SESSION_READ, OWNER]);
    const redeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'owner' }),
    });
    const token = ((await redeem.json()) as { token: string }).token;

    const sub = await fetch(`${url}/rc/push/subscribe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        subscription: {
          endpoint: 'https://fcm.googleapis.com/fcm/send/prefs-target',
          keys: { p256dh: 'p', auth: 'a' },
        },
      }),
    });
    expect(sub.status).toBe(201);
    const subId = ((await sub.json()) as { id: string }).id;

    const patch = await fetch(`${url}/rc/push/subscriptions/${subId}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ prefs: ['task.completed'] }),
    });
    expect(patch.status).toBe(200);
    const patchBody = (await patch.json()) as { id: string; prefs: string[] };
    expect(patchBody.prefs).toEqual(['task.completed']);
  });

  it('owner can POST /rc/routing/snooze then GET reports active', async () => {
    const { url, pairing } = await boot();
    const { code } = pairing.mint([SESSION_READ, OWNER]);
    const redeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'owner' }),
    });
    const token = ((await redeem.json()) as { token: string }).token;

    const post = await fetch(`${url}/rc/routing/snooze`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ durationSec: 60 }),
    });
    expect(post.status).toBe(200);
    const postBody = (await post.json()) as { until: number; scope: string };
    expect(postBody.scope).toBe('all');

    const get = await fetch(`${url}/rc/routing/snooze`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(get.status).toBe(200);
    const getBody = (await get.json()) as { active: boolean };
    expect(getBody.active).toBe(true);
  });

  it('403s POST /rc/routing/snooze for a session:read-only token', async () => {
    const { url, pairing } = await boot();
    const { code } = pairing.mint([SESSION_READ]); // no owner
    const redeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'reader' }),
    });
    const token = ((await redeem.json()) as { token: string }).token;

    const res = await fetch(`${url}/rc/routing/snooze`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ durationSec: 60 }),
    });
    expect(res.status).toBe(403);
  });

  it('mints a session-locked share; its token reaches the locked session but is 403d on others and on prompt', async () => {
    const { url, pairing } = await boot();
    // Owner mints the share for session s1.
    const { code } = pairing.mint([SESSION_READ, OWNER]);
    const redeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'owner' }),
    });
    const ownerToken = ((await redeem.json()) as { token: string }).token;

    const mint = await fetch(`${url}/rc/share`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
      },
      body: JSON.stringify({ sessionId: 's1', ttlSec: 3600 }),
    });
    expect(mint.status).toBe(201);
    const share = (await mint.json()) as {
      id: string;
      token: string;
      url: string;
    };
    expect(share.url).toBe('/ui/share/' + share.token);

    // The share token reaches its own locked session (passes the lock - not 403).
    const ok = await fetch(`${url}/session/s1/events`, {
      headers: { Authorization: `Bearer ${share.token}` },
    });
    expect(ok.status).not.toBe(403);

    // The share token on a DIFFERENT session → 403 session_locked.
    const wrong = await fetch(`${url}/session/s2/events`, {
      headers: { Authorization: `Bearer ${share.token}` },
    });
    expect(wrong.status).toBe(403);
    expect(((await wrong.json()) as { code: string }).code).toBe(
      'session_locked',
    );

    // The share token on the prompt route (its own session) → 403: no write scope.
    const prompt = await fetch(`${url}/session/s1/prompt`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${share.token}`,
      },
      body: JSON.stringify({ prompt: 'x' }),
    });
    expect(prompt.status).toBe(403);

    // GET /rc/share (owner) lists the minted share.
    const list = await fetch(`${url}/rc/share`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    expect(list.status).toBe(200);
    const listBody = (await list.json()) as {
      shares: Array<{ id: string; sessionLockId: string }>;
    };
    expect(listBody.shares.some((s) => s.id === share.id)).toBe(true);
  });

  it('a share token redeems via GET /rc/share/whoami (mounted before the owner gate); an owner token is 403d there', async () => {
    const { url, pairing } = await boot();
    const { code } = pairing.mint([SESSION_READ, OWNER]);
    const redeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'owner' }),
    });
    const ownerToken = ((await redeem.json()) as { token: string }).token;

    const mint = await fetch(`${url}/rc/share`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
      },
      body: JSON.stringify({ sessionId: 's1', ttlSec: 3600, maxUses: 1 }),
    });
    const share = (await mint.json()) as { id: string; token: string };

    // The share token reaches whoami (NOT 403d by the owner gate) and redeems.
    const who = await fetch(`${url}/rc/share/whoami`, {
      headers: { Authorization: `Bearer ${share.token}` },
    });
    expect(who.status).toBe(200);
    const meta = (await who.json()) as {
      sessionId: string;
      usesRemaining: number;
    };
    expect(meta).toMatchObject({ sessionId: 's1', usesRemaining: 0 });

    // A fresh (cookie-less) redemption is now exhausted.
    const again = await fetch(`${url}/rc/share/whoami`, {
      headers: { Authorization: `Bearer ${share.token}` },
    });
    expect(again.status).toBe(410);

    // An owner token lacks SHARE → 403 at whoami (route order + scope gate).
    const ownerWho = await fetch(`${url}/rc/share/whoami`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    expect(ownerWho.status).toBe(403);
  });

  it('403s POST /rc/share for a non-owner token', async () => {
    const { url, pairing } = await boot();
    const { code } = pairing.mint([SESSION_READ]); // no owner
    const redeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'reader' }),
    });
    const token = ((await redeem.json()) as { token: string }).token;

    const res = await fetch(`${url}/rc/share`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ sessionId: 's1', ttlSec: 3600 }),
    });
    expect(res.status).toBe(403);
  });

  it('GET /rc/commands lists workspace commands with invocableByYou for a write caller', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rc-cmd-ws-'));
    const cmdDir = join(dir, '.qwen', 'commands');
    mkdirSync(cmdDir, { recursive: true });
    writeFileSync(
      join(cmdDir, 'triage.md'),
      '---\nname: triage\ndescription: triage it\nscope: write\n---\nbody ${args}',
    );
    const { url, pairing } = await boot({ workspaceCwd: dir });
    const { code } = pairing.mint([SESSION_READ, WRITE]);
    const redeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'writer' }),
    });
    const token = ((await redeem.json()) as { token: string }).token;

    const res = await fetch(`${url}/rc/commands`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      v: number;
      commands: Array<{ name: string; invocableByYou: boolean }>;
    };
    expect(body.v).toBe(1);
    const triage = body.commands.find((c) => c.name === 'triage');
    expect(triage).toBeDefined();
    expect(triage!.invocableByYou).toBe(true);
  });

  it('401s GET /rc/commands without a token', async () => {
    const { url } = await boot();
    const res = await fetch(`${url}/rc/commands`);
    expect(res.status).toBe(401);
  });

  it('403s GET /rc/commands for a token lacking session:read', async () => {
    const { url, pairing } = await boot();
    // `share` is a pure marker scope with no functional implications - it does
    // NOT imply session:read (unlike write/approve/owner which all do via the
    // implication hierarchy). Use it to exercise the 403 path.
    const { code } = pairing.mint([SHARE]);
    const redeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'share-marker-only' }),
    });
    const token = ((await redeem.json()) as { token: string }).token;
    const res = await fetch(`${url}/rc/commands`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(403);
  });

  it('404s POST /session/:id/command/:name for an unknown command (route wired)', async () => {
    const { url, pairing } = await boot();
    const { code } = pairing.mint([SESSION_READ, WRITE]);
    const redeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'writer' }),
    });
    const token = ((await redeem.json()) as { token: string }).token;
    const res = await fetch(`${url}/session/s1/command/nope`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { code: string }).code).toBe(
      'unknown_command',
    );
  });

  it('403s POST /session/:id/command/:name for a session:read-only token', async () => {
    const { url, pairing } = await boot();
    const { code } = pairing.mint([SESSION_READ]); // no write
    const redeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'reader' }),
    });
    const token = ((await redeem.json()) as { token: string }).token;
    const res = await fetch(`${url}/session/s1/command/whatever`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(403);
  });

  it('403s the push vapid route for a token lacking session:read', async () => {
    const { url, pairing } = await boot();
    // `share` is a pure marker scope with no functional implications - it does
    // NOT imply session:read (unlike owner/write/approve which all do). Use it
    // to exercise the 403 path on the vapid route.
    const { code } = pairing.mint([SHARE]);
    const redeem = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'share-marker-only' }),
    });
    const token = ((await redeem.json()) as { token: string }).token;

    const res = await fetch(`${url}/rc/push/vapid`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(403);
  });
});

describe('GET /ui/clients-manifest.json (multi-workspace-client)', () => {
  const TOML = '[[daemon]]\nname = "a"\nurl = "https://h:4170"\n';
  async function redeem(
    url: string,
    pairing: PairingService,
    scopes: string[],
  ) {
    const { code } = pairing.mint(scopes);
    const r = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'x' }),
    });
    return ((await r.json()) as { token: string }).token;
  }

  it('owner token → 200 parsed manifest (route resolves before the static /ui mount)', async () => {
    const { url, pairing } = await boot(undefined, {
      clientsManifestReadToml: async () => TOML,
    });
    const token = await redeem(url, pairing, [OWNER]);
    const r = await fetch(`${url}/ui/clients-manifest.json`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { daemons: unknown[] };
    expect(body.daemons).toHaveLength(1);
  });

  it('read-scope token → 403', async () => {
    const { url, pairing } = await boot(undefined, {
      clientsManifestReadToml: async () => TOML,
    });
    const token = await redeem(url, pairing, [SESSION_READ]);
    const r = await fetch(`${url}/ui/clients-manifest.json`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(r.status).toBe(403);
  });

  it('no token → 401', async () => {
    const { url } = await boot(undefined, {
      clientsManifestReadToml: async () => TOML,
    });
    const r = await fetch(`${url}/ui/clients-manifest.json`);
    expect(r.status).toBe(401);
  });
});

describe('APNs registration auth floor (native-mobile-shells)', () => {
  async function redeemToken(
    url: string,
    pairing: PairingService,
    scopes: string[],
  ) {
    const { code } = pairing.mint(scopes);
    const r = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'x' }),
    });
    return ((await r.json()) as { token: string }).token;
  }
  const body = {
    deviceToken: '0123456789abcdef'.repeat(4), // realistic 64-hex APNs token
    bundleId: 'dev.qwen.rc',
    shellVersion: '1.0.0',
  };

  it('requires session:read - a zero-scope token is 403', async () => {
    const apnsDir = mkdtempSync(join(tmpdir(), 'rc-apns-floor-'));
    const apnsStore = await ApnsStore.open(join(apnsDir, 'apns.json'));
    const { url, pairing } = await boot(undefined, { apnsStore });
    const token = await redeemToken(url, pairing, []); // no scopes
    const r = await fetch(`${url}/rc/native-push/apns/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });
    expect(r.status).toBe(403);
    expect(apnsStore.listAll()).toHaveLength(0);
    rmSync(apnsDir, { recursive: true, force: true });
  });

  it('a session:read token can register (201)', async () => {
    const apnsDir = mkdtempSync(join(tmpdir(), 'rc-apns-ok-'));
    const apnsStore = await ApnsStore.open(join(apnsDir, 'apns.json'));
    const { url, pairing } = await boot(undefined, { apnsStore });
    const token = await redeemToken(url, pairing, [SESSION_READ]);
    const r = await fetch(`${url}/rc/native-push/apns/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });
    expect(r.status).toBe(201);
    rmSync(apnsDir, { recursive: true, force: true });
  });
});

describe('GET /.well-known/assetlinks.json is PUBLIC (native-mobile-shells)', () => {
  const LINKS = [
    {
      relation: ['delegate_permission/common.handle_all_urls'],
      target: { namespace: 'android_app', package_name: 'dev.qwen.rc' },
    },
  ];

  it('serves 200 with NO Authorization header when a TWA is configured', async () => {
    const { url } = await boot(undefined, { assetLinks: () => LINKS });
    const r = await fetch(`${url}/.well-known/assetlinks.json`); // no bearer
    expect(r.status).toBe(200); // the point: NOT 401 (mounted before bearerResolve)
    expect(await r.json()).toEqual(LINKS);
  });

  it('serves 404 (not 401) with no token when no TWA is configured', async () => {
    const { url } = await boot(undefined, { assetLinks: () => null });
    const r = await fetch(`${url}/.well-known/assetlinks.json`);
    expect(r.status).toBe(404);
  });
});

describe('APNs token-revoke cascade (native-mobile-shells)', () => {
  it('revoking a token removes its APNs subscriptions in the same request', async () => {
    const apnsDir = mkdtempSync(join(tmpdir(), 'rc-apns-srv-'));
    const apnsStore = await ApnsStore.open(join(apnsDir, 'apns.json'));
    const { url, pairing } = await boot(undefined, { apnsStore });

    // Mint+redeem an owner token (to call DELETE /rc/tokens/:id) and a victim.
    const owner = pairing.mint([OWNER]);
    const ownerToken = (
      (await (
        await fetch(`${url}/rc/pair/redeem`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: owner.code, label: 'owner' }),
        })
      ).json()) as { token: string }
    ).token;

    const victim = pairing.mint([SESSION_READ]);
    const victimRes = (await (
      await fetch(`${url}/rc/pair/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: victim.code, label: 'phone' }),
      })
    ).json()) as { id: string; token: string };

    // The victim registers an APNs device token.
    await fetch(`${url}/rc/native-push/apns/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${victimRes.token}`,
      },
      body: JSON.stringify({
        deviceToken: '0123456789abcdef'.repeat(4),
        bundleId: 'dev.qwen.rc',
        shellVersion: '1.0.0',
      }),
    });
    expect(apnsStore.listAll()).toHaveLength(1);

    // Owner revokes the victim token → subscriptions cascade-removed.
    const del = await fetch(`${url}/rc/tokens/${victimRes.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    expect(del.status).toBe(204);
    expect(apnsStore.listAll()).toHaveLength(0);

    rmSync(apnsDir, { recursive: true, force: true });
  });

  it('delivers a permission.required to a registered APNs device through the wired sender', async () => {
    const apnsDir = mkdtempSync(join(tmpdir(), 'rc-apns-deliver-'));
    const apnsStore = await ApnsStore.open(join(apnsDir, 'apns.json'));
    // Fake the HTTP/2 transport to Apple (the vendor ceiling) and capture POSTs.
    const posts: Array<{ deviceToken: string; topic: string; jwt: string }> =
      [];
    const transport = {
      post: async (req: {
        deviceToken: string;
        topic: string;
        jwt: string;
      }) => {
        posts.push({
          deviceToken: req.deviceToken,
          topic: req.topic,
          jwt: req.jwt,
        });
        return { status: 200 };
      },
    };
    const { url, pairing, notifier } = await boot(undefined, {
      apnsStore,
      apns: {
        signer: { token: () => 'fake-jwt' },
        bundleId: 'dev.qwen.rc',
        host: 'api.push.apple.com',
        transport,
      },
    });

    // Redeem an approver token (scope gate) and register its APNs device.
    const approver = pairing.mint([SESSION_READ, APPROVE]);
    const approverToken = (
      (await (
        await fetch(`${url}/rc/pair/redeem`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: approver.code, label: 'phone' }),
        })
      ).json()) as { token: string }
    ).token;
    await fetch(`${url}/rc/native-push/apns/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${approverToken}`,
      },
      body: JSON.stringify({
        deviceToken: 'abcdef0123456789'.repeat(4), // realistic 64-hex token
        bundleId: 'dev.qwen.rc',
        shellVersion: '1.0.0',
      }),
    });

    // Drive a notification through the gateway's own (wired) notifier.
    await notifier!.notify(
      {
        type: 'permission_request',
        data: { toolCall: { name: 'bash' }, requestId: 'r1' },
      },
      { sessionId: 's1' },
    );

    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({
      deviceToken: 'abcdef0123456789'.repeat(4),
      topic: 'dev.qwen.rc',
      jwt: 'fake-jwt',
    });

    rmSync(apnsDir, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// CORS preflight + actual-request middleware (Task 1.4)
// ---------------------------------------------------------------------------

describe('CORS preflight and actual-request middleware', () => {
  it('OPTIONS from an unlisted origin returns 403 with no ACAO header', async () => {
    const { url } = await boot();
    const res = await fetch(`${url}/rc/health`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://unlisted.evil.com',
        'Access-Control-Request-Method': 'GET',
      },
    });
    expect(res.status).toBe(403);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('OPTIONS from an allowlisted origin returns 204 with ACAO + credentials + Vary', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rc-cors-srv-'));
    const s = await TokenStore.open(join(dir, 'tokens.json'));
    await s.admitOrigin('https://app.example.com', 'tok1');
    const { url: url2 } = await boot(undefined, {
      store: s,
    });
    const res = await fetch(`${url2}/rc/health`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://app.example.com',
        'Access-Control-Request-Method': 'GET',
      },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe(
      'https://app.example.com',
    );
    expect(res.headers.get('access-control-allow-credentials')).toBe('true');
    expect(res.headers.get('vary')).toBe('Origin');
  });

  it('actual GET from an unlisted origin has no ACAO header (still 200 for public routes)', async () => {
    const { url } = await boot();
    const res = await fetch(`${url}/rc/health`, {
      headers: { Origin: 'https://unlisted.evil.com' },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('actual GET from an allowlisted origin gets ACAO + credentials + Vary', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rc-cors-srv2-'));
    const s = await TokenStore.open(join(dir, 'tokens.json'));
    await s.admitOrigin('https://app.example.com', 'tok1');
    const { url: url2 } = await boot(undefined, { store: s });
    const res = await fetch(`${url2}/rc/health`, {
      headers: { Origin: 'https://app.example.com' },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe(
      'https://app.example.com',
    );
    expect(res.headers.get('access-control-allow-credentials')).toBe('true');
    expect(res.headers.get('vary')).toBe('Origin');
  });

  it('GET /rc/cors returns 200 with origins array for owner token', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rc-cors-srv3-'));
    const s = await TokenStore.open(join(dir, 'tokens.json'));
    const p = new PairingService();
    const { url } = await boot(undefined, { store: s, pairing: p });
    const { code } = p.mint(['owner']);
    const redeemRes = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'owner' }),
    });
    const { token: ownerToken } = (await redeemRes.json()) as { token: string };
    await s.admitOrigin('https://app.example.com', 'tok1');
    const res = await fetch(`${url}/rc/cors`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { origins: Array<{ origin: string }> };
    expect(
      body.origins.some((o) => o.origin === 'https://app.example.com'),
    ).toBe(true);
  });
});

describe('#165 unauthenticated traffic cannot grow the audit log per request', () => {
  it('a flood of refused CORS preflights from one peer writes one row', async () => {
    const { url, auditPath } = await boot();
    for (let i = 0; i < 25; i++) {
      const r = await fetch(`${url}/rc/tokens`, {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://evil.example',
          'Access-Control-Request-Method': 'POST',
        },
      });
      expect(r.status).toBe(403);
    }
    const rows = await pollAudit(auditPath, (r) =>
      r.some((x) => x.action === 'cors_denied'),
    );
    // Give any stray per-request rows time to land before counting.
    await new Promise((r) => setTimeout(r, 100));
    const denied = readAudit(auditPath).filter(
      (x) => x.action === 'cors_denied',
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(denied).toHaveLength(1);
    expect(denied[0]!.detail).toMatchObject({
      origin: 'https://evil.example',
      phase: 'preflight',
      count: 1,
    });
  });

  it('a flood of bad bearer tokens from one peer writes one row', async () => {
    const { url, auditPath } = await boot();
    for (let i = 0; i < 25; i++) {
      const r = await fetch(`${url}/rc/tokens`, {
        headers: { Authorization: 'Bearer qwk_wrong' },
      });
      expect(r.status).toBe(401);
    }
    await pollAudit(auditPath, (r) =>
      r.some((x) => x.action === 'auth_failed'),
    );
    await new Promise((r) => setTimeout(r, 100));
    const failed = readAudit(auditPath).filter(
      (x) => x.action === 'auth_failed',
    );
    expect(failed).toHaveLength(1);
    expect(failed[0]!.detail).toMatchObject({ count: 1 });
  });
});

describe('#165 model-call routes are rate limited per token', () => {
  const SID = '11111111-1111-1111-1111-111111111111';
  async function tokenFor(
    url: string,
    pairing: PairingService,
    scopes: string[],
  ) {
    const { code } = pairing.mint(scopes);
    const r = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'x' }),
    });
    return ((await r.json()) as { token: string }).token;
  }
  async function hit(url: string, path: string, token: string) {
    const r = await fetch(`${url}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ question: 'what changed?' }),
    });
    return {
      status: r.status,
      code: ((await r.json().catch(() => ({}))) as { code?: string }).code,
    };
  }

  it('a view-only token cannot loop /recap past the cap', async () => {
    const { url, pairing, auditPath } = await boot(undefined, {
      subActorCap: 2,
    });
    const reader = await tokenFor(url, pairing, [SESSION_READ]);
    const path = `/session/${SID}/recap`;
    expect((await hit(url, path, reader)).status).not.toBe(429);
    expect((await hit(url, path, reader)).status).not.toBe(429);
    const third = await hit(url, path, reader);
    expect(third.status).toBe(429);
    expect(third.code).toBe('rate_limited');
    // Per token: another reader has its own window.
    const other = await tokenFor(url, pairing, [SESSION_READ]);
    expect((await hit(url, path, other)).status).not.toBe(429);
    const rows = await pollAudit(auditPath, (r) =>
      r.some((x) => x.action === 'token_rate_limited'),
    );
    expect(rows.filter((x) => x.action === 'token_rate_limited')).toHaveLength(
      1,
    );
  });

  it('/btw is capped per token for a write token too', async () => {
    const { url, pairing } = await boot(undefined, { subActorCap: 2 });
    const writer = await tokenFor(url, pairing, [WRITE]);
    const path = `/session/${SID}/btw`;
    await hit(url, path, writer);
    await hit(url, path, writer);
    const third = await hit(url, path, writer);
    expect(third.status).toBe(429);
    expect(third.code).toBe('rate_limited');
  });
});

describe('#205 token revoke cascade (web push, APNs, digest, audit)', () => {
  const SUB = (n: number) => ({
    endpoint: `https://push.example.com/${n}`,
    keys: { p256dh: 'p', auth: 'a' },
  });

  async function setup() {
    const apnsDir = mkdtempSync(join(tmpdir(), 'rc-rev205-'));
    const apnsStore = await ApnsStore.open(join(apnsDir, 'apns.json'));
    const booted = await boot(undefined, { apnsStore });
    const { store, pushStore } = booted;
    const owner = await store.issue([OWNER, SESSION_READ], 'owner');
    const victim = await store.issue([SESSION_READ, APPROVE], 'victim');
    const bystander = await store.issue([SESSION_READ, APPROVE], 'bystander');
    const device = (tokenId: string, n: number) =>
      apnsStore.register({
        tokenId,
        deviceToken: `${n}`.padStart(64, 'a'),
        bundleId: 'dev.qwen.rc',
        shellVersion: '1.0.0',
      });
    return {
      ...booted,
      apnsStore,
      pushStore,
      owner,
      victim,
      bystander,
      device,
      cleanup: () => rmSync(apnsDir, { recursive: true, force: true }),
    };
  }

  it('DELETE /rc/tokens/:id removes the token web push subscriptions and APNs devices, and nothing else', async () => {
    const s = await setup();
    const v1 = await s.pushStore.add(s.victim.id, SUB(1));
    await s.pushStore.add(s.victim.id, SUB(2));
    await s.pushStore.add(s.bystander.id, SUB(3));
    await s.device(s.victim.id, 1);
    await s.device(s.bystander.id, 2);
    expect(v1).toBeDefined();

    const res = await fetch(`${s.url}/rc/tokens/${s.victim.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${s.owner.token}` },
    });
    expect(res.status).toBe(204);
    expect(await res.text()).toBe('');

    expect(s.pushStore.listFor(s.victim.id)).toHaveLength(0);
    expect(s.pushStore.listFor(s.bystander.id)).toHaveLength(1);
    expect(s.apnsStore.listForToken(s.victim.id)).toHaveLength(0);
    expect(s.apnsStore.listForToken(s.bystander.id)).toHaveLength(1);
    s.cleanup();
  });

  it('writes one token_revoked row carrying subscription and device counts, no endpoints', async () => {
    const s = await setup();
    await s.pushStore.add(s.victim.id, SUB(1));
    await s.pushStore.add(s.victim.id, SUB(2));
    await s.device(s.victim.id, 1);

    await fetch(`${s.url}/rc/tokens/${s.victim.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${s.owner.token}` },
    });
    const rows = await pollAudit(s.auditPath, (r) =>
      r.some((x) => x.action === 'token_revoked'),
    );
    const revoked = rows.filter((x) => x.action === 'token_revoked');
    expect(revoked).toHaveLength(1);
    expect(revoked[0]!.target).toBe(s.victim.id);
    expect(revoked[0]!.detail).toEqual({ subscriptions: 2, devices: 1 });
    expect(JSON.stringify(rows)).not.toContain('push.example.com');
    // The cascade does not add a second, per-store row for the same revoke.
    expect(
      rows.filter((x) => x.action === 'apns_subscription_removed'),
    ).toEqual([]);
    s.cleanup();
  });

  it("drops the revoked token's quiet-hours digest entries and leaves other tokens' alone", async () => {
    const s = await setup();
    const vs = await s.pushStore.add(s.victim.id, SUB(1));
    const bs = await s.pushStore.add(s.bystander.id, SUB(2));
    for (const sub of [vs, bs]) {
      await s.pushStore.setQuietHours(sub.id, {
        from: '00:00',
        to: '23:59',
        timezone: 'UTC',
      });
    }
    await s.notifier!.notify(
      { type: 'permission_request', data: { requestId: 'r1' } },
      { sessionId: 's1' },
      new Date('2026-06-12T12:00:00Z'),
    );
    expect(
      s
        .notifier!.digestSummary()
        .map((d) => d.subscriptionId)
        .sort(),
    ).toEqual([vs.id, bs.id].sort());

    await fetch(`${s.url}/rc/tokens/${s.victim.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${s.owner.token}` },
    });
    expect(s.notifier!.digestSummary().map((d) => d.subscriptionId)).toEqual([
      bs.id,
    ]);
    s.cleanup();
  });

  it('POST /rc/tokens/revoke-all removes every subscription and device of the revoked tokens', async () => {
    const s = await setup();
    await s.pushStore.add(s.victim.id, SUB(1));
    await s.pushStore.add(s.bystander.id, SUB(2));
    await s.pushStore.add(s.owner.id, SUB(3));
    await s.device(s.victim.id, 1);
    await s.device(s.bystander.id, 2);
    await s.device(s.owner.id, 3);

    const res = await fetch(`${s.url}/rc/tokens/revoke-all`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${s.owner.token}`,
      },
      body: JSON.stringify({ except: 'self' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { revokedIds: string[] };
    expect(Object.keys(body)).toEqual(['revokedIds']);
    expect(body.revokedIds.sort()).toEqual(
      [s.victim.id, s.bystander.id].sort(),
    );

    expect(s.pushStore.listAll().map((r) => r.tokenId)).toEqual([s.owner.id]);
    expect(s.apnsStore.listAll().map((r) => r.tokenId)).toEqual([s.owner.id]);

    const rows = await pollAudit(
      s.auditPath,
      (r) => r.filter((x) => x.action === 'token_revoked').length >= 2,
    );
    const byTarget = new Map(
      rows
        .filter((x) => x.action === 'token_revoked')
        .map((x) => [x.target, x.detail] as const),
    );
    expect(byTarget.get(s.victim.id)).toEqual({ subscriptions: 1, devices: 1 });
    expect(byTarget.get(s.bystander.id)).toEqual({
      subscriptions: 1,
      devices: 1,
    });
    s.cleanup();
  });

  it('revoke-all without except removes the owner own subscriptions and devices too', async () => {
    const s = await setup();
    await s.pushStore.add(s.owner.id, SUB(3));
    await s.device(s.owner.id, 3);
    const res = await fetch(`${s.url}/rc/tokens/revoke-all`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${s.owner.token}`,
      },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    expect(s.pushStore.listAll()).toHaveLength(0);
    expect(s.apnsStore.listAll()).toHaveLength(0);
    s.cleanup();
  });

  it('DELETE /rc/share/:id removes the revoked share link push subscription and device, counts on share_revoked', async () => {
    const s = await setup();
    const mint = await fetch(`${s.url}/rc/share`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${s.owner.token}`,
      },
      body: JSON.stringify({ sessionId: 's1', ttlSec: 3600 }),
    });
    expect(mint.status).toBe(201);
    const share = (await mint.json()) as { id: string };
    await s.pushStore.add(share.id, SUB(1));
    await s.pushStore.add(s.bystander.id, SUB(2));
    await s.device(share.id, 1);

    const res = await fetch(`${s.url}/rc/share/${share.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${s.owner.token}` },
    });
    expect(res.status).toBe(204);
    expect(s.pushStore.listFor(share.id)).toHaveLength(0);
    expect(s.apnsStore.listForToken(share.id)).toHaveLength(0);
    expect(s.pushStore.listFor(s.bystander.id)).toHaveLength(1);

    const rows = await pollAudit(s.auditPath, (r) =>
      r.some((x) => x.action === 'share_revoked'),
    );
    const revoked = rows.filter((x) => x.action === 'share_revoked');
    expect(revoked).toHaveLength(1);
    expect(revoked[0]!.detail).toMatchObject({
      shareId: share.id,
      subscriptions: 1,
      devices: 1,
    });
    expect(JSON.stringify(rows)).not.toContain('push.example.com');
    s.cleanup();
  });

  it('still revokes with no APNs store wired and nothing to remove (counts are zero)', async () => {
    const { url, store, auditPath } = await boot();
    const owner = await store.issue([OWNER, SESSION_READ], 'owner');
    const victim = await store.issue([SESSION_READ], 'victim');
    const res = await fetch(`${url}/rc/tokens/${victim.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${owner.token}` },
    });
    expect(res.status).toBe(204);
    const rows = await pollAudit(auditPath, (r) =>
      r.some((x) => x.action === 'token_revoked'),
    );
    expect(rows.find((x) => x.action === 'token_revoked')!.detail).toEqual({
      subscriptions: 0,
      devices: 0,
    });
  });
});

describe('resumable attachment uploads (#130) behind the gateway', () => {
  const SID = '11111111-1111-1111-1111-111111111111';
  const UP = `/session/${SID}/attachment-uploads`;
  async function tokenFor(
    url: string,
    pairing: PairingService,
    scopes: string[],
  ) {
    const { code } = pairing.mint(scopes);
    const r = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'x' }),
    });
    return ((await r.json()) as { token: string }).token;
  }

  it('refuses every verb to a token that cannot write', async () => {
    const { url, pairing } = await boot();
    const reader = await tokenFor(url, pairing, [SESSION_READ]);
    const auth = { Authorization: `Bearer ${reader}` };
    const calls: Array<[string, string, BodyInit | undefined, string]> = [
      [
        'POST',
        UP,
        JSON.stringify({ name: 'a.jpg', size: 4 }),
        'application/json',
      ],
      [
        'PUT',
        `${UP}/u1/chunks/0`,
        new Uint8Array(4),
        'application/octet-stream',
      ],
      ['GET', `${UP}/u1`, undefined, 'application/json'],
      ['POST', `${UP}/u1/complete`, undefined, 'application/json'],
      ['DELETE', `${UP}/u1`, undefined, 'application/json'],
    ];
    for (const [method, path, body, type] of calls) {
      const res = await fetch(url + path, {
        method,
        body,
        headers: { ...auth, 'Content-Type': type },
      });
      expect(res.status, `${method} ${path}`).toBe(403);
    }
  });

  it('401s without a token', async () => {
    const { url } = await boot();
    const res = await fetch(url + UP, { method: 'POST' });
    expect(res.status).toBe(401);
  });

  it('holds begin to the configured size limit', async () => {
    const { url, pairing } = await boot(undefined, {
      maxAttachmentBytes: 1000,
    });
    const token = await tokenFor(url, pairing, [WRITE, SESSION_READ]);
    const begin = (size: number) =>
      fetch(url + UP, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ name: 'a.bin', mimeType: 'image/jpeg', size }),
      });
    expect((await begin(1000)).status).toBe(201);
    const over = await begin(1001);
    expect(over.status).toBe(413);
    expect(((await over.json()) as { code: string }).code).toBe(
      'attachment_too_large',
    );
  });

  it('carries a file begun, chunked and completed through to the daemon, and audits it', async () => {
    const { url, pairing, auditPath } = await boot(undefined, {
      maxAttachmentBytes: 4 * 1024 * 1024,
    });
    const token = await tokenFor(url, pairing, [WRITE, SESSION_READ]);
    const auth = { Authorization: `Bearer ${token}` };
    const size = 512 * 1024 + 700;
    const begun = (await (
      await fetch(url + UP, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'IMG_7.jpg',
          mimeType: 'image/jpeg',
          size,
        }),
      })
    ).json()) as { uploadId: string; chunkSize: number; chunkCount: number };
    expect(begun.chunkSize).toBe(512 * 1024);
    expect(begun.chunkCount).toBe(2);
    const bytes = new Uint8Array(size).fill(7);
    for (const i of [1, 0]) {
      const part = bytes.subarray(
        i * begun.chunkSize,
        Math.min(size, (i + 1) * begun.chunkSize),
      );
      const r = await fetch(`${url}${UP}/${begun.uploadId}/chunks/${i}`, {
        method: 'PUT',
        headers: { ...auth, 'Content-Type': 'application/octet-stream' },
        body: part,
      });
      expect(r.status).toBe(200);
    }
    const st = (await (
      await fetch(`${url}${UP}/${begun.uploadId}`, { headers: auth })
    ).json()) as { landed: number[] };
    expect(st.landed).toEqual([0, 1]);
    const done = await fetch(`${url}${UP}/${begun.uploadId}/complete`, {
      method: 'POST',
      headers: auth,
    });
    expect(done.status).toBe(201);
    expect(stub!.lastAttachmentUpload).toMatchObject({
      name: 'IMG_7.jpg',
      byteLength: size,
    });
    const rows = await pollAudit(auditPath, (r) =>
      r.some((x) => x.action === 'attachment_uploaded'),
    );
    expect(rows.filter((x) => x.action === 'attachment_uploaded')).toHaveLength(
      1,
    );
  });
});

describe('GET /session/:id/turns/current (#131) behind the gateway', () => {
  const SID = '11111111-1111-1111-1111-111111111111';
  const RUNNING = {
    sessionId: SID,
    state: 'running',
    promptId: 'p-1',
    promptText: 'go',
    queuedAt: 1,
    startedAt: 2,
  };
  async function tokenFor(
    url: string,
    pairing: PairingService,
    scopes: string[],
  ) {
    const { code } = pairing.mint(scopes);
    const r = await fetch(`${url}/rc/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label: 'x' }),
    });
    return ((await r.json()) as { token: string }).token;
  }

  it('answers a read-scope token with the daemon turn, and a caller with no token with 401', async () => {
    const { url, pairing } = await boot({ currentTurn: RUNNING });
    const reader = await tokenFor(url, pairing, [SESSION_READ]);
    const ok = await fetch(`${url}/session/${SID}/turns/current`, {
      headers: { Authorization: `Bearer ${reader}` },
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual(RUNNING);
    const bare = await fetch(`${url}/session/${SID}/turns/current`);
    expect(bare.status).toBe(401);
  });

  it('keeps a session-locked share token to its own session', async () => {
    const { url, pairing } = await boot({ currentTurn: RUNNING });
    const owner = await tokenFor(url, pairing, [SESSION_READ, OWNER]);
    const mint = await fetch(`${url}/rc/share`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${owner}`,
      },
      body: JSON.stringify({ sessionId: SID, ttlSec: 3600 }),
    });
    const share = (await mint.json()) as { token: string };
    const own = await fetch(`${url}/session/${SID}/turns/current`, {
      headers: { Authorization: `Bearer ${share.token}` },
    });
    expect(own.status).toBe(200);
    const other = await fetch(
      `${url}/session/22222222-2222-2222-2222-222222222222/turns/current`,
      { headers: { Authorization: `Bearer ${share.token}` } },
    );
    expect(other.status).toBe(403);
    expect(((await other.json()) as { code: string }).code).toBe(
      'session_locked',
    );
  });
});

describe('public/index.html regression checks (#469, #470, #471)', () => {
  it('uses got.sessionCount and got.fileCount in #list-commands onclick (#469)', async () => {
    const { url } = await boot();
    const modJs = await (
      await fetch(`${url}/ui/modules/panel-access-search.js`)
    ).text();
    expect(modJs).not.toContain(
      "sessionCmds.length +\n        ' session, '",
    );
    expect(modJs).toContain('got.sessionCount');
    expect(modJs).toContain('got.fileCount');
  });

  it('prioritizes v.row.messages and running status over stale sub.done in agentView and agentSteps (#470)', async () => {
    const { url } = await boot();
    const modJs = await (
      await fetch(`${url}/ui/modules/panel-agents.js`)
    ).text();
    const strOr = (v: unknown, fb: string) =>
      typeof v === 'string' && v.trim() ? v : fb;
    const agentsState = { readAt: 1000, liveSubs: new Set<string>() };
    const agentStreamLive = (item: { toolCallId?: string } | null) =>
      !!(item && item.toolCallId && agentsState.liveSubs.has(item.toolCallId));
    const agentRef = (r: { toolUseId?: string; id?: string } | null) =>
      (r && (r.toolUseId || r.id)) || '';

    const viewMatch = modJs.match(
      /function agentView\(row, item\) \{[\s\S]*?\n {2}\}/,
    );
    const stepsMatch = modJs.match(
      /function agentSteps\(v\) \{[\s\S]*?\n {2}\}/,
    );
    expect(viewMatch).not.toBeNull();
    expect(stepsMatch).not.toBeNull();

    const evalView = new Function(
      'agentsState',
      'agentStreamLive',
      'agentRef',
      'strOr',
      `return (${viewMatch![0]});`,
    )(agentsState, agentStreamLive, agentRef, strOr);
    const evalSteps = new Function('strOr', `return (${stepsMatch![0]});`)(
      strOr,
    );

    // 1. A resumed subagent (row.status === 'running') with stale sub.done === true
    //    must report state === 'running' and running === true.
    const resumedView = evalView(
      {
        id: 'a1',
        toolUseId: 'tu_1',
        status: 'running',
        prompt: 'initial task',
        messages: [
          { role: 'user', content: 'initial task' },
          { role: 'assistant', content: 'thinking...', thought: true },
          {
            role: 'tool_call',
            callId: 'c1',
            toolName: 'read_file',
            description: 'a.ts',
          },
          { role: 'tool_result', callId: 'c1', success: true },
          { role: 'assistant', content: 'First answer' },
          { role: 'user', content: 'Follow-up question' },
        ],
      },
      {
        toolCallId: 'tu_1',
        sub: {
          startedAt: 100,
          endedAt: 500,
          done: true,
          failed: false,
          type: 'explore',
          text: 'First answer',
          tools: [
            { id: 'c1', label: 'read_file: a.ts', status: 'completed' },
            { id: 'c2', label: 'grep: foo', status: 'running' },
          ],
        },
      },
    );
    expect(resumedView.state).toBe('running');
    expect(resumedView.running).toBe(true);

    // 2. agentSteps(v) must return v.row.messages (including thought and follow-up
    //    user messages) plus any unseen in-flight sub.tools (c2), rather than returning
    //    early from v.item.sub and dropping follow-up user messages and thoughts.
    const out = evalSteps(resumedView);
    expect(out.from).toBe('transcript');
    expect(out.steps).toEqual([
      { kind: 'thought', text: 'thinking...', time: null, streaming: false },
      { kind: 'tool', label: 'read_file: a.ts', status: 'completed', time: null },
      { kind: 'msg', text: 'First answer', time: null, streaming: false },
      { kind: 'user', text: 'Follow-up question', time: null },
      { kind: 'tool', label: 'grep: foo', status: 'running', time: null },
    ]);
  });

  it('preserves numeric cursor 0 in resumeConversation when calling startWatch (#471)', async () => {
    const { url } = await boot();
    const streamJs = await (
      await fetch(`${url}/ui/modules/core-stream.js`)
    ).text();
    expect(streamJs).not.toContain(
      'startWatch(j.sessionId, ctx.lastSeenEventId, title);',
    );
    expect(streamJs).toContain(
      "typeof from === 'number' && Number.isFinite(from) && from >= 0",
    );
  });

  it('guards claimSelfEcho on insideReplay, unmarks self-send before 409 auto-resume, and marks unrecovered 409 as refused (#489)', async () => {
    const { url } = await boot();
    const transcriptJs = await (
      await fetch(`${url}/ui/modules/core-transcript.js`)
    ).text();
    const composerJs = await (
      await fetch(`${url}/ui/modules/core-composer.js`)
    ).text();
    expect(transcriptJs).toContain('if (ctx.insideReplay || !claimSelfEcho(text))');
    expect(composerJs).toContain(
      "if (failBody409 && failBody409.code === 'session_not_loaded') {\n          unmarkSelfSend(prompt);",
    );
    expect(composerJs).toContain(
      "else if (res.status === 409) {\n          const failBody = await res.json().catch(() => null);\n          setStatus(describeFailure(res, failBody, 'sending the prompt'));\n          refused = (failBody && failBody.code) || 'session not loaded';",
    );
  });

  it('coalesces concurrent 404 session_not_found auto-resumes and keeps a per-window sentinel on clearPersistedWatch so unloaded tabs do not adopt another tab conversation', async () => {
    const { url } = await boot();
    const streamJs = await (
      await fetch(`${url}/ui/modules/core-stream.js`)
    ).text();
    expect(streamJs).toContain('async function autoResumeGoneSession(sessionId, title)');
    expect(streamJs).toContain(
      'if (resumeInFlight && resumeInFlight.sessionId === sessionId) {\n      return resumeInFlight.promise;\n    }',
    );
    expect(streamJs).toContain(
      'if (!early && resumeInFlight && resumeInFlight.sessionId === sessionId) {\n      return;\n    }',
    );
    expect(streamJs).toContain(
      'const emptyPointer = JSON.stringify({ sessionId: null });\n    sessionStorage.setItem(WINDOW_KEY, emptyPointer);',
    );
    expect(streamJs).not.toContain('sessionStorage.removeItem(WINDOW_KEY);');
  });
});

describe('refused #135 session control families (lsp, shell, cd, branch)', () => {
  it('refuses GET /session/:id/lsp and POST /session/:id/{shell,cd,branch} even for owner tokens (#135)', async () => {
    const { url, store } = await boot();
    const { token } = await store.issue(['owner'], 'owner-135');
    const sid = '11111111-2222-3333-4444-555555555555';
    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    const lspRes = await fetch(`${url}/session/${sid}/lsp`, { headers });
    expect(lspRes.status).toBe(404);

    for (const sub of ['shell', 'cd', 'branch'] as const) {
      const res = await fetch(`${url}/session/${sid}/${sub}`, {
        method: 'POST',
        headers,
        body: '{}',
      });
      expect(res.status).toBe(404);
    }
  });
});

describe('#110 runs and control closeout (task output relay + refused web-shell callbacks)', () => {
  it('mounts GET /session/:id/tasks/:taskId/output at session:read and refuses side-task, mcp-app/tools/call, and a2ui-action', async () => {
    const sid = '11111111-2222-3333-4444-555555555555';
    const expectedOutput = {
      v: 1,
      sessionId: sid,
      taskId: 'sh-1',
      kind: 'shell',
      label: 'echo ok',
      status: 'completed',
      available: true,
      content: 'ok\n',
      truncated: false,
      byteLength: 3,
      totalBytes: 3,
    };
    const { url, store } = await boot({
      taskOutputsResult: { 'sh-1': expectedOutput },
    });
    const { token: ownerToken } = await store.issue(['owner'], 'owner-110');
    const { token: readToken } = await store.issue(['session:read'], 'read-110');

    const noAuth = await fetch(`${url}/session/${sid}/tasks/sh-1/output`);
    expect(noAuth.status).toBe(401);

    const readRes = await fetch(`${url}/session/${sid}/tasks/sh-1/output`, {
      headers: { Authorization: `Bearer ${readToken}` },
    });
    expect(readRes.status).toBe(200);
    expect(await readRes.json()).toEqual(expectedOutput);

    const ownerHeaders = {
      Authorization: `Bearer ${ownerToken}`,
      'Content-Type': 'application/json',
    };
    for (const sub of [
      'side-task',
      'mcp-app/tools/call',
      'a2ui-action',
    ] as const) {
      const res = await fetch(`${url}/session/${sid}/${sub}`, {
        method: 'POST',
        headers: ownerHeaders,
        body: '{}',
      });
      expect(res.status).toBe(404);
    }
  });
});

describe('#123 workspace family closeout (refused host-mutating routes)', () => {
  it('refuses host-mutating workspace routes even for owner tokens (#123)', async () => {
    const { url, store } = await boot();
    const { token } = await store.issue(['owner'], 'owner-123');
    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    for (const path of [
      '/rc/workspace/init',
      '/rc/workspace/setup-github',
      '/rc/workspace/mcp/manage',
      '/rc/workspace/skills/manage',
      // /rc/workspace/extensions/install is intentionally mounted as an OWNER-only audited route (#325).
      // /rc/workspace/settings is intentionally mounted as an OWNER-only audited route (#330).
      // /rc/workspace/trust/grant is intentionally mounted as an OWNER-only audited route (#333).
    ] as const) {
      const res = await fetch(`${url}${path}`, {
        method: 'POST',
        headers,
        body: '{}',
      });
      expect(res.status).toBe(404);
    }

    const deviceFlowRes = await fetch(`${url}/rc/auth/device-flow/df-1`, {
      method: 'DELETE',
      headers,
    });
    expect(deviceFlowRes.status).toBe(404);
  });
});
