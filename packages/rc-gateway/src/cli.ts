/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  existsSync,
  mkdirSync,
  statSync,
  watch,
  readFileSync,
  type FSWatcher,
} from 'node:fs';
import { createPrivateKey, createHash } from 'node:crypto';
import {
  writeBootstrapCode,
  removeBootstrapCode,
  displayHint,
  OWNER_BOOTSTRAP_TTL_MS,
} from './bootstrap.js';
import { createServer as createHttpsServer } from 'node:https';
import { createSecureContext } from 'node:tls';
import { getHeapStatistics } from 'node:v8';
import { homedir, hostname } from 'node:os';
import { join, basename } from 'node:path';
import { askLine, confirmPrompt } from './cliPrompt.js';
import {
  USAGE_TEXT,
  resolveTopLevel,
  isRunAsCli,
  parseAuditVerifyArgs,
} from './cliUsage.js';
import {
  isLoopbackHost,
  resolveBindSecurity,
  BindSecurityError,
} from './bindSecurity.js';
import {
  MdnsConfigError,
  mdnsDecision,
  validateMdnsLabel,
  deriveWorkspaceName,
  deriveInstanceName,
  buildTxtRecord,
  parseDiscoverArgs,
  formatDaemonsTable,
  formatDaemonsJson,
  type MdnsSuppressReason,
} from './mdns/advert.js';
import {
  MdnsAdvertiser,
  MDNS_UNAVAILABLE_KEYWORD,
  type BonjourFactory,
} from './mdns/advertiser.js';
import { browseDaemons, type BrowserFactory } from './mdns/browser.js';
import { probeGpuStatus } from './gpu/gpuStatus.js';
import { probeLlamaSwapStatus } from './llama-swap/llamaSwapStatus.js';
import {
  DEFAULT_DAEMON_HEAP_MB,
  DEFAULT_GATEWAY_HEAP_MB,
} from './heapDefaults.js';
import type { DaemonHandle } from './daemonSupervisor.js';
import {
  DaemonBinError,
  detectBuildDrift,
  formatBrokenBuildWarning,
  formatDaemonBinLine,
  formatDriftWarning,
  probeDaemonBin,
  resolveDaemonBin,
  validateQwenBinPath,
} from './daemonBin.js';
import {
  detectLauncherBuildDrift,
  formatLauncherBuildLine,
  formatLauncherDriftWarning,
  readGatewayBuildStamp,
} from './buildStamp.js';
import type {
  DaemonPool,
  DaemonPoolOptions,
  PooledDaemonSpawn,
} from './daemonPool.js';
import { getFreePort } from './freePort.js';
import { pruneWalDir, type WalRetentionBounds } from './wal.js';
import { isSessionRelayLive } from './routes/sessionEvents.js';
import { buildAcmeManager } from './tls/acme/buildAcmeStack.js';
import type { AcmeManager } from './tls/acme/acmeManager.js';
import { createLiveTlsContext, type LiveTlsContext } from './tls/acmeHttps.js';
import { createHttp2Front, type FrontListener } from './tls/http2Front.js';
import { TokenStore } from './tokenStore.js';
import { PairingService } from './pairing.js';
import { VapidStore } from './webpush/vapid.js';
import {
  TerminalRequestLog,
  defaultTerminalLogPath,
  terminalQwenArgv,
} from './terminals.js';
import { PushStore } from './pushStore.js';
import { UiPrefsStore } from './uiPrefsStore.js';
import { HostActions } from './hostActions.js';
import {
  effectiveAttachmentLimit,
  advertisedAttachmentCap,
  DEFAULT_MAX_ATTACHMENT_BYTES,
  parseMaxAttachmentBytes,
  DAEMON_ATTACHMENT_ITEM_BYTES,
} from './routes/sessionAttachments.js';
import { ApnsStore } from './nativePush/apnsStore.js';
import { ApnsJwtSigner } from './nativePush/apnsJwt.js';
import { apnsHost } from './nativePush/apnsSender.js';
import {
  parseNativePushConfig,
  buildNativeShellsCapability,
  resolveApnsEnabled,
  buildAssetLinks,
} from './nativePush/nativeShells.js';
import { SnoozeStore } from './routing/snooze.js';
import {
  loadLayeredRoutingMatcher,
  loadResolvedRoutingRules,
  formatResolvedRouting,
} from './routing/rules.js';
import {
  parseRoutingTest,
  evaluateRoutingTest,
  formatRoutingTest,
} from './routing/test.js';
import { installUnhandledRejectionGuard } from './processGuard.js';
import { pruneStaleBridges, HEARTBEAT_INTERVAL_SEC } from './routes/bridges.js';
import type { StartedBridge } from './bridges/start.js';
import { resolveInProcessBridges } from './bridges/inProcess.js';
import { checkMxid } from './bridges/sidecarConfig.js';
import { MatrixRestApi } from './bridges/matrix/restApi.js';
import { IdleSessionToggles } from './idle/sessionToggles.js';
import type { IdleStatusResolver } from './routes/idleToggle.js';
import { SessionEventPump } from './webpush/pump.js';
import { forwardApprovalModeChange } from './webpush/approvalModeForward.js';
import { AgentRegistry } from './agents/agentRegistry.js';
import { ReviewRegistry, type ReviewRecord } from './reviews/reviewRegistry.js';
import { loadOrCreateHookIngestToken } from './agents/hookIngestToken.js';
import { loadOrCreateLocalToken } from './localCredential.js';
import { hostAttachTokenPath } from './hostAttachClient.js';
import {
  HostAttachedWorkspaces,
  defaultHostAttachedWorkspacesPath,
} from './hostAttachedWorkspaces.js';
import { EndedSessions } from './endedSessions.js';
import {
  HostTabRegistry,
  defaultHostTabsPath,
  hostTabEndsDir,
} from './hostTabs.js';
import { LAUNCHER_STALE_MS } from './routes/terminals.js';
import { HOST_TAB_SWEEP_MS } from './routes/hostTabs.js';
import {
  DEFAULT_PROMPT_SILENCE_SEC,
  DEFAULT_PROMPT_TIMEOUT_SEC,
  promptSilenceMsFromSec,
  promptTimeoutMsFromSec,
} from './routes/promptTimeout.js';
import {
  DEFAULT_RATE_TABLE,
  RateTableHolder,
  loadRateTableFile,
  rateTablePath,
  createRateTableReloader,
} from './cost/rateTable.js';
import { UsageIngester, UsageTickCoalescer } from './cost/ingester.js';
import { SessionAttributionMap } from './cost/sessionAttribution.js';
import { UsageTickBroadcaster } from './cost/usageTickBroadcaster.js';
import {
  SessionModelCache,
  modelIdFromContext,
} from './cost/sessionModelCache.js';
import { UsageFeeder } from './cost/usageFeeder.js';
import {
  createTranscriptModelResolver,
  defaultUsageDbPath,
  formatRepriceReport,
  parseRepriceArgs,
  repriceUsage,
} from './cost/usageReprice.js';
import { formatUsageCsv, type UsageResponseRow } from './cost/usageQuery.js';
import {
  parseUsageArgs,
  parsePruneArgs,
  formatUsageTable,
} from './cost/usageCli.js';
import {
  resolveSuggestConfig,
  createChatTransport,
  isSuggestEndpointPinned,
} from './idle/chatTransport.js';
import {
  createSuggestChatSelector,
  resolveSettingsSuggestConfig,
} from './idle/settingsModel.js';
import {
  resolveIdleEnabled,
  createIdleSuggestionHandler,
} from './idle/idleSuggestions.js';
import { readFile, readdir } from 'node:fs/promises';
import {
  loadIdleConfig,
  applyIdleReload,
  DEFAULT_IDLE_CONFIG,
} from './idle/config.js';
import { PushRateLimiter } from './webpush/rateLimiter.js';
import {
  loadLayeredPolicy,
  lintPolicyFile,
  formatPolicyLint,
  policyAdvisories,
  type Policy,
} from './policy/loader.js';
import {
  parseExplainArgs,
  formatExplanation,
  ExplainArgsError,
} from './policy/explain.js';
import {
  QuotaStore,
  FileQuotaWal,
  quotaLimitsFromPolicy,
} from './policy/quotas.js';
import {
  createPolicyHotReload,
  createRoutingHotReload,
  type HotReload,
} from './policy/hotReload.js';
import {
  WorkspaceConfigApprovalStore,
  type HeldWorkspaceConfig,
} from './policy/workspaceConfigApprovals.js';
import { PermissionOverlayStore } from './policy/overlays.js';
import {
  checkPolicyFilePermissions,
  formatInsecurePolicyWarning,
} from './policy/permissions.js';
import { OWNER, SESSION_READ, APPROVE, WRITE } from './scopes.js';
import {
  resolveChatsDir,
  resolveSearchIndexDir,
} from './sessions/chatsPath.js';
import { searchTranscriptsDetailed } from './search/transcripts.js';
import {
  parseSearchArgs,
  formatSearchResults,
  formatSearchResultsJson,
  buildSearchApiQuery,
  searchFromApiResponse,
} from './search/searchCli.js';
import { listSessions, type SessionListItem } from './sessions/sessionList.js';
import {
  parseForkArgs,
  buildForkPayload,
  formatForkOutput,
} from './sessions/forkCli.js';
import {
  parseSessionsArgs,
  buildForkTree,
  renderForkTree,
  formatSessionsJson,
  sessionsApiPath,
  sessionsFromApiResponse,
} from './sessions/sessionsCli.js';
import { DaemonRegistry } from './daemons/registry.js';
import { FileTokenStore, defaultTokensDir } from './daemons/tokenStore.js';
import {
  resolveDaemonTarget,
  splitTargetFlags,
  type DaemonTarget,
  type SplitTargetFlagsResult,
} from './daemons/daemonTarget.js';
import {
  daemonRequest,
  probeHealth,
  DaemonHttpError,
  DaemonUnreachableError,
} from './daemons/daemonClient.js';
import {
  readTokenMeta,
  writeTokenMeta,
  deleteTokenMeta,
} from './daemons/tokenMeta.js';
import {
  parseDaemonsArgs,
  formatDaemonsListTable,
  formatHealthLine,
  formatWhoami,
  type DaemonRow,
} from './daemons/daemonsCli.js';
import { AuditLog, type AuditRecorder } from './auditLog.js';
import { startLoopGuard, DEFAULT_LOOP_LAG_MS } from './loopGuard.js';
import {
  RecoveryOrchestrator,
  createReportOutcome,
} from './recovery/orchestrator.js';

/**
 * Per-daemon target resolution shared by the `--daemon`-threaded commands
 * (`fork`, `sessions`, `search` - add-multi-workspace-client task 1.4).
 *
 * Precedence: an EXPLICIT `--daemon`/`--url`/`--token` always targets the
 * daemon API. With no target flags at all, a NON-EMPTY registry resolves to
 * its default daemon (API mode, spec: "default to the registry's default
 * daemon when omitted"); an EMPTY registry means the zero-config LOCAL setup
 * and the command keeps its daemon-free on-disk behaviour (`target` is
 * undefined - `sessions` scans the chats dir, `search` scans transcripts,
 * exactly as the daemon's own routes do, so the two can never drift).
 * `required: true` (fork) has no on-disk mode: an empty registry resolves to
 * the local daemon default instead of `undefined`.
 */
async function resolveCliDaemonTarget(
  split: SplitTargetFlagsResult,
  opts: { required?: boolean } = {},
): Promise<
  | { ok: true; target?: DaemonTarget; insecure: boolean }
  | { ok: false; error: string; exitCode: 1 | 2 }
> {
  const registry = new DaemonRegistry();
  const tokens = new FileTokenStore();
  const entries = await registry.list();
  const explicit =
    split.target.daemonName !== undefined ||
    split.target.url !== undefined ||
    split.target.token !== undefined;
  if (!explicit && entries.length === 0 && !opts.required) {
    return { ok: true, target: undefined, insecure: split.insecure };
  }
  const resolved = await resolveDaemonTarget(split.target, entries, (key) =>
    tokens.get(key),
  );
  if (!resolved.ok) {
    // Spec: unknown --daemon → exit 1 (`daemon_unknown`); a malformed
    // --url is a usage error → exit 2.
    return {
      ok: false,
      error: resolved.error,
      exitCode: resolved.code === 'daemon_unknown' ? 1 : 2,
    };
  }
  return { ok: true, target: resolved.target, insecure: split.insecure };
}

export interface ServeOptions {
  gatewayPort?: number;
  daemonPort?: number;
  /** Bind host (default 127.0.0.1). A non-loopback host requires a TLS story. */
  host?: string;
  /**
   * Additionally bind the TLS front to this LOOPBACK host on the same port
   * (`--loopback-bind <host>` / `QWEN_RC_LOOPBACK_BIND`). For a browser on this
   * same machine that cannot route to `host`, which is the case when `host` is a
   * tailnet address and the browser is on the far side of a WSL boundary. A
   * non-loopback value is refused. No effect on a cleartext bind, which has no
   * front to share.
   */
  loopbackBindHost?: string;
  /** PEM cert path for native TLS termination (with tlsKey). */
  tlsCert?: string;
  /** PEM private-key path for native TLS termination (with tlsCert). */
  tlsKey?: string;
  /** Assert an upstream TLS terminator → allow a cleartext non-loopback bind. */
  insecureBehindProxy?: boolean;
  /** Disable mDNS advertisement (`--no-mdns` / `QWEN_RC_NO_MDNS=1`). */
  noMdns?: boolean;
  /** Override the advertised TXT `workspace` value (default = cwd basename). */
  mdnsWorkspaceName?: string;
  /** Override the mDNS service instance name (default = host-workspace). */
  mdnsInstanceName?: string;
  /**
   * Attach to an ALREADY-RUNNING `qwen serve` daemon instead of spawning one
   * (handoff Phase 1): the gateway shares that daemon's sessions, so a terminal
   * session becomes reachable from mobile. Requires the daemon's token
   * (`--daemon-token` / `QWEN_RC_DAEMON_TOKEN`). The gateway never kills a daemon
   * it did not start.
   */
  attachDaemonUrl?: string;
  /** Token (`QWEN_SERVER_TOKEN`) of the daemon to attach to. */
  attachDaemonToken?: string;
  /**
   * Base URL of a running llama-swap instance (e.g. `http://127.0.0.1:8080`).
   * When set, `GET /rc/llama-swap` mounts and polls it via
   * {@link probeLlamaSwapStatus}. Omitted → route not mounted.
   */
  llamaSwapUrl?: string;
  /**
   * `--host-actions <path>`: the owner's host-actions file (#192). Defaults to
   * `~/.qwen/rc/host-actions.json`. Read once at boot; a missing file leaves
   * the routes unmounted, and so does an unusable one, with one log line.
   */
  hostActionsPath?: string;
  /**
   * `--max-attachment-bytes <n>` (env `QWEN_RC_MAX_ATTACHMENT_BYTES`): the
   * largest session-attachment upload the gateway accepts (#196). Default
   * 25 MiB; a positive integer not above 100 MiB. The limit actually enforced
   * is also held to the daemon's per-file cap, see
   * `effectiveAttachmentLimit` in routes/sessionAttachments.ts.
   */
  maxAttachmentBytes?: number;
  /**
   * `--max-daemons <n>` (env `QWEN_RC_MAX_DAEMONS`): how many workspace daemons
   * the pool may hold at once. Each one is a separate `qwen serve` process bound
   * to one cwd, so this is the number of folders that can host conversations at
   * the same time; a create for a folder past the cap is refused 503
   * `workspace_pool_full` unless an idle daemon can be reclaimed. Default 6
   * (#214). A positive integer.
   */
  maxDaemons?: number;
  /**
   * `--daemon-heap-mb <n>` (env `QWEN_RC_DAEMON_HEAP_MB`): V8 old-space heap
   * ceiling in MiB passed to spawned `qwen serve` daemons via `NODE_OPTIONS`
   * (#291). Default 8192 (`DEFAULT_DAEMON_HEAP_MB`).
   */
  daemonHeapMb?: number;
  /** Which of `--daemon-heap-mb` / `QWEN_RC_DAEMON_HEAP_MB` supplied it (#291). */
  daemonHeapMbFrom?: '--daemon-heap-mb' | 'QWEN_RC_DAEMON_HEAP_MB';
  /**
   * `--prompt-timeout-sec <n>` (env `QWEN_RC_PROMPT_TIMEOUT_SEC`): how long one
   * turn may run before the gateway cancels it and answers 504
   * `prompt_timeout` (#237). It is an absolute ceiling, not a quiet-period
   * bound: a turn that goes silent for a while is not a turn that stopped
   * working (one tool call, a build or a test run, can hold the event bus quiet
   * for tens of minutes), and the gateway has no way to measure turn silence,
   * because the daemon's frames reach it only through a watched-session relay
   * that exists only while a client is watching. See routes/promptTimeout.ts.
   * Default 7200 (2 hours); a positive whole number of seconds. Raise it for
   * workloads with longer tool calls; every firing is audited as
   * `prompt_timed_out`, so the count is readable off the audit log.
   */
  promptTimeoutSec?: number;
  /** Which of the two above supplied it, so boot can say where the bound came
   * from instead of making an operator guess. Unset means the default. */
  promptTimeoutSecFrom?: '--prompt-timeout-sec' | 'QWEN_RC_PROMPT_TIMEOUT_SEC';
  /**
   * `--prompt-silence-sec <n>` (env `QWEN_RC_PROMPT_SILENCE_SEC`): quiet-period
   * silence window in seconds on the 202 subscription path (#244). Default
   * 2700 (45 minutes), sized above the 34.17-minute empirical maximum gap
   * across 126 recorded live turns. `0` disables the silence window and leaves
   * `--prompt-timeout-sec` as the sole bound.
   */
  promptSilenceSec?: number;
  promptSilenceSecFrom?: '--prompt-silence-sec' | 'QWEN_RC_PROMPT_SILENCE_SEC';
  /**
   * `--qwen-bin <path>` (env `QWEN_RC_QWEN_BIN`): the one executable every
   * daemon is spawned as (the boot daemon and the pool's). A path is checked at
   * parse time and absolute here; a bare name is resolved on PATH at boot.
   * Unset means `qwen` from PATH, as before.
   */
  qwenBin?: string;
  /**
   * `--acme-domain` values: bind with native TLS using an auto-obtained (and
   * auto-renewed) Let's Encrypt cert via DNS-01. Requires {@link acmeEmail} and
   * {@link acmeDnsProvider}; DNS-provider creds come from env. See
   * `docs/acme-dns01-design.md`.
   */
  acmeDomains?: string[];
  acmeEmail?: string;
  /** `route53` | `cloudflare`. */
  acmeDnsProvider?: string;
  /** Use LE staging (untrusted certs, loose limits) for testing. */
  acmeStaging?: boolean;
  /** Override the ACME directory URL (private CA / Pebble). */
  acmeDirectoryUrl?: string;
  /**
   * `--wal-dir <dir>` (env `QWEN_RC_WAL_DIR`): the directory the session WAL
   * (#174) is written under: its segments go to `<dir>/wal/`. Default
   * `~/.qwen/rc`, so the WAL is `~/.qwen/rc/wal/`; that `wal` subdirectory is
   * created owner-only (0700). See {@link resolveSessionWalDir}.
   */
  walDir?: string;
  /**
   * `--reopen-crashed-tabs` (env `QWEN_RC_REOPEN_CRASHED_TABS=1`, #212):
   * reopen a host tab that crashed (ended without /quit and without its tab
   * being closed, or vanished without a word) by queueing a terminal request
   * for its conversation, as the phone's Reopen does. Off by default. Once per
   * tab record, never for a tab the user quit, closed or interrupted, never
   * for a tab the automatic reopen itself opened, only for a crash in the last
   * ten minutes, and only while the launcher's heartbeat is live.
   */
  reopenCrashedTabs?: boolean;
  /**
   * `--no-wal` (env `QWEN_RC_NO_WAL=1`): run WAL-dark, the shape before #174:
   * one daemon subscription per watcher, raw ids, no durable replay. Wins
   * over `--wal-dir`.
   */
  noWal?: boolean;
  /**
   * `--wal-retention-days <n>` (env `QWEN_RC_WAL_RETENTION_DAYS`): a session
   * whose WAL has not been written for this many days is removed. Default 7.
   */
  walRetentionDays?: number;
  /**
   * `--wal-max-mb <n>` (env `QWEN_RC_WAL_MAX_MB`): past this many MiB, the
   * least recently written sessions are removed until the directory fits.
   * Default 512.
   */
  walMaxMb?: number;
}

const DAY_MS = 86_400_000;
const MIB = 1024 * 1024;
/** How often the WAL directory is swept, after the sweep at boot. */
const WAL_RETENTION_INTERVAL_MS = 60 * 60 * 1000;

/** The WAL directory's retention bounds: 7 days, 512 MiB unless configured. */
export function resolveWalRetention(
  opts: Pick<ServeOptions, 'walRetentionDays' | 'walMaxMb'>,
): WalRetentionBounds {
  return {
    maxAgeMs: (opts.walRetentionDays ?? 7) * DAY_MS,
    maxBytes: (opts.walMaxMb ?? 512) * MIB,
  };
}

/**
 * One retention sweep of the WAL directory, with one `wal_pruned` audit row
 * when it removed anything (an hourly sweep that finds nothing writes none).
 * The row carries counts and the bounds, never a session id or a path.
 */
export function sweepWalDir(args: {
  dir: string;
  retention: WalRetentionBounds;
  audit?: Pick<AuditRecorder, 'record'>;
  keep?: (sessionId: string) => boolean;
  now?: () => number;
  log?: (line: string) => void;
}): void {
  const result = pruneWalDir(args.dir, {
    ...args.retention,
    ...(args.keep ? { keep: args.keep } : {}),
    ...(args.now ? { now: args.now } : {}),
  });
  if (result.sessionsRemoved === 0) return;
  void args.audit?.record({
    action: 'wal_pruned',
    detail: {
      sessionsRemoved: result.sessionsRemoved,
      removedForAge: result.removedForAge,
      removedForSize: result.removedForSize,
      bytesFreed: result.bytesFreed,
      sessionsRetained: result.sessionsRetained,
      bytesRetained: result.bytesRetained,
      maxAgeDays: args.retention.maxAgeMs / DAY_MS,
      maxBytes: args.retention.maxBytes,
    },
  });
  args.log?.(
    `session WAL: pruned ${result.sessionsRemoved} session(s), ` +
      `freed ${result.bytesFreed} bytes`,
  );
}

/**
 * Sweep now and then every hour. Unref'd so it never holds the process open;
 * the returned stop clears it. A failing sweep is logged and retried on the
 * next tick rather than taking the gateway down.
 */
function startWalRetention(
  args: Parameters<typeof sweepWalDir>[0],
): () => void {
  const run = () => {
    try {
      sweepWalDir(args);
    } catch (err) {
      args.log?.(
        `session WAL: retention sweep failed: ${(err as Error).message}`,
      );
    }
  };
  run();
  const timer = setInterval(run, WAL_RETENTION_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}

/** A session WAL directory that cannot be used, reported before any spawn. */
export class SessionWalDirError extends Error {}

/**
 * The root the session WAL is written under, or undefined when `--no-wal`
 * turns the WAL off. Segments go to `<root>/wal/` (the layout SessionWal has
 * always used under the directory it is handed), so the default root is the
 * rc directory itself and the WAL lands at `~/.qwen/rc/wal/`.
 */
export function resolveSessionWalDir(
  opts: Pick<ServeOptions, 'walDir' | 'noWal'>,
  home: string,
): string | undefined {
  if (opts.noWal) return undefined;
  const dir = opts.walDir;
  if (dir === undefined) return join(home, '.qwen', 'rc');
  if (dir === '~') return home;
  return dir.startsWith('~/') ? join(home, dir.slice(2)) : dir;
}

/**
 * Create the WAL's `wal` subdirectory under the root, owner-only (0700): the
 * log holds conversation text. A root that does not exist yet is created the
 * same way; an existing directory is used as it is. A path that is not a
 * directory is refused here, before a daemon is spawned, rather than on the
 * first watcher's append.
 */
export function prepareSessionWalDir(dir: string): void {
  const walSubdir = join(dir, 'wal');
  try {
    mkdirSync(walSubdir, { recursive: true, mode: 0o700 });
  } catch (err) {
    throw new SessionWalDirError(
      `--wal-dir / QWEN_RC_WAL_DIR: cannot create "${walSubdir}": ${(err as Error).message}`,
    );
  }
  if (!statSync(walSubdir).isDirectory()) {
    throw new SessionWalDirError(
      `--wal-dir / QWEN_RC_WAL_DIR: "${walSubdir}" is not a directory`,
    );
  }
}

/**
 * The boot line naming where the session WAL is written (the `wal`
 * subdirectory of the `--wal-dir` root), or that it is off.
 */
export function formatSessionWalLine(dir: string | undefined): string {
  return dir === undefined
    ? 'session WAL: off (--no-wal): one daemon subscription per watcher, no durable replay'
    : `session WAL: ${join(dir, 'wal')} (--wal-dir ${dir}; one shared subscription per session, durable replay; --no-wal to turn off)`;
}

/** The boot line saying whether crashed host tabs are reopened on their own (#212). */
export function formatHostTabsLine(autoReopen: boolean): string {
  return autoReopen
    ? 'host tabs: tracked; a crashed tab is reopened automatically once, while the launcher is live (--reopen-crashed-tabs)'
    : 'host tabs: tracked; a crashed tab is reopened from the phone (--reopen-crashed-tabs to reopen automatically)';
}

/**
 * Resolve the gateway's V8 old-space ceiling in MiB for `qwen-rc up` (#291).
 */
export function resolveGatewayHeapMb(rawEnv: string | undefined): number {
  return (
    parsePositiveIntFlag('QWEN_RC_GATEWAY_HEAP_MB', rawEnv) ??
    DEFAULT_GATEWAY_HEAP_MB
  );
}

/**
 * Build the PATH-independent argv prefix `qwen-rc up` passes to `systemd-run`,
 * with an explicit `--max-old-space-size` ceiling on the gateway Node process
 * (#291).
 */
export function buildGatewayServeCmd(
  nodeExecPath: string,
  cliScriptPath: string,
  gatewayHeapMb: number = DEFAULT_GATEWAY_HEAP_MB,
): string[] {
  return [nodeExecPath, `--max-old-space-size=${gatewayHeapMb}`, cliScriptPath];
}

/**
 * Boot line reporting the gateway's active V8 `heap_size_limit` and the
 * configured ceiling for spawned `qwen serve` daemons (#291).
 */
export function formatHeapCeilingsLine(opts: {
  gatewayHeapLimitBytes: number;
  daemonHeapMb?: number;
  daemonHeapMbFrom?: ServeOptions['daemonHeapMbFrom'];
  attached?: boolean;
}): string {
  const gatewayMb = Math.round(opts.gatewayHeapLimitBytes / MIB);
  const daemonPart = opts.attached
    ? 'daemon attached (external)'
    : `pooled daemons ${opts.daemonHeapMb ?? DEFAULT_DAEMON_HEAP_MB} MiB (${opts.daemonHeapMbFrom ?? 'default'})`;
  return `qwen-rc serve: heap ceiling gateway ${gatewayMb} MiB (V8 heap_size_limit); ${daemonPart}`;
}

/** Boot the daemon + gateway and print the owner pairing code. */
export async function runServe(opts: ServeOptions = {}): Promise<void> {
  // A stray rejection (route, in-process bridge, fire-and-forget call) is
  // logged and survived instead of exiting the gateway (#155).
  installUnhandledRejectionGuard('qwen-rc serve');
  // Resolve + ENFORCE bind safety BEFORE any side effect (no daemon spawn on a
  // misconfigured bind). Throws BindSecurityError on a non-loopback bind with no
  // TLS story; the entrypoint prints the message and exits non-zero.
  const bind = resolveBindSecurity({
    host: opts.host,
    tlsCert: opts.tlsCert,
    tlsKey: opts.tlsKey,
    insecureBehindProxy: opts.insecureBehindProxy,
    acmeDomains: opts.acmeDomains,
  });
  // The second socket is only ever a convenience for a same-host browser, so it
  // is refused for anything but loopback here too, where a mis-set flag reports
  // as a BindSecurityError (clean message, exit 1) rather than a raw throw from
  // inside the front at listen time.
  if (opts.loopbackBindHost && !isLoopbackHost(opts.loopbackBindHost)) {
    throw new BindSecurityError(
      `--loopback-bind must name a loopback address, got ` +
        `${opts.loopbackBindHost}. Use --host to bind a public interface.`,
    );
  }
  // Read AND validate the cert/key NOW (before spawning the daemon) so a bad
  // path OR malformed PEM fails fast with a clean BindSecurityError and never
  // orphans a daemon - keeping the "ENFORCE bind safety before any side effect"
  // contract genuinely true. createSecureContext builds the context the https
  // server would build at listen time and throws on malformed PEM, with no bind
  // and no side effect. (A key that simply doesn't match the cert is only caught
  // at handshake time and is out of scope here.)
  let tlsMaterial: { cert: Buffer; key: Buffer } | undefined;
  // PEM text of the leaf cert (first PEM block) used for fingerprinting in the
  // pairing banner. Set for both native-TLS and ACME paths.
  let tlsCertPem: string | undefined;
  if (bind.mode === 'tls') {
    let cert: Buffer;
    let key: Buffer;
    try {
      cert = readFileSync(bind.tls!.certPath);
      key = readFileSync(bind.tls!.keyPath);
    } catch (err) {
      throw new BindSecurityError(
        `cannot read TLS cert/key (${bind.tls!.certPath}, ${bind.tls!.keyPath}): ${(err as Error).message}`,
      );
    }
    try {
      createSecureContext({ cert, key });
    } catch (err) {
      throw new BindSecurityError(
        `invalid TLS cert/key (${bind.tls!.certPath}, ${bind.tls!.keyPath}): ${(err as Error).message}`,
      );
    }
    tlsMaterial = { cert, key };
    tlsCertPem = cert.toString('utf8');
  }
  // ACME (auto Let's Encrypt): obtain the cert BEFORE spawning the daemon so an
  // issuance failure fails fast without orphaning a daemon (same contract as the
  // file-cert path above). `start()` loads a cached cert (fast) or obtains one via
  // DNS-01 (slow first boot); it then keeps an auto-renewal loop running. The
  // `liveTls` SNICallback serves the current cert and swaps on renewal (onChange).
  let acmeManager: AcmeManager | undefined;
  let acmeTls: LiveTlsContext | undefined;
  let bootDaemonPool: DaemonPool | undefined;
  let bridgeReaper: ReturnType<typeof setInterval> | undefined;
  let hostTabSweepTimer: ReturnType<typeof setInterval> | undefined;
  let stopWalRetention: (() => void) | undefined;
  let stopLoopGuard: (() => void) | undefined;
  const watchers: FSWatcher[] = [];
  let reloader: HotReload | undefined;
  let routingReloader: HotReload | undefined;
  let rateReloader: { stop(): void; trigger(): void } | undefined;
  let closeGatewayListener: () => Promise<void> = async () => {};
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  let mdnsAdvertiser: MdnsAdvertiser | undefined;
  let idleReloadTimer: ReturnType<typeof setTimeout> | undefined;
  let pump: SessionEventPump | undefined;
  let quietDigestTimer: NodeJS.Timeout | undefined;
  const startedBridges: StartedBridge[] = [];
  let bootAborted = false;
  let stopGitHub: (() => void) | undefined;
  let stopWebTerminals: (() => void) | undefined;

  const cleanupServeResources = async (): Promise<void> => {
    bootAborted = true;
    for (const w of watchers) w.close();
    reloader?.stop();
    routingReloader?.stop();
    rateReloader?.stop();
    if (idleReloadTimer) clearTimeout(idleReloadTimer);
    if (expiryTimer) clearTimeout(expiryTimer);
    if (quietDigestTimer) clearInterval(quietDigestTimer);
    if (hostTabSweepTimer) clearInterval(hostTabSweepTimer);
    if (bridgeReaper) clearInterval(bridgeReaper);
    stopWalRetention?.();
    stopLoopGuard?.();
    stopGitHub?.();
    stopWebTerminals?.();
    for (const b of startedBridges) b.stop();
    if (mdnsAdvertiser) await mdnsAdvertiser.stop(500);
    if (pump) await pump.stop();
    acmeManager?.stop();
    await closeGatewayListener();
    if (bootDaemonPool) await bootDaemonPool.stopAll();
  };

  try {
    if (bind.mode === 'acme') {
      if (!opts.acmeEmail) {
        throw new BindSecurityError(
          '--acme-domain requires --acme-email <email>',
        );
      }
      if (!opts.acmeDnsProvider) {
        throw new BindSecurityError(
          '--acme-domain requires --acme-dns-provider <route53|cloudflare>',
        );
      }
      acmeManager = await buildAcmeManager(
        {
          domains: opts.acmeDomains!,
          email: opts.acmeEmail,
          dnsProvider: opts.acmeDnsProvider,
          staging: opts.acmeStaging,
          directoryUrl: opts.acmeDirectoryUrl,
        },
        {
          baseDir: join(homedir(), '.qwen', 'rc', 'acme'),
          // eslint-disable-next-line no-console
          log: (m) => console.log(`acme: ${m}`),
          onChange: (b) => acmeTls?.update(b),
        },
      );
      const initial = await acmeManager.start();
      acmeTls = createLiveTlsContext(initial);
      tlsCertPem = initial.cert;
      // eslint-disable-next-line no-console
      console.log(
        `acme: certificate ready for ${opts.acmeDomains!.join(', ')} ` +
          `(${opts.acmeStaging ? 'LE staging' : 'LE production'}, ` +
          `notAfter=${initial.meta.notAfter})`,
      );
    }
    // Validate any mDNS name overrides NOW (before side effects) so a path-traversal
    // value refuses to start cleanly (add-mdns-discovery: "rejected at startup").
    if (opts.mdnsWorkspaceName !== undefined) {
      validateMdnsLabel(opts.mdnsWorkspaceName, 'workspace-name');
    }
    if (opts.mdnsInstanceName !== undefined) {
      validateMdnsLabel(opts.mdnsInstanceName, 'instance-name');
    }
    // The session WAL directory (#174), settled before anything is spawned so an
    // unusable one fails the boot cleanly instead of the first watcher's append.
    const sessionWalDir = resolveSessionWalDir(opts, homedir());
    if (sessionWalDir !== undefined) prepareSessionWalDir(sessionWalDir);
    // eslint-disable-next-line no-console
    console.log(formatSessionWalLine(sessionWalDir));
    // The per-turn ceiling in force and where it came from (#237). Worth a boot
    // line because the symptom it explains is a turn that died mid-work with a
    // 504, and the first thing anyone reaches for is whether the gateway, not the
    // model, was the one that stopped it. The audit row the firing writes carries
    // the same number; this says what the setting was at boot.
    // eslint-disable-next-line no-console
    console.log(
      `qwen-rc serve: per-turn ceiling ${
        opts.promptTimeoutSec ?? DEFAULT_PROMPT_TIMEOUT_SEC
      }s (${opts.promptTimeoutSecFrom ?? 'default'}); silence window ${
        opts.promptSilenceSec === 0
          ? 'off'
          : `${opts.promptSilenceSec ?? DEFAULT_PROMPT_SILENCE_SEC}s`
      } (${opts.promptSilenceSecFrom ?? 'default'})`,
    );
    // #291: report the gateway's active V8 heap ceiling and the configured
    // ceiling passed to spawned `qwen serve` daemons so an operator can verify
    // neither runs at Node's ~4 GiB default.
    // eslint-disable-next-line no-console
    console.log(
      formatHeapCeilingsLine({
        gatewayHeapLimitBytes: getHeapStatistics().heap_size_limit,
        daemonHeapMb: opts.daemonHeapMb,
        daemonHeapMbFrom: opts.daemonHeapMbFrom,
        attached: Boolean(opts.attachDaemonUrl),
      }),
    );
    // Which `qwen` every daemon runs, settled and logged before anything is
    // spawned. The terminals run the fork's build through QWEN_RC_TERMINAL_QWEN
    // and the daemons used to run whatever `qwen` PATH held, so say which one
    // this is, and warn when the two are different files.
    const daemonBin = resolveDaemonBin(opts.qwenBin, process.env.PATH);
    if (!daemonBin.found && daemonBin.explicit) {
      throw new DaemonBinError(
        `--qwen-bin / QWEN_RC_QWEN_BIN: "${daemonBin.path}" is not an executable file on PATH`,
      );
    }
    if (!daemonBin.found) {
      // eslint-disable-next-line no-console
      console.warn(
        'qwen-rc serve: no `qwen` on PATH and no --qwen-bin; the daemon spawn will fail',
      );
    }
    const daemonProbe = await probeDaemonBin(daemonBin.path);
    // eslint-disable-next-line no-console
    console.log(formatDaemonBinLine(daemonBin.path, daemonProbe.version));
    // A bundle that cannot load (a rebuilt `core` under a stale `cli`, #191)
    // would otherwise be found by a terminal tab on the user's screen.
    const brokenBuild = formatBrokenBuildWarning(daemonBin.path, daemonProbe);
    if (brokenBuild) {
      // eslint-disable-next-line no-console
      console.warn(brokenBuild);
    }
    const terminalArgv = terminalQwenArgv(process.env.QWEN_RC_TERMINAL_QWEN);
    const buildDrift = daemonBin.found
      ? detectBuildDrift(daemonBin.path, terminalArgv, process.env.PATH)
      : undefined;
    if (buildDrift) {
      // eslint-disable-next-line no-console
      console.warn(formatDriftWarning(buildDrift));
    }
    // #210: print the gateway and Windows launcher build stamps side by side
    // and warn when a polling launcher predates or differs from this build.
    {
      const gatewayStamp = readGatewayBuildStamp();
      const launcherLog = TerminalRequestLog.open(
        defaultTerminalLogPath(homedir()),
      );
      const launcherState =
        await launcherLog.launcherLiveness(LAUNCHER_STALE_MS);
      // eslint-disable-next-line no-console
      console.log(formatLauncherBuildLine(gatewayStamp, launcherState));
      const launcherDrift = detectLauncherBuildDrift(
        gatewayStamp,
        launcherState,
      );
      if (launcherDrift) {
        // eslint-disable-next-line no-console
        console.warn(formatLauncherDriftWarning(launcherDrift));
      }
    }
    // Attach to an existing daemon (handoff Phase 1) when a URL is given, else spawn
    // our own. Attach requires the daemon's token so the gateway can authenticate
    // against its `--require-auth` surface.
    if (opts.attachDaemonUrl && !opts.attachDaemonToken) {
      throw new Error(
        'attach-daemon requires the daemon token (--daemon-token / QWEN_RC_DAEMON_TOKEN)',
      );
    }
    const [
      { startDaemon },
      { DaemonPool: DaemonPoolCtor },
      { openGitHubDeps },
      { createGatewayApp },
      { AntigravityBridge, createCompositeSessionDaemon },
      { resolveNamedWorkflow },
      { PolicyEnforcer },
    ] = await Promise.all([
      import('./daemonSupervisor.js'),
      import('./daemonPool.js'),
      import('./routes/github.js'),
      import('./server.js'),
      import('./antigravity/antigravityBridge.js'),
      import('@qwen-code/qwen-code-core'),
      import('./policy/enforcer.js'),
    ]);
    const handle = opts.attachDaemonUrl
      ? await startDaemon({
          attach: {
            url: opts.attachDaemonUrl,
            token: opts.attachDaemonToken!,
          },
        })
      : await startDaemon({
          qwenBin: daemonBin.path,
          port: opts.daemonPort ?? 4180,
          // #196: the gateway's own limit becomes the daemon's per-attachment
          // cap, so one flag controls the whole upload path.
          ...(opts.maxAttachmentBytes !== undefined
            ? { maxAttachmentBytes: opts.maxAttachmentBytes }
            : {}),
          ...(opts.daemonHeapMb !== undefined
            ? { daemonHeapMb: opts.daemonHeapMb }
            : {}),
        });
    if (handle.attached) {
      // eslint-disable-next-line no-console
      console.log(
        `qwen-rc: attached to existing daemon at ${opts.attachDaemonUrl} (will not stop it on exit)`,
      );
    }
    // Owned from here, whatever the rest of the boot does. Harmless in attach mode,
    // where stop() is documented as a no-op on a daemon this process did not start.
    claimBootDaemon(handle);
    const store = await TokenStore.open(
      join(homedir(), '.qwen', 'rc', 'tokens.json'),
    );
    // #294: the sessions ended on purpose, kept across restarts.
    const endedSessions = await EndedSessions.open(
      join(homedir(), '.qwen', 'rc', 'ended-sessions.json'),
    );
    // Owner-bootstrap pairing code TTL. This PairingService mints ONLY the
    // single owner bootstrap code (below); no guest/device codes flow through
    // it. The generic 5-min default is far too short for a human first-run
    // (scan QR → install PWA → type a case-sensitive code on a phone), and
    // bootstrap.ts already documents an intended distinct bootstrap TTL that was
    // never wired. Give it a bounded 30-minute window; the code remains
    // single-use (redeem consumes it) and stays in the 0600 file.
    const pairing = new PairingService(Date.now, OWNER_BOOTSTRAP_TTL_MS);
    const vapid = await VapidStore.open(
      join(homedir(), '.qwen', 'rc', 'vapid.json'),
    );
    const pushStore = await PushStore.open(
      join(homedir(), '.qwen', 'rc', 'push-subscriptions.json'),
    );
    // Per-token display preferences (#80). Its own file rather than a field on
    // the token record: the token store is auth material, and a display zone is
    // not. Keyed per token because the zone describes the device reading.
    const uiPrefs = await UiPrefsStore.open(
      join(homedir(), '.qwen', 'rc', 'ui-prefs.json'),
    );
    // Host actions (#192): programs on this host the page can probe and start,
    // the Windows tray launcher first among them. Opened only when the file is
    // there, so a host that never wrote one gets no routes and no row.
    const hostActions = await HostActions.load(
      opts.hostActionsPath ??
        join(homedir(), '.qwen', 'rc', 'host-actions.json'),
      // eslint-disable-next-line no-console
      (line) => console.log(line),
    );
    // Clone a GitHub repo from the phone (#257): one token store, one gh
    // runner, one device-flow runner and one clone job runner for this
    // gateway. The OAuth client id comes from ~/.qwen/rc/github-oauth.json or
    // QWEN_RC_GITHUB_CLIENT_ID; without one, gh logins still work. Nothing
    // here runs gh or asks GitHub. Shutdown stops pending connects and kills
    // running clones.
    const github = await openGitHubDeps({
      rcDir: join(homedir(), '.qwen', 'rc'),
      env: process.env,
      // eslint-disable-next-line no-console
      log: (line) => console.log(line),
    });
    if (github) {
      stopGitHub = () => {
        github.flows.stopAll();
        github.clones.stopAll();
      };
    }
    // #196: say so once when the configured limit is held down to what the
    // daemon accepts per file, with the real reason, so an operator who raised
    // it is not left guessing. The read is best effort: a daemon that cannot be
    // asked yet is simply not reported on.
    try {
      const daemonCaps = await handle.daemon.capabilities();
      const wanted = opts.maxAttachmentBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES;
      const daemonCap = advertisedAttachmentCap(daemonCaps);
      const enforced = effectiveAttachmentLimit(
        opts.maxAttachmentBytes,
        daemonCap,
      );
      if (enforced < wanted) {
        // eslint-disable-next-line no-console
        console.log(
          daemonCap === undefined
            ? `qwen-rc serve: attachment limit ${wanted} bytes is held to ${enforced}: the daemon advertises no per-file cap, so it is treated as an older daemon that accepts ${DAEMON_ATTACHMENT_ITEM_BYTES} bytes`
            : `qwen-rc serve: attachment limit ${wanted} bytes is held to ${enforced}: the daemon's per-file cap is ${daemonCap} bytes` +
                (handle.attached
                  ? ' (attached daemon; raise QWEN_SESSION_ATTACHMENT_MAX_ITEM_BYTES there)'
                  : ''),
        );
      }
    } catch {
      // The daemon is not answering yet; requests will read the cap themselves.
    }
    // Host-terminal requests (issue #49): the gateway is the only writer; the
    // Windows-side launcher app reads it and keeps its own cursor. Requests carry
    // the daemon token, so the file is 0600 like the other credential stores.
    const terminalRequests = TerminalRequestLog.open(
      defaultTerminalLogPath(homedir()),
    );
    // APNs device-token subscriptions for the iOS native shell
    // (add-native-mobile-shells). Always opened so the register/delete endpoints
    // and the token-revoke cascade are live; the APNs SENDER + capability gating
    // are wired separately (a registration is harmless storage until then).
    const apnsStore = await ApnsStore.open(
      join(homedir(), '.qwen', 'rc', 'apns-subscriptions.json'),
    );
    // Native-shell config (add-native-mobile-shells): APNs identifiers + Android
    // TWA asset-link material. Read once at boot; the P-8 key's presence is
    // re-checked live per /rc/capabilities request so apnsEnabled tracks the key
    // file appearing/disappearing without a restart.
    const nativePushConfig = parseNativePushConfig(
      await readFile(
        join(homedir(), '.qwen', 'rc', 'native-push.yaml'),
        'utf8',
      ).catch(() => null),
    );
    const expandTilde = (p: string): string =>
      p.startsWith('~/') ? join(homedir(), p.slice(2)) : p;
    // APNs delivery materials (add-native-mobile-shells): built once at boot when
    // the config is complete AND the P-8 key parses. Absent → the notifier skips
    // APNs (a registration is harmless storage). NOTE: the SENDER is built from the
    // key read here, so toggling delivery requires a restart - whereas the
    // capability's `apnsEnabled` is re-checked live per request.
    let apnsDelivery:
      | { signer: { token(): string }; bundleId: string; host: string }
      | undefined;
    {
      const a = nativePushConfig.apns;
      // Same predicate as resolveApnsEnabled (the capability flag) minus the live
      // key re-check - so `enabled: false` turns delivery OFF, not just the
      // capability. (Key loadability is validated by signer.token() below.)
      if (a?.enabled && a.keyPath && a.keyId && a.teamId && a.bundleId) {
        try {
          const keyPem = readFileSync(expandTilde(a.keyPath), 'utf8');
          const signer = new ApnsJwtSigner({
            keyPem,
            keyId: a.keyId,
            teamId: a.teamId,
            now: () => Date.now(),
          });
          signer.token(); // parse-validate the key now; throws on malformed → off
          apnsDelivery = {
            signer,
            bundleId: a.bundleId,
            host: apnsHost(a.environment ?? 'production'),
          };
        } catch {
          // Unreadable/malformed P-8 key → APNs delivery stays off (plain push only).
          apnsDelivery = undefined;
        }
      }
    }
    const snooze = await SnoozeStore.open(
      join(homedir(), '.qwen', 'rc', 'snooze.state'),
    );
    // Load routing rules FAIL-OPEN across two layers: the user-level
    // ~/.qwen/rc/routing.yaml and the workspace override
    // <workspaceCwd>/.qwen/routing.yaml (workspace rules prepended - cycle 36).
    // A missing/malformed file at either layer is logged + ignored (routing only
    // suppresses, so the safe default on misconfig is more notifications, never
    // fewer). 1-daemon-1-workspace ⇒ resolve the cwd once at boot; a capabilities
    // failure simply skips the workspace layer. Hot-reload is deferred.
    let workspaceCwd: string | undefined;
    try {
      workspaceCwd = (await handle.daemon.capabilities()).workspaceCwd;
    } catch {
      // Daemon not reporting capabilities → no workspace override layer. This
      // also leaves `workspaceCwd` undefined for the policy enforcer below, so
      // any `pathGlob` anchoring falls back to the GATEWAY PROCESS's own cwd
      // (not the daemon's workspace) - every path-based policy rule may be
      // silently inert until the daemon reports capabilities successfully.
      // eslint-disable-next-line no-console
      console.warn(
        'qwen-rc: daemon capabilities() failed; policy pathGlob anchoring ' +
          "falls back to the gateway's own process cwd, not the daemon's " +
          'workspace - path-based policy rules may not match as expected',
      );
    }
    // Multi-workspace daemon pool (add-multi-workspace-daemon-pool): the boot
    // daemon above stays the DEFAULT daemon (an empty/omitted `cwd` on
    // POST /session routes there, unchanged), while `POST /session { cwd }`
    // naming a DIFFERENT workspace spawns (or reuses) its own `qwen serve` on a
    // fresh loopback port. `defaultWorkspaceCwd` falls back to the gateway
    // process's own cwd when the boot daemon's capabilities() failed above -
    // the same degraded fallback already used for policy/routing pathGlob
    // anchoring (mirrors lines 614/783 below). NOTE: if capabilities() merely
    // failed transiently (the boot daemon IS healthy, just didn't answer in
    // time) and a later POST /session names that same true boot workspace, the
    // pool won't recognise it as the default and will spawn a REDUNDANT second
    // daemon for it - a known residual of resolving this fallback once at boot.
    const defaultWorkspaceCwd = workspaceCwd ?? process.cwd();
    const daemonPool = new DaemonPoolCtor({
      defaultDaemon: handle.daemon,
      defaultWorkspaceCwd,
      // #203: attach mode never replaces the terminal's daemon with one of the
      // gateway's own; see bootDaemonPoolOptions.
      ...bootDaemonPoolOptions(handle),
      // Host-terminal material (issue #49): the boot daemon's own endpoint, so a
      // conversation on the default workspace can be opened in a host terminal.
      defaultEndpoint: {
        url: handle.url,
        token: handle.token,
        workspaceCwd: defaultWorkspaceCwd,
      },
      // Reuses the exact boot path above (startDaemon → defaultSpawner →
      // `qwen serve`), parameterized with the requested workspace on a freshly
      // allocated loopback port instead of the fixed boot port.
      spawn: async (cwd) => {
        const port = await getFreePort();
        const spawned = await startDaemon({
          qwenBin: daemonBin.path,
          port,
          workspaceCwd: cwd,
          ...(opts.maxAttachmentBytes !== undefined
            ? { maxAttachmentBytes: opts.maxAttachmentBytes }
            : {}),
          ...(opts.daemonHeapMb !== undefined
            ? { daemonHeapMb: opts.daemonHeapMb }
            : {}),
        });
        const out: PooledDaemonSpawn = {
          client: spawned.daemon,
          stop: spawned.stop,
          workspaceCwd: cwd,
          endpoint: {
            url: spawned.url,
            token: spawned.token,
            workspaceCwd: cwd,
          },
        };
        // add-mid-turn-recovery: wire the child's exit into the pool's death
        // detection. `whenExited` settles (never rejects), so a daemon dying
        // long after spawn cannot leak an unhandled rejection.
        spawned.whenExited?.then((exit) =>
          out.onExit?.({
            code: exit.code ?? null,
            signal: exit.signal ?? null,
          }),
        );
        return out;
      },
      maxDaemons: opts.maxDaemons,
      idleReapMs:
        Number(process.env['QWEN_RC_IDLE_REAP_MS']) || 4 * 60 * 60_000,
    });
    bootDaemonPool = daemonPool;
    // add-mid-turn-recovery: the boot daemon's death flows through the SAME
    // markDead path as pooled daemons. cli.ts owns this child (the pool's
    // spawner never saw it), so its exit is wired directly against the pool.
    // Attach mode: `whenExited` is undefined - the gateway doesn't own a
    // daemon it merely attached to, so there is no exit to observe.
    handle.whenExited?.then((exit) =>
      daemonPool.handleDaemonExit(defaultWorkspaceCwd, {
        code: exit.code ?? null,
        signal: exit.signal ?? null,
      }),
    );
    const workspaceConfigApprovals = WorkspaceConfigApprovalStore.open(
      join(homedir(), '.qwen', 'rc', 'workspace-config-approvals.json'),
    );
    const bootRoutingHeld: HeldWorkspaceConfig[] = [];
    const { matcher: routing, ruleCount: routingRuleCount } =
      await loadLayeredRoutingMatcher(
        join(homedir(), '.qwen', 'rc', 'routing.yaml'),
        workspaceCwd,
        // eslint-disable-next-line no-console
        (msg) => console.warn(msg),
        {
          approvals: workspaceConfigApprovals,
          onHeld: (held) => bootRoutingHeld.push(held),
        },
      );
    // Idle suggestions pre-wiring (built before createGatewayApp so the toggle
    // store + status resolver can be injected): the per-session override store, the
    // rolling-hour limiter, and the live idle.yaml config. `suggestCfg` (resolved
    // model creds) decides whether idle is wired at all - when absent, the status
    // route reports `available:false`. The idleStatus closure reads idleConfig +
    // idleLimiter LIVE so a hot-reload / consumed budget is reflected immediately.
    const idleToggles = new IdleSessionToggles();
    const idleLimiter = new PushRateLimiter();
    const idleConfig = await loadIdleConfig(
      join(homedir(), '.qwen', 'rc', 'idle.yaml'),
      // eslint-disable-next-line no-console
      (msg) => console.warn(`idle: ${msg}`),
    );
    if (resolveIdleEnabled()) idleConfig.enabled = true;
    // The env chain first, since it is the operator's explicit override for THIS
    // process; then the user's own settings.json. Env alone leaves the feature
    // inert on a workstation whose gateway runs as a systemd unit exporting none
    // of the provider keys - the keys are in settings.json's `env` map, which is
    // where qwen itself reads them. Building a handler is NOT egress: `enabled` in
    // idle.yaml stays the sole egress guard and is OFF by default.
    const suggestCfg =
      resolveSuggestConfig() ?? (await resolveSettingsSuggestConfig());
    const idleStatus: IdleStatusResolver = (sessionId) => {
      if (!suggestCfg) return undefined; // idle not wired → available:false
      return {
        globalEnabled: idleConfig.enabled,
        maxSuggestionsPerHour: idleConfig.maxSuggestionsPerHour,
        remainingThisHour: idleLimiter.remaining(
          sessionId,
          idleConfig.maxSuggestionsPerHour,
          Date.now(),
        ),
      };
    };
    // Cost tracking (add-cost-tracking): open the usage store (native sqlite,
    // dynamically loaded so a missing build disables tracking, not the gateway) and
    // the rate table (built-in defaults, overlaid by the operator file if it parses).
    // The ingester is created after the app (it needs `audit`); attribution +
    // broadcaster exist now so they can be passed into the app deps.
    const usageStore = await openUsageStore();
    // Agent observability (add-agent-observability): persisted registry of
    // spawned-agent records, booted before createGatewayApp so agent routes
    // mount from the very first request.
    const agentRegistry = await AgentRegistry.open(
      join(homedir(), '.qwen', 'rc', 'agents.json'),
    );
    // Remote review control plane (add-remote-review): persisted registry of
    // triggered-review records, booted before createGatewayApp so review routes
    // mount from the very first request (mirrors agentRegistry above).
    const reviewRegistry = await ReviewRegistry.open(
      join(homedir(), '.qwen', 'rc', 'reviews.json'),
    );
    // Hook event mirror (add-agent-observability): mint-or-load the dedicated
    // loopback ingest token once and persist it 0600 alongside the bootstrap
    // code file. Regenerating per start would invalidate the hook config that
    // interpolates it, so the value is stable across restarts.
    const hookIngestToken = await loadOrCreateHookIngestToken(
      join(homedir(), '.qwen', 'rc', 'hook-ingest-token'),
    );
    // Host attach (#194 slice D): the credential `qwen-rc attach` presents on
    // loopback. Minted once and kept across restarts like the ingest token, so
    // a terminal never holds a token a restart has invalidated.
    const hostAttachToken = await loadOrCreateLocalToken(
      hostAttachTokenPath(join(homedir(), '.qwen', 'rc')),
    );
    // #212: one record per `qwen-rc attach` tab, so a tab that ends without
    // /quit shows on the phone as crashed. An open record whose wrapper is gone
    // stays a ghost for one launcher stale window (the time a closing tab's end
    // report takes to land), then counts as crashed.
    const hostTabs = await HostTabRegistry.open(
      defaultHostTabsPath(homedir()),
      {
        ghostGraceMs: LAUNCHER_STALE_MS,
        endsDir: hostTabEndsDir(join(homedir(), '.qwen', 'rc')),
        // eslint-disable-next-line no-console
        log: (line) => console.log(line),
      },
    );
    // Shared read-time cost rollup (UsageStore.sessionTotals) - the SAME
    // function is handed to both `agents.costFor` and `review.costFor` so the
    // two control planes never disagree on a session's cost.
    const costFor = usageStore
      ? (sid: string) => usageStore.sessionTotals(sid).costMicrocentsSesTotal
      : undefined;
    /**
     * Resolve the saved review report + (for a PR target) its cached findings
     * summary. Best-effort throughout: any fs/daemon failure collapses to
     * `{reportPath: null, summary: null}` rather than breaking review
     * completion. Mirrors the bundled `review` skill's Step 10 persistence:
     *   - report dir: `<workspaceCwd>/.qwen/reviews/`
     *   - filename:   `<date>-<time>-<suffix>.md`, suffix = `pr-<n>` | `local` |
     *     `<basename-of-path>`; filenames sort lexically newest-last.
     *   - PR summary: `<workspaceCwd>/.qwen/review-cache/pr-<n>.json`
     *     (`{findingsCount, verdict}`).
     * Fetches `capabilities()` fresh (rather than reusing the boot-time
     * `workspaceCwd`) so a daemon that was unreachable at boot still resolves
     * once it comes back.
     */
    async function resolveReviewReport(rec: ReviewRecord): Promise<{
      reportPath: string | null;
      summary: ReviewRecord['summary'];
    }> {
      try {
        const caps = await daemonPool.capabilities();
        const cwd = caps.workspaceCwd;
        if (!cwd) return { reportPath: null, summary: null };

        const suffix =
          rec.target.kind === 'pr'
            ? `pr-${rec.target.number}`
            : rec.target.kind === 'path'
              ? basename(rec.target.path)
              : 'local';

        let reportPath: string | null = null;
        try {
          const reviewsDir = join(cwd, '.qwen', 'reviews');
          const entries = await readdir(reviewsDir);
          const matches = entries.filter((f) => f.endsWith(`-${suffix}.md`));
          // Filenames sort lexically by <date>-<time>-<suffix> - the max string
          // is the newest report.
          matches.sort();
          const newest = matches.at(-1);
          reportPath = newest ? join(reviewsDir, newest) : null;
        } catch {
          reportPath = null;
        }

        let summary: ReviewRecord['summary'] = null;
        if (rec.target.kind === 'pr') {
          try {
            const cachePath = join(
              cwd,
              '.qwen',
              'review-cache',
              `pr-${rec.target.number}.json`,
            );
            const parsed = JSON.parse(await readFile(cachePath, 'utf8')) as {
              findingsCount?: number;
              verdict?: string;
            };
            summary = {
              findingsCount: parsed.findingsCount,
              verdict: parsed.verdict,
            };
          } catch {
            summary = null;
          }
        }
        return { reportPath, summary };
      } catch {
        return { reportPath: null, summary: null };
      }
    }
    const rates = new RateTableHolder(DEFAULT_RATE_TABLE);
    if (usageStore) {
      try {
        rates.set(await loadRateTableFile(rateTablePath()));
      } catch {
        // No file / malformed at boot → keep the built-in defaults.
      }
    }
    const sessionAttribution = new SessionAttributionMap();
    const usageBroadcaster = new UsageTickBroadcaster();
    let usageIngester: UsageIngester | undefined;
    let usageFeeder: UsageFeeder | undefined;
    // Live policy for POST /policy/explain, read through a closure so the route
    // always sees the hot-reloaded ruleset (set at load + in the reloader apply).
    let currentPolicy: Policy | undefined;
    // Session-scoped permission overlays (issue #33): TTL-bound, in-memory
    // dashboard-set overrides that preempt the file policy for one session (or
    // all sessions). One instance is shared by the /rc/permission-overlays
    // routes and the PolicyEnforcer below; ephemeral by design (a gateway
    // restart drops all overlays - the file policy stays the only durable
    // source of truth). Created here, pre-app, because the gateway deps need
    // it at createGatewayApp time while the enforcer is built later.
    const permissionOverlays = new PermissionOverlayStore();
    const antigravityBridge = new AntigravityBridge({
      defaultWorkspaceCwd,
      endedSessions, // #294
      hostTabs,
    });
    const compositeDaemon = createCompositeSessionDaemon(
      daemonPool,
      antigravityBridge,
    );

    const {
      app,
      notifier,
      audit,
      ownerEvents,
      bridgeRegistry,
      promptQueue,
      agentLifecycle,
      reviewLifecycle,
      hostTabSweep,
      closeWebTerminals,
    } = createGatewayApp({
      daemon: compositeDaemon,
      antigravity: antigravityBridge,
      store,
      pairing,
      terminalRequests,
      terminalQwenArgv: terminalArgv,
      // A phone-opened tab runs this very entry point's `attach`, so it
      // re-attaches after a restart. Absent a script path (an embedded run), the
      // plan falls back to `qwen-rc` on PATH.
      ...(process.argv[1]
        ? { terminalRcArgv: [process.execPath, process.argv[1]] }
        : {}),
      vapid,
      pushStore,
      uiPrefs,
      hostActions,
      ...(github ? { github } : {}),
      workspaceConfigApprovals: {
        store: workspaceConfigApprovals,
        workspaceCwd: () => workspaceCwd,
        onApproved: async (kind, filePath) => {
          if (kind === 'policy') {
            if (reloader?.reloadNow) {
              await reloader.reloadNow(filePath);
            } else {
              currentPolicy = await loadLayeredPolicy(
                join(homedir(), '.qwen', 'rc', 'policy.yaml'),
                workspaceCwd,
                // eslint-disable-next-line no-console
                (msg) => console.warn(msg),
                { approvals: workspaceConfigApprovals },
              );
            }
          } else if (routingReloader?.reloadNow) {
            await routingReloader.reloadNow(filePath);
          } else if (notifier) {
            const loaded = await loadLayeredRoutingMatcher(
              join(homedir(), '.qwen', 'rc', 'routing.yaml'),
              workspaceCwd,
              // eslint-disable-next-line no-console
              (msg) => console.warn(msg),
              { approvals: workspaceConfigApprovals },
            );
            notifier.setRouting(loaded.matcher);
          }
        },
      },
      ...(opts.maxAttachmentBytes !== undefined
        ? { maxAttachmentBytes: opts.maxAttachmentBytes }
        : {}),
      daemonQwenBin: daemonBin.path,
      daemonQwenBinHealthy: daemonProbe.healthy,
      // #237: the CLI speaks seconds, the routes speak ms, and unset means "use
      // the shared ceiling in routes/promptTimeout.ts", NOT a smaller default,
      // which is what three independent 600_000 literals used to mean.
      ...(opts.promptTimeoutSec !== undefined
        ? { promptTimeoutMs: promptTimeoutMsFromSec(opts.promptTimeoutSec) }
        : {}),
      ...(opts.promptSilenceSec !== undefined
        ? { promptSilenceMs: promptSilenceMsFromSec(opts.promptSilenceSec) }
        : {}),
      ...(sessionWalDir !== undefined ? { walDir: sessionWalDir } : {}),
      apnsStore,
      ...(apnsDelivery ? { apns: apnsDelivery } : {}),
      nativeShellsCapability: () => {
        const keyPath = nativePushConfig.apns?.keyPath;
        // apnsEnabled reflects a LOADABLE P-8 key, not mere file presence: parse
        // it as an EC private key so a present-but-malformed key reads false
        // (mirrors bind-security's createSecureContext check). Re-checked live.
        let keyLoadable = false;
        if (keyPath) {
          try {
            createPrivateKey(readFileSync(expandTilde(keyPath)));
            keyLoadable = true;
          } catch {
            keyLoadable = false;
          }
        }
        return buildNativeShellsCapability(
          resolveApnsEnabled(nativePushConfig, keyLoadable),
        );
      },
      assetLinks: () => buildAssetLinks(nativePushConfig),
      snooze,
      routing,
      idleToggles,
      idleStatus,
      usageReader: usageStore,
      usageBroadcaster: usageStore ? usageBroadcaster : undefined,
      costCurrencyLabel: () => rates.current().currencyLabel,
      mdnsStatus: () =>
        mdnsAdvertiser?.advertising
          ? { advertising: true, instanceName: mdnsAdvertiser.instanceName }
          : { advertising: false },
      // GET /rc/peers: browse the LAN via the OPTIONAL bonjour-service factory
      // (same pair behind `qwen-rc daemons discover`). null → dependency absent.
      browsePeers: async (timeoutMs: number) => {
        const factory = await loadBonjourFactory();
        if (!factory) return null;
        return browseDaemons({
          factory: factory as unknown as BrowserFactory,
          timeoutMs,
        });
      },
      // GET /rc/gpu: probe nvidia-smi (optional CLI dep) for live GPU status.
      // No pidResolver override - workspace resolution via `/proc/<pid>/cwd`
      // happens automatically inside probeGpuStatus.
      gpuProbe: () => probeGpuStatus(),
      // GET /rc/llama-swap: probe the optional llama-swap base URL
      // (--llama-swap-url / QWEN_RC_LLAMA_SWAP_URL) for live model status.
      // Trailing slash stripped so `${baseUrl}/v1/models` never doubles up.
      llamaSwapProbe: opts.llamaSwapUrl
        ? () => probeLlamaSwapStatus(opts.llamaSwapUrl!.replace(/\/+$/, ''))
        : undefined,
      policyExplain: {
        policy: () => currentPolicy,
        projectRoot: () => workspaceCwd ?? process.cwd(),
        // Local alias so the truthiness narrowing survives into the nested
        // arrow at tsc time (a bare `quota.state` inside the inner closure does
        // not stay narrowed - this is why enforcer.ts:106 uses `this.quota!`).
        quotaOracle: () => {
          const q = quota;
          return q ? { state: (id, ms) => q.state(id, ms) } : undefined;
        },
      },
      // /rc/permission-overlays (issue #33): TTL-bound session-scoped overrides.
      // The SAME store instance the PolicyEnforcer below evaluates against.
      permissionOverlays,
      clientsManifestReadToml: () =>
        readFile(join(homedir(), '.qwen', 'rc', 'clients.toml'), 'utf8').then(
          (text) => text,
          (err: NodeJS.ErrnoException) => {
            if (err.code === 'ENOENT') return null; // not configured → warning
            throw err; // unexpected → route degrades to warning, never 5xx
          },
        ),
      onPromptAccepted: usageStore
        ? (sid, attr) => {
            sessionAttribution.set(sid, attr);
            usageIngester?.notePromptBoundary(sid);
          }
        : undefined,
      agents: {
        registry: agentRegistry,
        costFor,
      },
      review: {
        registry: reviewRegistry,
        costFor,
        resolveReport: resolveReviewReport,
      },
      workflows: {
        runsDir: join(homedir(), '.qwen', 'workflows', 'runs'),
        // Gateway { name } resolution reuses the CLI tool's EXACT guarded
        // resolver (core resolveNamedWorkflow): project `.qwen/workflows` then
        // user `~/.qwen/workflows`, with the same traversal guard. The gateway
        // is deliberately NOT given an unguarded name resolver.
        resolveNamed: (name: string) =>
          resolveNamedWorkflow(name, {
            workingDir: process.cwd(),
            homeDir: homedir(),
          }),
      },
      hookIngest: { ingestToken: hookIngestToken },
      hostAttach: { token: hostAttachToken },
      // #194 slice D: the folders `qwen-rc attach` used, beside the request log,
      // so the phone's list includes conversations started from a terminal.
      hostAttachedWorkspaces: HostAttachedWorkspaces.open(
        defaultHostAttachedWorkspacesPath(homedir()),
      ),
      endedSessions,
      hostTabs: {
        registry: hostTabs,
        autoReopen: opts.reopenCrashedTabs === true,
      },
    });
    stopWebTerminals = closeWebTerminals;
    // add-mid-turn-recovery: the pool writes `daemon_died` rows through the
    // app's audit recorder (constructed inside createGatewayApp, so the pool
    // learns about it only now).
    daemonPool.setAudit(audit);

    // add-mid-turn-recovery: wire the recovery orchestrator as the pool's
    // onDaemonDeath hook. The orchestrator depends on the pool (getOrSpawn /
    // resumeSession) AND the app's promptQueue (hadInFlightTurn), so it can
    // only be built here, after both exist. reportOutcome appends the durable
    // marker frames, publishes them on the owner stream, writes the audit rows,
    // and fans out the push kinds. The markers go to the same WAL directory the
    // events route relays into, so their ids interleave with the relayed ones;
    // under --no-wal there is none, and reportOutcome only audits and pushes.
    const recoveryOrchestrator = new RecoveryOrchestrator({
      pool: daemonPool,
      promptQueue,
      reportOutcome: createReportOutcome({
        ...(sessionWalDir !== undefined ? { walDir: sessionWalDir } : {}),
        ownerEvents,
        audit,
        notifier,
      }),
    });
    daemonPool.setRecoveryProvider(recoveryOrchestrator);
    daemonPool.setOnDaemonDeath((key, sessions, exit) => {
      // #291: name the workspace cwd in the journal whenever a pooled or boot
      // daemon dies so post-mortem logs identify which folder lost its daemon.
      // eslint-disable-next-line no-console
      console.warn(
        `qwen-rc: workspace daemon exited for ${key} (code=${exit.code ?? 'null'}, signal=${exit.signal ?? 'null'}, sessions=${sessions.length})`,
      );
      return recoveryOrchestrator.recover(key, sessions, exit);
    });

    // Startup reconciliation (design: "Reconciliation"): running/blocked agent
    // records whose daemon session is gone become `orphaned` - surfaced in
    // GET /rc/agents, never silently dropped. Best-effort: an unreachable
    // daemon at boot leaves records untouched for the next start.
    try {
      const caps = await handle.daemon.capabilities();
      // Skip reconciliation if workspaceCwd is absent: undefined capability means
      // "unknown", not "no sessions". Must not false-orphan running agents.
      if (caps.workspaceCwd) {
        const live = await handle.daemon.listWorkspaceSessions(
          caps.workspaceCwd,
        );
        const orphaned = await agentRegistry.reconcile(
          live.map((s) => s.sessionId),
        );
        if (orphaned.length > 0) {
          // eslint-disable-next-line no-console
          console.warn(`agents: marked ${orphaned.length} record(s) orphaned`);
        }
        // Same reconciliation for triggered reviews (add-remote-review): a
        // running/blocked review whose session is gone becomes `orphaned` -
        // surfaced in GET /rc/reviews, never silently dropped.
        const orphanedReviews = await reviewRegistry.reconcile(
          live.map((s) => s.sessionId),
        );
        if (orphanedReviews.length > 0) {
          // eslint-disable-next-line no-console
          console.warn(`reviews: marked ${orphanedReviews.length} orphaned`);
        }
      }
    } catch {
      // Daemon unreachable at boot → reconcile on the next start.
    }

    // Now that `audit` exists, build the ingester. usage_tick emissions fan through
    // the broadcaster (relay registration lands in the next slice; until then they
    // fan to nobody, harmlessly). Rows are still written + queryable via /rc/usage.
    if (usageStore) {
      const coalescer = new UsageTickCoalescer({
        emit: (tick) => usageBroadcaster.emit(tick),
      });
      usageIngester = new UsageIngester({
        rates,
        store: usageStore,
        coalescer,
        now: () => Date.now(),
        // The ingester collapses these to one per (session, modelId) per hour.
        onRateMiss: (modelServiceId, modelId, sessionId) =>
          void audit.record({
            action: 'rate_table_miss',
            detail: { modelServiceId, modelId, sessionId },
          }),
      });
      // The usage frame carries no model id (#181): the feeder resolves it per
      // session (daemon /context, then the transcript; kept current by
      // model_switched) and hands it to the ingester as plain data.
      usageFeeder = new UsageFeeder({
        cache: new SessionModelCache({
          fromContext: async (sid) =>
            modelIdFromContext(await daemonPool.sessionContext(sid)),
          fromTranscript: createTranscriptModelResolver(),
          now: () => Date.now(),
        }),
        ingester: usageIngester,
        attributionFor: (sid) => sessionAttribution.get(sid),
        now: () => Date.now(),
        onUnresolved: (sessionId, frames) =>
          void audit.record({
            action: 'usage_model_unresolved',
            detail: { sessionId, frames },
          }),
      });
    }

    // Bridge staleness reaper: every heartbeat interval, drop bridges that missed
    // ~3 heartbeats and audit each (bridge_stale_deregistered). Unref'd so it never
    // keeps the process alive; cleared in shutdown so it doesn't leak.
    bridgeReaper = setInterval(
      () => pruneStaleBridges(bridgeRegistry, Date.now(), audit),
      HEARTBEAT_INTERVAL_SEC * 1000,
    );
    bridgeReaper.unref();

    // #212: the automatic reopen of crashed host tabs, when it is on. A pass at
    // boot catches the tabs a reboot or a gateway outage took; unref'd, like
    // the reaper above.
    // eslint-disable-next-line no-console
    console.log(formatHostTabsLine(opts.reopenCrashedTabs === true));
    if (opts.reopenCrashedTabs && hostTabSweep) {
      void hostTabSweep();
      hostTabSweepTimer = setInterval(
        () => void hostTabSweep(),
        HOST_TAB_SWEEP_MS,
      );
      hostTabSweepTimer.unref();
    }

    // Session WAL retention (#174): a session's own log is bounded only when it
    // is appended to, so the directory is swept at boot and hourly. A session
    // being relayed right now is never removed.
    stopWalRetention =
      sessionWalDir !== undefined
        ? startWalRetention({
            dir: sessionWalDir,
            retention: resolveWalRetention(opts),
            audit,
            keep: (sessionId) => isSessionRelayLive(sessionWalDir, sessionId),
            // eslint-disable-next-line no-console
            log: (line) => console.log(line),
          })
        : () => {};

    // #217: the gateway can wedge with the process alive and the unit green, so
    // `Restart=on-failure` never sees a failure. Watch the loop's own delay and
    // end the process when it is sustained, which is the only thing systemd can
    // act on. `QWEN_RC_LOOP_GUARD_MS=0` turns it off.
    const loopGuardMs =
      process.env.QWEN_RC_LOOP_GUARD_MS === undefined
        ? DEFAULT_LOOP_LAG_MS
        : Number(process.env.QWEN_RC_LOOP_GUARD_MS);
    stopLoopGuard = startLoopGuard({
      thresholdMs: loopGuardMs,
      audit,
      // eslint-disable-next-line no-console
      log: (line) => console.log(line),
    });

    // Load the policy fail-closed, layered over the same workspace cwd resolved
    // for routing above (cycle 38): user ~/.qwen/rc/policy.yaml + workspace
    // <cwd>/.qwen/policy.yaml (the workspace layer can only narrow: its allow
    // rules and defaults are logged and dropped, and its deny/prompt decision
    // wins only when stricter; issue #156). Absent user file → default-prompt;
    // a MALFORMED user file still
    // throws (cycle-14 boot-fail, unchanged - do NOT wrap in a swallowing catch); a
    // malformed workspace file is logged + ignored (fail-closed: keep user policy).
    for (const held of bootRoutingHeld) {
      void audit.record({
        action: 'routing_workspace_held',
        target: held.path,
        detail: {
          file: held.path,
          sha256: held.sha256,
          phase: 'boot',
        },
      });
    }
    const userPolicyPath = join(homedir(), '.qwen', 'rc', 'policy.yaml');
    // eslint-disable-next-line no-console
    const warn = (msg: string) => console.warn(msg);
    const policy = await loadLayeredPolicy(userPolicyPath, workspaceCwd, warn, {
      approvals: workspaceConfigApprovals,
      onHeld: (held) =>
        void audit.record({
          action: 'policy_workspace_held',
          target: held.path,
          detail: {
            file: held.path,
            sha256: held.sha256,
            phase: 'boot',
          },
        }),
    });
    currentPolicy = policy;
    // Advisory-only lint warnings: alias-widened `allow` rules and the
    // newly-live-allow-rules note from policyAdvisories. Emitted ONCE at boot on
    // the merged policy - never on hot-reload (cycle 45's reloader), which fires
    // on every file change and would spam the same notes repeatedly. Reuses the
    // same warn sink as loadLayeredPolicy rather than a new logging mechanism.
    for (const w of policyAdvisories(policy)) warn(w);
    // Boot hygiene (cycle 48): warn if either policy file is group/world-writable
    // (design threat model - a non-owner could rewrite the tool-permission policy).
    // Advisory only: the policy still loads. The check never throws (best-effort).
    for (const insecure of await checkPolicyFilePermissions([
      userPolicyPath,
      ...(workspaceCwd ? [join(workspaceCwd, '.qwen', 'policy.yaml')] : []),
    ])) {
      // eslint-disable-next-line no-console
      console.warn(formatInsecurePolicyWarning(insecure));
    }
    // Per-rule quota store (cycle 43): limits keyed by rule id from the active
    // policy; persisted to ~/.qwen/rc/quotas.wal (survives restart). Only built
    // when the enforcer runs. The QuotaStore's limitsFor closure reads THIS map by
    // reference, so hot-reload (cycle 45) rebuilds limits by mutating it in place
    // (applyQuotaLimits) - no store reconstruction needed.
    const quotaLimits = new Map<string, { count: number; windowSec: number }>();
    const applyQuotaLimits = (p: Policy): void => {
      quotaLimits.clear();
      for (const [id, lim] of quotaLimitsFromPolicy(p))
        quotaLimits.set(id, lim);
    };
    applyQuotaLimits(policy);
    const quota = notifier
      ? await QuotaStore.create(
          new FileQuotaWal(
            join(homedir(), '.qwen', 'rc', 'quotas.wal'),
            // eslint-disable-next-line no-console
            (msg) => console.warn(msg),
          ),
          (id) => quotaLimits.get(id),
        )
      : undefined;
    // projectRoot for pathGlob anchoring MUST be the daemon's own workspaceCwd
    // (resolved above for routing/policy layering), never a frame-supplied
    // value - see enforcer.ts's constructor doc. Read lazily via a closure
    // (rather than capturing `workspaceCwd` by value here) so a future boot
    // reordering that resolves it after the enforcer is constructed still
    // sees the final value.
    const enforcer = notifier
      ? new PolicyEnforcer(
          daemonPool,
          policy,
          audit,
          quota,
          Date.now,
          () => workspaceCwd ?? process.cwd(),
          // Session-scoped overlays (issue #33) preempt the file policy; the
          // store is shared with the /rc/permission-overlays routes above.
          permissionOverlays,
        )
      : undefined;

    // Policy hot-reload (cycle 45, Phase 3.1): watch both policy files; on a
    // debounced (250 ms) change, reload the LAYERED policy and, on success, swap
    // it into the enforcer AND rebuild the quota limits IN PLACE. A malformed
    // reload RETAINS the previous ruleset and audits policy_reload_failed (file
    // and reason), a running gateway must not crash/widen on a half-typed save
    // (spec "Parse error preserves previous ruleset"). The workspace file is
    // model-writable (issue #156): the reload runs the same loader as boot, so it
    // can only narrow, and createPolicyHotReload bounds how often it can run.
    // NOTE: a rule id reused across a reload inherits its prior consumption
    // counts (fail-safe: more prompting, not a loosening). The policy_load_error
    // SSE frame is deferred: no gateway-level owner-broadcast surface exists yet
    // (Phase 4).
    // Routing hot-reload (notification-routing spec: "hot-reloaded on change with a
    // 250 ms debounce; on parse failure retain the previously-compiled ruleset and
    // emit routing_reload_failed"). Symmetric to the policy reloader above and
    // shares its dir watchers. The STRICT loader throws on a malformed layer so a
    // half-typed save RETAINS the prior rules (a silent fail-open would instead
    // WIDEN the fan-out). The swap is a sync notifier.setRouting; per-event
    // atomicity is handled by notify() capturing the matcher once. The workspace
    // routing.yaml is held to the same bounds as the policy one (issue #156): it
    // adds rules, it cannot remove or take over a user rule, and the reload is
    // bounded and audited (routing_reloaded / routing_reload_failed with file).
    if (enforcer) {
      const activeEnforcer = enforcer;
      reloader = createPolicyHotReload({
        userPath: join(homedir(), '.qwen', 'rc', 'policy.yaml'),
        workspaceCwd,
        // apply MUST stay synchronous (atomic vs handlePermission's await-vote).
        apply: (p) => {
          activeEnforcer.setPolicy(p);
          applyQuotaLimits(p);
          currentPolicy = p;
        },
        audit,
        approvals: workspaceConfigApprovals,
      });
      const activeReloader = reloader;
      // Routing shares the same workspace cwd + parent dirs as policy, so build its
      // reloader here and dispatch from the one dir watcher below. enforcer is only
      // ever set when notifier exists, but narrow explicitly for the type-checker.
      if (notifier) {
        const activeNotifier = notifier;
        const routingPath = join(homedir(), '.qwen', 'rc', 'routing.yaml');
        routingReloader = createRoutingHotReload({
          userPath: routingPath,
          workspaceCwd,
          // Sync field swap; notify() captures the matcher once per event.
          apply: (matcher) => activeNotifier.setRouting(matcher),
          audit,
          approvals: workspaceConfigApprovals,
        });
      }
      const activeRoutingReloader = routingReloader;
      // Watch the PARENT DIR of each config file (survives an editor's atomic
      // rename-replace, unlike a file watch), dispatching by basename to the
      // policy and routing reloaders. fs.watch THROWS SYNCHRONOUSLY on a missing
      // dir → guard the CALL; a missing/unwatchable dir simply won't hot-reload.
      const dirs = [join(homedir(), '.qwen', 'rc')];
      if (workspaceCwd) dirs.push(join(workspaceCwd, '.qwen'));
      for (const dir of dirs) {
        try {
          watchers.push(
            watch(dir, (_event, filename) => {
              // filename can be null on some platforms/events → trigger anyway
              // (the watched dirs are tiny; debounce collapses spurious wakes).
              if (filename === null || filename === 'policy.yaml') {
                activeReloader.trigger(
                  filename === null ? undefined : join(dir, filename),
                );
              }
              if (filename === null || filename === 'routing.yaml') {
                activeRoutingReloader?.trigger(
                  filename === null ? undefined : join(dir, filename),
                );
              }
            }),
          );
        } catch {
          // Missing/unwatchable dir → no hot-reload for that layer.
        }
      }
    }

    // Rate-table hot-reload (add-cost-tracking): watch ~/.qwen/rc for
    // model-rates.yaml; a valid edit swaps the live table within the 250ms debounce,
    // a malformed edit retains the previous table and audits rate_table_parse_failed.
    if (usageStore) {
      rateReloader = createRateTableReloader(rateTablePath(), rates, {
        onParseFailed: (message) =>
          void audit.record({
            action: 'rate_table_parse_failed',
            detail: { message },
          }),
      });
      try {
        watchers.push(
          watch(join(homedir(), '.qwen', 'rc'), (_event, filename) => {
            if (filename === null || filename === 'model-rates.yaml') {
              rateReloader!.trigger();
            }
          }),
        );
      } catch {
        // Missing/unwatchable dir → rate table simply won't hot-reload.
      }
    }

    const port = opts.gatewayPort ?? 4170;
    // http vs native-TLS https per the bind decision. The cert/key were already
    // read+validated above (before startDaemon) so a bad path fails fast without
    // orphaning the daemon; here we just hand the buffers to the https server.
    //
    // A TLS bind fronts the same express app with HTTP/2. A browser caps HTTP/1.1
    // at six connections per origin and each viewer tab holds two long-lived ones
    // (the /rc/events stream plus the whole-turn prompt POST), so three tabs park
    // every further request with no error and no output. HTTP/2 multiplexes the
    // streams onto one connection. The app itself is still served over loopback
    // HTTP/1.1, so routes keep a real req.socket. Cleartext binds cannot speak
    // HTTP/2, which needs TLS, so they keep the plain app.
    // QWEN_RC_NO_HTTP2=1 restores the previous https server without a rebuild.
    const http2Disabled = process.env.QWEN_RC_NO_HTTP2 === '1';
    // A cleartext bind has no front to share, and the loopback socket is a front
    // feature, so it is dropped here rather than reaching the plain app path.
    const loopbackHost =
      opts.loopbackBindHost && !isLoopbackHost(bind.host)
        ? opts.loopbackBindHost
        : undefined;
    const isHttp2Front = Boolean((acmeTls || tlsMaterial) && !http2Disabled);
    const listener =
      acmeTls && !http2Disabled
        ? createHttp2Front(
            app,
            { sniCallback: acmeTls.sniCallback },
            {
              loopbackBindHost: loopbackHost,
            },
          )
        : tlsMaterial && !http2Disabled
          ? createHttp2Front(app, tlsMaterial, {
              loopbackBindHost: loopbackHost,
            })
          : acmeTls
            ? createHttpsServer({ SNICallback: acmeTls.sniCallback }, app)
            : tlsMaterial
              ? createHttpsServer(tlsMaterial, app)
              : app;
    const scheme =
      bind.mode === 'tls' || bind.mode === 'acme' ? 'https' : 'http';
    // mDNS advertise/suppress decision (add-mdns-discovery). Only a native-TLS
    // bind advertises; loopback and insecure-proxy are suppressed (the latter
    // because the upstream proxy, not this cleartext bind, is the right mDNS
    // source). The synchronous decision drives the banner; the actual publish is
    // async (it dynamically loads the optional bonjour-service library).
    const mdns = mdnsDecision({
      bindMode: bind.mode,
      noMdnsFlag: opts.noMdns,
      envDisabled: process.env.QWEN_RC_NO_MDNS === '1',
    });
    await new Promise<void>((resolve, reject) => {
      if (isHttp2Front) {
        const frontListener = listener as FrontListener;
        frontListener.listen(
          port,
          bind.host,
          () => {
            closeGatewayListener = () => frontListener.close();
            resolve();
          },
          reject,
        );
        return;
      }
      const srv = (
        listener as {
          listen: (
            port: number,
            host: string,
            cb: () => void,
          ) => {
            once: (ev: 'error', fn: (err: Error) => void) => void;
            removeListener: (ev: 'error', fn: (err: Error) => void) => void;
            close: (cb: () => void) => void;
            closeAllConnections: () => void;
          };
        }
      ).listen(port, bind.host, () => {
        srv.removeListener('error', onError);
        // #302: `closeAllConnections()` first, so a live SSE stream cannot keep
        // the `close()` callback (and so the whole SIGTERM drain) pending.
        closeGatewayListener = () => {
          srv.closeAllConnections();
          return new Promise<void>((r) => srv.close(() => r()));
        };
        resolve();
      });
      const onError = (err: Error): void => {
        reject(err);
      };
      srv.once('error', onError);
    });
    {
      const { code, expiresAt } = pairing.mint([
        OWNER,
        SESSION_READ,
        APPROVE,
        WRITE,
      ]);
      // Write the bootstrap code to the secrets dir (0700) as a 0600 file; print
      // only the path to stdout - never the code (pairing-auth spec invariant).
      const rcDir = join(homedir(), '.qwen', 'rc');
      const { path: bootstrapPath } = writeBootstrapCode(rcDir, code);
      // The file mirrors a single-use, time-bounded code: drop it the moment the
      // code is redeemed or lapses, so a later `qwen-rc up` never prints a dead
      // one. (Content-matched, so it never removes a newer boot's file.)
      pairing.onConsumed = (consumed) => {
        if (consumed === code) removeBootstrapCode(rcDir, code);
      };
      expiryTimer = setTimeout(
        () => removeBootstrapCode(rcDir, code),
        Math.max(0, expiresAt - Date.now()),
      );
      expiryTimer.unref();
      const banner = [
        `qwen-rc gateway listening on ${scheme}://${bind.host}:${port}`,
        `web viewer: ${scheme}://${bind.host}:${port}/ui/`,
      ];
      if (loopbackHost) {
        banner.push(
          `loopback front: ${scheme}://${loopbackHost}:${port}/ui/ ` +
            '(this host only)',
        );
      } else if (opts.loopbackBindHost) {
        banner.push(
          `loopback front: not bound (--loopback-bind ${opts.loopbackBindHost} ` +
            'needs a non-loopback --host and the HTTP/2 front)',
        );
      }
      if (bind.mode === 'insecure-proxy') {
        banner.push(
          '⚠ bound non-loopback as PLAIN HTTP (--insecure-behind-proxy): a ' +
            'TLS-terminating reverse proxy MUST front this gateway, or bearer ' +
            'tokens transit in cleartext.',
        );
      } else if (bind.mode === 'tls') {
        banner.push('TLS: native termination enabled');
      } else if (bind.mode === 'acme') {
        banner.push(
          `TLS: auto Let's Encrypt (${opts.acmeStaging ? 'staging' : 'production'}), auto-renewing`,
        );
      }
      // TLS fingerprint: SHA-256 of the DER-encoded leaf cert, formatted as
      // uppercase hex pairs separated by spaces (e.g. "A1B2 C3D4 …"). Included
      // in the pairing banner so the owner can pin the cert out-of-band.
      if (tlsCertPem) {
        const fingerprint = tlsCertFingerprint(tlsCertPem);
        if (fingerprint) {
          banner.push(`TLS fingerprint (SHA-256): ${fingerprint}`);
        }
      }
      banner.push(
        `webpush: enabled (key ${vapid.getApplicationServerKey().slice(0, 8)}…)`,
        `policy: ${policy.rules.length === 0 ? 'default-prompt' : `${policy.rules.length} rule(s)`}`,
        `routing: ${routingRuleCount === 0 ? 'none' : `${routingRuleCount} rule(s)`}`,
        displayHint(bootstrapPath),
        `  (expires ${new Date(expiresAt).toISOString()}, grants [${OWNER}, ${SESSION_READ}, ${APPROVE}, ${WRITE}])`,
        `redeem: POST /rc/pair/redeem { "code": "<see ${bootstrapPath}>", "label": "<name>" }`,
      );
      banner.push(`mDNS: ${mdnsBannerLine(mdns.reason)}`);
      // eslint-disable-next-line no-console
      console.log(banner.join('\n'));
      if (mdns.advertise) {
        // Publish asynchronously: derive names (workspace basename or override),
        // build the strict TXT record, load the optional library, and register.
        // A missing library or publish failure disables advertising, never the
        // gateway. mdnsAdvertiser is set so /rc/capabilities + shutdown see it.
        const workspace = deriveWorkspaceName(
          workspaceCwd ?? process.cwd(),
          opts.mdnsWorkspaceName,
        );
        const instanceName = deriveInstanceName(
          hostname(),
          workspace,
          opts.mdnsInstanceName,
        );
        const txt = buildTxtRecord({
          name: instanceName,
          workspace,
          tlsRequired: bind.tlsRequired,
        });
        void loadBonjourFactory()
          .then((factory) => {
            if (bootAborted) return;
            if (!factory) {
              // eslint-disable-next-line no-console
              console.warn(
                `${MDNS_UNAVAILABLE_KEYWORD}: optional bonjour-service dependency not installed`,
              );
              return;
            }
            const adv = new MdnsAdvertiser({
              instanceName,
              port,
              txt,
              factory,
            });
            adv.start();
            mdnsAdvertiser = adv;
            // eslint-disable-next-line no-console
            console.log(
              `mDNS: advertising "${instanceName}" on ${bind.host}:${port} ` +
                `(workspace=${workspace}, tlsRequired=${txt.tlsRequired}; use --no-mdns to disable)`,
            );
          })
          .catch((err) => {
            // eslint-disable-next-line no-console
            console.warn(
              `mDNS: advertising failed: ${(err as Error).message ?? err}`,
            );
          });
      }
    }

    // Idle suggestions (proposal `add-idle-suggestions`): build the gateway-own
    // handler that fires on a session's active-prompt true→false edge WHENEVER a
    // coherent model endpoint resolves - but the `enabled` flag (read live at fire
    // time from idle.yaml) is the SOLE egress guard, OFF by default, so a
    // workstation that merely has model creds in its env never ships transcript
    // content to a model without the operator opting in. No coherent (key,host) →
    // no handler (a model call is impossible anyway). The handler never touches the
    // daemon session (option B) and degrades to silence on any failure. The config,
    // limiter, and toggle store were created above (so /suggest status can read
    // them); here we wire the handler that consumes them.
    let onSessionIdle:
      | ((sessionId: string, workspaceCwd: string) => void)
      | undefined;
    // The rising edge (a new prompt started) cancels a suggestion round still
    // running for the previous idle edge, so it cannot publish stale chips (#169).
    let onSessionActive: ((sessionId: string) => void) | undefined;
    if (suggestCfg) {
      const idleHandle = createIdleSuggestionHandler({
        chat: createChatTransport(suggestCfg),
        // Per-session model: ask the model the watched conversation actually runs
        // (read off its own transcript) instead of one fixed endpoint. Stays OFF
        // when the operator pinned the destination with the dedicated
        // QWEN_RC_SUGGEST_* pair: naming both a key and a host is an explicit
        // instruction about where transcript content goes, which selection must
        // not override. A model settings cannot map falls back to the transport
        // above, so selection never turns egress on or off by itself.
        getChat: isSuggestEndpointPinned()
          ? undefined
          : createSuggestChatSelector(suggestCfg),
        bus: ownerEvents,
        audit,
        getConfig: () => idleConfig,
        limiter: idleLimiter,
        // Per-session `/suggest off` override (narrows only - never widens past the
        // global egress gate above).
        getSessionEnabled: (id) => idleToggles.get(id),
      });
      onSessionIdle = idleHandle.onSessionIdle;
      onSessionActive = idleHandle.cancelForSession;
      // eslint-disable-next-line no-console
      console.log(
        idleConfig.enabled
          ? `idle suggestions: enabled (model ${suggestCfg.model}, ` +
              `${idleConfig.maxSuggestionsPerHour}/hr)`
          : 'idle suggestions: available but disabled ' +
              '(set `enabled: true` in ~/.qwen/rc/idle.yaml)',
      );

      // Hot-reload idle.yaml (debounced 250 ms): on a successful reparse, mutate
      // the shared `idleConfig` ref IN PLACE (the handler reads it live, so the new
      // enabled/maxSuggestions* apply on the next idle edge with no rebuild). A
      // parse error RETAINS the previous good config and audits
      // idle_config_parse_failed (never crashes/widens on a half-typed save -
      // mirrors the policy reloader). A deleted file reverts to shipped defaults.
      // The env force (QWEN_RC_IDLE_SUGGESTIONS) is re-applied each reload so a file
      // edit can't silently disable an env-enabled feature.
      const idlePath = join(homedir(), '.qwen', 'rc', 'idle.yaml');
      const forceIdleEnabled = resolveIdleEnabled();
      const reloadIdle = (): void => {
        if (idleReloadTimer) clearTimeout(idleReloadTimer);
        idleReloadTimer = setTimeout(() => {
          void (async () => {
            let text: string;
            try {
              text = await readFile(idlePath, 'utf8');
            } catch {
              // Deleted/unreadable → revert to shipped defaults (+ env force).
              Object.assign(idleConfig, DEFAULT_IDLE_CONFIG);
              if (forceIdleEnabled) idleConfig.enabled = true;
              return;
            }
            try {
              Object.assign(
                idleConfig,
                applyIdleReload(text, { forceEnabled: forceIdleEnabled }),
              );
              // eslint-disable-next-line no-console
              console.log(
                `idle: reloaded (enabled=${idleConfig.enabled}, ` +
                  `${idleConfig.maxSuggestionsPerHour}/hr)`,
              );
            } catch (err) {
              void audit.record({
                action: 'idle_config_parse_failed',
                detail: { reason: (err as Error)?.name ?? 'error' },
              });
              // eslint-disable-next-line no-console
              console.warn('idle: reload failed, keeping previous config');
            }
          })();
        }, 250);
        if (
          typeof idleReloadTimer === 'object' &&
          idleReloadTimer &&
          'unref' in idleReloadTimer
        ) {
          (idleReloadTimer as { unref: () => void }).unref();
        }
      };
      try {
        watchers.push(
          watch(join(homedir(), '.qwen', 'rc'), (_event, filename) => {
            if (filename === null || filename === 'idle.yaml') reloadIdle();
          }),
        );
      } catch {
        // Missing/unwatchable dir → no idle hot-reload (boot value stands).
      }
    }

    // Hold the gateway's own daemon subscriptions so push fires with no browser
    // open. Best-effort: start() always resolves, even if the daemon is unhappy.
    // The session-event pump runs when EITHER push is configured OR cost tracking
    // is on (cost ingestion must see every session_update, independent of push).
    if (notifier || usageIngester || agentLifecycle || reviewLifecycle) {
      pump = new SessionEventPump(daemonPool, notifier, {
        sessionName: (s) => s.displayName,
        enforcer, // already notifier-gated (undefined when push off) → no auto-vote change
        // Idle suggestions previously rode on the push pump (they only ran when a
        // notifier was present). Keep that coupling: a cost-only pump (push off) must
        // NOT newly activate idle suggestions - enabling cost tracking must not change
        // idle behavior. So gate the idle hook on `notifier`, not just `onSessionIdle`.
        ...(onSessionIdle && notifier ? { onSessionIdle } : {}),
        ...(onSessionActive && notifier ? { onSessionActive } : {}),
        onEvent: (sid: string, ev: { type: string; data: unknown }) => {
          usageFeeder?.onEvent(sid, ev);
          // Fire-and-forget: lifecycle transitions must never block or
          // break the pump's subscribe loop.
          agentLifecycle
            ?.handleSessionEvent(sid, {
              type: ev.type,
              data: ev.data,
            })
            .catch(() => {});
          // Review lifecycle (add-remote-review): a mid-review daemon
          // session_died drives the review to `failed` and emits
          // review_failed - the wire-protocol registry promise. Same
          // fire-and-forget contract as agents above.
          void reviewLifecycle
            ?.handleSessionEvent(sid, { type: ev.type, data: ev.data })
            .catch(() => {});
          // Approval-mode forward (add-remote-approval-mode): the daemon's own
          // approval_mode_changed event is the single source of truth for the
          // owner-stream frame - the route (routes/approvalMode.ts) deliberately
          // does not publish/notify itself, so this is the ONLY owner-bus
          // broadcast per change. The forward publishes to `ownerEvents` ONLY;
          // it does NOT also call notifier.notify - the push for this event is
          // already delivered by this same pump's own universal notify path
          // just above (`await this.notifier?.notify(...)` in
          // SessionEventPump.runLoop, pump.ts), identical to how every other
          // event type reaches push. Calling notify again here previously
          // double-pushed (verified bug, fixed by removing the forward's
          // notifier param). Bounded by the pump running at all
          // (notifier || usageIngester || agentLifecycle || reviewLifecycle),
          // per the design's documented "pump must be subscribed" residual.
          if (ev.type === 'approval_mode_changed') {
            forwardApprovalModeChange(sid, ev.data, ownerEvents);
          }
        },
      });
      await pump.start();
      const consumers: string[] = [];
      if (notifier) consumers.push('push');
      if (usageIngester) consumers.push('cost tracking');
      if (agentLifecycle) consumers.push('agents');
      if (reviewLifecycle) consumers.push('reviews');
      // eslint-disable-next-line no-console
      console.log(`session pump: started (${consumers.join(', ')})`);
    }

    // End-of-quiet-window digest flush (webpush D4, cycle 75): poll on an unref'd
    // interval so a "while you were away" digest fires the moment each
    // subscription leaves its quiet window. flushQuietDigests is sync and never
    // throws (best-effort send); the only behaviour it can add is an extra digest
    // push, never a suppressed prompt. Re-reads the live subscription list each
    // tick, so PATCH-quietHours / unsubscribe need no per-sub timer plumbing.
    if (notifier) {
      const intervalMs = Number(process.env.QWEN_RC_QUIET_DIGEST_MS) || 60000;
      quietDigestTimer = setInterval(
        () => notifier.flushQuietDigests(),
        intervalMs,
      );
      quietDigestTimer.unref();
    }

    // In-process bridges (add-{telegram,discord,matrix}-bridge), opt-in. The HYBRID:
    // each runs in THIS process but talks the gateway ONLY over the loopback contract
    // with an OPERATOR-MINTED bridge token (QWEN_BRIDGE_TOKEN) - never an auto-minted
    // internal token - so it stays extractable to a sidecar by changing only config.
    // Construction is shared with the standalone sidecar via startBridge; the pure
    // resolver decides which bridges are configured (and threads MATRIX_ENABLE_E2EE
    // into the in-process Matrix bridge too). Transport is loopback; deeplinks use
    // QWEN_DAEMON_URL when set (a phone can't reach loopback).
    {
      const { plans, warnings } = resolveInProcessBridges(process.env, {
        port,
        homeDir: homedir(),
      });
      for (const w of warnings) {
        // eslint-disable-next-line no-console
        console.warn(w);
      }
      for (const plan of plans) {
        // Matrix fail-fast (in-process analog: log + don't start, never kill the
        // gateway): the configured MXID must match the access token's identity.
        // Bounded by a 5s timeout; on timeout or a network error `userId` is
        // undefined → fail-open (the bridge starts) rather than wedging boot.
        if (plan.cfg.kind === 'matrix') {
          let whoamiUserId: string | undefined;
          try {
            const mxRest = new MatrixRestApi({
              homeserverUrl: plan.cfg.homeserverUrl,
              accessToken: plan.cfg.accessToken,
            });
            whoamiUserId = (await mxRest.whoami(AbortSignal.timeout(5000)))
              .userId;
          } catch {
            // Unreachable/slow homeserver → fail-open (do not block the gateway).
          }
          const mismatch = checkMxid(whoamiUserId, plan.cfg.userId);
          if (mismatch) {
            // eslint-disable-next-line no-console
            console.warn(`matrix bridge: ${mismatch}. Bridge NOT started.`);
            continue;
          }
        }
        const { startBridge } = await import('./bridges/start.js');
        startedBridges.push(
          await startBridge(plan.cfg, {
            token: plan.token,
            deeplinkUrl: plan.deeplinkUrl,
            ...(plan.healthzPort != null
              ? { healthzPort: plan.healthzPort }
              : {}),
            // eslint-disable-next-line no-console
            log: (m) => console.log(m),
          }),
        );
        // eslint-disable-next-line no-console
        console.log(
          `${plan.cfg.kind} bridge: started (in-process, loopback contract)`,
        );
      }
    }

    // #302: a second SIGTERM (systemd's escalation, or an impatient operator)
    // must not start a second concurrent drain racing the first one's exit.
    let shutdownRequested = false;
    const shutdown = (): void => {
      if (shutdownRequested) return;
      shutdownRequested = true;
      void drainWithinBudget({
        drain: async () => {
          await cleanupServeResources();
          await handle.stop();
          // #294: an end recorded just before the signal is on disk before exit.
          await endedSessions.flush();
        },
        exit: (code) => process.exit(code),
        // eslint-disable-next-line no-console
        log: (line) => console.warn(line),
      });
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    // The handlers own teardown from this line on. The entrypoint claim above only
    // covers a throw that happens before it.
    releaseBootDaemon();
  } catch (err) {
    await cleanupServeResources();
    throw err;
  }
}

/**
 * `#302`: the default SIGTERM drain budget. It must stay well under the unit's
 * `TimeoutStopUSec` (90 s), because systemd's `KillMode=mixed` gives the main
 * process exactly that long to exit before SIGKILLing the whole cgroup and
 * recording `Result=timeout` (an operator-visible crash).
 *
 * 30 s is chosen against the drain's own worst case, not arbitrarily: the
 * daemon pool's per-entry stop is bounded at `stopGraceMs` (3 s) + 1 s, and the
 * in-flight spawns it waits on afterward at `probeTimeoutMs` (5 s), so the
 * pieces sum to roughly 13 s before `endedSessions.flush()`. The margin belongs
 * to #294: an end recorded just before the signal must still reach disk.
 */
export const SHUTDOWN_DRAIN_BUDGET_MS = 30_000;

/**
 * Run `drain()` under a deadline and `exit(0)` on whichever comes first
 * (`#302`).
 *
 * Every await in the real drain is individually bounded except the listener
 * close, which historically waited on live SSE sockets forever. The deadline is
 * the backstop: a stop must be self-initiated and bounded rather than relying
 * on systemd's escalation to reach `status=9`.
 *
 * A rejecting drain also exits 0. A teardown error is worth a log line, but it
 * must not convert an operator's `systemctl stop` into a `failed` unit, which
 * is the same operator-visible crash this issue is about.
 *
 * `exit` and `budgetMs` are injected so a test can observe which path won
 * without killing the test runner.
 */
export async function drainWithinBudget(opts: {
  drain: () => Promise<void>;
  budgetMs?: number;
  exit: (code: number) => void;
  log?: (line: string) => void;
}): Promise<void> {
  const budgetMs = opts.budgetMs ?? SHUTDOWN_DRAIN_BUDGET_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), budgetMs);
    timer.unref?.();
  });
  const outcome = await Promise.race([
    opts.drain().then(
      () => 'drained' as const,
      () => 'failed' as const,
    ),
    deadline,
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
  if (outcome === 'timeout') {
    opts.log?.(
      `shutdown: drain exceeded ${budgetMs}ms, exiting anyway (a lingering connection must not cost the unit a SIGKILL)`,
    );
  } else if (outcome === 'failed') {
    opts.log?.(
      'shutdown: drain reported an error, exiting anyway (a teardown failure must not mark the unit failed)',
    );
  }
  opts.exit(0);
}

/** Read all of stdin as UTF-8 (used by `routing test` when no positional). */
async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Dynamically load the BM25 index module (the ONLY importer of the NATIVE,
 * OPTIONAL `better-sqlite3`). When the optional dep is absent or its native
 * build failed, exit 1 with an actionable hint instead of a cryptic stack - so
 * `qwen serve` (which never loads this) installs and runs regardless.
 */
async function loadSearchIndexModule(): Promise<
  typeof import('./search/searchIndex.js')
> {
  try {
    return await import('./search/searchIndex.js');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    const msg = (err as Error).message ?? '';
    if (
      code === 'ERR_MODULE_NOT_FOUND' ||
      code === 'MODULE_NOT_FOUND' ||
      /better[-_]sqlite3/.test(msg)
    ) {
      // eslint-disable-next-line no-console
      console.error(
        'ranked search needs the optional better-sqlite3 dependency - run: npm install better-sqlite3',
      );
      process.exit(1);
    }
    throw err;
  }
}

/**
 * Open the cost-tracking usage store, or return undefined to DISABLE cost
 * tracking when the optional native `better-sqlite3` build is absent (unlike
 * ranked search, a missing dep here must not stop the gateway - cost tracking is
 * simply off). The store dynamically imports the native dep, so this is the only
 * place that can throw a module-not-found for it on the serve path.
 */
async function openUsageStore(): Promise<
  import('./cost/usageStore.js').UsageStore | undefined
> {
  try {
    const { UsageStore } = await import('./cost/usageStore.js');
    return UsageStore.open(join(homedir(), '.qwen', 'rc', 'usage.db'));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    const msg = (err as Error).message ?? '';
    if (
      code === 'ERR_MODULE_NOT_FOUND' ||
      code === 'MODULE_NOT_FOUND' ||
      /better[-_]sqlite3/.test(msg)
    ) {
      // eslint-disable-next-line no-console
      console.warn(
        'cost tracking disabled: optional better-sqlite3 dependency not built',
      );
      return undefined;
    }
    // eslint-disable-next-line no-console
    console.warn('cost tracking disabled: failed to open usage store:', msg);
    return undefined;
  }
}

/**
 * Compute the SHA-256 fingerprint of a PEM certificate's DER bytes, formatted
 * as uppercase hex pairs separated by spaces (e.g. `A1B2 C3D4 …`).  Returns
 * `undefined` when the PEM cannot be parsed (rather than throwing), so a
 * malformed cert never crashes the startup banner.
 *
 * Algorithm: strip the PEM armor, base64-decode to DER, SHA-256 the DER, format
 * as `XX XX …` using only the FIRST PEM block (the leaf certificate).
 */
function tlsCertFingerprint(pem: string): string | undefined {
  try {
    // Extract the first PEM block body (leaf cert, before any intermediates).
    const match =
      /-----BEGIN CERTIFICATE-----\r?\n([\s\S]+?)\r?\n-----END CERTIFICATE-----/.exec(
        pem,
      );
    if (!match) return undefined;
    const der = Buffer.from(match[1].replace(/\r?\n/g, ''), 'base64');
    const hash = createHash('sha256').update(der).digest('hex').toUpperCase();
    // Group into 4-char chunks separated by spaces: "A1B2 C3D4 E5F6 …"
    return hash.match(/.{1,4}/g)!.join(' ');
  } catch {
    return undefined;
  }
}

/** One-line mDNS status for the startup banner (transparency: design open-Q 1). */
function mdnsBannerLine(reason: MdnsSuppressReason): string {
  switch (reason) {
    case 'loopback':
      return 'suppressed (loopback-only bind)';
    case 'insecure-proxy':
      return 'suppressed (insecure-proxy bind - the upstream proxy should advertise)';
    case 'flag':
      return 'disabled by --no-mdns';
    case 'env':
      return 'disabled by QWEN_RC_NO_MDNS';
    default:
      return 'advertising (registering shortly)';
  }
}

/**
 * Dynamically load the OPTIONAL `bonjour-service` library and return a factory
 * for a fresh instance, or `null` when the dependency is not installed (mDNS is
 * then simply off - it must never stop the gateway, mirroring the cost-store
 * loader). Any non-module-not-found error propagates.
 */
async function loadBonjourFactory(): Promise<BonjourFactory | null> {
  try {
    const mod = await import('bonjour-service');
    const Bonjour = mod.Bonjour;
    // The constructor's error callback defaults to `throw err` (uncaught); the
    // advertiser and the browser pass their own (#155).
    return (onError) =>
      new Bonjour({}, onError) as unknown as ReturnType<BonjourFactory>;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    const msg = (err as Error).message ?? '';
    if (
      code === 'ERR_MODULE_NOT_FOUND' ||
      code === 'MODULE_NOT_FOUND' ||
      /bonjour-service/.test(msg)
    ) {
      return null;
    }
    throw err;
  }
}

/** Prompt the operator for a y/N confirmation on stdin (prune without --yes). */
const confirm = confirmPrompt;

// Entrypoint: `qwen-rc serve`
/**
 * The daemon this process spawned and still owns, set the moment it is up.
 *
 * `runServe` installs its SIGINT/SIGTERM handlers on its very last lines, so any
 * throw before that point leaves through the entrypoint catch with no teardown
 * run at all. A spawned `qwen serve` lives in its own process group and so
 * outlives its parent, keeping the fixed daemon port and a token the next
 * gateway never learns: that gateway cannot become healthy until someone kills
 * the orphan by hand. The entrypoint consults this on the way out, and the
 * signal handlers clear the claim once they exist.
 */
let bootOwnedDaemon: DaemonHandle | undefined;

/** Record the daemon a boot is responsible for. */
export function claimBootDaemon(handle: DaemonHandle): void {
  bootOwnedDaemon = handle;
}

/** Forget it, because the signal handlers now tear it down themselves. */
export function releaseBootDaemon(): void {
  bootOwnedDaemon = undefined;
}

/**
 * Stop the claimed daemon, bounded, and never rejecting: this runs while the
 * process is already failing, so a wedged stop must not hold the exit hostage.
 * Resolves true when there was a daemon to stop.
 */
export async function stopBootOwnedDaemon(timeoutMs = 5000): Promise<boolean> {
  const handle = bootOwnedDaemon;
  if (handle === undefined) {
    return false;
  }
  bootOwnedDaemon = undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      handle.stop().catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
  return true;
}

/**
 * The daemon-pool options that follow from how the boot daemon was reached
 * (#203). In attach mode the default workspace's daemon is the terminal's
 * `qwen serve`, shared rather than owned, so the pool must not replace it
 * with a `qwen serve` of its own when it goes away: that would move the
 * phone's conversations onto a second daemon the terminal never sees, both
 * writing the same workspace. The loss is reported instead, and the pool
 * picks the terminal's daemon up again once it answers. A daemon this
 * gateway spawned keeps the respawn #163 added, and the pool may stop it
 * once a replacement is up, so one wrongly marked dead does not keep running
 * beside it. The shutdown path still stops it too; a second stop is a no-op.
 */
export function bootDaemonPoolOptions(
  handle: Pick<DaemonHandle, 'attached' | 'stop'>,
): Pick<DaemonPoolOptions, 'respawnDefaultDaemon' | 'stopDefaultDaemon'> {
  if (handle.attached) return { respawnDefaultDaemon: false };
  return { respawnDefaultDaemon: true, stopDefaultDaemon: handle.stop };
}

/**
 * Parse one numeric serve flag. 0 stays legal, because that is Node's "pick a
 * free port" and it worked before; anything that is not a plain port number is
 * rejected here rather than reaching `listen()` as NaN.
 */
function parsePortFlag(
  name: string,
  raw: string | undefined,
): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    throw new Error(
      `--${name}: expected a TCP port between 0 and 65535, got "${raw}"`,
    );
  }
  return n;
}

/**
 * Build `serve` options from argv. Extracted as a pure function so the numeric
 * flags are settled before anything is spawned: `--port abc` used to become NaN,
 * pass straight through the daemon boot, and only die at `listen()`, by which
 * point the gateway had already spawned a `qwen serve` it would now abandon.
 */
export function parseServeFlags(argv: string[]): ServeOptions {
  const flag = (name: string): string | undefined => {
    const i = argv.indexOf(`--${name}`);
    if (i >= 0) return argv[i + 1];
    const eq = argv.find((a) => a.startsWith(`--${name}=`));
    return eq ? eq.slice(name.length + 3) : undefined;
  };
  const port = flag('port');
  const daemonPort = flag('daemon-port');
  const acmeDomain = flag('acme-domain');
  const maxAttachmentFlag = flag('max-attachment-bytes');
  const maxDaemonsFlag = flag('max-daemons');
  const daemonHeapFlag = flag('daemon-heap-mb');
  const promptTimeoutFlag = flag('prompt-timeout-sec');
  const promptSilenceFlag = flag('prompt-silence-sec');
  const walDirFlag = flag('wal-dir');
  if (walDirFlag !== undefined && walDirFlag.trim() === '') {
    throw new Error('--wal-dir: expected a directory path, got ""');
  }
  const walDirEnv = process.env.QWEN_RC_WAL_DIR;
  const walRetentionFlag = flag('wal-retention-days');
  const walMaxMbFlag = flag('wal-max-mb');
  const qwenBinFromFlag =
    argv.includes('--qwen-bin') ||
    argv.some((a) => a.startsWith('--qwen-bin='));
  const qwenBinRaw = qwenBinFromFlag
    ? (flag('qwen-bin') ?? '')
    : process.env.QWEN_RC_QWEN_BIN;
  return {
    host: flag('host'),
    loopbackBindHost:
      flag('loopback-bind') ?? process.env.QWEN_RC_LOOPBACK_BIND,
    tlsCert: flag('tls'),
    tlsKey: flag('tls-key'),
    insecureBehindProxy: argv.includes('--insecure-behind-proxy'),
    gatewayPort: parsePortFlag('port', port),
    daemonPort: parsePortFlag('daemon-port', daemonPort),
    noMdns: argv.includes('--no-mdns'),
    mdnsWorkspaceName: flag('mdns-workspace-name'),
    mdnsInstanceName: flag('mdns-instance-name'),
    // Handoff Phase 1: attach to an existing daemon instead of spawning.
    attachDaemonUrl: flag('attach-daemon') ?? process.env.QWEN_RC_DAEMON_URL,
    attachDaemonToken: flag('daemon-token') ?? process.env.QWEN_RC_DAEMON_TOKEN,
    llamaSwapUrl: flag('llama-swap-url') ?? process.env.QWEN_RC_LLAMA_SWAP_URL,
    hostActionsPath: flag('host-actions'),
    maxAttachmentBytes: parseMaxAttachmentBytes(
      maxAttachmentFlag !== undefined
        ? '--max-attachment-bytes'
        : 'QWEN_RC_MAX_ATTACHMENT_BYTES',
      maxAttachmentFlag ?? process.env.QWEN_RC_MAX_ATTACHMENT_BYTES,
    ),
    maxDaemons: parsePositiveIntFlag(
      maxDaemonsFlag !== undefined ? '--max-daemons' : 'QWEN_RC_MAX_DAEMONS',
      maxDaemonsFlag ?? process.env.QWEN_RC_MAX_DAEMONS,
    ),
    daemonHeapMb: parsePositiveIntFlag(
      daemonHeapFlag !== undefined
        ? '--daemon-heap-mb'
        : 'QWEN_RC_DAEMON_HEAP_MB',
      daemonHeapFlag ?? process.env.QWEN_RC_DAEMON_HEAP_MB,
    ),
    daemonHeapMbFrom:
      daemonHeapFlag !== undefined
        ? '--daemon-heap-mb'
        : process.env.QWEN_RC_DAEMON_HEAP_MB
          ? 'QWEN_RC_DAEMON_HEAP_MB'
          : undefined,
    promptTimeoutSec: parsePositiveIntFlag(
      promptTimeoutFlag !== undefined
        ? '--prompt-timeout-sec'
        : 'QWEN_RC_PROMPT_TIMEOUT_SEC',
      promptTimeoutFlag ?? process.env.QWEN_RC_PROMPT_TIMEOUT_SEC,
    ),
    promptTimeoutSecFrom:
      promptTimeoutFlag !== undefined
        ? '--prompt-timeout-sec'
        : process.env.QWEN_RC_PROMPT_TIMEOUT_SEC
          ? 'QWEN_RC_PROMPT_TIMEOUT_SEC'
          : undefined,
    promptSilenceSec: parseNonNegativeIntFlag(
      promptSilenceFlag !== undefined
        ? '--prompt-silence-sec'
        : 'QWEN_RC_PROMPT_SILENCE_SEC',
      promptSilenceFlag ?? process.env.QWEN_RC_PROMPT_SILENCE_SEC,
    ),
    promptSilenceSecFrom:
      promptSilenceFlag !== undefined
        ? '--prompt-silence-sec'
        : process.env.QWEN_RC_PROMPT_SILENCE_SEC !== undefined &&
            process.env.QWEN_RC_PROMPT_SILENCE_SEC !== ''
          ? 'QWEN_RC_PROMPT_SILENCE_SEC'
          : undefined,
    qwenBin:
      qwenBinRaw === undefined || (!qwenBinFromFlag && qwenBinRaw === '')
        ? undefined
        : validateQwenBinPath(
            qwenBinRaw,
            qwenBinFromFlag ? '--qwen-bin' : 'QWEN_RC_QWEN_BIN',
          ),
    // Auto TLS (Let's Encrypt, DNS-01). Provider creds come from env.
    acmeDomains: acmeDomain
      ? acmeDomain
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined,
    acmeEmail: flag('acme-email'),
    acmeDnsProvider: flag('acme-dns-provider'),
    acmeStaging: argv.includes('--acme-staging'),
    acmeDirectoryUrl: flag('acme-directory'),
    // Session WAL (#174): the flag over the environment, like the other pairs;
    // an empty environment value counts as unset.
    walDir: walDirFlag ?? (walDirEnv ? walDirEnv : undefined),
    noWal: argv.includes('--no-wal') || process.env.QWEN_RC_NO_WAL === '1',
    reopenCrashedTabs:
      argv.includes('--reopen-crashed-tabs') ||
      process.env.QWEN_RC_REOPEN_CRASHED_TABS === '1',
    walRetentionDays: parsePositiveIntFlag(
      walRetentionFlag !== undefined
        ? '--wal-retention-days'
        : 'QWEN_RC_WAL_RETENTION_DAYS',
      walRetentionFlag ?? process.env.QWEN_RC_WAL_RETENTION_DAYS,
    ),
    walMaxMb: parsePositiveIntFlag(
      walMaxMbFlag !== undefined ? '--wal-max-mb' : 'QWEN_RC_WAL_MAX_MB',
      walMaxMbFlag ?? process.env.QWEN_RC_WAL_MAX_MB,
    ),
  };
}

/** A positive whole number, or undefined when unset (an empty env is unset). */
function parsePositiveIntFlag(
  name: string,
  raw: string | undefined,
): number | undefined {
  if (raw === undefined || (raw === '' && !name.startsWith('--'))) {
    return undefined;
  }
  const n = /^[0-9]+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new Error(`${name}: expected a positive whole number, got "${raw}"`);
  }
  return n;
}

function parseNonNegativeIntFlag(
  name: string,
  raw: string | undefined,
): number | undefined {
  if (raw === undefined || (raw === '' && !name.startsWith('--'))) {
    return undefined;
  }
  const n = /^[0-9]+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new Error(
      `${name}: expected a non-negative whole number, got "${raw}"`,
    );
  }
  return n;
}

if (process.argv[2] === 'serve') {
  // Flags: --host <h> --tls <cert> --tls-key <key> --insecure-behind-proxy
  //        --loopback-bind <h> --port <n> --daemon-port <n> --no-mdns
  //        --mdns-workspace-name <s>
  //        --mdns-instance-name <s> --attach-daemon <url> --daemon-token <tok>
  //        --llama-swap-url <url> --host-actions <path>
  //        --max-attachment-bytes <n> --qwen-bin <path>
  //        --max-daemons <n> (workspace daemon pool cap, default 6, #214)
  //        --daemon-heap-mb <n> (spawned daemon V8 ceiling, default 8192, #291)
  //        --prompt-timeout-sec <n> (per-turn ceiling, default 7200, #237)
  //        --wal-dir <dir> (WAL in <dir>/wal/, default ~/.qwen/rc) --no-wal
  //        --wal-retention-days <n> --wal-max-mb <n>
  //        --reopen-crashed-tabs (env QWEN_RC_REOPEN_CRASHED_TABS=1, #212)
  //        --acme-domain <d[,d]> --acme-email <e>
  //        --acme-dns-provider <route53|cloudflare> --acme-staging --acme-directory <url>
  let serveOpts: ServeOptions;
  try {
    serveOpts = parseServeFlags(process.argv.slice(3));
  } catch (err) {
    // A bad flag is a usage error, and it is caught here precisely so it can
    // never arrive after the daemon has been spawned.
    // eslint-disable-next-line no-console
    console.error(`qwen-rc serve: ${(err as Error).message}`);
    process.exit(2);
  }
  runServe(serveOpts).catch(async (err) => {
    // eslint-disable-next-line no-console
    console.error(
      err instanceof BindSecurityError ||
        err instanceof MdnsConfigError ||
        err instanceof DaemonBinError ||
        err instanceof SessionWalDirError
        ? `qwen-rc serve: ${err.message}`
        : `qwen-rc serve failed: ${err instanceof Error ? (err.stack ?? err.message) : err}`,
    );
    // Everything after the spawn and before the signal handlers used to exit
    // right here and abandon the daemon: a bad --port reaching listen(NaN), a
    // malformed policy.yaml, a failing store open, a Ctrl-C during the Matrix
    // whoami wait. The orphan keeps the port and its token.
    if (await stopBootOwnedDaemon()) {
      // eslint-disable-next-line no-console
      console.error('qwen-rc serve: stopped the daemon this boot spawned');
    }
    process.exit(1);
  });
} else if (process.argv[2] === 'policy' && process.argv[3] === 'lint') {
  // `qwen-rc policy lint <file>` - daemon-free schema check (exit 0 valid,
  // 1 invalid, 2 usage). The bug-prone logic is in the pure, unit-tested
  // lintPolicyFile/formatPolicyLint; this is trivial glue.
  const file = process.argv[4];
  if (!file) {
    // eslint-disable-next-line no-console
    console.error('usage: qwen-rc policy lint <file>');
    process.exit(2);
  }
  lintPolicyFile(file).then((result) => {
    // eslint-disable-next-line no-console
    console.log(formatPolicyLint(file, result));
    process.exit(result.ok ? 0 : 1);
  });
} else if (process.argv[2] === 'policy' && process.argv[3] === 'explain') {
  // `qwen-rc policy explain <toolName> [--args=…] [--path=…] [--operation=…]
  // [--scope=…] [--tag=…] [--project-root=…]` - daemon-free dry-run of the
  // layered policy (user ~/.qwen/rc/policy.yaml + <project-root>/.qwen/policy.yaml).
  // Read-only INSPECTOR: exit 0 on success, 2 on a missing tool or an invalid
  // `--operation` value, 1 when the policy is malformed (it cannot be
  // explained - surface the loader error rather than pretend). The bug-prone
  // logic is in the pure, unit-tested parseExplainArgs/explainPolicy/
  // formatExplanation; this is glue. No quota oracle (no live store) → a
  // maxPerWindow rule shows as prompt, as formatExplanation's caveat notes.
  // `--operation` populates `ctx.operations` (without it, a rule using
  // `match.operation` always reported `operation-mismatch` here, even when
  // it would match in production). `--project-root` overrides the
  // `process.cwd()` default for both the evaluator's anchor
  // (`ctx.projectRoot`/`ctx.cwd`) and the workspace policy-file layer below -
  // running `explain` from outside the daemon's actual workspace otherwise
  // yields a verdict that can diverge from real enforcement.
  let tool: string | undefined;
  let ctx: ReturnType<typeof parseExplainArgs>['ctx'];
  try {
    ({ tool, ctx } = parseExplainArgs(process.argv.slice(4)));
  } catch (err) {
    if (err instanceof ExplainArgsError) {
      // eslint-disable-next-line no-console
      console.error(err.message);
      process.exit(2);
    }
    throw err;
  }
  if (!tool) {
    // eslint-disable-next-line no-console
    console.error(
      'usage: qwen-rc policy explain <toolName> [--args=…] [--path=…] ' +
        '[--operation=read|write|execute] [--scope=…] [--tag=…] ' +
        '[--project-root=…]',
    );
    process.exit(2);
  }
  loadLayeredPolicy(
    join(homedir(), '.qwen', 'rc', 'policy.yaml'),
    ctx.projectRoot,
    // eslint-disable-next-line no-console
    (msg) => console.warn(msg),
    {
      approvals: WorkspaceConfigApprovalStore.open(
        join(homedir(), '.qwen', 'rc', 'workspace-config-approvals.json'),
      ),
    },
  )
    .then(async (policy) => {
      const { explainPolicy } = await import('./policy/evaluator.js');
      // eslint-disable-next-line no-console
      console.log(`policy explain: tool=${tool}`);
      // eslint-disable-next-line no-console
      console.log(formatExplanation(explainPolicy(policy, ctx)));
      process.exit(0);
    })
    .catch((err) => {
      // eslint-disable-next-line no-console
      console.error(`cannot explain: ${(err as Error).message}`);
      process.exit(1);
    });
} else if (process.argv[2] === 'routing' && process.argv[3] === 'rules') {
  // `qwen-rc routing rules [--resolved]` - print the effective routing ruleset.
  // Read-only INSPECTOR (always exit 0): a malformed file fail-opens (logged +
  // omitted), faithfully reflecting the gateway's suppress-only behavior - NOT a
  // lint. `--resolved` overlays the workspace file from the current directory.
  const resolved = process.argv.includes('--resolved');
  loadResolvedRoutingRules(
    join(homedir(), '.qwen', 'rc', 'routing.yaml'),
    resolved ? process.cwd() : undefined,
    // eslint-disable-next-line no-console
    (msg) => console.warn(msg),
    {
      approvals: WorkspaceConfigApprovalStore.open(
        join(homedir(), '.qwen', 'rc', 'workspace-config-approvals.json'),
      ),
    },
  ).then((rules) => {
    // eslint-disable-next-line no-console
    console.log(formatResolvedRouting(rules));
    process.exit(0);
  });
} else if (process.argv[2] === 'routing' && process.argv[3] === 'test') {
  // `qwen-rc routing test [<event-json>] [--sub=<scopes>[@id]]... [--resolved]`
  // Daemon-free dry-run of the routing.yaml DROP layer ONLY (the output carries
  // a NOTE that downstream gates - snooze/prefs/quiet-hours/working-device/
  // rate-limit - are NOT considered). INSPECTOR: exit 0 on success, 2 on a
  // usage/parse error. The routing config FAIL-OPENS, so there is no exit 1.
  void (async () => {
    const argv = process.argv.slice(4);
    // Read stdin ONLY when no positional event was given AND stdin is piped:
    // an isTTY-only guard would block forever when a positional IS supplied but
    // stdin is a non-TTY handle that never delivers EOF (e.g. a CI pipe).
    const hasPositional = argv.some((a) => !a.startsWith('--'));
    const stdin =
      hasPositional || process.stdin.isTTY ? null : await readAllStdin();
    const parsed = parseRoutingTest(argv, stdin);
    if (!parsed.ok) {
      // eslint-disable-next-line no-console
      console.error(parsed.error);
      process.exit(2);
      return;
    }
    const { request } = parsed;
    const { matcher, ruleCount } = await loadLayeredRoutingMatcher(
      join(homedir(), '.qwen', 'rc', 'routing.yaml'),
      request.resolved ? process.cwd() : undefined,
      // eslint-disable-next-line no-console
      (msg) => console.warn(msg),
      {
        approvals: WorkspaceConfigApprovalStore.open(
          join(homedir(), '.qwen', 'rc', 'workspace-config-approvals.json'),
        ),
      },
    );
    // eslint-disable-next-line no-console
    console.log(
      formatRoutingTest(evaluateRoutingTest(matcher, request, ruleCount)),
    );
    process.exit(0);
  })().catch((err: unknown) => {
    // The only throw source is readAllStdin (the matcher load never throws, the
    // trio is pure). Keep the inspector's exit-code contract (0/2, never a raw
    // exit 1 from an unhandled rejection).
    // eslint-disable-next-line no-console
    console.error(`routing test: ${(err as Error).message}`);
    process.exit(2);
  });
} else if (process.argv[2] === 'search') {
  // `qwen-rc search <query…> [--cwd=…] [--kind=…] [--since=…] [--until=…]
  // [--limit=…] [--session=…] [--daemon <name>|--url <u>] [--token <t>]
  // [--insecure]` - on-disk transcript search, daemon-free by default:
  // derives the chats dir from --cwd (default cwd) via the exact
  // resolveChatsDir and reuses searchTranscriptsDetailed (identical matcher
  // to the HTTP route). add-multi-workspace-client task 1.4: with a target
  // flag OR a non-empty registry the query goes to GET <daemon>/rc/search
  // instead (the daemon's OWN workspace; --cwd is then ignored, --rank maps
  // to ?rank=bm25 which the daemon answers with its index or a transparent
  // scan fallback). The bug-prone logic is in the pure, unit-tested
  // parseSearchArgs/formatSearchResults/buildSearchApiQuery; this is glue.
  // Exit 0 on success (incl. 0 hits), 2 on usage, 1 on runtime failure.
  void (async () => {
    let split;
    try {
      split = splitTargetFlags(process.argv.slice(3));
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error(`search: ${(e as Error).message}`);
      process.exit(2);
      return;
    }
    const parsed = parseSearchArgs(split.core);
    if (!parsed.ok) {
      // eslint-disable-next-line no-console
      console.error(parsed.error);
      process.exit(2);
      return;
    }
    // `--rank`: a relevance-ranked (BM25) query over the prebuilt FTS5 index
    // instead of the live substring scan. TOKEN/prefix matching - deliberately
    // different hits/order from the default scan; build the index with
    // `qwen-rc reindex` first. The NATIVE better-sqlite3 is loaded HERE via a
    // dynamic import, so `qwen serve` / the gateway never load the addon.
    // `--json` switches stdout to a stable JSON object; stderr hints (empty
    // index / short-term floor) still go to stderr so stdout stays clean JSON.
    const render = (result: import('./search/transcripts.js').SearchResult) =>
      parsed.value.json
        ? formatSearchResultsJson(result)
        : formatSearchResults(result);
    const resolved = await resolveCliDaemonTarget(split);
    if (!resolved.ok) {
      // eslint-disable-next-line no-console
      console.error(`search: ${resolved.error}`);
      process.exit(resolved.exitCode);
      return;
    }
    if (resolved.target) {
      const { target } = resolved;
      if (!target.token) {
        // eslint-disable-next-line no-console
        console.error(
          `search: no token for daemon "${target.name}" - pass --token <t> or ` +
            `register + pair first: qwen-rc daemons add <name> <url>`,
        );
        process.exit(1);
        return;
      }
      if (parsed.value.cwd) {
        // eslint-disable-next-line no-console
        console.error(
          `(remote daemon "${target.name}" - --cwd is ignored; its own workspace is searched)`,
        );
      }
      const res = await daemonRequest(target, {
        method: 'GET',
        path: `/rc/search?${buildSearchApiQuery(parsed.value)}`,
        insecure: resolved.insecure,
      });
      // eslint-disable-next-line no-console
      console.log(render(searchFromApiResponse(res.json)));
      process.exit(0);
      return;
    }
    if (parsed.value.rank) {
      const { SearchIndex } = await loadSearchIndexModule();
      const dbPath = join(
        resolveSearchIndexDir(parsed.value.cwd ?? process.cwd()),
        'index.db',
      );
      const idx = SearchIndex.open(dbPath);
      try {
        if (idx.count() === 0) {
          // eslint-disable-next-line no-console
          console.error('(index empty - run: qwen-rc reindex)');
        }
        const result = idx.query(parsed.value.query, parsed.value.opts);
        // The trigram index can't match a term shorter than 3 chars (uniform
        // across scripts, incl. 2-char CJK words). When that yields nothing,
        // point the user at the default scan, which has no length floor.
        if (result.hits.length === 0) {
          const hasShort = parsed.value.query.split(/\s+/).some((t) => {
            const chars = [...t].filter((c) => /[\p{L}\p{N}]/u.test(c));
            return chars.length > 0 && chars.length < 3;
          });
          if (hasShort) {
            // eslint-disable-next-line no-console
            console.error(
              '(--rank matches terms ≥3 chars; for shorter terms use the default scan)',
            );
          }
        }
        // eslint-disable-next-line no-console
        console.log(render(result));
      } finally {
        idx.close();
      }
      process.exit(0);
      return;
    }
    const chatsDir = resolveChatsDir(parsed.value.cwd ?? process.cwd());
    const result = await searchTranscriptsDetailed(
      chatsDir,
      parsed.value.query,
      parsed.value.opts,
    );
    // eslint-disable-next-line no-console
    console.log(render(result));
    process.exit(0);
  })().catch((err: unknown) => {
    if (err instanceof DaemonHttpError && err.status === 401) {
      // eslint-disable-next-line no-console
      console.error(
        'search: token rejected (401) - re-pair: qwen-rc daemons remove <name> && qwen-rc daemons add <name> <url>',
      );
    } else if (err instanceof DaemonUnreachableError) {
      // eslint-disable-next-line no-console
      console.error(`search: ${err.message}`);
    } else {
      // The local scan never throws (no timeout); daemon mode can.
      // eslint-disable-next-line no-console
      console.error(`search: ${(err as Error).message}`);
    }
    process.exit(1);
  });
} else if (process.argv[2] === 'terminals') {
  // `qwen-rc terminals pending [--after=<n>] --json` - the host-terminal request
  // log (issue #49), for the Windows launcher app. The launcher reads requests
  // this way instead of over HTTP so the daemon token never crosses the
  // network; it stores its own cursor and passes it as --after.
  const args = process.argv.slice(3);
  const sub = args[0] ?? 'pending';
  void (async () => {
    if (sub !== 'pending') {
      // eslint-disable-next-line no-console
      console.error(`terminals: unknown subcommand '${sub}'`);
      process.exit(2);
    }
    const afterFlag = args.find((a) => a.startsWith('--after='));
    const after = afterFlag ? Number(afterFlag.slice('--after='.length)) : 0;
    const launcherCommitFlag = args.find((a) =>
      a.startsWith('--launcher-commit='),
    );
    const launcherBuiltAtFlag = args.find((a) =>
      a.startsWith('--launcher-built-at='),
    );
    const log = TerminalRequestLog.open(defaultTerminalLogPath(homedir()));
    const all = await log.readAll();
    const requests = all.slice(
      Number.isFinite(after) && after > 0 ? Math.floor(after) : 0,
    );
    // This invocation is the launcher's heartbeat, so it is stamped here rather
    // than by anything the launcher itself has to remember to send. Best
    // effort on purpose: a host whose marker cannot be written still has to be
    // able to open its terminals, so liveness reporting degrades instead of the
    // feature failing.
    try {
      await log.recordPoll(all.length, {
        commit: launcherCommitFlag?.slice('--launcher-commit='.length),
        builtAt: launcherBuiltAtFlag?.slice('--launcher-built-at='.length),
      });
    } catch {
      // eslint-disable-next-line no-console
      console.error('terminals: could not record the poll heartbeat');
    }
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ cursor: all.length, requests }));
    process.exit(0);
  })().catch((err: unknown) => {
    // eslint-disable-next-line no-console
    console.error(`terminals: ${(err as Error).message}`);
    process.exit(1);
  });
} else if (process.argv[2] === 'attach') {
  // `qwen-rc attach [cwd] [--session <id>]` (#194 slice D): start a
  // conversation here in the terminal, as a daemon session the phone can pick
  // up, or re-attach to one by id. Asks the running gateway over loopback
  // (POST /rc/host/attach) and runs the attached TUI it hands back, with this
  // terminal passed straight through; exits with the TUI's code. All logic
  // lives in ./hostAttachClient.js.
  void (async () => {
    const { runHostAttach } = await import('./hostAttachClient.js');
    const code = await runHostAttach({
      argv: process.argv.slice(3),
      cwd: process.cwd(),
      rcDir: join(homedir(), '.qwen', 'rc'),
    });
    process.exit(code);
  })().catch((err: unknown) => {
    // eslint-disable-next-line no-console
    console.error(`qwen-rc attach: ${(err as Error).message}`);
    process.exit(1);
  });
} else if (process.argv[2] === 'reindex') {
  // `qwen-rc reindex [--cwd=<dir>] [--full]` - update the BM25 full-text index
  // for a workspace's transcripts. DEFAULT is INCREMENTAL (only new/changed
  // files re-indexed, vanished files pruned via per-file mtime) - cheap to
  // re-run; `--full` forces a drop+rebuild. The index db lives under the
  // workspace's 0700 search-index dir. The NATIVE better-sqlite3 is loaded HERE
  // via a dynamic import, so `qwen serve` / the gateway never load the addon.
  void (async () => {
    const args = process.argv.slice(3);
    const cwdFlag = args.find((a) => a.startsWith('--cwd='));
    const cwd = cwdFlag ? cwdFlag.slice('--cwd='.length) : process.cwd();
    const full = args.includes('--full');
    const { SearchIndex } = await loadSearchIndexModule();
    const chatsDir = resolveChatsDir(cwd);
    const dbPath = join(resolveSearchIndexDir(cwd), 'index.db');
    const idx = SearchIndex.open(dbPath);
    try {
      if (full) {
        const { files, records } = idx.reindex(chatsDir);
        // eslint-disable-next-line no-console
        console.log(`indexed ${records} record(s) from ${files} file(s)`);
      } else {
        const { scanned, updated, removed, records } =
          idx.reindexIncremental(chatsDir);
        // eslint-disable-next-line no-console
        console.log(
          `reindexed ${updated} changed + ${removed} removed file(s) ` +
            `(${records} record(s); ${scanned} scanned). Use --full to rebuild.`,
        );
      }
    } finally {
      idx.close();
    }
    process.exit(0);
  })().catch((err: unknown) => {
    // eslint-disable-next-line no-console
    console.error(`reindex: ${(err as Error).message}`);
    process.exit(1);
  });
} else if (process.argv[2] === 'usage' && process.argv[3] === 'reprice') {
  // `qwen-rc usage reprice [--dry-run] [--db <path>] [--chats-dir <dir>]` - one-shot
  // backfill (#160/#181): rows with no model id or no cost get their model from the
  // session transcript and are priced with the current rate table. Daemon-free.
  void (async () => {
    const args = parseRepriceArgs(process.argv.slice(4));
    let UsageStore: typeof import('./cost/usageStore.js').UsageStore;
    try {
      ({ UsageStore } = await import('./cost/usageStore.js'));
    } catch {
      // eslint-disable-next-line no-console
      console.error('cost tracking unavailable (better-sqlite3 not built)');
      process.exit(1);
    }
    const store = UsageStore.open(args.dbPath ?? defaultUsageDbPath());
    const rates = new RateTableHolder(DEFAULT_RATE_TABLE);
    try {
      rates.set(await loadRateTableFile(rateTablePath()));
    } catch {
      // keep defaults
    }
    const report = await repriceUsage(
      store,
      rates.current(),
      createTranscriptModelResolver({ chatsDir: args.chatsDir }),
      { dryRun: args.dryRun },
    );
    store.close();
    // eslint-disable-next-line no-console
    console.log(formatRepriceReport(report));
    process.exit(0);
  })().catch((err: unknown) => {
    // eslint-disable-next-line no-console
    console.error(`usage reprice: ${(err as Error).message}`);
    process.exit(1);
  });
} else if (process.argv[2] === 'usage' && process.argv[3] === 'prune') {
  // `qwen-rc usage prune --before <iso> [--yes]` - delete usage rows older than a
  // timestamp (add-cost-tracking "Operator CLI"). Prompts unless --yes.
  void (async () => {
    const store = await openUsageStore();
    if (!store) {
      // eslint-disable-next-line no-console
      console.error('cost tracking unavailable (better-sqlite3 not built)');
      process.exit(1);
    }
    let args;
    try {
      args = parsePruneArgs(process.argv.slice(4));
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error(`usage prune: ${(e as Error).message}`);
      process.exit(2);
    }
    if (!args.yes) {
      const ok = await confirm(
        `Delete usage rows before ${new Date(args.beforeMs).toISOString()}? [y/N] `,
      );
      if (!ok) {
        // eslint-disable-next-line no-console
        console.log('aborted');
        process.exit(0);
      }
    }
    const removed = store.prune(args.beforeMs);
    store.close();
    // eslint-disable-next-line no-console
    console.log(`${removed} rows removed`);
    process.exit(0);
  })().catch((err: unknown) => {
    // eslint-disable-next-line no-console
    console.error(`usage prune: ${(err as Error).message}`);
    process.exit(1);
  });
} else if (process.argv[2] === 'usage') {
  // `qwen-rc usage [--since <d>] [--group-by <axis>] [--sub-actor <s>]
  // [--format json|csv|table]` - query aggregated usage (add-cost-tracking). Reads
  // the same ~/.qwen/rc/usage.db the gateway writes; daemon-free.
  void (async () => {
    const store = await openUsageStore();
    if (!store) {
      // eslint-disable-next-line no-console
      console.error('cost tracking unavailable (better-sqlite3 not built)');
      process.exit(1);
    }
    let args;
    try {
      args = parseUsageArgs(process.argv.slice(3), Date.now());
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error(`usage: ${(e as Error).message}`);
      process.exit(2);
    }
    const rates = new RateTableHolder(DEFAULT_RATE_TABLE);
    try {
      rates.set(await loadRateTableFile(rateTablePath()));
    } catch {
      // keep defaults
    }
    const rows = store.aggregate({
      sinceMs: args.sinceMs,
      untilMs: Date.now(),
      groupBy: args.groupBy,
      subActor: args.subActor,
    });
    store.close();
    const MICRO = 1_000_000;
    const out: UsageResponseRow[] = rows.map((r) => ({
      key: r.key,
      displayLabel: r.key,
      tokensIn: r.tokensIn,
      tokensOut: r.tokensOut,
      tokensCached: r.tokensCached,
      costMicrocents: r.costMicrocents,
      costCents: r.costMicrocents / MICRO,
      efficiency: {
        costCentsPer1kOutputTokens:
          r.tokensOut > 0
            ? (r.costMicrocents / MICRO / r.tokensOut) * 1000
            : null,
        tokensPerDollar:
          r.costMicrocents > 0
            ? (r.tokensOut / (r.costMicrocents / MICRO)) * 100
            : null,
      },
    }));
    // eslint-disable-next-line no-console
    console.log(
      args.format === 'json'
        ? JSON.stringify(out, null, 2)
        : args.format === 'csv'
          ? formatUsageCsv(out)
          : formatUsageTable(out, rates.current().currencyLabel),
    );
    process.exit(0);
  })().catch((err: unknown) => {
    // eslint-disable-next-line no-console
    console.error(`usage: ${(err as Error).message}`);
    process.exit(1);
  });
} else if (process.argv[2] === 'daemons' && process.argv[3] === 'discover') {
  // `qwen-rc daemons discover [--timeout <d>] [--format json|table]` - browse
  // the LAN for `_qwen-rc._tcp.local.` daemons (add-mdns-discovery). Daemon-free
  // and read-only; exits 0 even when nothing advertises. Needs the optional
  // bonjour-service dependency.
  void (async () => {
    let args;
    try {
      args = parseDiscoverArgs(process.argv.slice(4));
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error(`daemons discover: ${(e as Error).message}`);
      process.exit(2);
    }
    const factory = await loadBonjourFactory();
    if (!factory) {
      // eslint-disable-next-line no-console
      console.error(
        'daemons discover: needs the optional bonjour-service dependency - run: npm install bonjour-service',
      );
      process.exit(1);
    }
    const records = await browseDaemons({
      factory: factory as unknown as BrowserFactory,
      timeoutMs: args.timeoutMs,
    });
    // eslint-disable-next-line no-console
    console.log(
      args.format === 'json'
        ? formatDaemonsJson(records)
        : formatDaemonsTable(records, args.timeoutMs),
    );
    process.exit(0);
  })().catch((err: unknown) => {
    // eslint-disable-next-line no-console
    console.error(`daemons discover: ${(err as Error).message}`);
    process.exit(1);
  });
} else if (process.argv[2] === 'fork') {
  // `qwen-rc fork <sessionId> [--from-event <n>] [--mode include|empty]
  // [--name <s>] [--daemon <name>|--url <u>] [--token <t>] [--insecure]`
  // (add-session-forking task 3.4). POST /session/:id/fork (WRITE scope) and
  // print ONLY the new sessionId to stdout; hints go to stderr. This repo has
  // no interactive session REPL, so this command is also the terminal-client
  // "fork from here" (task 3.2). Pure logic: sessions/forkCli.ts.
  void (async () => {
    let split;
    try {
      split = splitTargetFlags(process.argv.slice(3));
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error(`fork: ${(e as Error).message}`);
      process.exit(2);
      return;
    }
    const parsed = parseForkArgs(split.core);
    if (!parsed.ok) {
      // eslint-disable-next-line no-console
      console.error(parsed.error);
      process.exit(2);
      return;
    }
    const resolved = await resolveCliDaemonTarget(split, { required: true });
    if (!resolved.ok) {
      // eslint-disable-next-line no-console
      console.error(`fork: ${resolved.error}`);
      process.exit(resolved.exitCode);
      return;
    }
    const target = resolved.target!; // required: true → always set
    if (!target.token) {
      // eslint-disable-next-line no-console
      console.error(
        `fork: no token for daemon "${target.name}" - pass --token <t> or ` +
          `register + pair first: qwen-rc daemons add <name> <url>`,
      );
      process.exit(1);
      return;
    }
    const res = await daemonRequest(target, {
      method: 'POST',
      path: `/session/${parsed.value.sessionId}/fork`,
      body: buildForkPayload(parsed.value),
      insecure: resolved.insecure,
    });
    // eslint-disable-next-line no-console
    console.log(formatForkOutput(res.json));
    // eslint-disable-next-line no-console
    console.error(
      `forked ${parsed.value.sessionId} → see it in the session list: qwen-rc sessions`,
    );
    process.exit(0);
  })().catch((err: unknown) => {
    if (err instanceof DaemonHttpError && err.status === 401) {
      // eslint-disable-next-line no-console
      console.error(
        'fork: token rejected (401) - re-pair: qwen-rc daemons remove <name> && qwen-rc daemons add <name> <url>',
      );
    } else if (err instanceof DaemonHttpError && err.code === 'name_taken') {
      // eslint-disable-next-line no-console
      console.error(`fork: name already used in this workspace (409)`);
    } else if (
      err instanceof DaemonHttpError &&
      err.code === 'fork_mid_prompt'
    ) {
      // eslint-disable-next-line no-console
      console.error(
        'fork: parent is mid-prompt (409 fork_mid_prompt) - wait for the turn to settle and retry',
      );
    } else if (err instanceof DaemonUnreachableError) {
      // eslint-disable-next-line no-console
      console.error(`fork: ${err.message}`);
    } else {
      // eslint-disable-next-line no-console
      console.error(`fork: ${(err as Error).message}`);
    }
    process.exit(1);
  });
} else if (process.argv[2] === 'sessions') {
  // `qwen-rc sessions [--cwd <dir>] [--json] [--daemon <name>|--url <u>]
  // [--token <t>] [--insecure]` (add-session-forking task 3.3: "the terminal
  // renders a static tree with unicode box-drawing" + add-multi-workspace-
  // client task 1.4: `--daemon` threading). Zero-config (no target flags,
  // empty registry) stays DAEMON-FREE: it scans the on-disk chats dir via the
  // EXACT listSessions the daemon's GET /rc/sessions uses, so the tree can
  // never drift from the web UI's. With a target flag OR a non-empty
  // registry the SAME tree renders over GET <daemon>/rc/sessions (OWNER),
  // which is how a remote daemon's sessions are listed from this machine.
  void (async () => {
    let split;
    try {
      split = splitTargetFlags(process.argv.slice(3));
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error(`sessions: ${(e as Error).message}`);
      process.exit(2);
      return;
    }
    const parsed = parseSessionsArgs(split.core);
    if (!parsed.ok) {
      // eslint-disable-next-line no-console
      console.error(parsed.error);
      process.exit(2);
      return;
    }
    const resolved = await resolveCliDaemonTarget(split);
    if (!resolved.ok) {
      // eslint-disable-next-line no-console
      console.error(`sessions: ${resolved.error}`);
      process.exit(resolved.exitCode);
      return;
    }
    let result: { sessions: SessionListItem[]; truncated: boolean };
    if (resolved.target) {
      const { target } = resolved;
      if (!target.token) {
        // eslint-disable-next-line no-console
        console.error(
          `sessions: no token for daemon "${target.name}" - pass --token <t> or ` +
            `register + pair first: qwen-rc daemons add <name> <url>`,
        );
        process.exit(1);
        return;
      }
      const res = await daemonRequest(target, {
        method: 'GET',
        path: sessionsApiPath(parsed.value.cwd),
        insecure: resolved.insecure,
      });
      result = sessionsFromApiResponse(res.json);
      if (parsed.value.cwd) {
        // eslint-disable-next-line no-console
        console.error(
          `(remote daemon "${target.name}" - --cwd selects a workspace on THAT daemon)`,
        );
      }
    } else {
      const chatsDir = resolveChatsDir(parsed.value.cwd ?? process.cwd());
      result = await listSessions(chatsDir);
    }
    // eslint-disable-next-line no-console
    console.log(
      parsed.value.json
        ? formatSessionsJson(result)
        : renderForkTree(buildForkTree(result.sessions)),
    );
    if (result.truncated) {
      // eslint-disable-next-line no-console
      console.error('(listing truncated at the scan cap)');
    }
    process.exit(0);
  })().catch((err: unknown) => {
    if (err instanceof DaemonHttpError && err.status === 401) {
      // eslint-disable-next-line no-console
      console.error(
        'sessions: token rejected (401) - re-pair: qwen-rc daemons remove <name> && qwen-rc daemons add <name> <url>',
      );
    } else if (err instanceof DaemonUnreachableError) {
      // eslint-disable-next-line no-console
      console.error(`sessions: ${err.message}`);
    } else {
      // eslint-disable-next-line no-console
      console.error(`sessions: ${(err as Error).message}`);
    }
    process.exit(1);
  });
} else if (process.argv[2] === 'daemons') {
  // `qwen-rc daemons <list|add|remove|set-default|health|whoami>` - the local
  // multi-daemon registry (add-multi-workspace-client task 1.3). Registry I/O:
  // ./daemons/registry.js (clients.toml); token I/O: ./daemons/tokenStore.js
  // (0600 files); pairing + probes: ./daemons/daemonClient.js. Pure parsing /
  // rendering: ./daemons/daemonsCli.js.
  void (async () => {
    const parsed = parseDaemonsArgs(process.argv.slice(3));
    if (!parsed.ok) {
      // eslint-disable-next-line no-console
      console.error(`daemons: ${parsed.error}`);
      process.exit(2);
      return;
    }
    const a = parsed.value;
    const registry = new DaemonRegistry();
    const tokens = new FileTokenStore();
    const tokensDir = defaultTokensDir();

    if (a.sub === 'list') {
      const entries = await registry.list();
      const defaultName = (await registry.getDefault())?.name;
      const rows = await Promise.all(
        entries.map(async (e): Promise<DaemonRow> => {
          const [tokenPresent, health] = await Promise.all([
            tokens.get(e.tokenStorageKey).then((t) => t !== undefined),
            probeHealth(e.url, 2000),
          ]);
          return {
            name: e.name,
            url: e.url,
            isDefault: e.name === defaultName,
            tokenPresent,
            health,
          };
        }),
      );
      if (a.format === 'json') {
        // First-time hint (spec "First-time creation": the registry file is
        // NOT auto-created - the hint goes to stderr so stdout stays
        // machine-readable).
        if (entries.length === 0) {
          // eslint-disable-next-line no-console
          console.error(
            'no daemons registered - add one: qwen-rc daemons add <name> <url>',
          );
        }
        // eslint-disable-next-line no-console
        console.log(JSON.stringify(rows, null, 2));
      } else {
        // The table renderer carries the same hint for an empty list.
        // eslint-disable-next-line no-console
        console.log(formatDaemonsListTable(rows));
      }
      process.exit(0);
    } else if (a.sub === 'add') {
      const base = a.url!.replace(/\/+$/, '');
      const entries = await registry.list();
      const existing = entries.find((e) => e.name === a.name!);
      if (existing && !a.force) {
        // eslint-disable-next-line no-console
        console.error(
          `daemons add: "${a.name}" already exists (${existing.url}) - pass --force to replace`,
        );
        process.exit(1);
        return;
      }
      // Spec "Duplicate URL rejected": `daemon_url_duplicate` (exit 1) is
      // checked BEFORE any pairing, so a rejected add never touches the daemon
      // and the registry is trivially unchanged. Re-adding the SAME name+url
      // under --force is not a duplicate.
      const dupUrl = entries.find((e) => e.url === base && e.name !== a.name!);
      if (dupUrl) {
        // eslint-disable-next-line no-console
        console.error(
          `daemons add: daemon_url_duplicate: "${dupUrl.name}" already uses ${base} - remove it first: qwen-rc daemons remove ${dupUrl.name}`,
        );
        process.exit(1);
        return;
      }
      // 1. Probe: GET /rc/capabilities proves liveness AND identity - a
      //    qwen-rc daemon answers 2xx or an auth wall (401/403 pre-pairing),
      //    a foreign server 404s (spec code `not_a_qwen_daemon`). The bare
      //    /capabilities mount is the transparent-proxy alias: try it when the
      //    /rc/-prefixed path 404s.
      const probeCaps = async (
        path: string,
      ): Promise<'daemon' | 'not_found'> => {
        try {
          await daemonRequest(
            { url: base, ...(a.token ? { token: a.token } : {}) },
            { method: 'GET', path, timeoutMs: 5000, insecure: a.insecure },
          );
          return 'daemon';
        } catch (err) {
          if (err instanceof DaemonHttpError) {
            if (err.status === 401 || err.status === 403) return 'daemon';
            if (err.status === 404) return 'not_found';
          }
          throw err; // unreachable / other HTTP error → outer catch
        }
      };
      let caps = await probeCaps('/rc/capabilities');
      if (caps === 'not_found') caps = await probeCaps('/capabilities');
      if (caps === 'not_found') {
        // eslint-disable-next-line no-console
        console.error(
          `daemons add: not_a_qwen_daemon: ${base} answered 404 on /rc/capabilities (and /capabilities) - not a remote-control daemon`,
        );
        process.exit(1);
        return;
      }
      // 2. Trust confirmation (spec "Trust step on adding a daemon"): the
      //    warning MUST carry the arbitrary-JavaScript sentence, the answer
      //    defaults to NO, and declining writes nothing and pairs nothing.
      // eslint-disable-next-line no-console
      console.error(
        `\nTrust check - about to pair with ${base}\n` +
          '  This daemon can serve arbitrary JavaScript to your browser\n' +
          '  when you open its UI. The token will be stored at\n' +
          '  ~/.qwen/rc/tokens/ (0600); a daemon sees your session transcripts.\n',
      );
      let trustOk: boolean;
      if (a.yes) {
        trustOk = true;
      } else if (!process.stdin.isTTY) {
        // eslint-disable-next-line no-console
        console.error(
          'daemons add: trust confirmation required - re-run interactively, or pass --yes to confirm',
        );
        process.exit(2);
        return;
      } else {
        trustOk = await confirm('Continue? [y/N] ');
      }
      if (!trustOk) {
        // eslint-disable-next-line no-console
        console.log('aborted - no pairing attempted, registry unchanged');
        process.exit(0);
        return;
      }
      // 3. Pair (only after the trust confirmation).
      const key = a.tokenStorageKey ?? a.name!;
      let pairedScopes: string[] | undefined;
      let pairedTokenId: string | undefined;
      if (a.noPair) {
        // Bare registry entry; commands against it will prompt for a token.
      } else if (a.token !== undefined) {
        await tokens.set(key, a.token);
        // eslint-disable-next-line no-console
        console.error('stored the provided token (no pairing)');
      } else {
        let code = a.code;
        if (code === undefined) {
          if (!process.stdin.isTTY) {
            // eslint-disable-next-line no-console
            console.error(
              'daemons add: non-interactive stdin - pass --code <code> (or --token <t> / --no-pair)',
            );
            process.exit(2);
            return;
          }
          code = await askLine(
            `Pairing code for ${a.name} (shown by qwen-rc serve): `,
          );
        }
        const redeem = await daemonRequest(
          { url: base },
          {
            method: 'POST',
            path: '/rc/pair/redeem',
            body: { code: code.trim(), label: a.name! },
            timeoutMs: 10000,
            insecure: a.insecure,
          },
        );
        const body = redeem.json as {
          id?: unknown;
          token?: unknown;
          scopes?: unknown;
        };
        if (typeof body.token !== 'string') {
          throw new Error('pairing response missing the token');
        }
        await tokens.set(key, body.token);
        pairedTokenId = typeof body.id === 'string' ? body.id : undefined;
        pairedScopes = Array.isArray(body.scopes)
          ? body.scopes.map(String)
          : undefined;
        // eslint-disable-next-line no-console
        console.error(`paired with ${a.name}`);
      }
      const updated = await registry.upsert({
        name: a.name!,
        url: base,
        tokenStorageKey: key,
      });
      if (existing && existing.tokenStorageKey !== key) {
        await tokens.delete(existing.tokenStorageKey);
        await deleteTokenMeta(tokensDir, existing.tokenStorageKey);
      }
      if (pairedTokenId && pairedScopes) {
        await writeTokenMeta(tokensDir, key, {
          tokenId: pairedTokenId,
          scopes: pairedScopes,
          label: a.name!,
          addedAt: new Date().toISOString(),
        });
      } else {
        await deleteTokenMeta(tokensDir, key);
        if (a.noPair) {
          await tokens.delete(key);
        }
      }
      if (updated.length === 1) {
        // eslint-disable-next-line no-console
        console.error(`added ${a.name} (now the default daemon)`);
      } else {
        // eslint-disable-next-line no-console
        console.error(
          `added ${a.name} (default unchanged: ${updated.find((e) => e.default)?.name ?? updated[0].name})`,
        );
      }
      // eslint-disable-next-line no-console
      console.error(
        'Note: the browser aggregation views need the owner to admit this UI origin on each daemon (POST /rc/cors).',
      );
      process.exit(0);
    } else if (a.sub === 'remove') {
      const entry = await registry.getByName(a.name!);
      if (!entry) {
        // eslint-disable-next-line no-console
        console.error(`daemons remove: unknown daemon "${a.name}"`);
        process.exit(1);
        return;
      }
      if (!a.yes) {
        const ok = await confirm(
          `Remove daemon "${a.name}"? (its token is revoked on the daemon, best-effort) [y/N] `,
        );
        if (!ok) {
          // eslint-disable-next-line no-console
          console.log('aborted');
          process.exit(0);
          return;
        }
      }
      const token = await tokens.get(entry.tokenStorageKey);
      const meta = await readTokenMeta(tokensDir, entry.tokenStorageKey);
      if (token && meta) {
        try {
          await daemonRequest(
            { url: entry.url, token },
            {
              method: 'DELETE',
              path: `/rc/tokens/${meta.tokenId}`,
              timeoutMs: 5000,
              insecure: a.insecure,
            },
          );
        } catch {
          // Best-effort per spec: the daemon may already be gone or the token
          // already revoked - the local entry still comes off.
          // eslint-disable-next-line no-console
          console.error(
            '(daemon unreachable or token already gone - local entry removed)',
          );
        }
      }
      await registry.remove(a.name!);
      await tokens.delete(entry.tokenStorageKey);
      await deleteTokenMeta(tokensDir, entry.tokenStorageKey);
      // eslint-disable-next-line no-console
      console.log(`removed ${a.name}`);
      process.exit(0);
    } else if (a.sub === 'set-default') {
      try {
        await registry.setDefault(a.name!);
      } catch (e) {
        // eslint-disable-next-line no-console
        console.error(`daemons set-default: ${(e as Error).message}`);
        process.exit(1);
        return;
      }
      // eslint-disable-next-line no-console
      console.log(`default daemon: ${a.name}`);
      process.exit(0);
    } else if (a.sub === 'health') {
      const entries = await registry.list();
      let targets = entries;
      if (!a.all && a.daemonName !== undefined) {
        const one = entries.find((e) => e.name === a.daemonName);
        if (!one) {
          // eslint-disable-next-line no-console
          console.error(`daemons health: unknown daemon "${a.daemonName}"`);
          process.exit(2);
          return;
        }
        targets = [one];
      } else if (!a.all && !a.daemonName) {
        const def = entries.find((e) => e.default) ?? entries[0];
        if (!def) {
          // eslint-disable-next-line no-console
          console.error('daemons health: no daemons registered');
          process.exit(1);
          return;
        }
        targets = [def];
      }
      let failed = false;
      for (const e of targets) {
        const started = Date.now();
        try {
          const res = await daemonRequest(
            { url: e.url },
            {
              method: 'GET',
              path: '/rc/health',
              timeoutMs: 5000,
              insecure: a.insecure,
            },
          );
          // eslint-disable-next-line no-console
          console.log(
            formatHealthLine(
              e.name,
              e.url,
              'ok',
              Date.now() - started,
              `HTTP ${res.status}`,
            ),
          );
        } catch (err) {
          failed = true;
          const detail =
            err instanceof DaemonHttpError
              ? `HTTP ${err.status}`
              : err instanceof Error
                ? err.message
                : String(err);
          // eslint-disable-next-line no-console
          console.log(
            formatHealthLine(
              e.name,
              e.url,
              err instanceof DaemonHttpError ? 'error' : 'unreachable',
              undefined,
              detail,
            ),
          );
        }
      }
      process.exit(failed ? 1 : 0);
    } else {
      // whoami
      const entries = await registry.list();
      const entry =
        a.daemonName !== undefined
          ? entries.find((e) => e.name === a.daemonName)
          : (entries.find((e) => e.default) ?? entries[0]);
      if (!entry) {
        // eslint-disable-next-line no-console
        console.error(
          a.daemonName
            ? `whoami: unknown daemon "${a.daemonName}"`
            : 'whoami: no daemons registered - add one: qwen-rc daemons add <name> <url>',
        );
        process.exit(2);
        return;
      }
      const token = await tokens.get(entry.tokenStorageKey);
      if (!token) {
        // eslint-disable-next-line no-console
        console.error(
          `whoami: no stored token for "${entry.name}" - pair first: qwen-rc daemons add ${entry.name} ${entry.url}`,
        );
        process.exit(1);
        return;
      }
      const target = { url: entry.url.replace(/\/+$/, ''), token };
      const meta = await readTokenMeta(tokensDir, entry.tokenStorageKey);
      // 1. Share tokens answer /rc/share/whoami (SHARE scope). A 401 here
      //    means the bearer itself was rejected (the token is dead) - a live
      //    non-share token gets 403/404 and falls through to the owner probe.
      try {
        const res = await daemonRequest(target, {
          method: 'GET',
          path: '/rc/share/whoami',
          insecure: a.insecure,
        });
        const body = res.json as Record<string, unknown>;
        const label =
          (typeof body['label'] === 'string' && body['label']) ||
          (typeof body['name'] === 'string' && body['name']) ||
          meta?.label ||
          entry.name;
        const scopes = Array.isArray(body['scopes'])
          ? body['scopes'].map(String)
          : (meta?.scopes ?? []);
        const expiresAt =
          typeof body['expiresAt'] === 'string' ? body['expiresAt'] : undefined;
        // eslint-disable-next-line no-console
        console.log(
          formatWhoami({ kind: 'share', name: label, scopes, expiresAt }),
        );
        process.exit(0);
        return;
      } catch (err) {
        if (err instanceof DaemonHttpError && err.status === 401) {
          // eslint-disable-next-line no-console
          console.log(formatWhoami({ kind: 'invalid', scopes: [] }));
          process.exit(1);
          return;
        }
        if (
          !(
            err instanceof DaemonHttpError &&
            (err.status === 403 || err.status === 404)
          )
        ) {
          throw err;
        }
      }
      // 2. Non-share: owner-class tokens can list /rc/tokens (metadata).
      if (meta) {
        // eslint-disable-next-line no-console
        console.log(
          formatWhoami({
            kind: 'owner',
            name: meta.label || entry.name,
            scopes: meta.scopes,
          }),
        );
        process.exit(0);
        return;
      }
      // 3. No recorded metadata: probe the owner listing to at least confirm
      //    the token is live.
      try {
        await daemonRequest(target, {
          method: 'GET',
          path: '/rc/tokens',
          insecure: a.insecure,
        });
        // eslint-disable-next-line no-console
        console.log(
          formatWhoami({ kind: 'owner', name: entry.name, scopes: ['owner'] }),
        );
      } catch (err) {
        if (err instanceof DaemonHttpError && err.status === 401) {
          // eslint-disable-next-line no-console
          console.log(formatWhoami({ kind: 'invalid', scopes: [] }));
          process.exit(1);
          return;
        }
        throw err;
      }
      process.exit(0);
    }
  })().catch((err: unknown) => {
    if (err instanceof DaemonUnreachableError) {
      // eslint-disable-next-line no-console
      console.error(`daemons: ${err.message}`);
    } else {
      // eslint-disable-next-line no-console
      console.error(`daemons: ${(err as Error).message}`);
    }
    process.exit(1);
  });
} else if (
  process.argv[2] === 'up' ||
  process.argv[2] === 'down' ||
  process.argv[2] === 'status'
) {
  // `qwen-rc up|down|status [--json] [--port <n>]` - the local launcher
  // (add-remote-peers-launcher): bring up (or tear down / report on) the
  // Tailscale + native-TLS + systemd --user gateway unit on this machine.
  // Daemon-free glue: all logic lives in ./launcher/orchestrator.js - this
  // branch only parses argv, wires the real exec boundary, and renders the
  // result as text or `--json`. `--json` carries connect metadata only - it
  // deliberately OMITS the one-time owner pairing code (see upJson below);
  // only the human-readable terminal path prints that code.
  void (async () => {
    const { up, down, status, upJson, formatUpHuman } = await import(
      './launcher/orchestrator.js'
    );
    const { realRunCommand } = await import('./launcher/exec.js');
    const { parseLauncherArgs } = await import('./launcher/args.js');
    let launcherArgs;
    try {
      launcherArgs = parseLauncherArgs(process.argv.slice(3));
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(
        `qwen-rc ${process.argv[2]}: ${(err as Error).message}\nusage: qwen-rc ${process.argv[2]} [--json]${process.argv[2] === 'up' ? ' [--port <n>]' : ''}`,
      );
      process.exit(2);
    }
    const wantJson = launcherArgs.json;
    // --port is `--port <n>` or `--port=<n>`; absent means the 8443 default.
    const port = launcherArgs.port ?? 8443;
    const deps = {
      run: realRunCommand,
      dir: join(homedir(), '.qwen', 'rc'),
      port,
      portExplicit: launcherArgs.port !== undefined,
      unit: 'qwen-rc-gateway',
      // PATH-independent self-invocation: [node, --max-old-space-size=<mb>,
      // this cli.js] so the systemd --user unit can exec qwen-rc even when it
      // isn't on PATH AND runs with a deliberate heap ceiling (#291).
      serveCmd: buildGatewayServeCmd(
        process.argv[0],
        process.argv[1],
        resolveGatewayHeapMb(process.env.QWEN_RC_GATEWAY_HEAP_MB),
      ),
    };
    const cmd = process.argv[2];
    if (cmd === 'up') {
      const r = await up(deps);
      if (wantJson) {
        // Deliberately NOT the raw UpResult: upJson() strips bootstrapCode -
        // a one-time OWNER credential - before it reaches this
        // machine-captured stream (e.g. the Electron/wsl.exe launcher path).
        // eslint-disable-next-line no-console
        console.log(JSON.stringify(upJson(r)));
      } else if (r.ok) {
        // eslint-disable-next-line no-console
        console.log(formatUpHuman(r));
      } else {
        // eslint-disable-next-line no-console
        console.error(`qwen-rc up: ${r.hint}`);
      }
      process.exit(r.ok ? 0 : 1);
    } else if (cmd === 'down') {
      const r = await down(deps);
      if (!r.ok) {
        // The unit is still running: do not claim "stopped".
        if (wantJson)
          console.log(JSON.stringify({ status: 'error', hint: r.hint })); // eslint-disable-line no-console
        else console.error(`qwen-rc down: ${r.hint}`); // eslint-disable-line no-console
        process.exit(1);
      }
      if (wantJson)
        console.log(JSON.stringify({ status: 'stopped' })); // eslint-disable-line no-console
      else console.log('qwen-rc: stopped'); // eslint-disable-line no-console
      process.exit(0);
    } else {
      const r = await status(deps);
      if (wantJson)
        console.log(JSON.stringify(r)); // eslint-disable-line no-console
      else console.log(r.running ? `running\n  ${r.url ?? ''}` : 'stopped'); // eslint-disable-line no-console
      process.exit(0);
    }
  })().catch((err) => {
    // eslint-disable-next-line no-console
    console.error(
      `qwen-rc ${process.argv[2]} failed: ${(err as Error).message}`,
    );
    process.exit(1);
  });
} else if (process.argv[2] === 'audit' && process.argv[3] === 'verify') {
  // `qwen-rc audit verify [--dir <path>]` -- walk all retained audit-*.log
  // files in the audit directory and verify the prevHash chain of each file.
  // Exits 0 when all chains are intact, 1 when any chain is broken (with a
  // human-readable report on stdout), 2 on a usage error. Daemon-free and
  // read-only: the verify pass never modifies any file.
  let auditDir: string;
  try {
    auditDir =
      parseAuditVerifyArgs(process.argv.slice(4)).dir ??
      join(homedir(), '.qwen', 'rc');
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(
      `audit verify: ${(err as Error).message}\nusage: qwen-rc audit verify [--dir <path>]`,
    );
    process.exit(2);
  }
  // A directory that is not there has nothing to verify; reporting OK for it
  // (as verifyChain does for a library caller) made a typo'd --dir look like a
  // passing tamper check.
  if (!existsSync(auditDir) || !statSync(auditDir).isDirectory()) {
    // eslint-disable-next-line no-console
    console.error(`audit verify: not a directory: ${auditDir}`);
    process.exit(2);
  }
  const result = AuditLog.verifyChain(auditDir);
  if (result.ok) {
    // eslint-disable-next-line no-console
    console.log(
      `audit verify: OK (${result.filesChecked} file(s) checked, directory: ${auditDir})`,
    );
    process.exit(0);
  } else {
    // eslint-disable-next-line no-console
    console.error(
      `audit verify: FAILED - ${result.failures.length} broken chain(s):`,
    );
    for (const { file, line } of result.failures) {
      // eslint-disable-next-line no-console
      console.error(`  ${file}:${line}`);
    }
    process.exit(1);
  }
} else if (isRunAsCli(process.argv[1], import.meta.url)) {
  // Nothing above claimed argv: bare `qwen-rc`, `help`, `--version`, a typo, or
  // a command missing its subcommand (`policy`, `audit`). It used to fall off
  // the end and exit 0 silently, so a typo'd tamper check looked like success.
  // Only when run as the CLI: index.ts imports this module as a library.
  const action = resolveTopLevel(process.argv[2], process.argv[3]);
  if (action.kind === 'help') {
    // eslint-disable-next-line no-console
    console.log(USAGE_TEXT);
    process.exit(0);
  } else if (action.kind === 'version') {
    const pkg = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { version: string };
    // eslint-disable-next-line no-console
    console.log(pkg.version);
    process.exit(0);
  } else {
    // eslint-disable-next-line no-console
    console.error(`qwen-rc: ${action.message}\n\n${USAGE_TEXT}`);
    process.exit(2);
  }
}
