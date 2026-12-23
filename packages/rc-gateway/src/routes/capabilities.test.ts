/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { DaemonCapabilities } from '@qwen-code/sdk';
import { createCapabilityRoute } from './capabilities.js';
import { RC_PROTOCOL_VERSION } from '../mdns/advert.js';
import { KNOWN_SCOPES } from '../scopes.js';

async function mount(
  deps: Parameters<typeof createCapabilityRoute>[0],
  authed = true,
  // An owner by default: the pre-#165 tests describe the full shape.
  client: Record<string, unknown> = { id: 't', scopes: ['owner'] },
) {
  const app = express();
  app.use((req, _res, next) => {
    if (authed) {
      (req as { rcClient?: unknown }).rcClient = client;
    }
    next();
  });
  app.get('/rc/capabilities', createCapabilityRoute(deps));
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const port = (server.address() as AddressInfo).port;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise((r) => server.close(r)),
  };
}

describe('the daemon block (#96)', () => {
  it('relays the daemon list verbatim under a distinct key', async () => {
    const { base, close } = await mount({
      daemonStatus: async () => ({
        v: 1,
        mode: 'http-bridge',
        features: ['session_btw', 'realtime_voice'],
        modelServices: [],
        qwenCodeVersion: '0.25.3',
      }),
    });
    try {
      const body = await (await fetch(`${base}/rc/capabilities`)).json();
      expect(body.remoteControl.daemon).toMatchObject({
        available: true,
        features: ['session_btw', 'realtime_voice'],
        qwenCodeVersion: '0.25.3',
      });
      // A distinct key: the daemon answer never overwrites the gateway claims.
      expect(body.remoteControl.version).toBe(RC_PROTOCOL_VERSION);
      expect(body.remoteControl.pairingEnabled).toBe(true);
    } finally {
      await close();
    }
  });
});

describe('the daemon read degrades', () => {
  it('still answers with the gateway block when the daemon read throws', async () => {
    const { base, close } = await mount({
      daemonStatus: async () => {
        throw new Error('daemon unreachable');
      },
    });
    try {
      const r = await fetch(`${base}/rc/capabilities`);
      const body = await r.json();
      // The marker, not a 5xx: a dead daemon must cost the daemon list only.
      expect(r.status).toBe(200);
      expect(body.remoteControl.daemon).toEqual({ available: false });
      expect(body.remoteControl.workspaceControl.permissions).toBe(true);
    } finally {
      await close();
    }
  });
});

describe('the daemon read budget', () => {
  it('answers within its budget when the read hangs', async () => {
    const hang = new Promise<never>(() => {});
    const { base, close } = await mount({
      daemonBudgetMs: 50,
      daemonStatus: () => hang,
    });
    try {
      const t0 = Date.now();
      const body = await (await fetch(`${base}/rc/capabilities`)).json();
      expect(Date.now() - t0).toBeLessThan(2000);
      expect(body.remoteControl.daemon).toEqual({ available: false });
    } finally {
      await close();
    }
  });
});

describe('an unwired daemon', () => {
  it('omits the key rather than claiming an empty list', async () => {
    const { base, close } = await mount({});
    try {
      const body = await (await fetch(`${base}/rc/capabilities`)).json();
      expect(body.remoteControl.daemon).toBeUndefined();
    } finally {
      await close();
    }
  });
});

describe('the marker cannot be shadowed', () => {
  it('keeps available:true when the daemon sends its own available field', async () => {
    const { base, close } = await mount({
      daemonStatus: async () =>
        ({
          v: 1,
          mode: 'http-bridge',
          features: ['session_btw'],
          modelServices: [],
          available: false,
        }) as unknown as DaemonCapabilities,
    });
    try {
      const body = await (await fetch(`${base}/rc/capabilities`)).json();
      expect(body.remoteControl.daemon.available).toBe(true);
    } finally {
      await close();
    }
  });
});

describe('GET /rc/capabilities', () => {
  it('401s without an authenticated client', async () => {
    const { base, close } = await mount({}, false);
    try {
      const r = await fetch(`${base}/rc/capabilities`);
      expect(r.status).toBe(401);
    } finally {
      await close();
    }
  });

  it('always reports the protocol version', async () => {
    const { base, close } = await mount({});
    try {
      const r = await fetch(`${base}/rc/capabilities`);
      const body = await r.json();
      expect(body.remoteControl.version).toBe(RC_PROTOCOL_VERSION);
      expect(body.remoteControl.costTracking).toBeUndefined();
      expect(body.remoteControl.mdns).toBeUndefined();
    } finally {
      await close();
    }
  });

  it('always includes the required remoteControl fields', async () => {
    const { base, close } = await mount({});
    try {
      const body = await (await fetch(`${base}/rc/capabilities`)).json();
      const rc = body.remoteControl;
      // Only what is actually served: nothing speaks WebSocket, and minting
      // takes `session:read`, not `read`.
      expect(rc.supportedTransports).toEqual(['sse']);
      expect(rc.supportedScopes).toEqual([
        'owner',
        'write',
        'approve',
        'session:read',
      ]);
      for (const scope of rc.supportedScopes) {
        expect(KNOWN_SCOPES).toContain(scope);
      }
      expect(rc.pairingEnabled).toBe(true);
      expect(rc.auditEnabled).toBe(true);
      expect(rc.walHorizonSec).toBe(2592000);
      expect(rc.walMaxEvents).toBe(100000);
      // #190: the page reads other folders' live state only when told the
      // route honours spawn=0.
      expect(rc.liveStateNoSpawn).toBe(true);
      // #194: one host tab per session.
      expect(rc.hostTerminalAlreadyMirrored).toBe(true);
      // #130: the resumable attachment-uploads routes are mounted.
      expect(rc.resumableAttachmentUploads).toBe(true);
      // #131: the current-turn route is mounted.
      expect(rc.currentTurn).toBe(true);
    } finally {
      await close();
    }
  });

  // #194 slice D: `qwen-rc attach` on the host. The flag says the loopback
  // route is mounted, so it is only true when the gateway wired it.
  it('reports hostAttach true only when the route is wired', async () => {
    const wired = await mount({ hostAttach: true });
    try {
      const body = await (await fetch(`${wired.base}/rc/capabilities`)).json();
      expect(body.remoteControl.hostAttach).toBe(true);
    } finally {
      await wired.close();
    }
    const bare = await mount({});
    try {
      const body = await (await fetch(`${bare.base}/rc/capabilities`)).json();
      expect(body.remoteControl.hostAttach).toBe(false);
    } finally {
      await bare.close();
    }
  });

  it('always reports the static workspaceControl block', async () => {
    const { base, close } = await mount({});
    try {
      const body = await (await fetch(`${base}/rc/capabilities`)).json();
      expect(body.remoteControl.workspaceControl).toEqual({
        permissions: true,
        trust: true,
        tools: true,
        mcp: true,
      });
    } finally {
      await close();
    }
  });

  it('includes costTracking only when wired', async () => {
    const { base, close } = await mount({
      costTracking: { currencyLabel: () => 'EUR' },
    });
    try {
      const body = await (await fetch(`${base}/rc/capabilities`)).json();
      expect(body.remoteControl.costTracking).toMatchObject({
        enabled: true,
        currencyLabel: 'EUR',
      });
    } finally {
      await close();
    }
  });

  it('reflects mDNS advertising state with instanceName', async () => {
    const { base, close } = await mount({
      mdnsStatus: () => ({ advertising: true, instanceName: 'kitchen-app' }),
    });
    try {
      const body = await (await fetch(`${base}/rc/capabilities`)).json();
      expect(body.remoteControl.mdns).toEqual({
        advertising: true,
        instanceName: 'kitchen-app',
      });
    } finally {
      await close();
    }
  });

  it('includes the nativeShells block when wired', async () => {
    const { base, close } = await mount({
      nativeShells: () => ({
        bridgeVersion: 1,
        apnsEnabled: false,
        supportedPlatforms: ['android-twa', 'ios-wkwebview'],
        minShellVersion: { android: '1.0.0', ios: '1.0.0' },
      }),
    });
    try {
      const body = await (await fetch(`${base}/rc/capabilities`)).json();
      expect(body.remoteControl.nativeShells).toMatchObject({
        bridgeVersion: 1,
        apnsEnabled: false,
        supportedPlatforms: ['android-twa', 'ios-wkwebview'],
      });
    } finally {
      await close();
    }
  });

  it('omits instanceName when not advertising', async () => {
    const { base, close } = await mount({
      mdnsStatus: () => ({ advertising: false }),
    });
    try {
      const body = await (await fetch(`${base}/rc/capabilities`)).json();
      expect(body.remoteControl.mdns).toEqual({ advertising: false });
      expect(body.remoteControl.mdns.instanceName).toBeUndefined();
    } finally {
      await close();
    }
  });
});

describe('daemonQwenBinHealthy (#191)', () => {
  it('reports false for an inconsistent build, and true for a good one', async () => {
    for (const healthy of [false, true]) {
      const m = await mount({
        daemonQwenBin: '/opt/qwen/dist/cli.js',
        daemonQwenBinHealthy: healthy,
      });
      try {
        const body = await (await fetch(`${m.base}/rc/capabilities`)).json();
        expect(body.remoteControl.daemonQwenBinHealthy).toBe(healthy);
      } finally {
        await m.close();
      }
    }
  });

  it('leaves it out when the probe could not tell, and from a non-owner view', async () => {
    const m = await mount({ daemonQwenBin: '/opt/qwen/dist/cli.js' });
    const guest = await mount({ daemonQwenBinHealthy: false }, true, {
      id: 'r',
      scopes: ['session:read'],
    });
    try {
      const body = await (await fetch(`${m.base}/rc/capabilities`)).json();
      expect('daemonQwenBinHealthy' in body.remoteControl).toBe(false);
      const g = await (await fetch(`${guest.base}/rc/capabilities`)).json();
      expect('daemonQwenBinHealthy' in g.remoteControl).toBe(false);
    } finally {
      await m.close();
      await guest.close();
    }
  });
});

describe('daemonQwenBin', () => {
  it('reports the resolved path of the binary the daemons run', async () => {
    const m = await mount({ daemonQwenBin: '/opt/qwen/dist/cli.js' });
    try {
      const body = await (await fetch(`${m.base}/rc/capabilities`)).json();
      expect(body.remoteControl.daemonQwenBin).toBe('/opt/qwen/dist/cli.js');
    } finally {
      await m.close();
    }
  });

  it('leaves it out when not wired', async () => {
    const m = await mount({});
    try {
      const body = await (await fetch(`${m.base}/rc/capabilities`)).json();
      expect('daemonQwenBin' in body.remoteControl).toBe(false);
    } finally {
      await m.close();
    }
  });
});

describe('maxAttachmentBytes (#196)', () => {
  it('reports the limit the upload route enforces', async () => {
    const m = await mount({ maxAttachmentBytes: 12345 });
    try {
      const body = await (await fetch(`${m.base}/rc/capabilities`)).json();
      expect(body.remoteControl.maxAttachmentBytes).toBe(12345);
    } finally {
      await m.close();
    }
  });

  it('leaves it out when the route has no limit wired, so the page falls back', async () => {
    const m = await mount({});
    try {
      const body = await (await fetch(`${m.base}/rc/capabilities`)).json();
      expect('maxAttachmentBytes' in body.remoteControl).toBe(false);
    } finally {
      await m.close();
    }
  });

  it('reports the resolved number when the limit follows the daemon', async () => {
    const m = await mount({ maxAttachmentBytes: async () => 31 * 1024 * 1024 });
    try {
      const body = await (await fetch(`${m.base}/rc/capabilities`)).json();
      expect(body.remoteControl.maxAttachmentBytes).toBe(31 * 1024 * 1024);
    } finally {
      await m.close();
    }
  });
});

describe('#165 the response is scoped by token', () => {
  const SSH = { host: 'build.internal', port: 2222, directory: '/srv/repo' };
  const DAEMON: DaemonCapabilities = {
    v: 1,
    mode: 'http-bridge',
    features: ['session_btw', 'workspace_file_reads'],
    modelServices: ['openai'],
    qwenCodeVersion: '0.25.3',
    limits: { maxSessionAttachmentItemBytes: 1024 },
    workspaceCwd: '/home/evan/projects/secret-repo',
    workspaces: [
      {
        id: 'w1',
        cwd: '/home/evan/projects/secret-repo',
        displayName: 'secret-repo',
        primary: true,
        trusted: true,
      },
      {
        id: 'w2',
        cwd: '/remote/x',
        ssh: SSH,
        primary: false,
        trusted: false,
      },
    ],
  };
  const DEPS: Parameters<typeof createCapabilityRoute>[0] = {
    daemonStatus: async () => DAEMON,
    daemonQwenBin: '/opt/qwen/dist/cli.js',
    costTracking: { currencyLabel: () => 'USD' },
    mdnsStatus: () => ({ advertising: true, instanceName: 'evan-laptop' }),
    maxAttachmentBytes: 4096,
  };

  async function capsAs(client: Record<string, unknown>) {
    const m = await mount(DEPS, true, client);
    try {
      const res = await fetch(`${m.base}/rc/capabilities`);
      const text = await res.text();
      return {
        text,
        rc: (JSON.parse(text) as { remoteControl: Record<string, unknown> })
          .remoteControl,
      };
    } finally {
      await m.close();
    }
  }

  /** Every field public/index.html reads from this route (read-only check). */
  function expectPageFields(rc: Record<string, unknown>) {
    const daemon = rc.daemon as Record<string, unknown>;
    expect(daemon.available).toBe(true);
    expect(daemon.features).toEqual(DAEMON.features);
    expect(rc.workspaceControl).toBeDefined();
    expect(rc.maxAttachmentBytes).toBe(4096);
    expect(rc.liveStateNoSpawn).toBe(true);
  }

  it.each([
    ['owner', { id: 'o', scopes: ['owner'] }],
    ['write', { id: 'w', scopes: ['write', 'session:read'] }],
    [
      'bridge',
      { id: 'b', scopes: ['bridge', 'session:read', 'approve', 'write'] },
    ],
  ])('%s keeps the full shape', async (_name, client) => {
    const { rc } = await capsAs(client);
    const daemon = rc.daemon as Record<string, unknown>;
    expect(daemon.workspaceCwd).toBe(DAEMON.workspaceCwd);
    expect(daemon.workspaces).toEqual(DAEMON.workspaces);
    expect(rc.daemonQwenBin).toBe('/opt/qwen/dist/cli.js');
    expect(rc.costTracking).toMatchObject({
      rateTablePath: '~/.qwen/rc/model-rates.yaml',
    });
    expect(rc.mdns).toEqual({ advertising: true, instanceName: 'evan-laptop' });
    expectPageFields(rc);
  });

  it.each([
    ['read-only', { id: 'r', scopes: ['session:read'] }],
    ['approve-only', { id: 'a', scopes: ['approve'] }],
  ])('%s gets no paths and no ssh details', async (_name, client) => {
    const { rc, text } = await capsAs(client);
    expect(text).not.toContain('/home/evan');
    expect(text).not.toContain('/remote/x');
    expect(text).not.toContain('build.internal');
    expect(text).not.toContain('/srv/repo');
    expect(text).not.toContain('/opt/qwen');
    expect(text).not.toContain('model-rates.yaml');
    const daemon = rc.daemon as Record<string, unknown>;
    expect('workspaceCwd' in daemon).toBe(false);
    expect(daemon.workspaces).toEqual([
      { id: 'w1', displayName: 'secret-repo', primary: true, trusted: true },
      { id: 'w2', primary: false, trusted: false },
    ]);
    expect('daemonQwenBin' in rc).toBe(false);
    expectPageFields(rc);
  });

  it('a share guest gets only what the page needs for its one session', async () => {
    const { rc, text } = await capsAs({
      id: 's',
      scopes: ['session:read', 'share'],
      sessionLockId: 'sess-1',
    });
    for (const leak of [
      '/home/evan',
      'secret-repo',
      'build.internal',
      '/opt/qwen',
      'evan-laptop',
      '0.25.3',
      'model-rates.yaml',
    ]) {
      expect(text).not.toContain(leak);
    }
    const daemon = rc.daemon as Record<string, unknown>;
    expect('workspaces' in daemon).toBe(false);
    expect('workspaceCwd' in daemon).toBe(false);
    expect(rc.mdns).toEqual({ advertising: true });
    expectPageFields(rc);
  });

  it('a share with write in its scopes is still a guest (the lock decides)', async () => {
    const { text } = await capsAs({
      id: 's2',
      scopes: ['session:read', 'write', 'share'],
      sessionLockId: 'sess-1',
    });
    expect(text).not.toContain('/home/evan');
    expect(text).not.toContain('build.internal');
  });

  // #190: the list's folder line names the host and reads $HOME as ~, which
  // are host facts, so only a token that already sees host paths gets them.
  it('names the host and its home directory to owner and write tokens only', async () => {
    const m = await mount(
      { ...DEPS, hostName: 'lovelace.tail.ts.net', homeDir: '/srv/me' },
      true,
      {
        id: 'o',
        scopes: ['owner'],
      },
    );
    try {
      const rc = (
        (await (await fetch(`${m.base}/rc/capabilities`)).json()) as {
          remoteControl: Record<string, unknown>;
        }
      ).remoteControl;
      expect(rc.hostName).toBe('lovelace.tail.ts.net');
      expect(rc.homeDir).toBe('/srv/me');
    } finally {
      await m.close();
    }
    for (const client of [
      { id: 'r', scopes: ['session:read'] },
      { id: 's', scopes: ['session:read', 'share'], sessionLockId: 'sess-1' },
    ]) {
      const { rc } = await capsAs(client);
      expect('hostName' in rc).toBe(false);
      expect('homeDir' in rc).toBe(false);
    }
  });

  // #150: the page resumes a conversation whose watch fell past the WAL
  // horizon only when the token may call resume.
  it.each([
    ['owner', { id: 'o', scopes: ['owner'] }, true],
    ['write', { id: 'w', scopes: ['write', 'session:read'] }, true],
    ['read-only', { id: 'r', scopes: ['session:read'] }, false],
    ['approve-only', { id: 'a', scopes: ['approve'] }, false],
    ['no scopes', { id: 'x' }, false],
  ])('says whether a %s token holds write', async (_name, client, want) => {
    const { rc } = await capsAs(client);
    expect(rc.writeScope).toBe(want);
  });

  it.each([
    ['owner', { id: 'o', scopes: ['owner'] }, true],
    [
      'locked owner share',
      { id: 'os', scopes: ['owner', 'share'], sessionLockId: 'sess-1' },
      false,
    ],
    ['write', { id: 'w', scopes: ['write', 'session:read'] }, false],
    ['read-only', { id: 'r', scopes: ['session:read'] }, false],
  ])(
    'says whether a %s token holds ownerScope and reports sessionDaemonRestart',
    async (_name, client, want) => {
      const m = await mount(
        { ...DEPS, sessionDaemonRestart: true },
        true,
        client,
      );
      try {
        const rc = (
          (await (await fetch(`${m.base}/rc/capabilities`)).json()) as {
            remoteControl: Record<string, unknown>;
          }
        ).remoteControl;
        expect(rc.ownerScope).toBe(want);
        expect(rc.sessionDaemonRestart).toBe(true);
      } finally {
        await m.close();
      }
    },
  );

  it('fails closed for a client with no scopes array', async () => {
    const { text } = await capsAs({ id: 'x' });
    expect(text).not.toContain('/home/evan');
    expect(text).not.toContain('build.internal');
  });

  it('a future daemon field does not reach a guest or a reader', async () => {
    const m = await mount(
      {
        daemonStatus: async () =>
          ({ ...DAEMON, hostHome: '/home/evan' }) as DaemonCapabilities,
      },
      true,
      { id: 'r', scopes: ['session:read'] },
    );
    try {
      const text = await (await fetch(`${m.base}/rc/capabilities`)).text();
      expect(text).not.toContain('hostHome');
    } finally {
      await m.close();
    }
  });
});

describe('githubClone (#257)', () => {
  it('githubClone is true only when the routes are mounted', async () => {
    const wired = await mount({ githubClone: true });
    const bare = await mount({});
    try {
      const on = await (await fetch(`${wired.base}/rc/capabilities`)).json();
      expect(on.remoteControl.githubClone).toBe(true);
      const off = await (await fetch(`${bare.base}/rc/capabilities`)).json();
      expect(off.remoteControl.githubClone).toBe(false);
    } finally {
      await wired.close();
      await bare.close();
    }
  });
});

describe('subagentControls (#267)', () => {
  it('reports true iff daemon capabilities include session_subagent_controls', async () => {
    const withControls = await mount({
      daemonStatus: async () => ({
        v: 1,
        mode: 'http-bridge',
        features: ['session_agents', 'session_subagent_controls'],
        modelServices: [],
      }),
    });
    const withoutControls = await mount({
      daemonStatus: async () => ({
        v: 1,
        mode: 'http-bridge',
        features: ['session_agents'],
        modelServices: [],
      }),
    });
    const unwired = await mount({});
    const dead = await mount({
      daemonStatus: async () => {
        throw new Error('down');
      },
    });
    try {
      const on = await (
        await fetch(`${withControls.base}/rc/capabilities`)
      ).json();
      expect(on.remoteControl.subagentControls).toBe(true);

      const off = await (
        await fetch(`${withoutControls.base}/rc/capabilities`)
      ).json();
      expect(off.remoteControl.subagentControls).toBe(false);

      const bare = await (
        await fetch(`${unwired.base}/rc/capabilities`)
      ).json();
      expect(bare.remoteControl.subagentControls).toBe(false);

      const err = await (await fetch(`${dead.base}/rc/capabilities`)).json();
      expect(err.remoteControl.subagentControls).toBe(false);
    } finally {
      await withControls.close();
      await withoutControls.close();
      await unwired.close();
      await dead.close();
    }
  });
});

describe('sessionTaskOutput (#110)', () => {
  it('reports true iff daemon capabilities include session_task_output', async () => {
    const withOutput = await mount({
      daemonStatus: async () => ({
        v: 1,
        mode: 'http-bridge',
        features: ['session_tasks', 'session_task_output'],
        modelServices: [],
      }),
    });
    const withoutOutput = await mount({
      daemonStatus: async () => ({
        v: 1,
        mode: 'http-bridge',
        features: ['session_tasks'],
        modelServices: [],
      }),
    });
    try {
      const on = await (
        await fetch(`${withOutput.base}/rc/capabilities`)
      ).json();
      expect(on.remoteControl.sessionTaskOutput).toBe(true);
      const off = await (
        await fetch(`${withoutOutput.base}/rc/capabilities`)
      ).json();
      expect(off.remoteControl.sessionTaskOutput).toBe(false);
    } finally {
      await withOutput.close();
      await withoutOutput.close();
    }
  });
});

describe('issue #321 capability flags (searchStream, turnBookmarks, sessionBundlePortability)', () => {
  it('advertises all three flags for audience === full and omits them for reader and guest', async () => {
    const full = await mount({}, true, { id: 't-full', scopes: ['write'] });
    const reader = await mount({}, true, {
      id: 't-read',
      scopes: ['session:read'],
    });
    const guest = await mount({}, true, {
      id: 't-guest',
      scopes: ['write'],
      sessionLockId: 'sess-locked',
    });
    try {
      const fullBody = await (
        await fetch(`${full.base}/rc/capabilities`)
      ).json();
      expect(fullBody.remoteControl.searchStream).toBe(true);
      expect(fullBody.remoteControl.turnBookmarks).toBe(true);
      expect(fullBody.remoteControl.sessionBundlePortability).toBe(true);

      const readerBody = await (
        await fetch(`${reader.base}/rc/capabilities`)
      ).json();
      expect(readerBody.remoteControl.searchStream).toBeUndefined();
      expect(readerBody.remoteControl.turnBookmarks).toBeUndefined();
      expect(readerBody.remoteControl.sessionBundlePortability).toBeUndefined();

      const guestBody = await (
        await fetch(`${guest.base}/rc/capabilities`)
      ).json();
      expect(guestBody.remoteControl.searchStream).toBeUndefined();
      expect(guestBody.remoteControl.turnBookmarks).toBeUndefined();
      expect(guestBody.remoteControl.sessionBundlePortability).toBeUndefined();
    } finally {
      await full.close();
      await reader.close();
      await guest.close();
    }
  });
});

describe('daemonModelHealth and daemonStorageCleanup (#319)', () => {
  it('exposes both flags for full audience and omits them for reader and guest', async () => {
    const owner = await mount({}, true, { id: 'o', scopes: ['owner'] });
    const reader = await mount({}, true, { id: 'r', scopes: ['session:read'] });
    const guest = await mount({}, true, {
      id: 'g',
      scopes: ['owner'],
      sessionLockId: 'sess-1',
    });
    try {
      const ownerRc = (
        await (await fetch(`${owner.base}/rc/capabilities`)).json()
      ).remoteControl;
      expect(ownerRc.daemonModelHealth).toBe(true);
      expect(ownerRc.daemonStorageCleanup).toBe(true);

      const readerRc = (
        await (await fetch(`${reader.base}/rc/capabilities`)).json()
      ).remoteControl;
      expect('daemonModelHealth' in readerRc).toBe(false);
      expect('daemonStorageCleanup' in readerRc).toBe(false);

      const guestRc = (
        await (await fetch(`${guest.base}/rc/capabilities`)).json()
      ).remoteControl;
      expect('daemonModelHealth' in guestRc).toBe(false);
      expect('daemonStorageCleanup' in guestRc).toBe(false);
    } finally {
      await owner.close();
      await reader.close();
      await guest.close();
    }
  });
});

describe('scheduledTasks and prTriage (#320)', () => {
  it('advertises scheduledTasks and prTriage for full audience only', async () => {
    const owner = await mount({}, true, { id: 'o', scopes: ['owner'] });
    const reader = await mount({}, true, {
      id: 'r',
      scopes: ['session:read'],
    });
    const guest = await mount({}, true, {
      id: 'g',
      scopes: ['session:read'],
      sessionLockId: 'sess-1',
    });
    try {
      const ownerBody = await (
        await fetch(`${owner.base}/rc/capabilities`)
      ).json();
      expect(ownerBody.remoteControl.scheduledTasks).toBe(true);
      expect(ownerBody.remoteControl.prTriage).toBe(true);

      const readerBody = await (
        await fetch(`${reader.base}/rc/capabilities`)
      ).json();
      expect(readerBody.remoteControl.scheduledTasks).toBeUndefined();
      expect(readerBody.remoteControl.prTriage).toBeUndefined();

      const guestBody = await (
        await fetch(`${guest.base}/rc/capabilities`)
      ).json();
      expect(guestBody.remoteControl.scheduledTasks).toBeUndefined();
      expect(guestBody.remoteControl.prTriage).toBeUndefined();
    } finally {
      await owner.close();
      await reader.close();
      await guest.close();
    }
  });
});

describe('workspaceGit and sessionTranscriptCompact (#324)', () => {
  it('advertises both flags for full audience and omits them for reader and guest', async () => {
    const owner = await mount({}, true, { id: 'o', scopes: ['owner'] });
    const writer = await mount({}, true, { id: 'w', scopes: ['write'] });
    const reader = await mount({}, true, {
      id: 'r',
      scopes: ['session:read'],
    });
    const guest = await mount({}, true, {
      id: 'g',
      scopes: ['write'],
      sessionLockId: 'sess-1',
    });
    try {
      for (const s of [owner, writer]) {
        const body = await (await fetch(`${s.base}/rc/capabilities`)).json();
        expect(body.remoteControl.workspaceGit).toBe(true);
        expect(body.remoteControl.sessionTranscriptCompact).toBe(true);
      }
      for (const s of [reader, guest]) {
        const body = await (await fetch(`${s.base}/rc/capabilities`)).json();
        expect(body.remoteControl.workspaceGit).toBeUndefined();
        expect(body.remoteControl.sessionTranscriptCompact).toBeUndefined();
      }
    } finally {
      await owner.close();
      await writer.close();
      await reader.close();
      await guest.close();
    }
  });
});

describe('workspaceModels, workspaceExtensions, and workspaceSkillsManage (#325)', () => {
  it('advertises all three flags for full audience only', async () => {
    const owner = await mount({}, true, { id: 'o', scopes: ['owner'] });
    const reader = await mount({}, true, {
      id: 'r',
      scopes: ['session:read'],
    });
    const guest = await mount({}, true, {
      id: 'g',
      scopes: ['session:read'],
      sessionLockId: 'sess-1',
    });
    try {
      const ownerBody = await (
        await fetch(`${owner.base}/rc/capabilities`)
      ).json();
      expect(ownerBody.remoteControl.workspaceModels).toBe(true);
      expect(ownerBody.remoteControl.workspaceExtensions).toBe(true);
      expect(ownerBody.remoteControl.workspaceSkillsManage).toBe(true);

      const readerBody = await (
        await fetch(`${reader.base}/rc/capabilities`)
      ).json();
      expect(readerBody.remoteControl.workspaceModels).toBeUndefined();
      expect(readerBody.remoteControl.workspaceExtensions).toBeUndefined();
      expect(readerBody.remoteControl.workspaceSkillsManage).toBeUndefined();

      const guestBody = await (
        await fetch(`${guest.base}/rc/capabilities`)
      ).json();
      expect(guestBody.remoteControl.workspaceModels).toBeUndefined();
      expect(guestBody.remoteControl.workspaceExtensions).toBeUndefined();
      expect(guestBody.remoteControl.workspaceSkillsManage).toBeUndefined();
    } finally {
      await owner.close();
      await reader.close();
      await guest.close();
    }
  });
});

describe('usageDashboard and workspaceMcpControl (#329)', () => {
  it('advertises usageDashboard and workspaceMcpControl for full audience only', async () => {
    const owner = await mount({}, true, { id: 'o', scopes: ['owner'] });
    const writer = await mount({}, true, { id: 'w', scopes: ['write'] });
    const reader = await mount({}, true, {
      id: 'r',
      scopes: ['session:read'],
    });
    const guest = await mount({}, true, {
      id: 'g',
      scopes: ['session:read'],
      sessionLockId: 'sess-1',
    });
    try {
      for (const full of [owner, writer]) {
        const body = await (await fetch(`${full.base}/rc/capabilities`)).json();
        expect(body.remoteControl.usageDashboard).toBe(true);
        expect(body.remoteControl.workspaceMcpControl).toBe(true);
      }

      const readerBody = await (
        await fetch(`${reader.base}/rc/capabilities`)
      ).json();
      expect(readerBody.remoteControl.usageDashboard).toBeUndefined();
      expect(readerBody.remoteControl.workspaceMcpControl).toBeUndefined();

      const guestBody = await (
        await fetch(`${guest.base}/rc/capabilities`)
      ).json();
      expect(guestBody.remoteControl.usageDashboard).toBeUndefined();
      expect(guestBody.remoteControl.workspaceMcpControl).toBeUndefined();
    } finally {
      await owner.close();
      await writer.close();
      await reader.close();
      await guest.close();
    }
  });
});

describe('workspaceSettingsWrite and webTerminal (#330)', () => {
  it('advertises both flags for full audience only', async () => {
    const owner = await mount({}, true, { id: 'o', scopes: ['owner'] });
    const writer = await mount({}, true, { id: 'w', scopes: ['write'] });
    const reader = await mount({}, true, {
      id: 'r',
      scopes: ['session:read'],
    });
    const guest = await mount({}, true, {
      id: 'g',
      scopes: ['owner'],
      sessionLockId: 'sess-1',
    });
    try {
      for (const s of [owner, writer]) {
        const body = await (await fetch(`${s.base}/rc/capabilities`)).json();
        expect(body.remoteControl.workspaceSettingsWrite).toBe(true);
        expect(body.remoteControl.webTerminal).toBe(true);
      }
      for (const s of [reader, guest]) {
        const body = await (await fetch(`${s.base}/rc/capabilities`)).json();
        expect(body.remoteControl.workspaceSettingsWrite).toBeUndefined();
        expect(body.remoteControl.webTerminal).toBeUndefined();
      }
    } finally {
      await owner.close();
      await writer.close();
      await reader.close();
      await guest.close();
    }
  });
});

describe('prDiscussion, workspaceGitRemotes, workspaceTrustGrant, workspaceManagement (#333)', () => {
  it('advertises all four flags for full audience only', async () => {
    const owner = await mount({}, true, { id: 'o', scopes: ['owner'] });
    const writer = await mount({}, true, { id: 'w', scopes: ['write'] });
    const reader = await mount({}, true, {
      id: 'r',
      scopes: ['session:read'],
    });
    const guest = await mount({}, true, {
      id: 'g',
      scopes: ['owner'],
      sessionLockId: 'sess-1',
    });
    try {
      for (const s of [owner, writer]) {
        const body = await (await fetch(`${s.base}/rc/capabilities`)).json();
        expect(body.remoteControl.prDiscussion).toBe(true);
        expect(body.remoteControl.workspaceGitRemotes).toBe(true);
        expect(body.remoteControl.workspaceTrustGrant).toBe(true);
        expect(body.remoteControl.workspaceManagement).toBe(true);
      }
      for (const s of [reader, guest]) {
        const body = await (await fetch(`${s.base}/rc/capabilities`)).json();
        expect(body.remoteControl.prDiscussion).toBeUndefined();
        expect(body.remoteControl.workspaceGitRemotes).toBeUndefined();
        expect(body.remoteControl.workspaceTrustGrant).toBeUndefined();
        expect(body.remoteControl.workspaceManagement).toBeUndefined();
      }
    } finally {
      await owner.close();
      await writer.close();
      await reader.close();
      await guest.close();
    }
  });
});

describe('sessionBundlePreview, sessionBundleExportFiles, sessionBundleImportFiles (#334)', () => {
  it('advertises bundle file flags from daemon features for full audience only', async () => {
    const withFilesDaemon = async (): Promise<DaemonCapabilities> => ({
      v: 1,
      mode: 'http-bridge',
      features: [
        'workspace_session_bundle_export_files_v1',
        'workspace_session_import_files_v1',
      ],
      modelServices: [],
    });
    const withoutFilesDaemon = async (): Promise<DaemonCapabilities> => ({
      v: 1,
      mode: 'http-bridge',
      features: ['workspace_session_bundle_export_v1'],
      modelServices: [],
    });

    const ownerWith = await mount(
      { daemonStatus: withFilesDaemon },
      true,
      { id: 'o', scopes: ['owner'] },
    );
    const writerWith = await mount(
      { daemonStatus: withFilesDaemon },
      true,
      { id: 'w', scopes: ['write'] },
    );
    const ownerWithout = await mount(
      { daemonStatus: withoutFilesDaemon },
      true,
      { id: 'o2', scopes: ['owner'] },
    );
    const reader = await mount(
      { daemonStatus: withFilesDaemon },
      true,
      { id: 'r', scopes: ['session:read'] },
    );
    const guest = await mount(
      { daemonStatus: withFilesDaemon },
      true,
      { id: 'g', scopes: ['owner'], sessionLockId: 'sess-1' },
    );
    try {
      for (const s of [ownerWith, writerWith]) {
        const body = await (await fetch(`${s.base}/rc/capabilities`)).json();
        expect(body.remoteControl.sessionBundlePreview).toBe(true);
        expect(body.remoteControl.sessionBundleExportFiles).toBe(true);
        expect(body.remoteControl.sessionBundleImportFiles).toBe(true);
      }

      const withoutBody = await (
        await fetch(`${ownerWithout.base}/rc/capabilities`)
      ).json();
      expect(withoutBody.remoteControl.sessionBundlePreview).toBe(true);
      expect(withoutBody.remoteControl.sessionBundleExportFiles).toBe(false);
      expect(withoutBody.remoteControl.sessionBundleImportFiles).toBe(false);

      for (const s of [reader, guest]) {
        const body = await (await fetch(`${s.base}/rc/capabilities`)).json();
        expect(body.remoteControl.sessionBundlePreview).toBeUndefined();
        expect(body.remoteControl.sessionBundleExportFiles).toBeUndefined();
        expect(body.remoteControl.sessionBundleImportFiles).toBeUndefined();
      }
    } finally {
      await ownerWith.close();
      await writerWith.close();
      await ownerWithout.close();
      await reader.close();
      await guest.close();
    }
  });
});
