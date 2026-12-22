/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  DaemonClient,
  DaemonHttpError,
} from '../../src/daemon/DaemonClient.js';
import type { DaemonTransport } from '../../src/daemon/DaemonTransport.js';
import type {
  AutofixFleetAuditTriggerResponse,
  DaemonAutofixPrFleetSnapshot,
} from '../../src/daemon/index.js';

const fleetSnapshot: DaemonAutofixPrFleetSnapshot = {
  v: 1,
  paused: false,
  maxConcurrentRounds: 2,
  centralDriverEnabled: true,
  running: [
    {
      prKey: 'github.com/org/repo#42',
      sessionId: 'sess-42',
      workspaceCwd: '/repo',
      startedAt: '2026-12-22T00:00:00.000Z',
    },
  ],
  queued: [],
  strictSupported: true,
  auditing: [],
  collisionGroups: [],
};

describe('DaemonClient autofix PR fleet', () => {
  it('reads fleet snapshot and pauses/resumes/audits over authenticated REST', async () => {
    const auditResp: AutofixFleetAuditTriggerResponse = {
      ok: true,
      status: 'started',
      auditSessionId: 'audit-1',
      prKey: 'github.com/org/repo#42',
    };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(fleetSnapshot), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, paused: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, paused: false }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(auditResp), {
          status: 202,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    const transport: DaemonTransport = {
      type: 'acp-ws',
      supportsReplay: false,
      connected: true,
      fetch: vi.fn().mockRejectedValue(new Error('Fleet must use REST')),
      async *subscribeEvents() {},
      dispose: vi.fn(),
    };
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      token: 'secret',
      fetch,
      transport,
    });
    const controller = new AbortController();

    await expect(
      client.getAutofixPrFleet({ signal: controller.signal }),
    ).resolves.toEqual(fleetSnapshot);
    expect(fetch.mock.calls[0]?.[0]).toBe('http://daemon/autofix-pr/fleet');
    expect(fetch.mock.calls[0]?.[1]?.method).toBeUndefined();
    expect(
      new Headers(fetch.mock.calls[0]?.[1]?.headers).get('Authorization'),
    ).toBe('Bearer secret');

    await expect(client.pauseAutofixPrFleet()).resolves.toEqual({
      ok: true,
      paused: true,
    });
    expect(fetch.mock.calls[1]?.[0]).toBe(
      'http://daemon/autofix-pr/fleet/pause',
    );
    expect(fetch.mock.calls[1]?.[1]?.method).toBe('POST');

    await expect(client.resumeAutofixPrFleet()).resolves.toEqual({
      ok: true,
      paused: false,
    });
    expect(fetch.mock.calls[2]?.[0]).toBe(
      'http://daemon/autofix-pr/fleet/resume',
    );
    expect(fetch.mock.calls[2]?.[1]?.method).toBe('POST');

    await expect(
      client.auditAutofixPrFleet({
        sessionId: 'sess-42',
        prKey: 'github.com/org/repo#42',
        workspaceCwd: '/repo',
        force: true,
      }),
    ).resolves.toEqual(auditResp);
    expect(fetch.mock.calls[3]?.[0]).toBe(
      'http://daemon/autofix-pr/fleet/audit',
    );
    expect(fetch.mock.calls[3]?.[1]?.method).toBe('POST');
    expect(JSON.parse(String(fetch.mock.calls[3]?.[1]?.body))).toEqual({
      sessionId: 'sess-42',
      prKey: 'github.com/org/repo#42',
      workspaceCwd: '/repo',
      force: true,
    });

    expect(transport.fetch).not.toHaveBeenCalled();
    controller.abort();
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    client.dispose();
  });

  it('surfaces DaemonHttpError on 501 audit_disabled', async () => {
    const fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            code: 'audit_disabled',
            error: 'Post-fix audit is not enabled on this daemon',
          }),
          { status: 501, headers: { 'Content-Type': 'application/json' } },
        ),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const err = await client
      .auditAutofixPrFleet({
        sessionId: 'sess-1',
        prKey: 'github.com/org/repo#1',
        workspaceCwd: '/repo',
      })
      .catch((e) => e);
    expect(err).toBeInstanceOf(DaemonHttpError);
    expect(err.status).toBe(501);
    expect((err.body as { code?: string }).code).toBe('audit_disabled');
    client.dispose();
  });
});
