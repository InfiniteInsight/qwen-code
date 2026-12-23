/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DaemonClient } from '@qwen-code/sdk';
import { startStubDaemon, type StubDaemon } from '../testing/stubDaemon.js';
import { createGatewayApp } from '../server.js';
import { TokenStore } from '../tokenStore.js';
import { PairingService } from '../pairing.js';

let server: Server | undefined;
let runtimeBase: string;
let stub: StubDaemon | undefined;

beforeEach(async () => {
  runtimeBase = await mkdtemp(join(tmpdir(), 'rc-usage-dash-'));
});

afterEach(async () => {
  if (server) await new Promise<void>((r) => server!.close(() => r()));
  server = undefined;
  if (stub) await stub.close();
  stub = undefined;
  await rm(runtimeBase, { recursive: true, force: true });
});

async function setup(stubOpts: Parameters<typeof startStubDaemon>[0] = {}) {
  stub = await startStubDaemon(stubOpts);
  const daemon = new DaemonClient({ baseUrl: stub.baseUrl });
  const store = await TokenStore.open(join(runtimeBase, 'tokens.json'));
  const { token: readToken } = await store.issue(['session:read'], 'r');
  const { token: writeToken } = await store.issue(['write'], 'w');
  const { token: ownerToken } = await store.issue(['owner'], 'o');

  const gw = createGatewayApp({
    daemon,
    store,
    pairing: new PairingService(),
    auditPath: join(runtimeBase, 'audit.log'),
  });

  server = await new Promise((resolve) => {
    const s = gw.app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    stub,
    readToken,
    writeToken,
    ownerToken,
  };
}

function authed(token: string) {
  return { Authorization: `Bearer ${token}` };
}

describe('GET /rc/usage/dashboard (#329)', () => {
  it('enforces WRITE floor (session:read -> 403, write & owner -> 200)', async () => {
    const ctx = await setup();

    const rRead = await fetch(`${ctx.baseUrl}/rc/usage/dashboard`, {
      headers: authed(ctx.readToken),
    });
    expect(rRead.status).toBe(403);
    expect((await rRead.json()).code).toBe('scope_required');

    const rWrite = await fetch(`${ctx.baseUrl}/rc/usage/dashboard`, {
      headers: authed(ctx.writeToken),
    });
    expect(rWrite.status).toBe(200);
    const body = await rWrite.json();
    expect(body.range).toBe('today');
    expect(body.heatmapDays).toBe(183);
    expect(body.summary.totalTokens).toBe(125000);
    expect(ctx.stub.lastUsageDashboardQuery).toEqual({
      range: 'today',
      heatmapDays: '183',
    });

    const rOwner = await fetch(
      `${ctx.baseUrl}/rc/usage/dashboard?range=month&refresh=true`,
      { headers: authed(ctx.ownerToken) },
    );
    expect(rOwner.status).toBe(200);
    expect(ctx.stub.lastUsageDashboardQuery).toEqual({
      range: 'month',
      heatmapDays: '183',
      refresh: '1',
    });
  });

  it('validates range, date, heatmapDays clamping, and refresh flags', async () => {
    const ctx = await setup();

    // Invalid range -> 400 invalid_usage_range
    const rBadRange = await fetch(
      `${ctx.baseUrl}/rc/usage/dashboard?range=year`,
      { headers: authed(ctx.writeToken) },
    );
    expect(rBadRange.status).toBe(400);
    expect((await rBadRange.json()).code).toBe('invalid_usage_range');

    // date passed with range !== today -> 400 invalid_usage_date
    const rDateWithWeek = await fetch(
      `${ctx.baseUrl}/rc/usage/dashboard?range=week&date=yesterday`,
      { headers: authed(ctx.writeToken) },
    );
    expect(rDateWithWeek.status).toBe(400);
    expect((await rDateWithWeek.json()).code).toBe('invalid_usage_date');

    // Invalid calendar date -> 400 invalid_usage_date
    const rBadCal = await fetch(
      `${ctx.baseUrl}/rc/usage/dashboard?range=today&date=2026-02-31`,
      { headers: authed(ctx.writeToken) },
    );
    expect(rBadCal.status).toBe(400);
    expect((await rBadCal.json()).code).toBe('invalid_usage_date');

    // Valid date 'yesterday' and explicit YYYY-MM-DD with default/today range
    const rYesterday = await fetch(
      `${ctx.baseUrl}/rc/usage/dashboard?date=yesterday`,
      { headers: authed(ctx.writeToken) },
    );
    expect(rYesterday.status).toBe(200);
    expect(ctx.stub.lastUsageDashboardQuery).toMatchObject({
      range: 'today',
      date: 'yesterday',
    });

    const rIso = await fetch(
      `${ctx.baseUrl}/rc/usage/dashboard?range=today&date=2026-12-22`,
      { headers: authed(ctx.writeToken) },
    );
    expect(rIso.status).toBe(200);
    expect(ctx.stub.lastUsageDashboardQuery).toMatchObject({
      range: 'today',
      date: '2026-12-22',
    });

    // heatmapDays clamped to 1..366
    const rHigh = await fetch(
      `${ctx.baseUrl}/rc/usage/dashboard?heatmapDays=999`,
      { headers: authed(ctx.writeToken) },
    );
    expect(rHigh.status).toBe(200);
    expect(ctx.stub.lastUsageDashboardQuery?.heatmapDays).toBe('366');

    const rLow = await fetch(
      `${ctx.baseUrl}/rc/usage/dashboard?heatmapDays=0`,
      { headers: authed(ctx.writeToken) },
    );
    expect(rLow.status).toBe(200);
    expect(ctx.stub.lastUsageDashboardQuery?.heatmapDays).toBe('1');

    const rNonInt = await fetch(
      `${ctx.baseUrl}/rc/usage/dashboard?heatmapDays=abc`,
      { headers: authed(ctx.writeToken) },
    );
    expect(rNonInt.status).toBe(400);
    expect((await rNonInt.json()).code).toBe('invalid_heatmap_days');

    // refresh=1 vs invalid refresh
    const rRef1 = await fetch(
      `${ctx.baseUrl}/rc/usage/dashboard?refresh=1`,
      { headers: authed(ctx.writeToken) },
    );
    expect(rRef1.status).toBe(200);
    expect(ctx.stub.lastUsageDashboardQuery?.refresh).toBe('1');

    const rBadRef = await fetch(
      `${ctx.baseUrl}/rc/usage/dashboard?refresh=maybe`,
      { headers: authed(ctx.writeToken) },
    );
    expect(rBadRef.status).toBe(400);
    expect((await rBadRef.json()).code).toBe('invalid_refresh');
  });

  it('preserves daemon 400 invalid_usage_date and maps bare 404 to 502 usage_dashboard_unsupported', async () => {
    const ctx400 = await setup({
      usageDashboardStatus: 400,
      usageDashboardErrorBody: {
        code: 'invalid_usage_date',
        error: 'Date is outside the 366-day window',
      },
    });
    const r400 = await fetch(
      `${ctx400.baseUrl}/rc/usage/dashboard?date=2020-01-01`,
      { headers: authed(ctx400.writeToken) },
    );
    expect(r400.status).toBe(400);
    expect(await r400.json()).toEqual({
      code: 'invalid_usage_date',
      error: 'Date is outside the 366-day window',
    });

    const ctx404 = await setup({ usageDashboardStatus: 404 });
    const r404 = await fetch(`${ctx404.baseUrl}/rc/usage/dashboard`, {
      headers: authed(ctx404.writeToken),
    });
    expect(r404.status).toBe(502);
    expect((await r404.json()).code).toBe('usage_dashboard_unsupported');
  });

  it('maps daemon transport error to 502 daemon_unavailable', async () => {
    const ctx = await setup();
    await ctx.stub.crash();
    const res = await fetch(`${ctx.baseUrl}/rc/usage/dashboard`, {
      headers: authed(ctx.writeToken),
    });
    expect(res.status).toBe(502);
    expect((await res.json()).code).toBe('daemon_unavailable');
  });
});
