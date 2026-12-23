/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { DaemonSessionSummary } from '@qwen-code/sdk';
import type { DaemonRewindSnapshotInfo } from '@qwen-code/sdk/daemon';
import { gateJsonBody } from '../routes/sessionAttachments.js';

/**
 * The five media types the daemon's attachment store treats as images
 * (`packages/acp-bridge/src/sessionAttachments.ts:26-32`, membership tested by
 * `isSupportedImageMimeType` at :263). The store uses this set rather than an
 * `image/` prefix to choose a reference's `type`, so an `image/tiff` upload
 * comes back as a `resource`. Restated here because that predicate is not
 * exported and rc-gateway has no acp-bridge dependency.
 */
const STUB_SUPPORTED_IMAGE_MIME_TYPES = new Set([
  'image/bmp',
  'image/gif',
  'image/jpeg',
  'image/png',
  'image/webp',
]);

/** #123: what GET /file answers for any path the stub has not written. */
const STUB_FILE_TEXT = '# hello\n';
/** #123: the fixed mtime GET /stat reports (2026-01-01T00:00:00Z). */
const STUB_FILE_MTIME_MS = 1767225600000;

/** The daemon's content hash: `sha256:` and the hex digest of the UTF-8. */
function stubContentHash(text: string): string {
  return `sha256:${createHash('sha256').update(text, 'utf-8').digest('hex')}`;
}

/** The daemon's fs refusal envelope (sendFsError, workspace-file-read.ts). */
function stubFsError(
  errorKind: string,
  error: string,
  status: number,
): { errorKind: string; error: string; status: number } {
  return { errorKind, error, status };
}

export interface StubDaemon {
  baseUrl: string;
  /** Last-Event-ID header value seen on the most recent /events request. */
  lastEventIdHeader: string | undefined;
  /** True once an /events request socket closed before the stub ended it. */
  eventsAbortedByClient: boolean;
  /** Session id passed to the most recent DELETE /session/:id request. */
  lastEndedSessionId: string | undefined;
  /** Session id passed to the most recent POST /session/:id/cancel request. */
  lastCancelledSessionId: string | undefined;
  /** How many POST /session/:id/cancel requests have arrived. */
  cancelCount: number;
  /** Number of POST /session calls the stub has served. */
  createdSessionCount: number;
  /** Body of the most recent POST /session request. */
  lastCreateSessionBody: unknown;
  /** Body of the most recent POST /session/:id/resume request. */
  lastResumeSessionBody: unknown;
  /** Body of the most recent POST /session/:id/load request. */
  lastLoadSessionBody: unknown;
  /** Body of the most recent POST /session/:id/prompt request. */
  lastPromptBody: unknown;
  /** Body of the most recent POST /session/:id/rewind request. */
  lastRewindBody: unknown;
  /** Body of the most recent POST /session/:id/approval-mode request. */
  lastApprovalModeBody: unknown;
  /** Body of the most recent PATCH /session/:id/metadata request. */
  lastMetadataBody: unknown;
  /**
   * `{ requestId, response }` captured from the most recent
   * POST /session/:id/permission/:requestId request. Lets a test assert
   * which vote the review permission bridge actually sent upstream.
   */
  lastRespondedPermission: { requestId: string; response: unknown } | undefined;
  /**
   * Start/end wall-clock timestamps (ms, `Date.now()`) for every
   * POST /session/:id/prompt call the stub has served, in completion order.
   * Lets a test assert non-overlap ("call B started after call A ended") to
   * prove per-session prompt serialization without relying on fragile
   * fixed-delay timing assumptions.
   */
  promptCallLog: Array<{
    sessionId: string;
    startedAt: number;
    endedAt: number;
  }>;
  /** Body of the most recent POST /workspace/permissions request. */
  lastPermissionRulesBody: unknown;
  /** Body of the most recent POST /workspace/trust/request request. */
  lastTrustRequestBody: unknown;
  /** Number of POST /workspace/trust/grant requests received (#333). */
  trustGrantCount: number;
  /**
   * Body of the most recent POST /workspace/settings request - captures
   * `mcpServerMutation` so MCP server tests can assert the operation/name
   * without inspecting the raw value.
   */
  lastSetSettingBody: unknown;
  /** Every POST /workspace/settings body, in order (#141: one write, not two). */
  setSettingBodies: unknown[];
  /** Query of the most recent DELETE /workspace/settings request (#330). */
  lastUnsetSettingQuery: Record<string, unknown> | undefined;
  /** Body of the most recent POST /workspace/tools/:name/enable request. */
  lastToolToggleBody: unknown;
  /**
   * `toolName` of the most recent POST /workspace/tools/:name/enable
   * request, so per-name `toolToggleResult`/`toolToggleStatus` opts can
   * target a specific tool.
   */
  lastToolToggleName: string | undefined;
  /** Body of the most recent POST /workspace/mcp/reload request. */
  lastMcpReloadBody: unknown;
  /** Most recent GET /workspace/mcp/:server/tools serverName. */
  lastMcpToolsServer: string | undefined;
  /** Most recent GET /workspace/mcp/:server/resources serverName. */
  lastMcpResourcesServer: string | undefined;
  /** Count of POST /workspace/mcp/initialize requests. */
  mcpInitializeCalls: number;
  /** Most recent POST /workspace/mcp/:server/restart request details. */
  lastMcpRestart:
    | { server: string; entryIndex?: string }
    | undefined;
  /** Most recent POST /workspace/mcp/:server/:action request details. */
  lastMcpManage:
    | { server: string; action: string }
    | undefined;
  /** Most recent durable MCP config enable/disable request details. */
  lastMcpConfigToggle:
    | { scope: 'workspace' | 'user'; server: string; action: string; workspace?: string }
    | undefined;
  /** Query of the most recent GET /usage/dashboard request. */
  lastUsageDashboardQuery: Record<string, unknown> | undefined;
  /** Query the most recent GET /list request carried. */
  lastListQuery: Record<string, unknown> | undefined;
  /** Query the most recent GET /glob request carried. */
  lastGlobQuery: Record<string, unknown> | undefined;
  /**
   * Query the most recent GET /workspace/memory request carried. Recorded so
   * a test can prove the gateway never forwards a content flag, whatever the
   * caller sent it: see routes/workspaceContext.ts.
   */
  lastMemoryQuery: Record<string, unknown> | undefined;
  /** Query the most recent GET /file request carried. */
  lastFileQuery: Record<string, unknown> | undefined;
  /** Query the most recent GET /file/bytes request carried. */
  lastFileBytesQuery: Record<string, unknown> | undefined;
  /** #123: query the most recent GET /stat carried. */
  lastStatQuery: Record<string, unknown> | undefined;
  /** #123: body the most recent POST /file/write carried. */
  lastFileWrite: Record<string, unknown> | undefined;
  /** #123: every body POST /workspace/memory carried, in order. */
  memoryWrites: Array<Record<string, unknown>>;
  /** #123: how many POST /workspace/reload requests have arrived. */
  reloadCount: number;
  /** #123: body the most recent POST /workspace/reload carried. */
  lastReloadBody: unknown;
  /** #123: body the most recent POST /file/edit carried. */
  lastFileEdit: Record<string, unknown> | undefined;
  /** #123: what the most recent POST /file/upload carried. */
  lastFileUpload:
    | { path: unknown; contentType: string | undefined; byteLength: number }
    | undefined;
  /** #123: the decoded workspace selector and path of the most recent
   * POST /workspaces/:workspace/file/delete. */
  lastFileDelete: { workspace: string; path: unknown } | undefined;
  /**
   * #123: the files this stub has written (path -> text), by write, edit or
   * upload. GET /file and GET /stat answer from here first, so a write is
   * read back, and a test can change a file under a reader the way another
   * client would, to drive a stale save.
   */
  workspaceFiles: Map<string, string>;
  /** #123 (directories): the decoded workspace selector and path of the most
   * recent POST /workspaces/:workspace/directory/create. */
  lastDirectoryCreate: { workspace: string; path: unknown } | undefined;
  /** #123 (directories): same, for directory/delete. */
  lastDirectoryDelete: { workspace: string; path: unknown } | undefined;
  /**
   * #123 (directories): the stub's tree, workspace-relative path -> 'dir' or
   * a file's size in bytes. Seeded from `workspaceTree`, changed by the
   * directory routes, and read by GET /list and GET /stat.
   */
  workspaceTree: Map<string, 'dir' | number>;
  /**
   * Query the most recent GET /session/:id/transcript request carried. The
   * gateway relays the caller's paging parameters untouched, so a test can
   * only prove that by reading what actually arrived here.
   */
  lastTranscriptQuery: Record<string, unknown> | undefined;
  /**
   * Query the most recent GET /session/:id/turn-index request carried. Same
   * reason as the transcript one: the gateway relays the paging parameters
   * untouched, so a test can only prove that by reading what arrived here.
   */
  lastTurnIndexQuery: Record<string, unknown> | undefined;
  /** How many GET /session/:id/turns/current requests have arrived (#131). */
  currentTurnReads: number;
  /**
   * Session id the most recent POST /session/:id/recap carried. The gateway
   * is supposed to carry the watched id through to the daemon, and only what
   * arrived here can prove that it did.
   */
  lastRecapSessionId: string | undefined;
  /**
   * Session id and question the most recent POST /session/:id/btw carried.
   * The gateway is meant to forward the watched id and the caller's own
   * words, and only what arrived here can prove it did rather than sent
   * something else.
   */
  lastBtwSessionId: string | undefined;
  lastBtwQuestion: string | undefined;
  /**
   * Session id and body the most recent POST /session/:id/worktree-reset
   * carried. A transfer is the one relay whose request id and response id
   * legitimately differ, so a test can only prove the gateway relayed the
   * replacement rather than echoed the request by reading both here and in
   * the route's response.
   */
  lastWorktreeReset: { sessionId: string; body: unknown } | undefined;
  /**
   * Every POST /session/:id/detach that arrived here, in order, with the
   * client id it named. The gateway is meant to release the registration the
   * transfer mints inside the same request that made it, so the count and the
   * id are the whole proof: one call, naming the minted id, not the
   * superseded one.
   */
  detachCalls: Array<{ sessionId: string; clientId: string | undefined }>;
  /** Session id the most recent GET /session/:id/stats carried. */
  lastStatsSessionId: string | undefined;
  /** Session id the most recent GET /session/:id/resources carried. */
  lastResourcesSessionId: string | undefined;
  /** What the most recent POST /session/:id/attachments carried. */
  lastAttachmentUpload:
    | {
        name: unknown;
        contentType: string | undefined;
        byteLength: number;
      }
    | undefined;
  /** Session id of the most recent GET /session/:id/attachments. */
  lastAttachmentListSessionId: string | undefined;
  /** What the most recent GET .../attachments/:attachmentId carried. */
  lastAttachmentRead: { sessionId: string; attachmentId: string } | undefined;
  /** What the most recent DELETE .../attachments/:attachmentId carried. */
  lastAttachmentRemove: { sessionId: string; attachmentId: string } | undefined;
  /** Session id of the most recent GET /session/:id/pending-prompts. */
  lastPendingPromptsSessionId: string | undefined;
  /** What the most recent DELETE /session/:id/pending-prompts/:promptId carried. */
  lastPendingPromptRemove: { sessionId: string; promptId: string } | undefined;
  /** Session id of the most recent GET /session/:id/mid-turn-messages. */
  lastMidTurnMessagesSessionId: string | undefined;
  /** What the most recent DELETE /session/:id/mid-turn-messages/:messageId carried. */
  lastMidTurnMessageRemove:
    | { sessionId: string; messageId: string }
    | undefined;
  /** What the most recent POST /session/:id/mid-turn-message carried. The
   * `message` is recorded so a test can assert what reached the daemon; it is
   * stub state, never an audit row. */
  lastEnqueueMidTurnMessage:
    | { sessionId: string; message: string; messageId?: string }
    | undefined;
  /** Session id of the most recent POST .../mid-turn-messages/send-now. */
  lastSendMidTurnMessagesNowSessionId: string | undefined;
  /** Workspace the most recent GET .../sessions/live-state named, decoded. */
  lastLiveStateWorkspace: string | undefined;
  /** #110: session id of the most recent GET /session/:id/agents. */
  lastAgentsSessionId: string | undefined;
  /** #110: how many GET /session/:id/agents reads arrived. */
  agentsReadCount: number;
  /** #110: the query of the most recent GET /session/:id/agent-trace. */
  lastAgentTraceQuery: Record<string, unknown> | undefined;
  /** #110: what the most recent GET .../saved-workflows/:name named. */
  lastSavedWorkflow: { sessionId: string; name: string } | undefined;
  /**
   * #110: the query of every GET /session/:id/tasks, in order. Whether the
   * gateway opted in to workflow rows is `includeWorkflows` here.
   */
  tasksQueries: Array<Record<string, unknown>>;
  /** #110: every GET /session/:id/tasks/:taskId/output, in order. */
  taskOutputQueries: Array<{
    sessionId: string;
    taskId: string;
    query: Record<string, unknown>;
  }>;
  /** #110: every POST .../tasks/:taskId/cancel, in order, with its body. */
  taskCancels: Array<{ sessionId: string; taskId: string; body: unknown }>;
  /** #110: every POST .../tasks/:taskId/workflow-action, in order. */
  workflowActions: Array<{ sessionId: string; taskId: string; body: unknown }>;
  /** Every POST .../subagents/:subagentRef/message, in order. */
  subagentMessages: Array<{
    sessionId: string;
    subagentRef: string;
    message: string;
  }>;
  /** #267: every POST .../subagents/:subagentRef/pause, in order. */
  subagentPauses: Array<{
    sessionId: string;
    subagentRef: string;
  }>;
  /** #267: every POST .../subagents/:subagentRef/resume, in order. */
  subagentResumes: Array<{
    sessionId: string;
    subagentRef: string;
    message?: string;
  }>;
  /** #267: every POST .../subagents/:subagentRef/abandon, in order. */
  subagentAbandons: Array<{
    sessionId: string;
    subagentRef: string;
  }>;
  /** #132: every POST /sessions/catalog body, in order. */
  catalogRequests: unknown[];
  /**
   * #110: every GET, POST and DELETE on /session/:id/sources, in order, with
   * the `X-Qwen-Client-Id` it carried (the daemon refuses a mutation without
   * a session-bound one).
   */
  sourceCalls: Array<{
    method: string;
    sessionId: string;
    clientId: string | undefined;
    body?: unknown;
    sourceId?: string;
  }>;
  /**
   * #128: every POST and DELETE on /session/:id/artifacts, in order, with the
   * `X-Qwen-Client-Id` it carried (the daemon refuses a mutation without a
   * session-bound one, with `stampClientIds`, as the sources writes are held).
   */
  artifactMutationCalls: Array<{
    method: string;
    sessionId: string;
    clientId: string | undefined;
    body?: unknown;
    artifactId?: string;
  }>;
  /**
   * The last artifact list and snapshot read the stub answered. The getters
   * were returned without being declared here, so a test that read them did
   * not typecheck.
   */
  lastArtifactListSessionId: string | undefined;
  lastArtifactContent: { sessionId: string; artifactId: string } | undefined;
  /** #110: every PATCH /session/:id/organization body, in order. */
  organizationCalls: Array<{ sessionId: string; body: unknown }>;
  /** #110: every POST /workspace/:id/session-groups, in order. */
  groupCreates: Array<{ workspace: string; body: unknown }>;
  /** #135: every request to the three goal routes, in order. */
  goalCalls: Array<{
    method: string;
    path: string;
    sessionId: string;
    body?: unknown;
  }>;
  /** #135: the session ids GET /session/:id/hooks was asked for, in order. */
  hooksCalls: string[];
  close: () => Promise<void>;
  /**
   * Simulate a hard daemon crash: immediately destroy all open connections
   * (including live SSE streams) and then close the listener. Unlike
   * `close()`, this never hangs with open sockets (add-mid-turn-recovery
   * §8: "server close + synthetic onExit").
   */
  crash: () => Promise<void>;
}

export interface StubDaemonOptions {
  /**
   * Frames to emit on /session/:id/events, as {id, type, data}. `_meta` is
   * optional and emitted verbatim when set, so a test can drive the fields the
   * real EventBus stamps (`serverTimestamp`, `usage`) and assert the relay
   * preserves them.
   */
  frames?: Array<{
    id: number;
    type: string;
    data: unknown;
    _meta?: Record<string, unknown>;
  }>;
  /**
   * Extra frames emitted on /session/:id/events immediately after `frames`,
   * for tests that want to script permission-request notifications a
   * `subscribeEvents` consumer (e.g. the review permission bridge, which
   * subscribes with `lastEventId: 0` and expects a full replay) will see.
   * Ids are assigned sequentially continuing on from `frames` - so with the
   * default two `frames`, the first `permissionFrames` entry lands at id 3.
   * Pass `frames: []` alongside this if a test needs the replay to contain
   * only the scripted permission frames.
   */
  permissionFrames?: Array<{ type: string; data: unknown }>;
  /** When set, /events responds with this status instead of streaming. */
  eventsStatus?: number;
  /**
   * Keep the SSE response open for this many ms after emitting frames
   * (instead of ending immediately). Lets a test disconnect mid-stream and
   * observe that the upstream subscription was aborted.
   */
  holdOpenMs?: number;
  /**
   * While `holdOpenMs` keeps `/session/:id/events` open, emit one synthetic
   * `session_update` SSE frame every `liveFrameIntervalMs` (#244). Lets a
   * test drive a chattering 202 turn that continuously resets a quiet-period
   * silence window until the absolute ceiling ends it.
   */
  liveFrameIntervalMs?: number;
  /** Status for POST /session/:id/permission/:requestId (default 200 = accepted). */
  permissionStatus?: number;
  /** Status for POST /session/:id/prompt (default 200). */
  promptStatus?: number;
  /**
   * Answer POST /session/:id/prompt with the daemon's non-blocking 202
   * envelope (`{ promptId, lastEventId }`) instead of the legacy blocking 200.
   * The SDK's `prompt()` then subscribes to /events and waits for the matching
   * `turn_complete`, and, when its AbortSignal fires, sends a cancel. Pair with
   * `frames: []` and `holdOpenMs` so the turn stays open.
   */
  promptAccepts?: boolean;
  /** stopReason returned by POST /session/:id/prompt on success (default 'end_turn'). */
  promptStopReason?: string;
  /**
   * Artificial delay (ms) before the stub daemon responds to a prompt POST.
   * Lets tests drive queue-wait and prompt-execution timeout scenarios without
   * real timing dependencies in the production code path.
   */
  promptDelayMs?: number;
  /** workspaceCwd reported by GET /capabilities (default '/stub/workspace'). */
  workspaceCwd?: string;
  /**
   * Sessions returned by GET /workspace/:cwd/sessions (default []). Read live
   * per-request, so a test can mutate the passed array (e.g. `sessions.length=0`)
   * and have the next poll tick observe the change.
   */
  sessions?: DaemonSessionSummary[];
  /** Status for GET /capabilities (default 200). Non-200 → { error }. */
  capabilitiesStatus?: number;
  /**
   * The `features` list GET /capabilities advertises (default: none). The page
   * gates whole panels on these tags - index.html reads `workspace_file_read`
   * before it will even show the file browser - so a scenario that drives such
   * a panel has to advertise the tag. Left empty, the panel stays hidden and
   * the scenario would assert against markup no user can reach.
   */
  capabilitiesFeatures?: string[];
  /**
   * Status for DELETE /session/:id (default 204). The "success" statuses
   * (200/204) respond 204 (the SDK's closeSession accepts 204/404); any other
   * value is returned verbatim as an error.
   */
  endSessionStatus?: number;
  /**
   * Status for POST /session/:id/cancel (default 204). The SDK's `cancel`
   * resolves on any ok status and on 204; anything else throws.
   */
  cancelSessionStatus?: number;
  /** Status for POST /session/:id/rewind (default 200). */
  rewindStatus?: number;
  /**
   * Response body for POST /session/:id/rewind on success. Defaults to
   * `{ rewound: true, targetTurnIndex: 0, filesChanged: [], filesFailed: [] }`.
   */
  rewindResult?: {
    rewound: boolean;
    targetTurnIndex: number;
    filesChanged: string[];
    filesFailed: string[];
  };
  /**
   * Snapshots served by GET /session/:id/rewind/snapshots (default []). The
   * SDK's `daemon.getRewindSnapshots(sessionId)` hits this route; the
   * gateway's rewind route maps a resolved `toTurn` onto
   * `snapshots.find(s => s.turnIndex === toTurn).promptId`.
   */
  rewindSnapshots?: DaemonRewindSnapshotInfo[];
  /** Status for POST /session/:id/approval-mode (default 200). */
  approvalModeStatus?: number;
  /**
   * Response body for POST /session/:id/approval-mode on success. Defaults to
   * `{ sessionId, mode, previous, persisted }` so a test that doesn't care
   * about the exact value still gets one that's consistent with what it sent.
   */
  approvalModeResult?: {
    sessionId?: string;
    mode: string;
    previous: string;
    persisted: boolean;
  };
  /** JSON body to return on a non-200 approval-mode response. */
  approvalModeBody?: unknown;
  /** Status for PATCH /session/:id/metadata (default 200). */
  metadataStatus?: number;
  /**
   * Response body for PATCH /session/:id/metadata on success. Defaults to
   * `{ displayName: req.body.displayName }`, which is the daemon echoing what
   * it was sent. Set this to a DIFFERENT name to prove a gateway route reports
   * the daemon's verdict rather than its own request.
   */
  metadataResult?: { displayName?: string; prs?: unknown[] };
  /** JSON body to return on a non-200 PATCH /session/:id/metadata response. */
  metadataBody?: unknown;
  /** Status for POST /session/:id/model (default 200). */
  setModelStatus?: number;
  /**
   * #113: when true, POST /session/:id/prompt pushes user_message_chunk,
   * agent_message_chunk, and turn_complete frames onto every open
   * /session/:id/events stream for that session and appends them to replay
   * history.
   */
  promptBroadcastsEvents?: boolean;
  /** #113: custom reply text for `promptBroadcastsEvents` (defaults to `ack: <prompt>`). */
  promptReplyText?: string;
  /**
   * Response body for POST /session/:id/model on success. Defaults to
   * `{ modelId: req.body.modelId }` so a test that doesn't care about the
   * exact value still gets one consistent with what it sent.
   */
  setModelResult?: Record<string, unknown>;
  /** JSON body to return on a non-200 POST /session/:id/model response. */
  setModelBody?: unknown;
  /** Status for POST /session (default 200). Non-200 → { error }. */
  createSessionStatus?: number;
  /**
   * Mints the sessionId returned by POST /session (default
   * `(n) => 'stub-agent-${n}'`). Tests that route the minted id through a
   * gateway route that enforces `isValidSessionId` (e.g. the events route)
   * must supply a mint returning a 32-36 char hex/dash id.
   */
  createSessionId?: (n: number) => string;
  /** Status for POST /session/:id/resume (default 200). Non-200 → { error }. */
  resumeSessionStatus?: number;
  /** Status for POST /session/:id/load (default 200). Non-200 → { error }. */
  loadSessionStatus?: number;
  /**
   * Skills reported by GET /session/:id/supported-commands, the route the
   * SDK's `daemon.sessionSupportedCommands(sessionId)` hits (default
   * `['review']`).
   */
  supportedSkills?: string[];
  /**
   * Commands reported by GET /session/:id/supported-commands (default `[]`).
   * Each entry is a `DaemonAvailableCommand` (`name`, optional `description`,
   * `input`, `_meta`). A test that exercises the Commands panel's session rows
   * or the invoke route's membership guard sets this, since the default empty
   * list advertises nothing.
   */
  supportedCommands?: unknown[];
  /**
   * Status for GET /session/:id/supported-commands (default 200). Non-200 makes
   * the list read fail, which is how a test drives the invoke route's
   * fail-closed path.
   */
  supportedCommandsStatus?: number;
  /** Status for GET /session/:id/context (default 200). Non-200 → { error }. */
  contextStatusCode?: number;
  /** Full body to return from GET /session/:id/context (overrides the default). */
  contextStatus?: unknown;
  /** Status for GET /session/:id/context-usage (default 200). Non-200 → { error }. */
  contextUsageStatusCode?: number;
  /**
   * Full body to return from GET /session/:id/context-usage (overrides the
   * default). The default reports a real fill against a 262144-token window.
   */
  contextUsageStatus?: unknown;
  /** Status for GET /session/:id/export (default 200). Non-200 → { error }. */
  exportStatusCode?: number;
  /**
   * Body for GET /session/:id/export (default a short markdown document). The
   * daemon serves this route as raw file bytes, so the stub sends a string
   * rather than a JSON body.
   */
  exportContent?: string;
  /**
   * Status for GET /session/:id/transcript (default 200). Non-200 makes the
   * page read fail, which is how a test proves the gateway relays the daemon's
   * paging refusal instead of laundering it into a 502.
   */
  transcriptStatusCode?: number;
  /** Full body for GET /session/:id/transcript (overrides the default page). */
  transcriptPage?: unknown;
  /**
   * Status for GET /session/:id/turn-index (default 200). Non-200 makes the
   * read fail, which is how a test proves the gateway relays the daemon's
   * paging refusal instead of laundering it into a 502.
   */
  turnIndexStatusCode?: number;
  /** Full body for GET /session/:id/turn-index (overrides the default page). */
  turnIndexPage?: unknown;
  /**
   * Body for GET /session/:id/turns/current (#131), a daemon `BridgeTurnStatus`.
   * A function is called on every read, so a scenario can stamp `startedAt`
   * relative to the moment of the read rather than the moment it was written.
   * Left unset the stub answers `{ sessionId, state: 'idle' }`, which is what a
   * daemon answers for a session that has never run a turn.
   */
  currentTurn?: unknown;
  /**
   * Status for GET /session/:id/turns/current (default 200). A 404 with no
   * `code` is how a daemon from before the route answers.
   */
  currentTurnStatusCode?: number;
  /**
   * Status for POST /session/:id/recap (default 200). A 404 is how a daemon
   * from before the recap route answers a request for it, which is the one
   * failure the gateway must not report as a missing conversation.
   */
  recapStatusCode?: number;
  /** Full body for POST /session/:id/recap (overrides the default pair). */
  recapResult?: unknown;
  /**
   * Status for POST /session/:id/btw (default 200). Two different 404s matter
   * here and they mean opposite things, so the stub can produce both: a bare
   * 404 is how a daemon from before the btw route answers, and a 404 carrying
   * { code: 'session_not_found' } is how the daemon's own session guard
   * answers for an id it cannot resolve or an owning workspace that is mid
   * drain. Pair with btwResult to choose which.
   */
  btwStatusCode?: number;
  /** Full body for POST /session/:id/btw (overrides the default pair). */
  btwResult?: unknown;
  /**
   * Status for POST /session/:id/worktree-reset (default 200). The 409 family
   * matters most and the stub cannot guess which one a scenario wants, because
   * the gateway gives each of { worktree_reset_unsupported,
   * worktree_reset_active, worktree_reset_invalid_state } different copy: a
   * retry helps one and never helps another. Supply the code through
   * worktreeResetResult.
   */
  worktreeResetStatusCode?: number;
  /**
   * Full body for POST /session/:id/worktree-reset. The default mints a new
   * session id AND an owner-style client id, which is what a fresh transfer
   * returns and the case the gateway must release. A scenario wanting the
   * idempotent resume of a committed transfer - same id back, no client id,
   * nothing to release - supplies it here.
   */
  worktreeResetResult?: unknown;
  /** Status for POST /session/:id/detach (default 204). */
  detachStatusCode?: number;
  /** Status for GET /session/:id/stats (default 200). Non-200 -> { error }. */
  statsStatusCode?: number;
  /**
   * Full body for GET /session/:id/stats (overrides the default roll-up). A
   * scenario that asserts the page draws nothing for an absent field sets
   * this, because the default body has every optional block present.
   */
  statsResult?: unknown;
  /** Status for GET /session/:id/resources (default 200). */
  resourcesStatusCode?: number;
  /**
   * Full body for GET /session/:id/resources (overrides the default). A
   * scenario that asserts what a reader is shown has to supply its own
   * payload, or it is checking the two names this file invented.
   */
  resourcesResult?: unknown;
  /** Status for GET /session/:id/artifacts (default 200). */
  artifactListStatus?: number;
  /**
   * Full body for GET /session/:id/artifacts (overrides the default envelope).
   * A scenario that asserts an unknown kind still reaches the page sets this,
   * because the default envelope holds only kinds this repo has named.
   */
  artifactListResult?: unknown;
  /** Status for GET /session/:id/artifacts/:artifactId/content (default 200). */
  artifactContentStatus?: number;
  /** JSON body for a non-200 content read (default the daemon's own pair). */
  artifactContentErrorBody?: unknown;
  /** Body the content read serves on success. Defaults to a saved snapshot. */
  artifactContentBody?: string;
  /** Status for GET /session/:id/status (default 200). Non-200 → { error }. */
  sessionStatusCode?: number;
  /**
   * Full body to return from GET /session/:id/status (overrides the default
   * minimal summary). Read live per request, so a test can mutate
   * `pendingInteractions` and have the next poll observe the change.
   */
  sessionStatus?: unknown;
  /**
   * Status for GET /workspace/permissions (default 200). Non-200 →
   * `workspacePermissionsErrorBody ?? { error, code }`.
   */
  workspacePermissionsStatus?: number;
  /** Full body for GET /workspace/permissions (overrides the default v:1 shape). */
  workspacePermissionsResult?: unknown;
  /** JSON body to return on a non-200 GET /workspace/permissions response. */
  workspacePermissionsErrorBody?: unknown;
  /**
   * Status for POST /workspace/permissions (default 200). Non-200 →
   * `workspacePermissionsErrorBody ?? { error, code }`.
   */
  setPermissionRulesStatus?: number;
  /**
   * Full body for POST /workspace/permissions on success (overrides the
   * default echo shape).
   */
  setPermissionRulesResult?: unknown;
  /** Status for GET /workspace/trust (default 200). Non-200 → { error, code }. */
  workspaceTrustStatus?: number;
  /**
   * Full body for GET /workspace/trust. When omitted the stub derives it
   * from `?statusVersion=2`: v:2 when requested, v:1 otherwise.
   */
  workspaceTrustResult?: unknown;
  /**
   * Status for POST /workspace/trust/request (default 202 - the daemon
   * accepts the request and reconciles asynchronously). Non-202 →
   * `trustRequestErrorBody ?? { error }`.
   */
  trustRequestStatus?: number;
  /** Full body for POST /workspace/trust/request on success. */
  trustRequestResult?: unknown;
  /** JSON body to return on a non-202 POST /workspace/trust/request response. */
  trustRequestErrorBody?: unknown;
  /** Status for POST /workspace/trust/grant (default 200). */
  trustGrantStatus?: number;
  /** Full body for POST /workspace/trust/grant on success. */
  trustGrantResult?: unknown;
  /** JSON body to return on a non-200 POST /workspace/trust/grant response. */
  trustGrantErrorBody?: unknown;
  /** Status for GET /workspace/env (default 200). Non-200 → { error }. */
  workspaceEnvStatus?: number;
  /** Full body for GET /workspace/env (overrides the default v:1 shape). */
  workspaceEnvResult?: unknown;
  /** Status for GET /workspace/preflight (default 200). Non-200 → { error }. */
  workspacePreflightStatus?: number;
  /** Full body for GET /workspace/preflight (overrides the default v:1). */
  workspacePreflightResult?: unknown;
  /** Status for GET /workspace/skills (default 200). Non-200 → { error }. */
  workspaceSkillsStatus?: number;
  /** Full body for GET /workspace/skills (overrides the default v:1 shape). */
  workspaceSkillsResult?: unknown;
  /** Status for GET /workspace/providers (default 200). Non-200 → { error }. */
  workspaceProvidersStatus?: number;
  /** Full body for GET /workspace/providers (overrides the default v:1). */
  workspaceProvidersResult?: unknown;
  /** Status for GET /workspace/hooks (default 200). Non-200 → { error }. */
  workspaceHooksStatus?: number;
  /** Full body for GET /workspace/hooks (overrides the default v:1 shape). */
  workspaceHooksResult?: unknown;
  /** Status for GET /workspace/memory (default 200). Non-200 -> { error }. */
  workspaceMemoryStatus?: number;
  /** Full body for GET /workspace/memory (overrides the default v:1 shape). */
  workspaceMemoryResult?: unknown;
  /** Status for GET /workspace/agents (default 200). Non-200 -> { error }. */
  workspaceAgentsStatus?: number;
  /** Full body for GET /workspace/agents (overrides the default v:1 shape). */
  workspaceAgentsResult?: unknown;
  /** Status for GET /workspace/settings (default 200). Non-200 → { error }. */
  workspaceSettingsStatus?: number;
  /** Full body for GET /workspace/settings (overrides the default v:1 shape). */
  workspaceSettingsResult?: unknown;
  /**
   * Status for POST /workspace/settings (default 200). Non-200 →
   * `setWorkspaceSettingBody ?? { error, code }`.
   */
  setWorkspaceSettingStatus?: number;
  /** JSON body to return on a non-200 POST /workspace/settings response. */
  setWorkspaceSettingBody?: unknown;
  /** Full body for POST /workspace/settings on success (per-tool or global). */
  setWorkspaceSettingResult?: unknown;
  /** Status for DELETE /workspace/settings (default 200). */
  unsetWorkspaceSettingStatus?: number;
  /** JSON body to return on a non-200 DELETE /workspace/settings response. */
  unsetWorkspaceSettingBody?: unknown;
  /** Full body for DELETE /workspace/settings on success. */
  unsetWorkspaceSettingResult?: unknown;
  /**
   * Status for POST /workspace/tools/:name/enable (default 200). Per-tool
   * override via `toolToggleStatusByName` (name-keyed). Non-200 →
   * `toolToggleBody ?? { error, code }`.
   */
  toolToggleStatus?: number;
  /** Per-tool status override, keyed by tool name (wins over toolToggleStatus). */
  toolToggleStatusByName?: Record<string, number>;
  /** Full body for POST /workspace/tools/:name/enable on success. */
  toolToggleResult?: { toolName: string; enabled: boolean };
  /** JSON body to return on a non-200 tool-toggle response. */
  toolToggleBody?: unknown;
  /** Status for GET /workspace/tools/catalog (default 200). Non-200 → error body. */
  workspaceToolsStatus?: number;
  /** JSON body to return on a non-200 GET /workspace/tools/catalog response. */
  workspaceToolsErrorBody?: unknown;
  /** Full body for GET /workspace/tools/catalog (overrides the default v:1 shape). */
  workspaceToolsResult?: unknown;
  /** Status for GET /workspace/mcp (default 200). Non-200 → { error }. */
  workspaceMcpStatus?: number;
  /** Full body for GET /workspace/mcp (overrides the default v:1 shape). */
  workspaceMcpResult?: unknown;
  /** Status for POST /workspace/mcp/reload (default 200). Non-200 -> { error }. */
  mcpReloadStatus?: number;
  /** Full body for POST /workspace/mcp/reload on success. */
  mcpReloadResult?: { accepted: boolean };
  /** Status & result for GET /workspace/mcp/:server/tools (#329). */
  mcpToolsStatus?: number;
  mcpToolsResult?: unknown;
  /** Status & result for GET /workspace/mcp/:server/resources (#329). */
  mcpResourcesStatus?: number;
  mcpResourcesResult?: unknown;
  /** Status & result for POST /workspace/mcp/initialize (#329). */
  mcpInitializeStatus?: number;
  mcpInitializeResult?: { accepted: boolean };
  /** Status, error body & result for POST /workspace/mcp/:server/restart (#329). */
  mcpRestartStatus?: number;
  mcpRestartErrorBody?: unknown;
  mcpRestartResult?: unknown;
  /** Status, error body & result for POST /workspace/mcp/:server/:action (#329). */
  mcpManageStatus?: number;
  mcpManageErrorBody?: unknown;
  mcpManageResult?: unknown;
  /** Status, error body & result for durable config MCP enable/disable (#329). */
  mcpConfigToggleStatus?: number;
  mcpConfigToggleErrorBody?: unknown;
  mcpConfigToggleResult?: unknown;
  /** Status, error body & result for GET /usage/dashboard (#329). */
  usageDashboardStatus?: number;
  usageDashboardErrorBody?: unknown;
  usageDashboardResult?: unknown;
  /** Status for GET /workspace/voice (#123, default 200). */
  workspaceVoiceStatus?: number;
  /** Full body for GET /workspace/voice (#123). */
  workspaceVoiceResult?: unknown;
  /** Status for GET /workspaces/:id/session-info (#123, default 200). */
  workspaceSessionInfoStatus?: number;
  /** Full body for GET /workspaces/:id/session-info (#123). */
  workspaceSessionInfoResult?: unknown;
  /** Status for GET /list (default 200). Non-200 -> error body. */
  listStatus?: number;
  /** JSON body to return on a non-200 GET /list response. */
  listErrorBody?: unknown;
  /** Full body for GET /list (overrides the default shape). */
  listResult?: unknown;
  /** Status for GET /glob (default 200). Non-200 -> error body. */
  globStatus?: number;
  /** JSON body to return on a non-200 GET /glob response. */
  globErrorBody?: unknown;
  /** Full body for GET /glob (overrides the default shape). */
  globResult?: unknown;
  /** Status for GET /file (default 200). Non-200 -> error body. */
  fileStatus?: number;
  /** JSON body to return on a non-200 GET /file response. */
  fileErrorBody?: unknown;
  /** Full body for GET /file (overrides the default shape). */
  fileResult?: unknown;
  /** Status for GET /file/bytes (default 200). Non-200 -> error body. */
  fileBytesStatus?: number;
  /** JSON body to return on a non-200 GET /file/bytes response. */
  fileBytesErrorBody?: unknown;
  /** Full body for GET /file/bytes (overrides the default shape). */
  fileBytesResult?: unknown;
  /** #123: status for GET /stat (default 200). Non-200 -> error body. */
  statStatus?: number;
  /** JSON body to return on a non-200 GET /stat response. */
  statErrorBody?: unknown;
  /**
   * #123: force a status on POST /file/write, /file/edit, /file/upload or
   * /workspaces/:workspace/file/delete. Unset, each answers as the daemon
   * would from the stub's own file store (a create, a hash-checked replace,
   * a numbered upload, a delete); set, it answers that status with the
   * matching error body, so a refusal can be driven without staging one.
   */
  fileWriteStatus?: number;
  fileWriteErrorBody?: unknown;
  /**
   * #123: force a status on POST /workspace/memory, answering
   * `memoryWriteErrorBody` (default `{error: 'stub error'}`). Unset, the stub
   * answers as the daemon does: it validates the body, writes the workspace
   * file in its store (append adds to the end, replace swaps the text) and
   * answers `{ok, filePath, bytesWritten, mode, changed}`.
   */
  memoryWriteStatus?: number;
  memoryWriteErrorBody?: unknown;
  /** #123: force a status on POST /workspace/reload, answering
   * `reloadErrorBody`; unset it answers `reloadResult` or the default. */
  reloadStatus?: number;
  reloadErrorBody?: unknown;
  /** Full body for POST /workspace/reload on success. */
  reloadResult?: unknown;
  fileEditStatus?: number;
  fileEditErrorBody?: unknown;
  fileUploadStatus?: number;
  fileUploadErrorBody?: unknown;
  fileDeleteStatus?: number;
  fileDeleteErrorBody?: unknown;
  /**
   * #123 (directories): a tree for GET /list and GET /stat to answer from,
   * workspace-relative path -> 'dir' or a file's size in bytes. Parents are
   * implied. The root listing keeps its default entries (src, README.md,
   * node_modules) and adds the tree's top level; a path that is a 'dir' here
   * lists only its children. Without this option /list answers as it always
   * has, except that a directory made through directory/create lists empty.
   */
  workspaceTree?: Record<string, 'dir' | number>;
  /** Force a status on POST /workspaces/:workspace/directory/create or
   * /directory/delete, answering the error body instead of acting. */
  directoryCreateStatus?: number;
  directoryCreateErrorBody?: unknown;
  directoryDeleteStatus?: number;
  directoryDeleteErrorBody?: unknown;
  /** Status for POST /session/:id/attachments (default 201). */
  attachmentUploadStatus?: number;
  /** JSON body to return on a non-201 POST /session/:id/attachments. */
  attachmentUploadErrorBody?: unknown;
  /** Full body for POST /session/:id/attachments on success. */
  attachmentUploadResult?: unknown;
  /** Status for GET /session/:id/attachments (default 200). */
  attachmentListStatus?: number;
  /** JSON body to return on a non-200 GET /session/:id/attachments. */
  attachmentListErrorBody?: unknown;
  /** Full body for GET /session/:id/attachments (overrides the default). */
  attachmentListResult?: unknown;
  /** Status for GET /session/:id/attachments/:attachmentId (default 200). */
  attachmentReadStatus?: number;
  /** JSON body to return on a non-200 GET .../:attachmentId. */
  attachmentReadErrorBody?: unknown;
  /**
   * Raw bytes the GET .../:attachmentId answers with on success. The daemon
   * serves the file itself, not a JSON envelope: the SDK base64 encodes the
   * response body and reads the media type off the response header
   * (DaemonClient.ts:4858), so a stub that answered with JSON would get
   * encoded twice and the test would pass on the shape while proving nothing
   * about the bytes.
   */
  attachmentReadBody?: string;
  /**
   * Media type the GET .../:attachmentId answers with. Defaults to
   * application/octet-stream rather than a text type: express appends
   * `; charset=utf-8` to any text/* Content-Type whatever the body type
   * (verified on 4.22.2), so a text default would put a suffix in the relayed
   * media type that the gateway had nothing to do with.
   */
  attachmentReadContentType?: string;
  /** Status for DELETE /session/:id/attachments/:attachmentId (default 200). */
  attachmentRemoveStatus?: number;
  /** JSON body to return on a non-200 DELETE .../:attachmentId. */
  attachmentRemoveErrorBody?: unknown;
  /**
   * Value the DELETE .../:attachmentId answers with on success. Defaults to
   * `true`; set it false to exercise the double-tap case, where the daemon
   * answers that nothing matched without refusing.
   */
  attachmentRemoveResult?: boolean;
  /** Status for GET /session/:id/pending-prompts (default 200). */
  pendingPromptsStatus?: number;
  pendingPromptsErrorBody?: unknown;
  pendingPromptsResult?: unknown;
  /** Status for DELETE /session/:id/pending-prompts/:promptId (default 200). */
  removePendingPromptStatus?: number;
  removePendingPromptErrorBody?: unknown;
  removePendingPromptResult?: unknown;
  /** Status for GET /session/:id/mid-turn-messages (default 200). */
  midTurnMessagesStatus?: number;
  midTurnMessagesErrorBody?: unknown;
  midTurnMessagesResult?: unknown;
  /** Status for DELETE /session/:id/mid-turn-messages/:messageId (default 200). */
  removeMidTurnMessageStatus?: number;
  removeMidTurnMessageErrorBody?: unknown;
  removeMidTurnMessageResult?: unknown;
  /** Status for POST /session/:id/mid-turn-message (default 200). Set 404 with no
   * `enqueueMidTurnMessageErrorBody` to stand for a daemon predating the route. */
  enqueueMidTurnMessageStatus?: number;
  enqueueMidTurnMessageErrorBody?: unknown;
  /** Body for POST /session/:id/mid-turn-message. The default answers
   * `accepted: true`; set `{ accepted: false, reason: 'session_idle' }` to stand
   * for a session whose turn already ended, which is an answer and not a
   * failure. */
  enqueueMidTurnMessageResult?: unknown;
  /** Status for POST /session/:id/mid-turn-messages/send-now (default 200). */
  sendMidTurnMessagesNowStatus?: number;
  sendMidTurnMessagesNowErrorBody?: unknown;
  sendMidTurnMessagesNowResult?: unknown;
  /** Status for GET /workspaces/:workspace/sessions/live-state (default 200).
   * Set 404 with no `liveStateErrorBody` to stand for a daemon that
   * advertises the capability tag without serving the route. */
  liveStateStatus?: number;
  liveStateErrorBody?: unknown;
  liveStateResult?: unknown;
  /**
   * #110: body for GET /session/:id/agents (default an empty roster). A
   * function is read per request, so a test can move an agent from running to
   * finished between two reads.
   */
  sessionAgentsResult?: unknown | ((sessionId: string) => unknown);
  /** #110: status for GET /session/:id/agents (default 200). A 404 with no
   * `sessionAgentsErrorBody` stands for a daemon predating the route. */
  sessionAgentsStatus?: number;
  sessionAgentsErrorBody?: unknown;
  /**
   * #110: the whole lineage GET /session/:id/agent-trace answers from (default
   * none). Narrowed by `?rootAgentId=` the way the daemon narrows it
   * (core/src/agents/agent-transcript.ts readAgentTrace).
   */
  agentTraceResult?: unknown;
  /** #110: status for GET /session/:id/agent-trace (default 200). */
  agentTraceStatus?: number;
  agentTraceErrorBody?: unknown;
  /** #110: the `workflow` GET .../saved-workflows/:name answers (default null). */
  savedWorkflowResult?: unknown;
  /** #110: status for GET .../saved-workflows/:name (default 200). */
  savedWorkflowStatus?: number;
  /**
   * #110: the NON-workflow rows GET /session/:id/tasks answers (default none),
   * as the daemon shapes them. A function is read per request.
   */
  tasksResult?: unknown[] | ((sessionId: string) => unknown[]);
  /**
   * #110: per-task output payload for GET /session/:id/tasks/:taskId/output.
   */
  taskOutputsResult?:
    | Record<string, unknown>
    | ((
        sessionId: string,
        taskId: string,
        query: Record<string, unknown>,
      ) => unknown);
  /**
   * #110: workflow rows (`DaemonSessionWorkflowTaskStatus`). The daemon adds
   * them only when the query says `includeWorkflows=true` AND the workspace is
   * trusted, so the stub does the same: a request that does not opt in, or any
   * request while `workspaceTrusted` is false, gets the list without them.
   */
  workflowTasksResult?: unknown[] | ((sessionId: string) => unknown[]);
  /** #110: false stands for an untrusted workspace (default trusted). */
  workspaceTrusted?: boolean;
  /**
   * #110: the verdict a non-workflow cancel answers (default
   * `{cancelled: true}`). A workflow cancel on an untrusted workspace answers
   * `{cancelled: false, reason: 'disabled'}` whatever this says.
   */
  taskCancelVerdict?: { cancelled: boolean; reason?: string };
  /**
   * #110: `changed` for POST .../workflow-action (default true). The daemon
   * answers `{changed: false}` for an untrusted workspace regardless.
   */
  workflowActionChanged?: boolean;
  /** Status for POST /session/:id/subagents/:subagentRef/message (default 200). */
  subagentMessageStatus?: number;
  subagentMessageResult?:
    | unknown
    | ((args: {
        sessionId: string;
        subagentRef: string;
        message: string;
      }) => unknown);
  /** #267: status and body for POST /session/:id/subagents/:subagentRef/pause. */
  subagentPauseStatus?: number;
  subagentPauseResult?:
    | unknown
    | ((args: { sessionId: string; subagentRef: string }) => unknown);
  /** #267: status and body for POST /session/:id/subagents/:subagentRef/resume. */
  subagentResumeStatus?: number;
  subagentResumeResult?:
    | unknown
    | ((args: {
        sessionId: string;
        subagentRef: string;
        message?: string;
      }) => unknown);
  /** #267: status and body for POST /session/:id/subagents/:subagentRef/abandon. */
  subagentAbandonStatus?: number;
  subagentAbandonResult?:
    | unknown
    | ((args: { sessionId: string; subagentRef: string }) => unknown);
  /**
   * #132: the workspaces this daemon has registered, each with what POST
   * /sessions/catalog answers for it: its rows (`DaemonSessionSummary`, any
   * order; the stub sorts them the way the daemon does), its group records,
   * or a member error to answer instead of a page. Keyed by absolute cwd. A
   * selection naming any other workspace gets the daemon's per-member 404
   * `workspace_not_found`. Left unset, the route is not mounted, which is an
   * older daemon: a bare 404.
   */
  catalog?: Record<
    string,
    {
      sessions?: DaemonSessionSummary[];
      groups?: unknown[];
      error?: { code: string; message: string; status: number };
    }
  >;
  /**
   * #110: stamp a client id on every create, load and resume answer, as a
   * newer daemon does for the HTTP client that attached, and hold the
   * sources mutations to it: none is a 403 `client_id_required` and one the
   * stub never stamped for that session a 400 `invalid_client_id`, as the
   * daemon's route and bridge answer. Left unset nothing is stamped and the
   * mutations take any caller, which is what the page harness needs: it
   * drives a bare DaemonClient that never attached through the pool.
   */
  stampClientIds?: boolean;
  /** #110: the sources each session starts with, keyed by session id. */
  sources?: Record<string, unknown[]>;
  /** #110: status for all three sources routes (default 200). */
  sourcesStatus?: number;
  sourcesErrorBody?: unknown;
  /** #110: status for PATCH /session/:id/organization (default 200). */
  organizationStatus?: number;
  organizationErrorBody?: unknown;
  /** #110: status for POST /workspace/:id/session-groups (default 201). */
  groupCreateStatus?: number;
  groupCreateErrorBody?: unknown;
  /** #128: status for POST and DELETE on /session/:id/artifacts (default 200). */
  artifactMutationStatus?: number;
  /** #128: body sent with a non-200 `artifactMutationStatus`. */
  artifactMutationErrorBody?: unknown;
  /**
   * #135: the session goal routes (GET and POST /session/:id/goal, POST
   * .../goal/clear), with the daemon's snapshot shape (goal-protocol.ts) and
   * its create, replace and clear rules.
   */
  goal?: StubGoalOptions;
  /**
   * #135: GET /session/:id/hooks, with the daemon's body
   * (DaemonSessionHooksStatus): the hooks registered in the session, every
   * entry source 'session', `env` and `headers` UNMASKED as acpAgent's
   * serializeHookConfig sends them. The daemon keeps no run history, so the
   * stub has none to give.
   */
  hooks?: StubHooksOptions;
}

/** #135: the hooks the stub's session routes answer with. */
export interface StubHooksOptions {
  /** The hook entries each session holds (a session not listed has none). */
  seed?: Record<string, Array<Record<string, unknown>>>;
  /** Called on every read: a list replaces the held one, undefined leaves it. */
  change?: (sessionId: string) => Array<Record<string, unknown>> | undefined;
  /** `disabled` in the body: every hook switched off. */
  disabled?: boolean;
  /** Status cells in the body (the daemon's own account of a failed read). */
  errors?: Array<Record<string, unknown>>;
  /** Status for the route (default 200); `errorBody` rides with it. */
  status?: number;
  errorBody?: unknown;
}

/** #135: what a goal in the stub is seeded with; the rest is filled in. */
export interface StubGoalSeed {
  objective: string;
  status?: 'active' | 'paused' | 'blocked' | 'usage_limited' | 'complete';
  lastReason?: string;
  turnCount?: number;
  tokensUsed?: number;
  [key: string]: unknown;
}

export interface StubGoalOptions {
  /** The goal each session starts with (a session not listed has none). */
  seed?: Record<string, StubGoalSeed | null>;
  /**
   * Called on every read and write, as the agent would move the goal between
   * them: a goal (or null for none) replaces the held one, undefined leaves it.
   * A function, so a scenario can change it between two reads.
   */
  change?: (sessionId: string) => StubGoalSeed | null | undefined;
  /** Status for all three routes (default 200); `errorBody` rides with it. */
  status?: number;
  errorBody?: unknown;
  /** Refuse a create or replace as the daemon does in an untrusted folder. */
  untrusted?: boolean;
  /** Activity the snapshot reports (default idle). */
  activity?: 'idle' | 'running' | 'verifying';
}

/** Start a minimal daemon-shaped SSE server on an ephemeral loopback port. */
export async function startStubDaemon(
  opts: StubDaemonOptions = {},
): Promise<StubDaemon> {
  const frames = opts.frames ?? [
    { id: 1, type: 'session_update', data: { text: 'one' } },
    { id: 2, type: 'session_update', data: { text: 'two' } },
  ];
  const state = {
    lastEventIdHeader: undefined as string | undefined,
    eventsAbortedByClient: false,
    lastEndedSessionId: undefined as string | undefined,
    lastCancelledSessionId: undefined as string | undefined,
    cancelCount: 0,
    createdSessionCount: 0,
    lastCreateSessionBody: undefined as unknown,
    lastResumeSessionBody: undefined as unknown,
    lastLoadSessionBody: undefined as unknown,
    lastPromptBody: undefined as unknown,
    lastRewindBody: undefined as unknown,
    lastApprovalModeBody: undefined as unknown,
    lastMetadataBody: undefined as unknown,
    lastRespondedPermission: undefined as
      | { requestId: string; response: unknown }
      | undefined,
    promptCallLog: [] as Array<{
      sessionId: string;
      startedAt: number;
      endedAt: number;
    }>,
    lastPermissionRulesBody: undefined as unknown,
    lastTrustRequestBody: undefined as unknown,
    trustGrantCount: 0,
    lastSetSettingBody: undefined as unknown,
    setSettingBodies: [] as unknown[],
    lastUnsetSettingQuery: undefined as Record<string, unknown> | undefined,
    lastToolToggleBody: undefined as unknown,
    lastToolToggleName: undefined as string | undefined,
    lastMcpReloadBody: undefined as unknown,
    lastMcpToolsServer: undefined as string | undefined,
    lastMcpResourcesServer: undefined as string | undefined,
    mcpInitializeCalls: 0,
    lastMcpRestart: undefined as
      | { server: string; entryIndex?: string }
      | undefined,
    lastMcpManage: undefined as
      | { server: string; action: string }
      | undefined,
    lastMcpConfigToggle: undefined as
      | {
          scope: 'workspace' | 'user';
          server: string;
          action: string;
          workspace?: string;
        }
      | undefined,
    lastUsageDashboardQuery: undefined as
      | Record<string, unknown>
      | undefined,
    lastListQuery: undefined as Record<string, unknown> | undefined,
    lastGlobQuery: undefined as Record<string, unknown> | undefined,
    lastMemoryQuery: undefined as Record<string, unknown> | undefined,
    lastFileQuery: undefined as Record<string, unknown> | undefined,
    lastFileBytesQuery: undefined as Record<string, unknown> | undefined,
    lastStatQuery: undefined as Record<string, unknown> | undefined,
    lastFileWrite: undefined as Record<string, unknown> | undefined,
    memoryWrites: [] as Array<Record<string, unknown>>,
    reloadCount: 0,
    lastReloadBody: undefined as unknown,
    lastFileEdit: undefined as Record<string, unknown> | undefined,
    lastFileUpload: undefined as
      | { path: unknown; contentType: string | undefined; byteLength: number }
      | undefined,
    lastFileDelete: undefined as
      | { workspace: string; path: unknown }
      | undefined,
    lastDirectoryCreate: undefined as
      | { workspace: string; path: unknown }
      | undefined,
    lastDirectoryDelete: undefined as
      | { workspace: string; path: unknown }
      | undefined,
    lastTranscriptQuery: undefined as Record<string, unknown> | undefined,
    lastTurnIndexQuery: undefined as Record<string, unknown> | undefined,
    currentTurnReads: 0,
    lastRecapSessionId: undefined as string | undefined,
    lastBtwSessionId: undefined as string | undefined,
    lastBtwQuestion: undefined as string | undefined,
    lastWorktreeReset: undefined as
      | { sessionId: string; body: unknown }
      | undefined,
    detachCalls: [] as Array<{
      sessionId: string;
      clientId: string | undefined;
    }>,
    worktreeResetCount: 0,
    lastStatsSessionId: undefined as string | undefined,
    lastResourcesSessionId: undefined as string | undefined,
    lastArtifactListSessionId: undefined as string | undefined,
    lastArtifactContent: undefined as
      | { sessionId: string; artifactId: string }
      | undefined,
    lastAttachmentUpload: undefined as
      | {
          name: unknown;
          contentType: string | undefined;
          byteLength: number;
        }
      | undefined,
    lastAttachmentListSessionId: undefined as string | undefined,
    lastAttachmentRead: undefined as
      | { sessionId: string; attachmentId: string }
      | undefined,
    lastAttachmentRemove: undefined as
      | { sessionId: string; attachmentId: string }
      | undefined,
    lastPendingPromptsSessionId: undefined as string | undefined,
    lastPendingPromptRemove: undefined as
      | { sessionId: string; promptId: string }
      | undefined,
    lastMidTurnMessagesSessionId: undefined as string | undefined,
    lastMidTurnMessageRemove: undefined as
      | { sessionId: string; messageId: string }
      | undefined,
    lastEnqueueMidTurnMessage: undefined as
      | { sessionId: string; message: string; messageId?: string }
      | undefined,
    lastSendMidTurnMessagesNowSessionId: undefined as string | undefined,
    lastLiveStateWorkspace: undefined as string | undefined,
    lastAgentsSessionId: undefined as string | undefined,
    agentsReadCount: 0,
    lastAgentTraceQuery: undefined as Record<string, unknown> | undefined,
    lastSavedWorkflow: undefined as
      | { sessionId: string; name: string }
      | undefined,
    tasksQueries: [] as Array<Record<string, unknown>>,
    taskOutputQueries: [] as StubDaemon['taskOutputQueries'],
    taskCancels: [] as StubDaemon['taskCancels'],
    workflowActions: [] as StubDaemon['workflowActions'],
    subagentMessages: [] as StubDaemon['subagentMessages'],
    subagentPauses: [] as StubDaemon['subagentPauses'],
    subagentResumes: [] as StubDaemon['subagentResumes'],
    subagentAbandons: [] as StubDaemon['subagentAbandons'],
    catalogRequests: [] as unknown[],
  };
  const app = express();
  // The same arrangement the gateway uses, for the same reason: an attachment
  // upload carries the file as the request body with the file's own media
  // type, so a JSON file would be claimed and drained here before this stub's
  // raw reader could count the bytes. Reuses the gateway's rule rather than
  // restating it, so the two sides cannot drift.
  // #123: at the daemon's own JSON limit (`express.json({limit: '10mb'})`,
  // cli/src/serve), so a file write the gateway lets through is not refused
  // here by the 100 KB default a real daemon does not have.
  app.use(gateJsonBody(express.json({ limit: '10mb' })));

  // -- Workspace control (rc-workspace-permissions) -------------------------
  // Daemon-global endpoints (no session id). Default responses mirror the
  // real daemon's v:1 shapes so a real DaemonClient parses them cleanly.

  app.get('/workspace/permissions', (_req, res) => {
    const status = opts.workspacePermissionsStatus ?? 200;
    if (status !== 200) {
      res
        .status(status)
        .json(opts.workspacePermissionsErrorBody ?? { error: 'stub error' });
      return;
    }
    const cwd = opts.workspaceCwd ?? '/proj';
    // The shape the daemon actually sends. buildPermissionSettings
    // (packages/cli/src/config/permission-settings.ts:145) builds user and
    // workspace as { path, rules } OBJECTS and merged as one
    // { allow, ask, deny } set (readPermissionRuleSet, :55). This used to be
    // three flat arrays, and that was not a cosmetic difference: the page reads
    // `permRules[permScope] || { rules: {} }` then `src.rules[rt]`
    // (public/index.html:4254), and a truthy empty array survives that `||`, so
    // src.rules was undefined and renderPermRulesSection threw. loadPermRules
    // swallows it when notify is false (:4344), so the panel sat on "loading…"
    // in every page scenario and no scenario noticed, because none asserted it.
    // It also made the gateway's version hash useless: permissionsVersion hashes
    // data.user?.rules (src/routes/workspacePermissions.ts:45), which on an array
    // is undefined, so every default payload hashed to the same constant and the
    // baseVersion conflict path could not be reached either.
    // A fixture a page cannot render is not a stub of the daemon; it is a fixture
    // that hides the panel it stands for.
    res.json(
      opts.workspacePermissionsResult ?? {
        v: 1,
        user: {
          path: '/home/tester/.qwen/settings.json',
          rules: { allow: ['Read(~/.qwen/**)'], ask: [], deny: [] },
        },
        workspace: {
          path: cwd,
          rules: {
            allow: ['Bash(git status:*)'],
            ask: ['Bash(npm publish:*)'],
            deny: ['Edit(./secrets/**)'],
          },
        },
        merged: {
          allow: ['Read(~/.qwen/**)', 'Bash(git status:*)'],
          ask: ['Bash(npm publish:*)'],
          deny: ['Edit(./secrets/**)'],
        },
        isTrusted: true,
      },
    );
  });

  app.post('/workspace/permissions', (req, res) => {
    state.lastPermissionRulesBody = req.body;
    const status = opts.setPermissionRulesStatus ?? 200;
    if (status !== 200) {
      res
        .status(status)
        .json(opts.workspacePermissionsErrorBody ?? { error: 'stub error' });
      return;
    }
    const b = req.body as {
      scope?: unknown;
      ruleType?: unknown;
      rules?: unknown;
    };
    // A write is answered with the whole rebuilt settings object, not the list
    // it was handed, for the same reason the GET carries that shape: the page
    // assigns this body straight to permRules and re-renders
    // (public/index.html:4396), so an array here would break the panel on the way
    // back from a save. The written list lands in the slot its own scope and
    // ruleType name, which is what a scenario needs to see the write take hold.
    const cwd = opts.workspaceCwd ?? '/proj';
    const ruleType =
      typeof b.ruleType === 'string' &&
      ['allow', 'ask', 'deny'].includes(b.ruleType)
        ? b.ruleType
        : 'allow';
    const written = Array.isArray(b.rules) ? b.rules : [];
    const emptySet = () => ({ allow: [], ask: [], deny: [] });
    const userRules = emptySet();
    const workspaceRules = emptySet();
    if (b.scope === 'user') {
      userRules[ruleType] = written;
    } else {
      workspaceRules[ruleType] = written;
    }
    res.json(
      opts.setPermissionRulesResult ?? {
        v: 1,
        user: {
          path: '/home/tester/.qwen/settings.json',
          rules: userRules,
        },
        workspace: { path: cwd, rules: workspaceRules },
        merged: { ...emptySet(), [ruleType]: written },
        isTrusted: true,
      },
    );
  });

  app.get('/workspace/trust', (req, res) => {
    const status = opts.workspaceTrustStatus ?? 200;
    if (status !== 200) {
      res.status(status).json({ error: 'stub error' });
      return;
    }
    const v2 = req.query.statusVersion === '2';
    res.json(
      opts.workspaceTrustResult ??
        (v2
          ? {
              v: 2,
              configured: 'trusted',
              effective: { state: 'trusted', source: 'explicit' },
              reconciliation: { pending: false },
            }
          : {
              v: 1,
              workspaceCwd: opts.workspaceCwd ?? '/stub/workspace',
              folderTrustEnabled: true,
              effective: { state: 'trusted', source: 'explicit' },
              explicitTrustLevel: 'trusted',
              requiresDaemonRestartForChanges: true,
            }),
    );
  });

  app.post('/workspace/trust/request', (req, res) => {
    state.lastTrustRequestBody = req.body;
    const status = opts.trustRequestStatus ?? 202;
    if (status !== 202) {
      res
        .status(status)
        .json(opts.trustRequestErrorBody ?? { error: 'stub error' });
      return;
    }
    const b = req.body as { desiredState?: unknown; reason?: unknown };
    res.status(202).json(
      opts.trustRequestResult ?? {
        accepted: true,
        desiredState: b.desiredState ?? 'trusted',
        requiresOperatorAction: true,
      },
    );
  });

  app.post('/workspace/trust/grant', (_req, res) => {
    state.trustGrantCount += 1;
    const status = opts.trustGrantStatus ?? 200;
    if (status !== 200) {
      res
        .status(status)
        .json(opts.trustGrantErrorBody ?? { error: 'stub error' });
      return;
    }
    res.status(200).json(
      opts.trustGrantResult ?? {
        v: 1,
        workspaceCwd: opts.workspaceCwd ?? '/stub/workspace',
        folderTrustEnabled: true,
        effective: { state: 'trusted', source: 'explicit', trusted: true },
        explicitTrustLevel: 'trusted',
        requiresDaemonRestartForChanges: false,
      },
    );
  });

  app.get('/workspace/env', (_req, res) => {
    const status = opts.workspaceEnvStatus ?? 200;
    if (status !== 200) {
      res.status(status).json({ error: 'stub error' });
      return;
    }
    // Shaped off DaemonWorkspaceEnvStatus
    // (packages/sdk-typescript/src/daemon/types.ts:3071) and DaemonEnvCell
    // (:3063): every cell is a DaemonStatusCell ({ kind, status, error?,
    // errorKind?, hint? }) plus kind/name/present?/value?.
    // The env_var cell deliberately carries NO value, because the type says a
    // value is ALWAYS omitted for that kind (:3067) - a stub that sent one
    // would let a page pass by printing a secret the real daemon never puts on
    // the wire. Presence is the whole fact about an env var.
    res.json(
      opts.workspaceEnvResult ?? {
        v: 1,
        workspaceCwd: opts.workspaceCwd ?? '/proj',
        initialized: true,
        acpChannelLive: true,
        cells: [
          {
            kind: 'runtime',
            name: 'node',
            status: 'ok',
            value: 'v22.17.1',
          },
          { kind: 'platform', name: 'os', status: 'ok', value: 'linux' },
          {
            kind: 'proxy',
            name: 'HTTPS_PROXY',
            status: 'warning',
            present: false,
            hint: 'no proxy configured for this workspace',
          },
          {
            kind: 'env_var',
            name: 'ANTHROPIC_API_KEY',
            status: 'ok',
            present: true,
          },
        ],
      },
    );
  });

  app.get('/workspace/preflight', (_req, res) => {
    const status = opts.workspacePreflightStatus ?? 200;
    if (status !== 200) {
      res.status(status).json({ error: 'stub error' });
      return;
    }
    // Shaped off DaemonWorkspacePreflightStatus (types.ts:3100) and
    // DaemonPreflightCell (:3094): a DaemonStatusCell plus kind/locality/
    // detail?. The three states below are on purpose - a passing check, a
    // degraded one carrying the daemon's own hint, and a hard failure with an
    // errorKind from the closed taxonomy - because the panel's job is to draw
    // all three in the daemon's words, and a fixture where everything is ok
    // proves only the happy path.
    res.json(
      opts.workspacePreflightResult ?? {
        v: 1,
        workspaceCwd: opts.workspaceCwd ?? '/proj',
        initialized: true,
        acpChannelLive: true,
        cells: [
          {
            kind: 'node_version',
            status: 'ok',
            locality: 'daemon',
            detail: { version: 'v22.17.1' },
          },
          {
            kind: 'ripgrep',
            status: 'warning',
            locality: 'daemon',
            hint: 'falling back to the bundled search binary',
          },
          {
            kind: 'auth',
            status: 'error',
            locality: 'acp',
            error: 'no credentials for the configured provider',
            errorKind: 'auth_missing',
          },
        ],
        errors: [{ kind: 'egress', status: 'error', error: 'probe timed out' }],
      },
    );
  });

  app.get('/workspace/skills', (_req, res) => {
    const status = opts.workspaceSkillsStatus ?? 200;
    if (status !== 200) {
      res.status(status).json({ error: 'stub error' });
      return;
    }
    // Shaped off DaemonWorkspaceSkillsStatus
    // (packages/sdk-typescript/src/daemon/types.ts:2511) and
    // DaemonWorkspaceSkillStatus (:2493), which extends DaemonStatusCell and
    // adds name/description/level/modelInvocable plus optionals.
    // installedPath is deliberately present on one entry: it is a host path,
    // which is the fact that puts this read on the write side of the #107 line.
    // The second entry carries `disabledReason`, the field that says a skill is
    // there but off, which a page that filters non-ok rows would drop.
    res.json(
      opts.workspaceSkillsResult ?? {
        v: 1,
        workspaceCwd: opts.workspaceCwd ?? '/proj',
        initialized: true,
        skills: [
          {
            kind: 'skill',
            name: 'review',
            description: 'review the current diff',
            level: 'workspace',
            modelInvocable: true,
            status: 'ok',
            installedPath: '/proj/.qwen/skills/review/SKILL.md',
          },
          {
            kind: 'skill',
            name: 'pdf',
            description: 'work with pdf files',
            level: 'user',
            modelInvocable: false,
            status: 'disabled',
            disabledReason: 'default',
          },
        ],
      },
    );
  });

  app.get('/workspace/providers', (_req, res) => {
    const status = opts.workspaceProvidersStatus ?? 200;
    if (status !== 200) {
      res.status(status).json({ error: 'stub error' });
      return;
    }
    // Shaped off DaemonWorkspaceProvidersStatus (:2606),
    // DaemonWorkspaceProviderStatus (:2594) and DaemonWorkspaceProviderModel
    // (:2578). One model carries `baseUrl` and `envKey` on purpose: those two
    // are why this read is the most identifying of the three, and a page that
    // prints them is printing where the host's model traffic goes and which
    // variable pays for it.
    res.json(
      opts.workspaceProvidersResult ?? {
        v: 1,
        workspaceCwd: opts.workspaceCwd ?? '/proj',
        initialized: true,
        acpChannelLive: true,
        current: { authType: 'anthropic', modelId: 'claude-sonnet-4' },
        approvalMode: 'default',
        providers: [
          {
            kind: 'model_provider',
            authType: 'anthropic',
            current: true,
            status: 'ok',
            models: [
              {
                modelId: 'claude-sonnet-4',
                baseModelId: 'claude-sonnet-4',
                name: 'Claude Sonnet 4',
                isCurrent: true,
                isRuntime: false,
                baseUrl: 'https://api.anthropic.com',
                envKey: 'ANTHROPIC_API_KEY',
              },
            ],
          },
          {
            kind: 'model_provider',
            authType: 'qwen-oauth',
            current: false,
            status: 'warning',
            hint: 'token expires soon',
            models: [],
          },
        ],
      },
    );
  });

  app.get('/workspace/hooks', (_req, res) => {
    const status = opts.workspaceHooksStatus ?? 200;
    if (status !== 200) {
      res.status(status).json({ error: 'stub error' });
      return;
    }
    // Shaped off DaemonWorkspaceHooksStatus (:5483) and DaemonHookEntry
    // (:5471). The config mirrors what the real daemon sends: `command` is NOT
    // masked by redactHookSecrets
    // (packages/cli/src/acp-integration/acpAgent.ts:2549) because a hook's
    // shell command is configuration, while every `env` VALUE is replaced with
    // a constant and only the key names survive. So the secret here is a mask,
    // not a value, and a page that printed config.env would print key names
    // beside a string that looks like content.
    res.json(
      opts.workspaceHooksResult ?? {
        v: 1,
        workspaceCwd: opts.workspaceCwd ?? '/proj',
        initialized: true,
        disabled: false,
        hooks: [
          {
            kind: 'hook',
            eventName: 'PreToolUse',
            source: 'workspace',
            enabled: true,
            matcher: 'Bash',
            config: {
              type: 'command',
              command: 'python3 tools/guard.py',
              env: { GUARD_TOKEN: '[redacted]' },
            },
          },
          {
            kind: 'hook',
            eventName: 'Stop',
            source: 'user',
            enabled: false,
            config: { type: 'command', command: 'echo done' },
          },
        ],
        events: {
          PreToolUse: {
            description: 'before a tool runs',
            matcherKind: 'string',
          },
          Stop: { description: 'when the turn stops' },
        },
      },
    );
  });

  app.get('/workspace/memory', (req, res) => {
    // Recorded so a test can assert the flag never arrives. The gateway has
    // no path that sets it, and a caller's own query param must not become one.
    state.lastMemoryQuery = Object.fromEntries(
      Object.entries(req.query as Record<string, unknown>),
    );
    const status = opts.workspaceMemoryStatus ?? 200;
    if (status !== 200) {
      res.status(status).json({ error: 'stub error' });
      return;
    }
    // Shaped off DaemonWorkspaceMemoryStatus
    // (packages/sdk-typescript/src/daemon/types.ts:2646) and
    // DaemonWorkspaceMemoryFile (:2625). No `content` field on either entry,
    // because the gateway never sends includeContent: that flag is the only way
    // to read the global file, which sits outside the bound workspace and is
    // refused by the file routes. The second entry is the `global` scope, whose
    // `path` is a home-directory path and is the reason this read is WRITE.
    res.json(
      opts.workspaceMemoryResult ?? {
        v: 1,
        workspaceCwd: opts.workspaceCwd ?? '/proj',
        initialized: true,
        files: [
          {
            kind: 'memory_file',
            path: '/proj/QWEN.md',
            scope: 'workspace',
            bytes: 4210,
          },
          {
            kind: 'memory_file',
            path: '/home/dev/.qwen/QWEN.md',
            scope: 'global',
            bytes: 980,
          },
        ],
        totalBytes: 5190,
        fileCount: 2,
        ruleCount: 14,
      },
    );
  });

  const dynamicAgents: Array<Record<string, unknown>> = [];
  const deletedAgentNames = new Set<string>();

  app.get('/workspace/agents', (_req, res) => {
    const status = opts.workspaceAgentsStatus ?? 200;
    if (status !== 200) {
      res.status(status).json({ error: 'stub error' });
      return;
    }
    if (opts.workspaceAgentsResult) {
      res.json(opts.workspaceAgentsResult);
      return;
    }
    const baseAgents = [
      {
        kind: 'agent',
        name: 'reviewer',
        description: 'reviews the current diff',
        level: 'project',
        isBuiltin: false,
        hasTools: true,
        tools: ['read_file', 'grep_search'],
        model: 'qwen3.6-plus',
        mcpServerNames: ['memory'],
        hookEvents: ['PreToolUse'],
        filePath: '/proj/.qwen/agents/reviewer.md',
      },
      {
        kind: 'agent',
        name: 'Explore',
        description: 'fast codebase exploration',
        level: 'builtin',
        isBuiltin: true,
        hasTools: false,
      },
    ].filter((a) => !deletedAgentNames.has(a.name));
    res.json({
      v: 1,
      workspaceCwd: opts.workspaceCwd ?? '/proj',
      agents: [...baseAgents, ...dynamicAgents],
    });
  });

  app.post('/workspace/agents', (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const name = String(body['name'] ?? '');
    const description = String(body['description'] ?? '');
    const systemPrompt = String(body['systemPrompt'] ?? '');
    if (
      dynamicAgents.some((a) => a['name'] === name) ||
      (name === 'reviewer' && !deletedAgentNames.has('reviewer'))
    ) {
      res.status(409).json({
        error: `Agent already exists: ${name}`,
        code: 'agent_already_exists',
      });
      return;
    }
    deletedAgentNames.delete(name);
    const created = {
      kind: 'agent',
      name,
      description,
      systemPrompt,
      level: body['scope'] === 'global' ? 'user' : 'project',
      isBuiltin: false,
      hasTools: Array.isArray(body['tools']) && body['tools'].length > 0,
      ...(Array.isArray(body['tools']) ? { tools: body['tools'] } : {}),
      filePath: `${opts.workspaceCwd ?? '/proj'}/.qwen/agents/${name}.md`,
    };
    dynamicAgents.push(created);
    res.status(201).json({ agent: created });
  });

  app.delete('/workspace/agents/:agentType', (req, res) => {
    const name = String(req.params.agentType);
    deletedAgentNames.add(name);
    const idx = dynamicAgents.findIndex((a) => a['name'] === name);
    if (idx >= 0) dynamicAgents.splice(idx, 1);
    res.status(204).end();
  });

  app.get('/workspace/voice', (_req, res) => {
    const status = opts.workspaceVoiceStatus ?? 200;
    if (status !== 200) {
      res.status(status).json({ error: 'stub error' });
      return;
    }
    res.json(
      opts.workspaceVoiceResult ?? {
        v: 1,
        workspaceCwd: opts.workspaceCwd ?? '/proj',
        enabled: true,
        mode: 'tap',
        language: 'en-US',
        voiceModel: 'qwen-asr-turbo',
        availableVoiceModels: [
          {
            id: 'qwen-asr-turbo',
            name: 'Qwen ASR Turbo',
            transport: 'qwen-asr-chat',
          },
        ],
      },
    );
  });

  app.get('/workspaces/:id/session-info', (_req, res) => {
    const status = opts.workspaceSessionInfoStatus ?? 200;
    if (status !== 200) {
      res.status(status).json({ error: 'stub error' });
      return;
    }
    const list = opts.sessions ?? [];
    res.json(
      opts.workspaceSessionInfoResult ?? {
        active: list.length,
        archived: 1,
        total: list.length + 1,
        live: 0,
        expensive: true,
        cost: 'disk_scan',
      },
    );
  });

  app.get('/workspace/settings', (_req, res) => {
    const status = opts.workspaceSettingsStatus ?? 200;
    if (status !== 200) {
      res.status(status).json({ error: 'stub error' });
      return;
    }
    res.json(
      opts.workspaceSettingsResult ?? {
        v: 1,
        warnings: [],
        settings: [],
        disabledTools: [],
      },
    );
  });

  app.post('/workspace/settings', (req, res) => {
    state.lastSetSettingBody = req.body;
    state.setSettingBodies.push(req.body);
    const status = opts.setWorkspaceSettingStatus ?? 200;
    if (status !== 200) {
      res
        .status(status)
        .json(opts.setWorkspaceSettingBody ?? { error: 'stub error' });
      return;
    }
    const b = req.body as { scope?: unknown; key?: unknown; value?: unknown };
    res.json(
      opts.setWorkspaceSettingResult ?? {
        key: b.key,
        scope: b.scope,
        value: b.value,
        requiresRestart: false,
      },
    );
  });

  app.delete('/workspace/settings', (req, res) => {
    state.lastUnsetSettingQuery = req.query as Record<string, unknown>;
    const status = opts.unsetWorkspaceSettingStatus ?? 200;
    if (status !== 200) {
      res
        .status(status)
        .json(opts.unsetWorkspaceSettingBody ?? { error: 'stub error' });
      return;
    }
    res.json(
      opts.unsetWorkspaceSettingResult ?? {
        key: req.query.key,
        scope: req.query.scope,
        unset: true,
        requiresRestart: false,
      },
    );
  });

  app.get('/workspace/tools/catalog', (_req, res) => {
    const status = opts.workspaceToolsStatus ?? 200;
    if (status !== 200) {
      res
        .status(status)
        .json(opts.workspaceToolsErrorBody ?? { error: 'stub error' });
      return;
    }
    res.json(
      opts.workspaceToolsResult ?? {
        v: 1,
        tools: [
          {
            name: 'web_fetch',
            displayName: 'Web Fetch',
            disabled: false,
            source: 'builtin',
          },
          {
            name: 'write_file',
            displayName: 'Write File',
            disabled: true,
            source: 'builtin',
          },
        ],
      },
    );
  });

  app.post('/workspace/tools/:name/enable', (req, res) => {
    state.lastToolToggleBody = req.body;
    state.lastToolToggleName = req.params.name;
    const status =
      opts.toolToggleStatusByName?.[req.params.name] ??
      opts.toolToggleStatus ??
      200;
    if (status !== 200) {
      res.status(status).json(opts.toolToggleBody ?? { error: 'stub error' });
      return;
    }
    const b = req.body as { enabled?: unknown };
    res.json(
      opts.toolToggleResult ?? {
        toolName: req.params.name,
        enabled: typeof b.enabled === 'boolean' ? b.enabled : false,
      },
    );
  });

  app.get('/workspace/mcp', (_req, res) => {
    const status = opts.workspaceMcpStatus ?? 200;
    if (status !== 200) {
      res.status(status).json({ error: 'stub error' });
      return;
    }
    res.json(
      opts.workspaceMcpResult ?? {
        v: 1,
        workspaceCwd: opts.workspaceCwd ?? '/stub/workspace',
        initialized: true,
        servers: [],
        clientCount: 0,
      },
    );
  });

  app.post('/workspace/mcp/reload', (req, res) => {
    state.lastMcpReloadBody = req.body;
    const status = opts.mcpReloadStatus ?? 200;
    if (status !== 200) {
      res.status(status).json({ error: 'stub error' });
      return;
    }
    res.json(opts.mcpReloadResult ?? { accepted: true });
  });

  app.post('/workspace/mcp/initialize', (_req, res) => {
    state.mcpInitializeCalls++;
    const status = opts.mcpInitializeStatus ?? 200;
    if (status !== 200) {
      res.status(status).json({ error: 'stub error' });
      return;
    }
    res.json(opts.mcpInitializeResult ?? { accepted: true });
  });

  app.get('/workspace/mcp/:server/tools', (req, res) => {
    state.lastMcpToolsServer = req.params.server;
    const status = opts.mcpToolsStatus ?? 200;
    if (status !== 200) {
      res.status(status).json({ error: 'stub error' });
      return;
    }
    res.json(
      opts.mcpToolsResult ?? {
        v: 1,
        workspaceCwd: opts.workspaceCwd ?? '/stub/workspace',
        serverName: req.params.server,
        initialized: true,
        acpChannelLive: true,
        tools: [],
      },
    );
  });

  app.get('/workspace/mcp/:server/resources', (req, res) => {
    state.lastMcpResourcesServer = req.params.server;
    const status = opts.mcpResourcesStatus ?? 200;
    if (status !== 200) {
      res.status(status).json({ error: 'stub error' });
      return;
    }
    res.json(
      opts.mcpResourcesResult ?? {
        v: 1,
        workspaceCwd: opts.workspaceCwd ?? '/stub/workspace',
        serverName: req.params.server,
        initialized: true,
        acpChannelLive: true,
        resources: [],
      },
    );
  });

  app.post('/workspace/mcp/:server/restart', (req, res) => {
    state.lastMcpRestart = {
      server: req.params.server,
      ...(typeof req.query.entryIndex === 'string'
        ? { entryIndex: req.query.entryIndex }
        : {}),
    };
    const status = opts.mcpRestartStatus ?? 200;
    if (status !== 200) {
      res.status(status).json(opts.mcpRestartErrorBody ?? { error: 'stub error' });
      return;
    }
    res.json(
      opts.mcpRestartResult ?? {
        serverName: req.params.server,
        restarted: true,
        durationMs: 42,
      },
    );
  });

  app.post('/workspace/mcp/:server/:action', (req, res) => {
    state.lastMcpManage = {
      server: req.params.server,
      action: req.params.action,
    };
    const status = opts.mcpManageStatus ?? 200;
    if (status !== 200) {
      res.status(status).json(opts.mcpManageErrorBody ?? { error: 'stub error' });
      return;
    }
    res.json(
      opts.mcpManageResult ?? {
        serverName: req.params.server,
        action: req.params.action,
        ok: true,
        changed: true,
      },
    );
  });

  app.post('/workspace/config/mcp/:server/:action', (req, res) => {
    state.lastMcpConfigToggle = {
      scope: 'user',
      server: req.params.server,
      action: req.params.action,
    };
    const status = opts.mcpConfigToggleStatus ?? 200;
    if (status !== 200) {
      res
        .status(status)
        .json(opts.mcpConfigToggleErrorBody ?? { error: 'stub error' });
      return;
    }
    res.json(
      opts.mcpConfigToggleResult ?? {
        serverName: req.params.server,
        scope: 'user',
        action: req.params.action,
        ok: true,
        changed: true,
        activation: 'applied',
      },
    );
  });

  app.post('/workspaces/:workspace/config/mcp/:server/:action', (req, res) => {
    state.lastMcpConfigToggle = {
      scope: 'workspace',
      server: req.params.server,
      action: req.params.action,
      workspace: req.params.workspace,
    };
    const status = opts.mcpConfigToggleStatus ?? 200;
    if (status !== 200) {
      res
        .status(status)
        .json(opts.mcpConfigToggleErrorBody ?? { error: 'stub error' });
      return;
    }
    res.json(
      opts.mcpConfigToggleResult ?? {
        serverName: req.params.server,
        scope: 'workspace',
        action: req.params.action,
        ok: true,
        changed: true,
        activation: 'applied',
      },
    );
  });

  app.get('/usage/dashboard', (req, res) => {
    state.lastUsageDashboardQuery = { ...req.query };
    const status = opts.usageDashboardStatus ?? 200;
    if (status !== 200) {
      res
        .status(status)
        .json(opts.usageDashboardErrorBody ?? { error: 'stub error' });
      return;
    }
    if (opts.usageDashboardResult !== undefined) {
      res.json(opts.usageDashboardResult);
      return;
    }
    const range =
      typeof req.query.range === 'string' ? req.query.range : 'today';
    const rawDate =
      typeof req.query.date === 'string' ? req.query.date : undefined;
    const resolvedDate =
      rawDate === 'yesterday' ? '2026-12-22' : rawDate;
    const heatmapDays =
      typeof req.query.heatmapDays === 'string'
        ? Number.parseInt(req.query.heatmapDays, 10)
        : 183;
    res.json({
      generatedAt: '2026-12-23T12:00:00.000Z',
      range,
      ...(resolvedDate ? { date: resolvedDate } : {}),
      summary: {
        totalTokens: 125000,
        inputTokens: 100000,
        outputTokens: 25000,
        cachedTokens: 60000,
        thoughtsTokens: 4000,
        requests: 18,
        sessions: 3,
        toolCalls: 42,
        linesAdded: 310,
        linesRemoved: 95,
        cacheReadRate: 0.6,
      },
      models: [
        {
          model: 'qwen3-coder',
          totalTokens: 100000,
          cacheReadRate: 0.65,
          share: 0.8,
        },
        {
          model: 'qwen3-flash',
          totalTokens: 25000,
          cacheReadRate: 0.4,
          share: 0.2,
        },
      ],
      skills: [{ name: 'triage', count: 5 }],
      daily: [
        { date: '2026-12-22', tokens: 80000, sessions: 2 },
        { date: '2026-12-23', tokens: 125000, sessions: 3 },
      ],
      recentDaily: [
        { date: '2026-12-22', tokens: 80000, sessions: 2 },
        { date: '2026-12-23', tokens: 125000, sessions: 3 },
      ],
      heatmap: {
        '2026-12-22': { tokens: 80000, cacheReadRate: 0.5 },
        '2026-12-23': { tokens: 125000, cacheReadRate: 0.6 },
      },
      heatmapDays,
    });
  });

  app.get('/health', (_req, res) => res.json({ status: 'ok' }));

  app.get('/capabilities', (_req, res) => {
    const status = opts.capabilitiesStatus ?? 200;
    if (status !== 200) {
      res.status(status).json({ error: 'stub error' });
      return;
    }
    res.json({
      v: 1,
      mode: 'http-bridge',
      features: opts.capabilitiesFeatures ?? [],
      modelServices: [],
      workspaceCwd: opts.workspaceCwd ?? '/stub/workspace',
    });
  });

  app.get('/workspace/:cwd/sessions', (_req, res) => {
    res.json({ sessions: opts.sessions ?? [] });
  });

  const openEventStreams = new Map<
    string,
    Set<{ res: express.Response; nextId: () => number }>
  >();
  const livePromptHistory = new Map<
    string,
    Array<{ id: number; type: string; data: unknown }>
  >();

  app.get('/session/:id/events', (req, res) => {
    const sessionId = String(req.params.id);
    const rawCursor = req.headers['last-event-id'] as string | undefined;
    state.lastEventIdHeader = rawCursor;
    if (opts.eventsStatus && opts.eventsStatus !== 200) {
      res.status(opts.eventsStatus).json({ error: 'stub error' });
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    // Extend `frames` with any scripted `permissionFrames`, assigning ids
    // sequentially so both sets replay through the same JSON-envelope
    // convention documented below.
    const baseFrames = opts.permissionFrames
      ? [
          ...frames,
          ...opts.permissionFrames.map((f, i) => ({
            id: frames.length + i + 1,
            type: f.type,
            data: f.data,
          })),
        ]
      : frames;
    const extraFrames = livePromptHistory.get(sessionId) ?? [];
    const allFrames = [...baseFrames, ...extraFrames];
    const parsedCursor =
      opts.promptBroadcastsEvents &&
      rawCursor !== undefined &&
      /^\d+$/.test(rawCursor)
        ? Number.parseInt(rawCursor, 10)
        : 0;
    for (const f of allFrames) {
      if (parsedCursor > 0 && f.id <= parsedCursor) continue;
      // IMPORTANT: the SDK's parseSseStream reads the event id from INSIDE
      // the data JSON envelope (`parsed.id`, required to be an integer >= 1),
      // and ignores the SSE `id:` line. So the id MUST live in the JSON. We
      // also emit the `id:` line to mirror real SSE framing (harmless; the
      // DaemonClient ignores it, but downstream EventSource clients use it).
      res.write(`id: ${f.id}\n`);
      res.write(
        `data: ${JSON.stringify({
          v: 1,
          id: f.id,
          type: f.type,
          data: f.data,
          ...('_meta' in f && f._meta !== undefined ? { _meta: f._meta } : {}),
        })}\n\n`,
      );
    }
    if (opts.holdOpenMs) {
      let ended = false;
      let nextLiveId =
        (allFrames.length > 0 ? allFrames[allFrames.length - 1]!.id : 0) + 1;
      const subscriber = { res, nextId: () => nextLiveId++ };
      let subs = openEventStreams.get(sessionId);
      if (!subs) {
        subs = new Set();
        openEventStreams.set(sessionId, subs);
      }
      subs.add(subscriber);
      const cleanupSub = () => {
        subs?.delete(subscriber);
        if (subs && subs.size === 0) openEventStreams.delete(sessionId);
      };
      const ticker =
        opts.liveFrameIntervalMs && opts.liveFrameIntervalMs > 0
          ? setInterval(() => {
              if (ended) return;
              const id = nextLiveId++;
              res.write(`id: ${id}\n`);
              res.write(
                `data: ${JSON.stringify({
                  v: 1,
                  id,
                  type: 'session_update',
                  data: { tick: id },
                })}\n\n`,
              );
            }, opts.liveFrameIntervalMs)
          : undefined;
      const timer = setTimeout(() => {
        ended = true;
        cleanupSub();
        if (ticker) clearInterval(ticker);
        res.end();
      }, opts.holdOpenMs);
      req.on('close', () => {
        cleanupSub();
        if (!ended) {
          state.eventsAbortedByClient = true;
          clearTimeout(timer);
          if (ticker) clearInterval(ticker);
        }
      });
      return;
    }
    res.end();
  });

  app.post('/session/:id/permission/:requestId', (req, res) => {
    state.lastRespondedPermission = {
      requestId: req.params.requestId,
      response: req.body,
    };
    const status = opts.permissionStatus ?? 200;
    res.status(status).json(status === 200 ? {} : { error: 'no pending' });
  });

  app.get('/session/:id/supported-commands', (req, res) => {
    const status = opts.supportedCommandsStatus ?? 200;
    if (status !== 200) {
      res.status(status).json({ error: 'stub error' });
      return;
    }
    res.json({
      v: 1,
      sessionId: req.params.id,
      availableSkills: opts.supportedSkills ?? ['review'],
      availableCommands: opts.supportedCommands ?? [],
    });
  });

  app.get('/session/:id/context', (req, res) => {
    const status = opts.contextStatusCode ?? 200;
    if (status !== 200) {
      res.status(status).json({ error: 'stub error' });
      return;
    }
    const cwd = opts.workspaceCwd ?? '/proj';
    res.status(200).json(
      opts.contextStatus ?? {
        v: 1,
        sessionId: req.params.id,
        workspaceCwd: cwd,
        state: {
          models: {
            v: 1,
            workspaceCwd: cwd,
            initialized: true,
            current: { authType: 'openai', modelId: 'qwen3-coder:30b' },
            providers: [
              {
                kind: 'model_provider',
                authType: 'openai',
                current: true,
                models: [
                  {
                    modelId: 'qwen3-coder:30b',
                    baseModelId: 'qwen3-coder:30b',
                    name: 'Qwen3 Coder 30B',
                    contextLimit: 262144,
                    isCurrent: true,
                    isRuntime: false,
                  },
                ],
              },
            ],
          },
          modes: {
            currentModeId: 'default',
            availableModes: [
              { id: 'default', name: 'Auto mode', description: 'auto' },
              { id: 'yolo', name: 'YOLO', description: 'yolo' },
            ],
          },
          configOptions: [],
        },
      },
    );
  });

  app.get('/session/:id/context-usage', (req, res) => {
    const status = opts.contextUsageStatusCode ?? 200;
    if (status !== 200) {
      res.status(status).json({ error: 'stub error' });
      return;
    }
    const cwd = opts.workspaceCwd ?? '/proj';
    // A real fill against a 262144-token window: 25% used. The numbers are the
    // daemon's own shape, so a test that reads one field cannot accidentally
    // be reading a different route's payload.
    res.status(200).json(
      opts.contextUsageStatus ?? {
        v: 1,
        sessionId: req.params.id,
        workspaceCwd: cwd,
        usage: {
          modelName: 'qwen3-coder:30b',
          totalTokens: 65536,
          contextWindowSize: 262144,
          breakdown: {
            systemPrompt: 4096,
            builtinTools: 8192,
            mcpTools: 0,
            memoryFiles: 1024,
            skills: 512,
            messages: 51712,
            freeSpace: 196608,
            autocompactBuffer: 0,
          },
          builtinTools: [],
          mcpTools: [],
          memoryFiles: [],
          skills: [],
          isEstimated: false,
          showDetails: req.query['detail'] === 'true',
        },
        formattedText: 'Context usage: 65536/262144',
      },
    );
  });

  app.get('/session/:id/export', (req, res) => {
    const status = opts.exportStatusCode ?? 200;
    if (status !== 200) {
      res.status(status).json({ error: 'stub error' });
      return;
    }
    const formats = ['html', 'md', 'json', 'jsonl'];
    const mime: Record<string, string> = {
      html: 'text/html; charset=utf-8',
      md: 'text/markdown; charset=utf-8',
      json: 'application/json; charset=utf-8',
      jsonl: 'application/x-ndjson; charset=utf-8',
    };
    const requested =
      typeof req.query['format'] === 'string' ? req.query['format'] : '';
    // The daemon owns the format vocabulary and answers one it does not know
    // with 400 + allowedFormats. The stub refuses the same way, because a stub
    // that only ever said 200 could not prove the gateway relays a refusal
    // rather than laundering it.
    if (requested.length > 0 && !formats.includes(requested)) {
      res.status(400).json({
        error: 'Invalid export format',
        code: 'invalid_export_format',
        format: requested,
        allowedFormats: formats,
      });
      return;
    }
    const format = requested.length > 0 ? requested : 'html';
    // Raw file bytes plus the two headers the SDK rebuilds
    // {content, filename, mimeType} from. A JSON body here would let the
    // gateway pass a test for a response shape the real daemon never sends.
    const content =
      opts.exportContent ?? `# session ${String(req.params.id).slice(0, 8)}\n`;
    res
      .status(200)
      .set('Content-Type', mime[format] ?? 'text/plain')
      .set(
        'Content-Disposition',
        `attachment; filename="session-${String(req.params.id).slice(0, 8)}.${format}"`,
      )
      .send(content);
  });

  app.get('/session/:id/transcript', (req, res) => {
    // Records the query the caller's request carried. The gateway relays the
    // paging parameters rather than re-deriving them, so this is the only
    // place a test can see whether they survived the trip.
    state.lastTranscriptQuery = Object.fromEntries(
      Object.entries(req.query as Record<string, unknown>),
    );
    const status = opts.transcriptStatusCode ?? 200;
    if (status !== 200) {
      // The daemon answers a bad anchor combination with 400 +
      // `invalid_transcript_cursor`. The stub refuses the same way so a test
      // can prove the gateway passes that verdict through.
      res.status(status).json({
        error: 'Invalid transcript cursor and anchor combination',
        code: 'invalid_transcript_cursor',
      });
      return;
    }
    if (opts.transcriptPage !== undefined) {
      res.status(200).json(opts.transcriptPage);
      return;
    }
    res.status(200).json({
      v: 1,
      sessionId: String(req.params.id),
      events: [
        // Stored events as the daemon serves them (checked against a live
        // daemon, #202): the ACP update spread onto `data`, its clock at
        // `data._meta.timestamp` (epoch ms, the record's own time) beside the
        // record id, and nothing on the envelope. The live stream and the WAL
        // are the ones that stamp the envelope (`_meta.serverTimestamp`); a
        // fixture that did the same here hid the missing-times bug in #171.
        {
          v: 1,
          type: 'session_update',
          data: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: 'first record' },
            _meta: {
              timestamp: 1_767_225_600_000,
              'qwen.session.recordId': 'rec-1',
            },
          },
        },
        {
          v: 1,
          type: 'session_update',
          data: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'second record' },
            _meta: {
              timestamp: 1_767_225_601_000,
              'qwen.session.recordId': 'rec-2',
            },
          },
        },
      ],
      nextCursor: 'eyJyZWNvcmRJZCI6IjIifQ',
      hasMore: true,
      startTime: '2026-01-01T00:00:00.000Z',
    });
  });

  app.get('/session/:id/turn-index', (req, res) => {
    state.lastTurnIndexQuery = Object.fromEntries(
      Object.entries(req.query as Record<string, unknown>),
    );
    const status = opts.turnIndexStatusCode ?? 200;
    if (status !== 200) {
      // The daemon answers a `start` with no `snapshot` with 400 +
      // `invalid_transcript_cursor`. The stub refuses the same way so a test can
      // prove the gateway passes that verdict through rather than laundering it.
      res.status(status).json({
        error: 'Invalid turn index paging parameters',
        code: 'invalid_transcript_cursor',
      });
      return;
    }
    if (opts.turnIndexPage !== undefined) {
      res.status(200).json(opts.turnIndexPage);
      return;
    }
    res.status(200).json({
      v: 1,
      sessionId: String(req.params.id),
      snapshot: 'sn-1',
      totalTurns: 2,
      start: 0,
      turns: [
        // Real DaemonSessionTurnIndexEntry shapes. A made-up entry here would
        // let a caller that understands nothing still report a two-turn index.
        {
          ordinal: 0,
          turnId: 'turn-1',
          kind: 'prompt',
          promptId: 'prompt-1',
          timestamp: '2026-01-01T00:00:00.000Z',
          label: 'first turn',
        },
        {
          ordinal: 1,
          turnId: 'turn-2',
          kind: 'prompt',
          promptId: 'prompt-2',
          timestamp: '2026-01-01T00:01:00.000Z',
          label: 'second turn',
        },
      ],
      startTime: '2026-01-01T00:00:00.000Z',
    });
  });

  // The daemon registers `current` before `/turns/:promptId` and answers with
  // its `BridgeTurnStatus` as-is (packages/cli/src/serve/routes/session.ts).
  app.get('/session/:id/turns/current', (req, res) => {
    state.currentTurnReads += 1;
    const status = opts.currentTurnStatusCode ?? 200;
    if (status !== 200) {
      res.status(status).json({ error: 'Not Found' });
      return;
    }
    const body =
      typeof opts.currentTurn === 'function'
        ? (opts.currentTurn as () => unknown)()
        : opts.currentTurn;
    res
      .status(200)
      .json(body ?? { sessionId: String(req.params.id), state: 'idle' });
  });

  app.post('/session/:id/recap', (req, res) => {
    state.lastRecapSessionId = String(req.params.id);
    const status = opts.recapStatusCode ?? 200;
    if (status !== 200) {
      // A daemon from before the route existed 404s, with no code in the
      // body to tell anyone. The stub refuses the same way so a test can
      // prove the gateway reports an old daemon as old rather than as a
      // conversation that has gone missing.
      res.status(status).json({ error: 'Not Found' });
      return;
    }
    if (opts.recapResult !== undefined) {
      res.status(200).json(opts.recapResult);
      return;
    }
    res.status(200).json({
      sessionId: String(req.params.id),
      // A real DaemonSessionRecapResult: one sentence, in the daemon's own
      // voice, naming what the conversation was about.
      recap: 'Asked why paging skipped a row, then fixed the offset math.',
    });
  });

  app.post('/session/:id/btw', (req, res) => {
    state.lastBtwSessionId = String(req.params.id);
    const question = (req.body as { question?: unknown } | undefined)?.question;
    state.lastBtwQuestion = typeof question === 'string' ? question : undefined;
    const status = opts.btwStatusCode ?? 200;
    if (status !== 200) {
      // Default refusal is the shapeless 404 of a daemon that has no such
      // route, which is what the gateway must report as the daemon being old
      // rather than as a conversation that has gone missing. A test wanting
      // the other 404, the guard's session_not_found, supplies it through
      // btwResult.
      res.status(status).json(opts.btwResult ?? { error: 'Not Found' });
      return;
    }
    if (opts.btwResult !== undefined) {
      res.status(200).json(opts.btwResult);
      return;
    }
    res.status(200).json({
      sessionId: String(req.params.id),
      // A real DaemonSessionBtwResult: an answer to the question that was
      // asked, and null is a legal value the gateway has to carry.
      answer:
        'It skipped a row because the offset was computed before the filter.',
    });
  });

  app.post('/session/:id/worktree-reset', (req, res) => {
    state.lastWorktreeReset = {
      sessionId: String(req.params.id),
      body: req.body,
    };
    const status = opts.worktreeResetStatusCode ?? 200;
    if (status !== 200) {
      // Default refusal is the active-transfer 409, the one a caller can act
      // on. The gateway must tell the three 409 codes apart, so a scenario
      // wanting a specific one names its code through worktreeResetResult.
      res.status(status).json(
        opts.worktreeResetResult ?? {
          error: 'Conflict',
          code: 'worktree_reset_active',
        },
      );
      return;
    }
    if (opts.worktreeResetResult !== undefined) {
      res.status(200).json(opts.worktreeResetResult);
      return;
    }
    state.worktreeResetCount += 1;
    // A real fresh transfer: a DIFFERENT session id, and an owner-style client
    // id registered on the replacement. Both are the point of this stub - a
    // relay that echoed the request id, or that kept the client id for the
    // caller instead of releasing it, would look fine and be wrong.
    res.status(200).json({
      sessionId: `s-after-reset-${state.worktreeResetCount}`,
      clientId: `client-owner-style-${state.worktreeResetCount}`,
    });
  });

  app.post('/session/:id/detach', (req, res) => {
    state.detachCalls.push({
      sessionId: String(req.params.id),
      clientId: req.get('X-Qwen-Client-Id') ?? undefined,
    });
    res.status(opts.detachStatusCode ?? 204).end();
  });

  // What the session produced. The envelope shape is the daemon's own
  // (v, sessionId, artifacts, generatedAt, limits) and each entry carries the
  // fields the store builds, so a gateway that reshaped it would be tested
  // against a fiction.
  app.get('/session/:id/artifacts', (req, res) => {
    state.lastArtifactListSessionId = String(req.params.id);
    const status = opts.artifactListStatus ?? 200;
    if (status !== 200) {
      res.status(status).json({ error: 'stub error' });
      return;
    }
    // #127: what a client added (POST below) is listed after the rows the
    // stub was given, and what was removed is not, as the daemon's own list
    // would answer. With neither, the body is exactly the one configured.
    if (opts.artifactListResult !== undefined) {
      res
        .status(200)
        .json(s127Listed(String(req.params.id), opts.artifactListResult));
      return;
    }
    res.status(200).json(
      s127Listed(String(req.params.id), {
        v: 1,
        sessionId: String(req.params.id),
        generatedAt: '2026-10-26T09:00:00.000Z',
        limits: { maxArtifacts: 64 },
        artifacts: s127DefaultArtifacts,
      }),
    );
  });
  // The two rows the list answers when no scenario supplies its own.
  const s127DefaultArtifacts: Array<Record<string, unknown>> = [
    {
      id: 'art-web-1',
      kind: 'html',
      storage: 'snapshot',
      source: 'tool',
      status: 'available',
      title: 'Saved webpage: paging notes',
      url: 'https://example.com/paging',
      mimeType: 'text/html',
      sizeBytes: 2048,
      retention: 'session',
      clientRetained: false,
      createdAt: '2026-10-26T08:00:00.000Z',
      updatedAt: '2026-10-26T08:00:00.000Z',
    },
    {
      id: 'art-file-1',
      kind: 'file',
      storage: 'workspace',
      source: 'client',
      status: 'available',
      title: 'decisions.md',
      workspacePath: 'decisions.md',
      mimeType: 'text/markdown',
      sizeBytes: 512,
      retention: 'session',
      clientRetained: true,
      createdAt: '2026-10-26T08:30:00.000Z',
      updatedAt: '2026-10-26T08:30:00.000Z',
    },
  ];

  // The snapshot read answers with the body AND the headers the daemon chose
  // (session.ts:7331-7336), not just the bytes. The SDK discards those headers
  // before the gateway ever sees a value, so the route restates them; serving
  // anything else here would let that restatement be tested against itself
  // rather than against the source of truth.
  app.get('/session/:id/artifacts/:artifactId/content', (req, res) => {
    state.lastArtifactContent = {
      sessionId: String(req.params.id),
      artifactId: String(req.params.artifactId),
    };
    const status = opts.artifactContentStatus ?? 200;
    if (status !== 200) {
      res.status(status).json(
        opts.artifactContentErrorBody ?? {
          error: 'artifact_snapshot_unavailable',
          message: 'Saved webpage version is missing or has changed.',
        },
      );
      return;
    }
    res
      .status(200)
      .set({
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Disposition': 'attachment; filename="saved-webpage.html"',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, no-store',
      })
      .send(opts.artifactContentBody ?? '<!doctype html><p>saved snapshot</p>');
  });

  app.get('/session/:id/resources', (req, res) => {
    state.lastResourcesSessionId = String(req.params.id);
    const status = opts.resourcesStatusCode ?? 200;
    if (status !== 200) {
      res.status(status).json({ error: 'stub error' });
      return;
    }
    if (opts.resourcesResult !== undefined) {
      res.status(200).json(opts.resourcesResult);
      return;
    }
    const cwd = opts.workspaceCwd ?? '/proj';
    // A real DaemonSessionResourcesStatus, and note what is NOT here: the
    // name-keyed hasOAuthTokens, requiresAuth, authenticationState and
    // authenticationError fields are absent on this route by design
    // (packages/sdk-typescript/src/daemon/types.ts:2526-2533), so leaving them
    // out is what the daemon actually sends. A stub that filled them in would
    // let a page that draws an auth verdict pass while the real route could
    // only ever feed it absence.
    res.status(200).json({
      v: 1,
      sessionId: String(req.params.id),
      workspaceCwd: cwd,
      skills: {
        v: 1,
        workspaceCwd: cwd,
        initialized: true,
        skills: [
          {
            kind: 'skill',
            name: 'pdf',
            description: 'Read a PDF',
            level: 'user',
            modelInvocable: true,
          },
          {
            kind: 'skill',
            name: 'quiet-skill',
            description: 'Turned off',
            level: 'bundled',
            modelInvocable: false,
            disabledReason: 'default',
          },
        ],
      },
      mcp: {
        v: 1,
        workspaceCwd: cwd,
        initialized: true,
        source: 'live',
        servers: [
          {
            kind: 'mcp_server',
            name: 'playwright',
            mcpStatus: 'connected',
            transport: 'stdio',
            disabled: false,
          },
          {
            kind: 'mcp_server',
            name: 'sleepy',
            mcpStatus: 'disconnected',
            transport: 'sse',
            disabled: true,
          },
        ],
        clientCount: 2,
        clientBudget: 4,
        budgetMode: 'enforce',
      },
    });
  });

  app.get('/session/:id/stats', (req, res) => {
    state.lastStatsSessionId = String(req.params.id);
    const status = opts.statsStatusCode ?? 200;
    if (status !== 200) {
      res.status(status).json({ error: 'stub error' });
      return;
    }
    if (opts.statsResult !== undefined) {
      res.status(200).json(opts.statsResult);
      return;
    }
    const cwd = opts.workspaceCwd ?? '/proj';
    // A real DaemonSessionStatsStatus. Every number here is deliberately
    // unlike the context-usage stub's 65536/262144, so a test that reads a
    // token count cannot accidentally be reading the other route's payload.
    res.status(200).json({
      v: 1,
      sessionId: String(req.params.id),
      workspaceCwd: cwd,
      sessionStartTimeMs: 1_767_225_600_000,
      durationMs: 5_400_000,
      promptCount: 7,
      models: {
        'qwen3-coder:30b': {
          api: { totalRequests: 42, totalErrors: 1, totalLatencyMs: 91_000 },
          tokens: {
            prompt: 120_000,
            candidates: 8_000,
            total: 128_000,
            cached: 30_000,
            thoughts: 2_000,
          },
        },
      },
      sources: [
        {
          id: 'inv-1',
          type: 'general-purpose',
          name: 'audit the paging path',
          tokens: {
            prompt: 9_000,
            candidates: 500,
            total: 9_500,
            cached: 0,
            thoughts: 0,
          },
        },
      ],
      tools: {
        totalCalls: 12,
        totalSuccess: 10,
        totalFail: 2,
        totalDurationMs: 4_200,
        byName: {
          read_file: {
            count: 8,
            success: 7,
            fail: 1,
            durationMs: 900,
            decisions: {
              accept: 7,
              reject: 0,
              modify: 0,
              auto_accept: 1,
            },
          },
          run_shell_command: {
            count: 4,
            success: 3,
            fail: 1,
            durationMs: 3_300,
            decisions: {
              accept: 2,
              reject: 1,
              modify: 0,
              auto_accept: 1,
            },
          },
        },
      },
      files: { totalLinesAdded: 140, totalLinesRemoved: 22 },
      skills: {
        totalCalls: 1,
        totalSuccess: 1,
        totalFail: 0,
        byName: { review: { count: 1, success: 1, fail: 0 } },
      },
    });
  });

  // -- Session agents (#110) --------------------------------------------
  // Shapes copied from the SDK's DaemonSessionAgentsStatus, DaemonAgentTrace
  // and DaemonSessionSavedWorkflowStatus (sdk-typescript/src/daemon/types.ts),
  // which mirror the daemon's ServeSession* types.

  app.get('/session/:id/agents', (req, res) => {
    const sessionId = String(req.params.id);
    state.lastAgentsSessionId = sessionId;
    state.agentsReadCount += 1;
    const status = opts.sessionAgentsStatus ?? 200;
    if (status !== 200) {
      if (opts.sessionAgentsErrorBody === undefined) res.status(status).end();
      else res.status(status).json(opts.sessionAgentsErrorBody);
      return;
    }
    const given =
      typeof opts.sessionAgentsResult === 'function'
        ? (opts.sessionAgentsResult as (id: string) => unknown)(sessionId)
        : opts.sessionAgentsResult;
    res
      .status(200)
      .json(given ?? { v: 1, sessionId, now: Date.now(), tasks: [] });
  });

  app.get('/session/:id/agent-trace', (req, res) => {
    const sessionId = String(req.params.id);
    state.lastAgentTraceQuery = Object.fromEntries(
      Object.entries(req.query as Record<string, unknown>),
    );
    const status = opts.agentTraceStatus ?? 200;
    if (status !== 200) {
      if (opts.agentTraceErrorBody === undefined) res.status(status).end();
      else res.status(status).json(opts.agentTraceErrorBody);
      return;
    }
    const whole = (opts.agentTraceResult ?? {
      v: 1,
      sessionId,
      nodes: [],
      rootAgentIds: [],
      warnings: [],
    }) as { nodes?: Array<{ rootAgentId?: string }> } & Record<string, unknown>;
    const root = req.query['rootAgentId'];
    if (typeof root !== 'string' || !Array.isArray(whole.nodes)) {
      res.status(200).json(whole);
      return;
    }
    const nodes = whole.nodes.filter((n) => n.rootAgentId === root);
    res.status(200).json({
      ...whole,
      nodes,
      rootAgentIds: [...new Set(nodes.map((n) => n.rootAgentId))].sort(),
    });
  });

  app.get('/session/:id/saved-workflows/:name', (req, res) => {
    const sessionId = String(req.params.id);
    const name = String(req.params.name);
    state.lastSavedWorkflow = { sessionId, name };
    const status = opts.savedWorkflowStatus ?? 200;
    if (status !== 200) {
      res.status(status).json({ error: 'stub error' });
      return;
    }
    res.status(200).json({
      v: 1,
      sessionId,
      name,
      workflow: opts.savedWorkflowResult ?? null,
    });
  });

  // -- Session tasks and workflow runs (#110) ---------------------------
  // GET /session/:id/tasks answers the plain list, and adds the workflow rows
  // only for `?includeWorkflows=true` on a trusted workspace, which is the
  // daemon's own rule (cli/src/serve/routes/session.ts, includeWorkflows:
  // runtime.trusted && query === 'true'). The two POSTs answer the shapes of
  // the daemon's `cancel` and `workflow-action` handlers, including their
  // untrusted-workspace answers.
  const s110Trusted = (): boolean => opts.workspaceTrusted !== false;
  const s110Rows = (
    given: unknown[] | ((sessionId: string) => unknown[]) | undefined,
    sessionId: string,
  ): unknown[] =>
    (typeof given === 'function' ? given(sessionId) : given) ?? [];

  app.get('/session/:id/tasks', (req, res) => {
    const sessionId = String(req.params.id);
    state.tasksQueries.push(
      Object.fromEntries(Object.entries(req.query as Record<string, unknown>)),
    );
    const withWorkflows =
      s110Trusted() && req.query['includeWorkflows'] === 'true';
    res.status(200).json({
      v: 1,
      sessionId,
      now: Date.now(),
      tasks: [
        ...s110Rows(opts.tasksResult, sessionId),
        ...(withWorkflows ? s110Rows(opts.workflowTasksResult, sessionId) : []),
      ],
    });
  });

  app.get('/session/:id/tasks/:taskId/output', (req, res) => {
    const sessionId = String(req.params.id);
    const taskId = String(req.params.taskId);
    const query = Object.fromEntries(
      Object.entries(req.query as Record<string, unknown>),
    );
    state.taskOutputQueries.push({ sessionId, taskId, query });
    const withWorkflows =
      s110Trusted() && req.query['includeWorkflows'] === 'true';
    const allTasks = [
      ...s110Rows(opts.tasksResult, sessionId),
      ...(withWorkflows ? s110Rows(opts.workflowTasksResult, sessionId) : []),
    ] as Array<Record<string, unknown>>;
    const matched = allTasks.find(
      (t) =>
        t['id'] === taskId &&
        (query['kind'] === undefined || t['kind'] === query['kind']),
    );
    const custom =
      typeof opts.taskOutputsResult === 'function'
        ? opts.taskOutputsResult(sessionId, taskId, query)
        : opts.taskOutputsResult?.[taskId];
    if (!matched && custom === undefined) {
      res.status(404).json({
        error: `Task not found: ${taskId}`,
        code: 'task_not_found',
        sessionId,
        taskId,
      });
      return;
    }
    if (custom !== undefined) {
      res.status(200).json(custom);
      return;
    }
    const kind = String(matched?.['kind'] ?? 'shell');
    res.status(200).json({
      v: 1,
      sessionId,
      taskId,
      kind,
      label: String(matched?.['label'] ?? taskId),
      status: String(matched?.['status'] ?? 'running'),
      available: kind !== 'monitor',
      ...(kind === 'monitor' ? { reason: 'no_output_file' } : {}),
      content: '',
      truncated: false,
      byteLength: 0,
      totalBytes: 0,
    });
  });

  app.post('/session/:id/tasks/:taskId/cancel', (req, res) => {
    const sessionId = String(req.params.id);
    const taskId = String(req.params.taskId);
    const body = (req.body ?? {}) as Record<string, unknown>;
    state.taskCancels.push({ sessionId, taskId, body });
    if (body['kind'] === 'workflow' && !s110Trusted()) {
      res.status(200).json({ cancelled: false, reason: 'disabled' });
      return;
    }
    res.status(200).json(opts.taskCancelVerdict ?? { cancelled: true });
  });

  app.post('/session/:id/tasks/:taskId/workflow-action', (req, res) => {
    const sessionId = String(req.params.id);
    const taskId = String(req.params.taskId);
    const body = (req.body ?? {}) as Record<string, unknown>;
    state.workflowActions.push({ sessionId, taskId, body });
    if (!s110Trusted()) {
      res.status(200).json({ changed: false });
      return;
    }
    const changed = opts.workflowActionChanged !== false;
    res
      .status(200)
      .json(changed ? { changed: true, taskId } : { changed: false });
  });

  app.post('/session/:id/subagents/:subagentRef/message', (req, res) => {
    const sessionId = String(req.params.id);
    const subagentRef = String(req.params.subagentRef);
    const body = (req.body ?? {}) as { message?: unknown };
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    state.subagentMessages.push({ sessionId, subagentRef, message });
    const status = opts.subagentMessageStatus ?? 200;
    const given =
      typeof opts.subagentMessageResult === 'function'
        ? (
            opts.subagentMessageResult as (a: {
              sessionId: string;
              subagentRef: string;
              message: string;
            }) => unknown
          )({ sessionId, subagentRef, message })
        : opts.subagentMessageResult;
    if (status !== 200) {
      res.status(status).json(given ?? { error: 'stub error' });
      return;
    }
    res.status(200).json(
      given ?? {
        sessionId,
        subagentRef,
        delivered: true,
        action: 'queued',
        status: 'running',
      },
    );
  });

  app.post('/session/:id/subagents/:subagentRef/pause', (req, res) => {
    const sessionId = String(req.params.id);
    const subagentRef = String(req.params.subagentRef);
    state.subagentPauses.push({ sessionId, subagentRef });
    const status = opts.subagentPauseStatus ?? 200;
    const given =
      typeof opts.subagentPauseResult === 'function'
        ? (
            opts.subagentPauseResult as (a: {
              sessionId: string;
              subagentRef: string;
            }) => unknown
          )({ sessionId, subagentRef })
        : opts.subagentPauseResult;
    if (status !== 200) {
      res.status(status).json(given ?? { error: 'stub error' });
      return;
    }
    res.status(200).json(
      given ?? {
        sessionId,
        subagentRef,
        taskId: subagentRef,
        outcome: 'paused',
        status: 'paused',
        agentId: subagentRef,
      },
    );
  });

  app.post('/session/:id/subagents/:subagentRef/resume', (req, res) => {
    const sessionId = String(req.params.id);
    const subagentRef = String(req.params.subagentRef);
    const body = (req.body ?? {}) as { message?: unknown };
    const message =
      typeof body.message === 'string' && body.message.trim().length > 0
        ? body.message.trim()
        : undefined;
    state.subagentResumes.push({ sessionId, subagentRef, message });
    const status = opts.subagentResumeStatus ?? 200;
    const given =
      typeof opts.subagentResumeResult === 'function'
        ? (
            opts.subagentResumeResult as (a: {
              sessionId: string;
              subagentRef: string;
              message?: string;
            }) => unknown
          )({ sessionId, subagentRef, message })
        : opts.subagentResumeResult;
    if (status !== 200) {
      res.status(status).json(given ?? { error: 'stub error' });
      return;
    }
    res.status(200).json(
      given ?? {
        sessionId,
        subagentRef,
        taskId: subagentRef,
        outcome: 'resumed',
        status: 'running',
      },
    );
  });

  app.post('/session/:id/subagents/:subagentRef/abandon', (req, res) => {
    const sessionId = String(req.params.id);
    const subagentRef = String(req.params.subagentRef);
    state.subagentAbandons.push({ sessionId, subagentRef });
    const status = opts.subagentAbandonStatus ?? 200;
    const given =
      typeof opts.subagentAbandonResult === 'function'
        ? (
            opts.subagentAbandonResult as (a: {
              sessionId: string;
              subagentRef: string;
            }) => unknown
          )({ sessionId, subagentRef })
        : opts.subagentAbandonResult;
    if (status !== 200) {
      res.status(status).json(given ?? { error: 'stub error' });
      return;
    }
    res.status(200).json(
      given ?? {
        sessionId,
        subagentRef,
        taskId: subagentRef,
        outcome: 'abandoned',
        status: 'cancelled',
      },
    );
  });

  // -- Workspace file reads (add-capability-parity #107) ----------------
  // The daemon's four reads answer JSON (the SDK calls r.json() on each), so
  // the stub does too. Each records the query it received: the gateway's job
  // is to carry the caller's path/pattern through to the daemon, and a stub
  // that never looked at what arrived could not prove it happened.

  app.get('/list', (req, res) => {
    state.lastListQuery = Object.fromEntries(
      Object.entries(req.query as Record<string, unknown>),
    );
    const status = opts.listStatus ?? 200;
    if (status !== 200) {
      res.status(status).json(opts.listErrorBody ?? { error: 'stub error' });
      return;
    }
    // #123 (directories): a directory the tree knows lists its own children.
    const listPath = String(req.query['path'] ?? '.');
    if (!opts.listResult && stubTree.get(listPath) === 'dir') {
      res.status(200).json({
        kind: 'list',
        path: listPath,
        entries: stubChildren(listPath),
        truncated: false,
        matchedIgnore: null,
      });
      return;
    }
    const defaults = [
      { name: 'src', kind: 'directory', ignored: false },
      { name: 'README.md', kind: 'file', ignored: false },
      { name: 'node_modules', kind: 'directory', ignored: true },
    ].filter((e) => !stubRootGone.has(e.name));
    const rootExtras =
      !opts.listResult && (listPath === '.' || listPath === '')
        ? stubChildren('.').filter(
            (e) => !defaults.some((d) => d.name === e.name),
          )
        : [];
    res.status(200).json(
      opts.listResult ?? {
        kind: 'list',
        path: listPath,
        entries: [...defaults, ...rootExtras],
        truncated: false,
        matchedIgnore: null,
      },
    );
  });

  app.get('/glob', (req, res) => {
    state.lastGlobQuery = Object.fromEntries(
      Object.entries(req.query as Record<string, unknown>),
    );
    const status = opts.globStatus ?? 200;
    if (status !== 200) {
      res.status(status).json(opts.globErrorBody ?? { error: 'stub error' });
      return;
    }
    res.status(200).json(
      opts.globResult ?? {
        kind: 'glob',
        pattern: String(req.query['pattern'] ?? ''),
        cwd: '',
        matches: ['src/index.ts'],
        count: 1,
        truncated: false,
        durationMs: 3,
      },
    );
  });

  app.get('/file/bytes', (req, res) => {
    state.lastFileBytesQuery = Object.fromEntries(
      Object.entries(req.query as Record<string, unknown>),
    );
    const status = opts.fileBytesStatus ?? 200;
    if (status !== 200) {
      res
        .status(status)
        .json(opts.fileBytesErrorBody ?? { error: 'stub error' });
      return;
    }
    const target = String(req.query['path'] ?? 'img.png');
    res.status(200).json(
      opts.fileBytesResult ?? {
        kind: 'file_bytes',
        path: target,
        offset: 0,
        sizeBytes: 8,
        returnedBytes: 8,
        truncated: false,
        contentBase64: Buffer.from('pngbytes').toString('base64'),
      },
    );
  });

  // #123: the file store the write routes below change. Any path the stub
  // has not written reads as STUB_FILE_TEXT, as it always has; a written one
  // reads back what was written; a deleted one is not there.
  const stubFiles = {
    written: new Map<string, string>(),
    deleted: new Set<string>(),
  };
  const stubFileText = (p: string): string | undefined =>
    stubFiles.deleted.has(p)
      ? undefined
      : (stubFiles.written.get(p) ?? STUB_FILE_TEXT);

  // #123 (directories): the tree behind GET /list and GET /stat. Ancestors of
  // every seeded path are directories. The default root's own directories
  // (src, node_modules) are known to the delete route without being nodes, so
  // an unseeded stub lists exactly as before.
  const stubTree = new Map<string, 'dir' | number>();
  const stubTreeAdd = (p: string, v: 'dir' | number): void => {
    const parts = p.split('/');
    for (let i = 1; i < parts.length; i++) {
      stubTree.set(parts.slice(0, i).join('/'), 'dir');
    }
    stubTree.set(p, v);
  };
  for (const [p, v] of Object.entries(opts.workspaceTree ?? {})) {
    stubTreeAdd(p, v);
  }
  const STUB_DEFAULT_ROOT_DIRS = ['src', 'node_modules'];
  const stubRootGone = new Set<string>();
  const stubIsDir = (p: string): boolean =>
    stubTree.get(p) === 'dir' ||
    (STUB_DEFAULT_ROOT_DIRS.includes(p) && !stubRootGone.has(p));
  const stubChildren = (
    dir: string,
  ): Array<{ name: string; kind: 'file' | 'directory'; ignored: boolean }> => {
    const prefix = dir === '.' ? '' : `${dir}/`;
    const out: Array<{
      name: string;
      kind: 'file' | 'directory';
      ignored: boolean;
    }> = [];
    for (const [p, v] of stubTree) {
      if (!p.startsWith(prefix)) continue;
      const rest = p.slice(prefix.length);
      if (!rest || rest.includes('/')) continue;
      out.push({
        name: rest,
        kind: v === 'dir' ? 'directory' : 'file',
        ignored: false,
      });
    }
    return out;
  };

  app.get('/file', (req, res) => {
    state.lastFileQuery = Object.fromEntries(
      Object.entries(req.query as Record<string, unknown>),
    );
    const status = opts.fileStatus ?? 200;
    if (status !== 200) {
      res.status(status).json(opts.fileErrorBody ?? { error: 'stub error' });
      return;
    }
    const target = String(req.query['path'] ?? 'README.md');
    const text = stubFileText(target);
    if (text === undefined && !opts.fileResult) {
      res
        .status(404)
        .json(stubFsError('path_not_found', `no such file: ${target}`, 404));
      return;
    }
    const content = text ?? STUB_FILE_TEXT;
    const bytes = Buffer.byteLength(content, 'utf-8');
    res.status(200).json(
      opts.fileResult ?? {
        kind: 'file',
        path: target,
        content,
        encoding: 'utf-8',
        bom: false,
        lineEnding: 'lf',
        sizeBytes: bytes,
        returnedBytes: bytes,
        truncated: false,
        // The real read always carries the whole file's hash
        // (workspace-file-read.ts), which a replace must send back.
        hash: stubContentHash(content),
        matchedIgnore: null,
        originalLineCount: content.split('\n').length,
        nextCursor: null,
        hasMore: false,
      },
    );
  });

  // -- Workspace file writes (#123) --------------------------------------
  // Shapes copied from packages/cli/src/serve/routes/workspace-file-write.ts
  // and the stat handler in workspace-file-read.ts. Refusals use the
  // daemon's fs envelope `{errorKind, error, hint?, status}`.

  app.get('/stat', (req, res) => {
    state.lastStatQuery = Object.fromEntries(
      Object.entries(req.query as Record<string, unknown>),
    );
    const status = opts.statStatus ?? 200;
    if (status !== 200) {
      res.status(status).json(opts.statErrorBody ?? { error: 'stub error' });
      return;
    }
    const target = req.query['path'];
    if (typeof target !== 'string' || target.length === 0) {
      res
        .status(400)
        .json(
          stubFsError('parse_error', '`path` must be a non-empty string', 400),
        );
      return;
    }
    const node = stubTree.get(target);
    if (node !== undefined) {
      res.status(200).json({
        kind: 'stat',
        path: target,
        type: node === 'dir' ? 'directory' : 'file',
        sizeBytes: node === 'dir' ? 4096 : node,
        modifiedMs: STUB_FILE_MTIME_MS,
      });
      return;
    }
    const text = stubFileText(target);
    if (text === undefined) {
      res
        .status(404)
        .json(stubFsError('path_not_found', `no such file: ${target}`, 404));
      return;
    }
    res.status(200).json({
      kind: 'stat',
      path: target,
      type: 'file',
      sizeBytes: Buffer.byteLength(text, 'utf-8'),
      modifiedMs: STUB_FILE_MTIME_MS,
    });
  });

  // -- Workspace memory write and reload (#123) --------------------------
  // POST /workspace/memory is shaped off packages/cli/src/serve/
  // workspace-memory.ts: its envelope is `{error, code, ...}` (not the fs
  // envelope), `mode` defaults to append, and content over 1 MiB is a 400
  // content_too_large. There is no hash and no version on this route, so the
  // stub keeps none: a replace is unconditional.
  app.post('/workspace/memory', (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    state.memoryWrites.push(body);
    if (opts.memoryWriteStatus !== undefined) {
      res
        .status(opts.memoryWriteStatus)
        .json(opts.memoryWriteErrorBody ?? { error: 'stub error' });
      return;
    }
    const scope = body['scope'];
    if (scope !== 'workspace' && scope !== 'global') {
      res.status(400).json({
        error: '`scope` must be "workspace" or "global"',
        code: 'invalid_scope',
      });
      return;
    }
    const modeRaw = body['mode'];
    if (
      modeRaw !== undefined &&
      modeRaw !== 'append' &&
      modeRaw !== 'replace'
    ) {
      res.status(400).json({
        error: '`mode` must be "append", "replace", or omitted',
        code: 'invalid_mode',
      });
      return;
    }
    const mode: 'append' | 'replace' =
      modeRaw === 'replace' ? 'replace' : 'append';
    const content = body['content'];
    if (typeof content !== 'string') {
      res
        .status(400)
        .json({ error: '`content` must be a string', code: 'invalid_content' });
      return;
    }
    if (Buffer.byteLength(content, 'utf8') > 1024 * 1024) {
      res.status(400).json({
        error: '`content` exceeds the 1048576-byte limit',
        code: 'content_too_large',
      });
      return;
    }
    const cwd = opts.workspaceCwd ?? '/proj';
    const filePath =
      scope === 'global' ? '/home/dev/.qwen/QWEN.md' : `${cwd}/QWEN.md`;
    const key = 'QWEN.md';
    let changed = true;
    if (mode === 'append' && content.trim() === '') {
      changed = false;
    } else if (scope === 'workspace') {
      const current = stubFileText(key) ?? '';
      const next =
        mode === 'replace'
          ? content
          : current +
            (current === '' || current.endsWith('\n') ? '' : '\n') +
            content;
      stubFiles.written.set(key, next);
      stubFiles.deleted.delete(key);
    }
    res.status(200).json({
      ok: true,
      filePath,
      bytesWritten: changed ? Buffer.byteLength(content, 'utf8') : 0,
      mode,
      changed,
    });
  });

  // POST /workspace/reload answers a DaemonReloadResponse
  // (packages/sdk-typescript/src/daemon/types.ts:4680): the env keys it
  // updated or removed, the keys that changed, whether the child reloaded and
  // which sessions were refreshed or skipped.
  app.post('/workspace/reload', (req, res) => {
    state.reloadCount += 1;
    state.lastReloadBody = req.body;
    if (opts.reloadStatus !== undefined) {
      res
        .status(opts.reloadStatus)
        .json(opts.reloadErrorBody ?? { error: 'stub error' });
      return;
    }
    res.status(200).json(
      opts.reloadResult ?? {
        env: { updatedKeys: ['QWEN_MODEL'], removedKeys: [] },
        changedKeys: ['QWEN_MODEL'],
        childReloaded: true,
        sessionsRefreshed: ['s-1'],
        sessionsSkipped: [],
      },
    );
  });

  app.post('/file/write', (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    state.lastFileWrite = body;
    if (opts.fileWriteStatus !== undefined) {
      res
        .status(opts.fileWriteStatus)
        .json(opts.fileWriteErrorBody ?? { error: 'stub error' });
      return;
    }
    const target = body['path'];
    const content = body['content'];
    const mode = body['mode'];
    if (typeof target !== 'string' || target.length === 0) {
      res
        .status(400)
        .json(
          stubFsError('parse_error', '`path` must be a non-empty string', 400),
        );
      return;
    }
    if (typeof content !== 'string') {
      res
        .status(400)
        .json(stubFsError('parse_error', '`content` must be a string', 400));
      return;
    }
    if (mode !== 'create' && mode !== 'replace') {
      res
        .status(400)
        .json(
          stubFsError(
            'parse_error',
            '`mode` must be "create" or "replace"',
            400,
          ),
        );
      return;
    }
    const expected = body['expectedHash'];
    if (
      (mode === 'replace' || expected !== undefined) &&
      !(typeof expected === 'string' && /^sha256:[0-9a-f]{64}$/.test(expected))
    ) {
      res
        .status(400)
        .json(
          stubFsError(
            'parse_error',
            '`expectedHash` must match sha256:<64 lowercase hex chars>',
            400,
          ),
        );
      return;
    }
    if (mode === 'create') {
      if (stubFiles.written.has(target)) {
        res
          .status(409)
          .json(
            stubFsError(
              'file_already_exists',
              `file already exists: ${target}`,
              409,
            ),
          );
        return;
      }
    } else {
      const current = stubFileText(target);
      if (current === undefined) {
        res
          .status(404)
          .json(stubFsError('path_not_found', `no such file: ${target}`, 404));
        return;
      }
      const found = stubContentHash(current);
      if (found !== expected) {
        res.status(409).json({
          ...stubFsError(
            'hash_mismatch',
            `expected ${String(expected)}, found ${found}`,
            409,
          ),
          hint: 're-read the file and retry with the latest hash',
        });
        return;
      }
    }
    stubFiles.written.set(target, content);
    stubFiles.deleted.delete(target);
    res.status(mode === 'create' ? 201 : 200).json({
      kind: 'file_write',
      path: target,
      mode,
      created: mode === 'create',
      sizeBytes: Buffer.byteLength(content, 'utf-8'),
      hash: stubContentHash(content),
      encoding: 'utf-8',
      bom: false,
      lineEnding: 'lf',
      matchedIgnore: null,
    });
  });

  app.post('/file/edit', (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    state.lastFileEdit = body;
    if (opts.fileEditStatus !== undefined) {
      res
        .status(opts.fileEditStatus)
        .json(opts.fileEditErrorBody ?? { error: 'stub error' });
      return;
    }
    const target = body['path'];
    const oldText = body['oldText'];
    const newText = body['newText'];
    const expected = body['expectedHash'];
    if (typeof target !== 'string' || target.length === 0) {
      res
        .status(400)
        .json(
          stubFsError('parse_error', '`path` must be a non-empty string', 400),
        );
      return;
    }
    if (typeof oldText !== 'string' || typeof newText !== 'string') {
      res
        .status(400)
        .json(stubFsError('parse_error', '`oldText` must be a string', 400));
      return;
    }
    if (
      !(typeof expected === 'string' && /^sha256:[0-9a-f]{64}$/.test(expected))
    ) {
      res
        .status(400)
        .json(
          stubFsError(
            'parse_error',
            '`expectedHash` must match sha256:<64 lowercase hex chars>',
            400,
          ),
        );
      return;
    }
    const current = stubFileText(target);
    if (current === undefined) {
      res
        .status(404)
        .json(stubFsError('path_not_found', `no such file: ${target}`, 404));
      return;
    }
    const found = stubContentHash(current);
    if (found !== expected) {
      res.status(409).json({
        ...stubFsError(
          'hash_mismatch',
          `expected ${expected}, found ${found}`,
          409,
        ),
        hint: 're-read the file and retry with the latest hash',
      });
      return;
    }
    const first = current.indexOf(oldText);
    if (oldText.length === 0 || first < 0) {
      res
        .status(422)
        .json(stubFsError('text_not_found', 'oldText was not found', 422));
      return;
    }
    if (current.indexOf(oldText, first + 1) >= 0) {
      res
        .status(422)
        .json(
          stubFsError(
            'ambiguous_text_match',
            'oldText matches more than once',
            422,
          ),
        );
      return;
    }
    const next =
      current.slice(0, first) + newText + current.slice(first + oldText.length);
    stubFiles.written.set(target, next);
    res.status(200).json({
      kind: 'file_edit',
      path: target,
      replacements: 1,
      sizeBytes: Buffer.byteLength(next, 'utf-8'),
      hash: stubContentHash(next),
      encoding: 'utf-8',
      bom: false,
      lineEnding: 'lf',
      matchedIgnore: null,
    });
  });

  app.post(
    '/file/upload',
    express.raw({ type: () => true, limit: '64mb' }),
    (req, res) => {
      const data = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      state.lastFileUpload = {
        path: req.query['path'],
        contentType: req.headers['content-type'],
        byteLength: data.length,
      };
      if (opts.fileUploadStatus !== undefined) {
        res
          .status(opts.fileUploadStatus)
          .json(opts.fileUploadErrorBody ?? { error: 'stub error' });
        return;
      }
      const type = String(req.headers['content-type'] ?? '')
        .split(';')[0]
        .trim()
        .toLowerCase();
      if (type !== 'application/octet-stream') {
        res.status(415).json({
          errorKind: 'unsupported_media_type',
          error: 'File uploads require application/octet-stream',
          status: 415,
        });
        return;
      }
      const target = req.query['path'];
      if (typeof target !== 'string' || target.length === 0) {
        res
          .status(400)
          .json(
            stubFsError(
              'parse_error',
              '`path` query parameter is required',
              400,
            ),
          );
        return;
      }
      // Never overwrite: an occupied name is numbered, as the daemon does.
      const slash = target.lastIndexOf('/');
      const dir = slash >= 0 ? target.slice(0, slash + 1) : '';
      const base = target.slice(dir.length);
      const dot = base.lastIndexOf('.');
      const stem = dot > 0 ? base.slice(0, dot) : base;
      const ext = dot > 0 ? base.slice(dot) : '';
      let finalPath = target;
      for (let n = 1; stubFiles.written.has(finalPath); n++) {
        finalPath = `${dir}${stem} (${n})${ext}`;
      }
      const text = data.toString('utf-8');
      stubFiles.written.set(finalPath, text);
      stubFiles.deleted.delete(finalPath);
      res.status(201).json({
        kind: 'file_upload',
        path: finalPath,
        sizeBytes: data.length,
        hash: `sha256:${createHash('sha256').update(data).digest('hex')}`,
      });
    },
  );

  app.post('/workspaces/:workspace/file/delete', (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    state.lastFileDelete = {
      workspace: req.params.workspace,
      path: body['path'],
    };
    if (opts.fileDeleteStatus !== undefined) {
      res
        .status(opts.fileDeleteStatus)
        .json(opts.fileDeleteErrorBody ?? { error: 'stub error' });
      return;
    }
    // The daemon resolves the selector against its registry; this stub has
    // one workspace, the one its capabilities name.
    if (req.params.workspace !== (opts.workspaceCwd ?? '/stub/workspace')) {
      res.status(400).json({
        error: 'Requested workspace does not match this daemon',
        code: 'workspace_mismatch',
      });
      return;
    }
    const target = body['path'];
    if (typeof target !== 'string' || target.length === 0) {
      res
        .status(400)
        .json(
          stubFsError('parse_error', '`path` must be a non-empty string', 400),
        );
      return;
    }
    if (stubFileText(target) === undefined) {
      res
        .status(404)
        .json(stubFsError('path_not_found', `no such file: ${target}`, 404));
      return;
    }
    stubFiles.written.delete(target);
    stubFiles.deleted.add(target);
    res.status(200).json({ kind: 'file_delete', path: target });
  });

  // -- Workspace directories (#123) --------------------------------------
  // Shapes copied from handlePostDirectoryCreate / handlePostDirectoryDelete
  // in cli/src/serve/routes/workspace-file-write.ts: create answers 201
  // {kind:'directory_create', path}, delete 200 {kind:'directory_delete',
  // path}; refusals use the fs envelope.
  const stubDirGate = (
    req: express.Request,
    res: express.Response,
  ): string | null => {
    if (req.params.workspace !== (opts.workspaceCwd ?? '/stub/workspace')) {
      res.status(400).json({
        error: 'Requested workspace does not match this daemon',
        code: 'workspace_mismatch',
      });
      return null;
    }
    const target = (req.body ?? {})['path'];
    if (typeof target !== 'string' || target.length === 0) {
      res
        .status(400)
        .json(
          stubFsError('parse_error', '`path` must be a non-empty string', 400),
        );
      return null;
    }
    if (target.endsWith('/') || target === '.' || target.endsWith('/..')) {
      res
        .status(400)
        .json(stubFsError('parse_error', 'path must name a directory', 400));
      return null;
    }
    return target;
  };

  app.post('/workspaces/:workspace/directory/create', (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    state.lastDirectoryCreate = {
      workspace: req.params.workspace,
      path: body['path'],
    };
    if (opts.directoryCreateStatus !== undefined) {
      res
        .status(opts.directoryCreateStatus)
        .json(opts.directoryCreateErrorBody ?? { error: 'stub error' });
      return;
    }
    const target = stubDirGate(req, res);
    if (target === null) return;
    const slash = target.lastIndexOf('/');
    const parent = slash < 0 ? '.' : target.slice(0, slash);
    if (parent !== '.' && !stubIsDir(parent)) {
      res
        .status(404)
        .json(
          stubFsError('path_not_found', `no such directory: ${parent}`, 404),
        );
      return;
    }
    const taken =
      stubTree.has(target) ||
      (parent === '.' &&
        ((STUB_DEFAULT_ROOT_DIRS.includes(target) &&
          !stubRootGone.has(target)) ||
          (target === 'README.md' && stubFileText(target) !== undefined))) ||
      (stubFiles.written.has(target) && !stubFiles.deleted.has(target));
    if (taken) {
      res
        .status(409)
        .json(stubFsError('file_already_exists', 'path already exists', 409));
      return;
    }
    stubTreeAdd(target, 'dir');
    res.status(201).json({ kind: 'directory_create', path: target });
  });

  app.post('/workspaces/:workspace/directory/delete', (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    state.lastDirectoryDelete = {
      workspace: req.params.workspace,
      path: body['path'],
    };
    if (opts.directoryDeleteStatus !== undefined) {
      res
        .status(opts.directoryDeleteStatus)
        .json(opts.directoryDeleteErrorBody ?? { error: 'stub error' });
      return;
    }
    const target = stubDirGate(req, res);
    if (target === null) return;
    if (!stubIsDir(target)) {
      const isFile =
        typeof stubTree.get(target) === 'number' ||
        (stubFiles.written.has(target) && !stubFiles.deleted.has(target)) ||
        (target === 'README.md' && stubFileText(target) !== undefined);
      if (isFile) {
        res
          .status(400)
          .json(
            stubFsError('parse_error', 'Only directories can be deleted', 400),
          );
        return;
      }
      res
        .status(404)
        .json(
          stubFsError('path_not_found', `no such directory: ${target}`, 404),
        );
      return;
    }
    for (const key of Array.from(stubTree.keys())) {
      if (key === target || key.startsWith(`${target}/`)) stubTree.delete(key);
    }
    if (STUB_DEFAULT_ROOT_DIRS.includes(target)) stubRootGone.add(target);
    res.status(200).json({ kind: 'directory_delete', path: target });
  });

  app.get('/session/:id/status', (req, res) => {
    const status = opts.sessionStatusCode ?? 200;
    if (status !== 200) {
      res.status(status).json({ error: 'stub error' });
      return;
    }
    const cwd = opts.workspaceCwd ?? '/proj';
    res.status(200).json(
      opts.sessionStatus ?? {
        sessionId: req.params.id,
        workspaceCwd: cwd,
        clientCount: 0,
        hasActivePrompt: false,
        pendingInteractions: [],
      },
    );
  });

  app.delete('/session/:id', (req, res) => {
    state.lastEndedSessionId = req.params.id;
    const status = opts.endSessionStatus ?? 204;
    // The SDK's closeSession resolves on 204 (closed) or 404 (already gone)
    // and throws on anything else. Map the "success" statuses (200/204) to a
    // 204 so a real DaemonClient resolves cleanly; pass other statuses through.
    if (status === 200 || status === 204) {
      res.status(204).end();
    } else {
      res.status(status).json({ error: 'stub error' });
    }
  });

  app.post('/session/:id/cancel', (req, res) => {
    state.lastCancelledSessionId = req.params.id;
    state.cancelCount += 1;
    const status = opts.cancelSessionStatus ?? 204;
    if (status === 200 || status === 204) {
      res.status(204).end();
    } else {
      res.status(status).json({ error: 'stub error' });
    }
  });

  // #109: the attachment routes. The upload carries the file as the raw body
  // with its own media type, so this route reads it with a raw parser rather
  // than the JSON parser mounted globally (which only claims application/json
  // and would leave the bytes unconsumed). What it records is the name, the
  // media type and the byte count: the gateway's job is to carry all three
  // through, and a stub that ignored them could not prove that happened.
  app.post(
    '/session/:id/attachments',
    express.raw({ type: () => true, limit: '16mb' }),
    (req, res) => {
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      state.lastAttachmentUpload = {
        name: req.query['name'],
        contentType: req.headers['content-type'],
        byteLength: body.length,
      };
      const status = opts.attachmentUploadStatus ?? 201;
      if (status !== 201) {
        res
          .status(status)
          .json(opts.attachmentUploadErrorBody ?? { error: 'stub error' });
        return;
      }
      const declaredMimeType = String(
        req.headers['content-type'] ?? 'application/octet-stream',
      )
        .split(';', 1)[0]
        .trim()
        .toLowerCase();
      res.status(201).json(
        opts.attachmentUploadResult ?? {
          // The store answers with the finished reference and chooses the kind
          // itself (`:586-594`), so an answer missing `type` would let a page
          // scenario pass on a block a real daemon refuses with 400:
          // `isSessionAttachmentReference` requires it (`:175-193`).
          type: STUB_SUPPORTED_IMAGE_MIME_TYPES.has(declaredMimeType)
            ? 'image'
            : 'resource',
          // The reference has no `name` field, and the id IS the stored name:
          // the store answers `attachmentId: name` (:590) with the mime it
          // inferred from that same name (:585). A page that read `name`, or
          // that treated the id as an opaque token, would work here and show
          // blanks on a device. `mimeType` stays the declared one, which is
          // what the store's own check at :355-360 forces it to be whenever
          // the kind is image; an unusual extension can still diverge.
          attachmentId: String(req.query['name'] ?? 'attachment'),
          mimeType: declaredMimeType,
          size: body.length,
        },
      );
    },
  );

  app.get('/session/:id/attachments', (req, res) => {
    state.lastAttachmentListSessionId = req.params.id;
    const status = opts.attachmentListStatus ?? 200;
    if (status !== 200) {
      res
        .status(status)
        .json(opts.attachmentListErrorBody ?? { error: 'stub error' });
      return;
    }
    res.status(200).json(
      opts.attachmentListResult ?? {
        // The same four fields the store builds for every entry at :840-846,
        // in the store's own order (upload order, mtime as the key). There is
        // no `name` to read: the name is the `attachmentId`.
        attachments: [
          {
            type: 'resource',
            attachmentId: 'log.txt',
            mimeType: 'text/plain',
            size: 12,
          },
        ],
      },
    );
  });

  // The read answers with the file itself, which is what the daemon does, so
  // what the gateway relays is the SDK's framing of these bytes rather than
  // something this file composed.
  app.get('/session/:id/attachments/:attachmentId', (req, res) => {
    state.lastAttachmentRead = {
      sessionId: String(req.params.id),
      attachmentId: String(req.params.attachmentId),
    };
    const status = opts.attachmentReadStatus ?? 200;
    if (status !== 200) {
      res
        .status(status)
        .json(opts.attachmentReadErrorBody ?? { error: 'stub error' });
      return;
    }
    res
      .status(200)
      .set(
        'Content-Type',
        opts.attachmentReadContentType ?? 'application/octet-stream',
      )
      .send(Buffer.from(opts.attachmentReadBody ?? 'attachment body'));
  });

  app.delete('/session/:id/attachments/:attachmentId', (req, res) => {
    state.lastAttachmentRemove = {
      sessionId: String(req.params.id),
      attachmentId: String(req.params.attachmentId),
    };
    const status = opts.attachmentRemoveStatus ?? 200;
    if (status !== 200) {
      res
        .status(status)
        .json(opts.attachmentRemoveErrorBody ?? { error: 'stub error' });
      return;
    }
    res.status(200).json({ removed: opts.attachmentRemoveResult ?? true });
  });

  // #110: the visible queue. Bodies match the daemon's own shapes: a pending
  // prompt carries `state` ('running' for the one in flight, 'queued' for the
  // FIFO) and the mid-turn snapshot is three fields, not one list, because a
  // caller reconciles against the settled and promoted rings as well.
  app.get('/session/:id/pending-prompts', (req, res) => {
    state.lastPendingPromptsSessionId = req.params.id;
    const status = opts.pendingPromptsStatus ?? 200;
    if (status !== 200) {
      res
        .status(status)
        .json(opts.pendingPromptsErrorBody ?? { error: 'stub error' });
      return;
    }
    res.status(200).json(
      opts.pendingPromptsResult ?? {
        pendingPrompts: [
          {
            promptId: 'p-run',
            text: 'the one in flight',
            queuedAt: 1700000000000,
            state: 'running',
          },
          {
            promptId: 'p-queue',
            text: 'waiting its turn',
            queuedAt: 1700000000500,
            state: 'queued',
          },
        ],
      },
    );
  });

  app.delete('/session/:id/pending-prompts/:promptId', (req, res) => {
    state.lastPendingPromptRemove = {
      sessionId: req.params.id,
      promptId: req.params.promptId,
    };
    const status = opts.removePendingPromptStatus ?? 200;
    if (status !== 200) {
      res
        .status(status)
        .json(opts.removePendingPromptErrorBody ?? { error: 'stub error' });
      return;
    }
    res.status(200).json(opts.removePendingPromptResult ?? { removed: true });
  });

  app.get('/session/:id/mid-turn-messages', (req, res) => {
    state.lastMidTurnMessagesSessionId = req.params.id;
    const status = opts.midTurnMessagesStatus ?? 200;
    if (status !== 200) {
      res
        .status(status)
        .json(opts.midTurnMessagesErrorBody ?? { error: 'stub error' });
      return;
    }
    res.status(200).json(
      opts.midTurnMessagesResult ?? {
        messages: [{ messageId: 'm-1', text: 'typed mid-turn' }],
        settledMessageIds: ['m-old'],
        promotedMessageIds: [],
      },
    );
  });

  app.delete('/session/:id/mid-turn-messages/:messageId', (req, res) => {
    state.lastMidTurnMessageRemove = {
      sessionId: req.params.id,
      messageId: req.params.messageId,
    };
    const status = opts.removeMidTurnMessageStatus ?? 200;
    if (status !== 200) {
      res
        .status(status)
        .json(opts.removeMidTurnMessageErrorBody ?? { error: 'stub error' });
      return;
    }
    res.status(200).json(opts.removeMidTurnMessageResult ?? { removed: true });
  });

  // #110: the write half of the mid-turn queue. The body is recorded before the
  // status check, so a test can see what the daemon was asked to hold even when
  // the stub is configured to refuse it.
  app.post('/session/:id/mid-turn-message', (req, res) => {
    const body = (req.body ?? {}) as {
      message?: unknown;
      messageId?: unknown;
    };
    state.lastEnqueueMidTurnMessage = {
      sessionId: req.params.id,
      message: typeof body.message === 'string' ? body.message : '',
      ...(typeof body.messageId === 'string'
        ? { messageId: body.messageId }
        : {}),
    };
    const status = opts.enqueueMidTurnMessageStatus ?? 200;
    if (status !== 200) {
      res
        .status(status)
        .json(opts.enqueueMidTurnMessageErrorBody ?? { error: 'stub error' });
      return;
    }
    res.status(200).json(
      opts.enqueueMidTurnMessageResult ?? {
        accepted: true,
        messageId: 'm-2',
      },
    );
  });

  app.post('/session/:id/mid-turn-messages/send-now', (req, res) => {
    state.lastSendMidTurnMessagesNowSessionId = req.params.id;
    const status = opts.sendMidTurnMessagesNowStatus ?? 200;
    if (status !== 200) {
      res
        .status(status)
        .json(opts.sendMidTurnMessagesNowErrorBody ?? { error: 'stub error' });
      return;
    }
    res
      .status(200)
      .json(opts.sendMidTurnMessagesNowResult ?? { requested: true });
  });

  // #111: the workspace live-state snapshot. The body carries the daemon's own
  // shape, `v` and `catalogVersion` included, because those are equality tokens
  // a caller compares against the snapshot it already holds.
  app.get('/workspaces/:workspace/sessions/live-state', (req, res) => {
    state.lastLiveStateWorkspace = req.params.workspace;
    const status = opts.liveStateStatus ?? 200;
    if (status !== 200) {
      res
        .status(status)
        .json(opts.liveStateErrorBody ?? { error: 'stub error' });
      return;
    }
    res.status(200).json(
      opts.liveStateResult ?? {
        v: 1,
        catalogVersion: { generation: 'g-1', revision: 7 },
        sessions: [
          {
            sessionId: 's-live',
            clientCount: 2,
            hasActivePrompt: true,
            activeWorkState: 'active',
            isWaitingForPermission: false,
            isWaitingForUserQuestion: false,
            updatedAt: '2026-10-24T20:00:00.000Z',
          },
        ],
      },
    );
  });

  // #132: the daemon's session catalog batch, after
  // cli/src/serve/routes/session-catalog.ts. A strict body (the daemon's zod
  // schema is `.strict()`), one page or one error per selection in selection
  // order, a per-member 404 for a workspace this daemon has not registered,
  // and the paged order and keyset cursor of the merged-pagination path
  // (session-list.ts): pinned first only in the organized view, activity
  // descending, session id ascending. Rows carry `groupId` only in the
  // organized view, as the metadata path never applies the organization store.
  if (opts.catalog) {
    const registered = opts.catalog;
    const COLOR_OPTIONS = [
      'red',
      'orange',
      'yellow',
      'green',
      'blue',
      'purple',
    ];
    app.post('/sessions/catalog', (req, res) => {
      state.catalogRequests.push(req.body);
      const invalid = (error = 'Invalid session catalog request.') =>
        res
          .status(400)
          .json({ code: 'invalid_session_catalog_request', error });
      const body = req.body as Record<string, unknown> | undefined;
      if (
        !body ||
        typeof body !== 'object' ||
        Object.keys(body).some(
          (k) => !['workspaces', 'options', 'includeGroups'].includes(k),
        )
      ) {
        return invalid();
      }
      const o = (body['options'] ?? {}) as Record<string, unknown>;
      if (
        typeof o !== 'object' ||
        Object.keys(o).some(
          (k) =>
            ![
              'size',
              'archiveState',
              'view',
              'group',
              'parentSessionId',
              'sourceType',
              'sourceId',
            ].includes(k),
        )
      ) {
        return invalid();
      }
      const size = o['size'] ?? 20;
      if (
        typeof size !== 'number' ||
        !Number.isInteger(size) ||
        size < 1 ||
        size > 100
      ) {
        return invalid();
      }
      const organized = o['view'] === 'organized';
      if (o['group'] !== undefined && !organized) {
        return invalid(
          'Group filters require organized view; parent filters cannot use it.',
        );
      }
      const selections =
        body['workspaces'] === 'all'
          ? Object.keys(registered).map((workspace) => ({ workspace }))
          : body['workspaces'];
      if (
        !Array.isArray(selections) ||
        selections.length < 1 ||
        selections.length > 20
      ) {
        return invalid();
      }
      type Key = [number, number, string];
      const keyOf = (s: DaemonSessionSummary): Key => {
        const t = Date.parse((s.updatedAt ?? s.createdAt) as string);
        return [
          organized && s.isPinned === true ? 1 : 0,
          Number.isFinite(t) ? t : 0,
          s.sessionId,
        ];
      };
      const cmp = (a: Key, b: Key) =>
        b[0] - a[0] || b[1] - a[1] || a[2].localeCompare(b[2]);
      const workspaces = (
        selections as Array<{ workspace: string; cursor?: string }>
      ).map((sel) => {
        const cwd = String(sel.workspace).replace(/\/+$/, '') || '/';
        const entry = registered[cwd];
        if (!entry) {
          return {
            workspace: sel.workspace,
            error: {
              code: 'workspace_not_found',
              message: 'Workspace is not registered with this daemon.',
              status: 404,
            },
          };
        }
        const identity = {
          workspace: sel.workspace,
          workspaceId: 'stub:' + cwd,
          cwd,
        };
        if (entry.error) return { ...identity, error: entry.error };
        const group = o['group'];
        const rows = [...(entry.sessions ?? [])]
          .filter(
            (s) =>
              group === undefined ||
              group === 'all' ||
              (group === 'pinned'
                ? s.isPinned === true
                : group === 'ungrouped'
                  ? s.groupId == null && s.color == null
                  : s.color == null && s.groupId === group),
          )
          .map((s) => ({ s, k: keyOf(s) }))
          .sort((a, b) => cmp(a.k, b.k));
        let start = 0;
        if (sel.cursor !== undefined) {
          let last: Key | undefined;
          try {
            const p = JSON.parse(
              Buffer.from(sel.cursor, 'base64url').toString('utf8'),
            ) as {
              last?: {
                isPinned?: boolean;
                activityTime?: unknown;
                sessionId?: unknown;
              };
            };
            if (
              typeof p.last?.activityTime === 'number' &&
              typeof p.last.sessionId === 'string'
            ) {
              last = [
                p.last.isPinned ? 1 : 0,
                p.last.activityTime,
                p.last.sessionId,
              ];
            }
          } catch {
            last = undefined;
          }
          if (!last) {
            return {
              ...identity,
              error: {
                code: 'invalid_cursor',
                message: `Invalid cursor: "${sel.cursor}" is not a valid metadata cursor`,
                status: 400,
              },
            };
          }
          const from = last;
          start = rows.findIndex((r) => cmp(r.k, from) > 0);
          if (start === -1) start = rows.length;
        }
        const page = rows.slice(start, start + size);
        const lastRow = page[page.length - 1];
        const nextCursor =
          start + size < rows.length && lastRow
            ? Buffer.from(
                JSON.stringify({
                  catalogKind: organized ? 'organized' : 'metadata',
                  paginateMerged: true,
                  archiveState: o['archiveState'] ?? 'active',
                  last: {
                    ...(organized ? { isPinned: lastRow.k[0] === 1 } : {}),
                    activityTime: lastRow.k[1],
                    sessionId: lastRow.k[2],
                  },
                }),
                'utf8',
              ).toString('base64url')
            : undefined;
        return {
          ...identity,
          sessions: page.map(({ s }) => {
            const row: Record<string, unknown> = { ...s, workspaceCwd: cwd };
            if (!organized) {
              delete row['groupId'];
              delete row['color'];
              delete row['isPinned'];
              delete row['pinnedAt'];
            }
            return row;
          }),
          ...(nextCursor ? { nextCursor } : {}),
          ...(body['includeGroups'] === true
            ? {
                groups: {
                  groups: entry.groups ?? [],
                  colorOptions: COLOR_OPTIONS,
                },
              }
            : {}),
        };
      });
      res.status(200).json({ workspaces });
    });
  }

  app.get('/session/:id/rewind/snapshots', (_req, res) => {
    res.json({ snapshots: opts.rewindSnapshots ?? [] });
  });

  app.post('/session/:id/rewind', (req, res) => {
    state.lastRewindBody = req.body;
    const status = opts.rewindStatus ?? 200;
    if (status !== 200) {
      res.status(status).json({ error: 'stub error' });
      return;
    }
    res.status(200).json(
      opts.rewindResult ?? {
        rewound: true,
        targetTurnIndex: 0,
        filesChanged: [],
        filesFailed: [],
      },
    );
  });

  app.post('/session/:id/approval-mode', express.json(), (req, res) => {
    state.lastApprovalModeBody = req.body;
    const status = opts.approvalModeStatus ?? 200;
    if (status !== 200) {
      res.status(status).json(opts.approvalModeBody ?? { error: 'stub' });
      return;
    }
    const r = opts.approvalModeResult ?? {
      sessionId: req.params.id,
      mode: req.body?.mode ?? 'default',
      previous: 'default',
      persisted: false,
    };
    res.status(200).json({
      sessionId: r.sessionId ?? req.params.id,
      mode: r.mode,
      previous: r.previous,
      persisted: r.persisted,
    });
  });

  app.patch('/session/:id/metadata', express.json(), (req, res) => {
    state.lastMetadataBody = req.body;
    const status = opts.metadataStatus ?? 200;
    if (status !== 200) {
      res.status(status).json(opts.metadataBody ?? { error: 'stub' });
      return;
    }
    // The default answers with the name it was sent, because that is what the
    // real route does for an ordinary name. A test that has to tell the
    // gateway's own input apart from the daemon's verdict sets metadataResult
    // to something else, and the route has to report THAT one.
    res
      .status(200)
      .json(opts.metadataResult ?? { displayName: req.body?.displayName });
  });

  app.post('/session/:id/model', express.json(), (req, res) => {
    const status = opts.setModelStatus ?? 200;
    if (status !== 200) {
      res.status(status).json(opts.setModelBody ?? { error: 'stub' });
      return;
    }
    res.status(200).json(opts.setModelResult ?? { modelId: req.body?.modelId });
  });

  app.post('/session/:id/config-option', express.json(), (req, res) => {
    const value =
      typeof req.body?.value === 'string' ? req.body.value : 'default';
    res.status(200).json({
      configOptions: [
        {
          id: 'reasoning_effort',
          name: 'Reasoning effort',
          currentValue: value,
          options: [
            { value: 'none', name: 'Thinking off' },
            { value: 'default', name: 'Default' },
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
            { value: 'high', name: 'High' },
            { value: 'xhigh', name: 'Extra high' },
            { value: 'max', name: 'Max' },
          ],
        },
      ],
      persisted: req.body?.persist === true,
    });
  });

  app.post('/session/:id/prompt', (req, res) => {
    const status = opts.promptStatus ?? 200;
    state.lastPromptBody = req.body;
    const startedAt = Date.now();
    if (opts.promptAccepts) {
      res.status(202).json({ promptId: 'stub-prompt-1', lastEventId: 0 });
      return;
    }
    const respond = () => {
      const sessionId = String(req.params.id);
      if (status === 200 && opts.promptBroadcastsEvents) {
        const rawPrompt = (req.body as { prompt?: unknown } | undefined)
          ?.prompt;
        const promptText =
          typeof rawPrompt === 'string'
            ? rawPrompt
            : Array.isArray(rawPrompt)
              ? rawPrompt
                  .map((b) =>
                    b &&
                    typeof b === 'object' &&
                    typeof (b as { text?: unknown }).text === 'string'
                      ? (b as { text: string }).text
                      : '',
                  )
                  .filter(Boolean)
                  .join('\n')
              : '';
        const replyText = opts.promptReplyText ?? `ack: ${promptText}`;
        const hist = livePromptHistory.get(sessionId) ?? [];
        const baseCount = opts.permissionFrames
          ? frames.length + opts.permissionFrames.length
          : frames.length;
        let nextHistId =
          (hist.length > 0 ? hist[hist.length - 1]!.id : baseCount) + 1;
        const turnFrames = [
          {
            id: nextHistId++,
            type: 'session_update',
            data: {
              sessionId,
              update: {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: promptText },
              },
            },
          },
          {
            id: nextHistId++,
            type: 'session_update',
            data: {
              sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: replyText },
              },
            },
          },
          {
            id: nextHistId++,
            type: 'turn_complete',
            data: { stopReason: opts.promptStopReason ?? 'end_turn' },
          },
        ];
        hist.push(...turnFrames);
        livePromptHistory.set(sessionId, hist);
        const subs = openEventStreams.get(sessionId);
        if (subs) {
          for (const sub of subs) {
            for (const tf of turnFrames) {
              const id = Math.max(sub.nextId(), tf.id);
              sub.res.write(`id: ${id}\n`);
              sub.res.write(
                `data: ${JSON.stringify({
                  v: 1,
                  id,
                  type: tf.type,
                  data: tf.data,
                })}\n\n`,
              );
            }
          }
        }
      }
      state.promptCallLog.push({
        sessionId,
        startedAt,
        endedAt: Date.now(),
      });
      if (status === 200) {
        res
          .status(200)
          .json({ stopReason: opts.promptStopReason ?? 'end_turn' });
      } else {
        res.status(status).json({ error: 'stub error' });
      }
    };
    if (opts.promptDelayMs) {
      // Detect real client disconnection via the socket - NOT req, which emits
      // 'close' immediately after the POST body is consumed by express.json(),
      // even though the TCP connection is still open.
      let settled = false;
      // Box the timer so socketClose (defined before the setTimeout call) can
      // reference and clear it without a let/reassignment lint error.
      const timerRef: { id?: ReturnType<typeof setTimeout> } = {};
      const socketClose = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timerRef.id);
          // Socket is gone; nothing to send back.
        }
      };
      req.socket?.on('close', socketClose);
      timerRef.id = setTimeout(() => {
        if (settled) return;
        settled = true;
        req.socket?.off('close', socketClose);
        respond();
      }, opts.promptDelayMs);
    } else {
      respond();
    }
  });

  // #110: what the organization, session-group and sources routes below keep.
  // Declared here, above the create, load and resume answers, because those
  // stamp the client ids the sources mutations are held to.
  const s110 = {
    clientIds: new Map<string, Set<string>>(),
    stamped: 0,
    sources: new Map<
      string,
      { revision: number; sources: Array<Record<string, unknown>> }
    >(),
    organization: new Map<
      string,
      {
        groupId: string | null;
        color: string | null;
        pinnedAt?: string;
        updatedAt: string;
      }
    >(),
    groups: new Map<string, Array<Record<string, unknown>>>(),
    sourceCalls: [] as StubDaemon['sourceCalls'],
    organizationCalls: [] as StubDaemon['organizationCalls'],
    groupCreates: [] as StubDaemon['groupCreates'],
  };
  const s110Stamp = (sessionId: string): { clientId?: string } => {
    if (!opts.stampClientIds) return {};
    s110.stamped += 1;
    const clientId = `client_stub-${s110.stamped}`;
    const held = s110.clientIds.get(sessionId) ?? new Set<string>();
    held.add(clientId);
    s110.clientIds.set(sessionId, held);
    return { clientId };
  };

  app.post('/session', (req, res) => {
    const status = opts.createSessionStatus ?? 200;
    state.lastCreateSessionBody = req.body;
    if (status !== 200) {
      res.status(status).json({ error: 'stub error' });
      return;
    }
    state.createdSessionCount += 1;
    const mintSessionId =
      opts.createSessionId ?? ((n: number) => `stub-agent-${n}`);
    const minted = mintSessionId(state.createdSessionCount);
    res.status(200).json({
      sessionId: minted,
      workspaceCwd: opts.workspaceCwd ?? '/stub/workspace',
      attached: false,
      ...s110Stamp(minted),
    });
  });

  app.post('/session/:id/resume', (req, res) => {
    state.lastResumeSessionBody = req.body;
    const status = opts.resumeSessionStatus ?? 200;
    if (status !== 200) {
      res.status(status).json({ error: 'stub error' });
      return;
    }
    const cwd = (req.body as { cwd?: unknown })?.cwd;
    res.status(200).json({
      sessionId: req.params.id,
      workspaceCwd:
        typeof cwd === 'string' && cwd.length > 0
          ? cwd
          : (opts.workspaceCwd ?? '/stub/workspace'),
      attached: true,
      state: {},
      ...s110Stamp(req.params.id),
    });
  });

  // Mirrors /resume: DaemonPool.resumeSession restores through the load
  // action (no-history bug, #37), so pool-based tests exercise this route.
  app.post('/session/:id/load', (req, res) => {
    state.lastLoadSessionBody = req.body;
    const status = opts.loadSessionStatus ?? 200;
    if (status !== 200) {
      res.status(status).json({ error: 'stub error' });
      return;
    }
    const cwd = (req.body as { cwd?: unknown })?.cwd;
    res.status(200).json({
      sessionId: req.params.id,
      workspaceCwd:
        typeof cwd === 'string' && cwd.length > 0
          ? cwd
          : (opts.workspaceCwd ?? '/stub/workspace'),
      attached: true,
      state: {},
      ...s110Stamp(req.params.id),
    });
  });

  // -- #110: session organization, session groups, sources -----------------
  // Shapes and refusals copied from the daemon: the organization PATCH and
  // the group create from cli/src/serve/routes/session.ts (handler at
  // :8955, group create at :9116, error statuses at :496), the sources trio
  // from :7216 and the bridge (acp-bridge session-control-plane.ts:13266),
  // whose validation and upsert are core/src/services/session-sources.ts.
  const s110Home = opts.workspaceCwd ?? '/stub/workspace';
  // A session lives in the catalog workspace whose rows name it, else in the
  // stub's own. The organization store is per workspace on the daemon, so a
  // group id is checked against that workspace's groups only.
  const s110WorkspaceOf = (sessionId: string): string => {
    for (const [ws, entry] of Object.entries(opts.catalog ?? {})) {
      if (entry.sessions?.some((s) => s.sessionId === sessionId)) return ws;
    }
    return s110Home;
  };
  // A registered catalog workspace's groups ARE its catalog groups, so a
  // group made here is listed by the next catalog read, as on the daemon.
  const s110Groups = (ws: string): Array<Record<string, unknown>> => {
    const entry = opts.catalog?.[ws];
    if (entry) {
      entry.groups ??= [];
      return entry.groups as Array<Record<string, unknown>>;
    }
    let held = s110.groups.get(ws);
    if (!held) {
      held = [];
      s110.groups.set(ws, held);
    }
    return held;
  };
  const S110_COLORS = ['red', 'orange', 'yellow', 'green', 'blue', 'purple'];

  app.patch('/session/:id/organization', (req, res) => {
    const sessionId = req.params.id;
    const body = (
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? req.body
        : {}
    ) as Record<string, unknown>;
    s110.organizationCalls.push({ sessionId, body: req.body });
    const status = opts.organizationStatus ?? 200;
    if (status !== 200) {
      res.status(status).json(opts.organizationErrorBody ?? { error: 'stub' });
      return;
    }
    const refuse = (field: string, error: string) =>
      res
        .status(400)
        .json({ error, code: 'invalid_session_organization', field });
    const isPinned = body['isPinned'];
    if (isPinned !== undefined && typeof isPinned !== 'boolean') {
      return refuse('isPinned', '`isPinned` must be a boolean');
    }
    const groupId = body['groupId'];
    if (
      groupId !== undefined &&
      groupId !== null &&
      typeof groupId !== 'string'
    ) {
      return refuse('groupId', '`groupId` must be a string or null');
    }
    const color = body['color'];
    if (
      color !== undefined &&
      color !== null &&
      (typeof color !== 'string' || !S110_COLORS.includes(color))
    ) {
      return refuse('color', '`color` must be a supported color or null');
    }
    const ws = s110WorkspaceOf(sessionId);
    if (
      typeof groupId === 'string' &&
      !s110Groups(ws).some((g) => g['id'] === groupId)
    ) {
      res.status(404).json({
        error: `Group not found: ${groupId}`,
        code: 'group_not_found',
        field: 'groupId',
      });
      return;
    }
    const row = opts.catalog?.[ws]?.sessions?.find(
      (s) => s.sessionId === sessionId,
    ) as Record<string, unknown> | undefined;
    const now = new Date().toISOString();
    const current = s110.organization.get(sessionId) ?? {
      groupId: typeof row?.['groupId'] === 'string' ? row['groupId'] : null,
      color: typeof row?.['color'] === 'string' ? row['color'] : null,
      ...(row?.['isPinned'] === true ? { pinnedAt: now } : {}),
      updatedAt: now,
    };
    if (color !== undefined) current.color = color as string | null;
    if (groupId !== undefined) current.groupId = groupId as string | null;
    if (isPinned === true) current.pinnedAt = current.pinnedAt ?? now;
    if (isPinned === false) delete current.pinnedAt;
    current.updatedAt = now;
    s110.organization.set(sessionId, current);
    // The catalog's organized rows read the same store.
    if (row) {
      row['groupId'] = current.groupId;
      row['color'] = current.color;
      row['isPinned'] = current.pinnedAt !== undefined;
    }
    res.status(200).json({
      sessionId,
      groupId: current.groupId,
      isPinned: current.pinnedAt !== undefined,
      ...(current.pinnedAt ? { pinnedAt: current.pinnedAt } : {}),
      color: current.color,
      updatedAt: current.updatedAt,
    });
  });

  app.post('/workspace/:id/session-groups', (req, res) => {
    const ws = req.params.id;
    s110.groupCreates.push({ workspace: ws, body: req.body });
    const status = opts.groupCreateStatus ?? 201;
    if (status !== 201) {
      res.status(status).json(opts.groupCreateErrorBody ?? { error: 'stub' });
      return;
    }
    if (ws !== s110Home && !opts.catalog?.[ws]) {
      res.status(400).json({
        error: `Workspace mismatch: ${ws}`,
        code: 'workspace_mismatch',
      });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawName = body['name'];
    const name = typeof rawName === 'string' ? rawName.trim() : '';
    if (
      typeof rawName !== 'string' ||
      name.length === 0 ||
      name.length > 64 ||
      /[\p{Cc}\p{Cf}]/u.test(name)
    ) {
      res.status(400).json({
        error:
          '`name` must be 1-64 characters and contain no control characters',
        code: 'invalid_group_name',
        field: 'name',
      });
      return;
    }
    const color = typeof body['color'] === 'string' ? body['color'].trim() : '';
    if (!S110_COLORS.includes(color) && !/^#[0-9a-fA-F]{6}$/.test(color)) {
      res.status(400).json({
        error: '`color` must be a supported preset or a #RRGGBB hex value',
        code: 'invalid_group_color',
        field: 'color',
      });
      return;
    }
    const groups = s110Groups(ws);
    const key = name.toLowerCase();
    if (groups.some((g) => String(g['name']).trim().toLowerCase() === key)) {
      res.status(409).json({
        error: `Group name already exists: ${name}`,
        code: 'group_name_conflict',
        field: 'name',
      });
      return;
    }
    const now = new Date().toISOString();
    const group = {
      id: `stub-group-${s110.groupCreates.length}`,
      name,
      color,
      order:
        groups.reduce((m, g) => Math.max(m, Number(g['order']) || 0), -1) + 1,
      createdAt: now,
      updatedAt: now,
    };
    groups.push(group);
    res.status(201).json({ group });
  });

  app.get('/workspace/:id/session-groups', (req, res) => {
    const ws = req.params.id;
    res.status(200).json({
      groups: s110Groups(ws),
      colorOptions: S110_COLORS,
    });
  });

  app.patch('/workspace/:id/session-groups/:groupId', (req, res) => {
    const ws = req.params.id;
    const groupId = req.params.groupId;
    const groups = s110Groups(ws);
    const found = groups.find((g) => g['id'] === groupId);
    if (!found) {
      res.status(404).json({
        error: `Group not found: ${groupId}`,
        code: 'group_not_found',
      });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body['name'] === 'string') {
      const nextName = body['name'].trim();
      const lower = nextName.toLowerCase();
      if (
        groups.some(
          (g) =>
            g['id'] !== groupId &&
            String(g['name']).trim().toLowerCase() === lower,
        )
      ) {
        res.status(409).json({
          error: `Group name already exists: ${nextName}`,
          code: 'group_name_conflict',
        });
        return;
      }
      found['name'] = nextName;
    }
    if (typeof body['color'] === 'string') found['color'] = body['color'];
    if (typeof body['order'] === 'number') found['order'] = body['order'];
    found['updatedAt'] = new Date().toISOString();
    res.status(200).json({ group: found });
  });

  app.delete('/workspace/:id/session-groups/:groupId', (req, res) => {
    const ws = req.params.id;
    const groupId = req.params.groupId;
    const groups = s110Groups(ws);
    const idx = groups.findIndex((g) => g['id'] === groupId);
    if (idx < 0) {
      res.status(404).json({
        error: `Group not found: ${groupId}`,
        code: 'group_not_found',
      });
      return;
    }
    groups.splice(idx, 1);
    res.status(200).json({ deleted: true });
  });

  const s110SourcesOf = (sessionId: string) => {
    let held = s110.sources.get(sessionId);
    if (!held) {
      held = {
        revision: 0,
        sources: [
          ...((opts.sources?.[sessionId] ?? []) as Array<
            Record<string, unknown>
          >),
        ],
      };
      s110.sources.set(sessionId, held);
    }
    return held;
  };
  // The daemon's route refuses a mutation with no client id (403), and the
  // bridge one the session never registered (400). Only with stampClientIds.
  const s110ClientRefused = (
    req: express.Request,
    res: express.Response,
  ): boolean => {
    if (!opts.stampClientIds) return false;
    const clientId = req.get('X-Qwen-Client-Id');
    if (clientId === undefined) {
      res.status(403).json({
        error: 'Source mutations require a session-bound client id',
        code: 'client_id_required',
      });
      return true;
    }
    if (!s110.clientIds.get(req.params.id!)?.has(clientId)) {
      res.status(400).json({
        error: `Invalid client id "${clientId}" for session ${req.params.id}`,
        code: 'invalid_client_id',
        sessionId: req.params.id,
        clientId,
      });
      return true;
    }
    return false;
  };

  app.get('/session/:id/sources', (req, res) => {
    s110.sourceCalls.push({
      method: 'GET',
      sessionId: req.params.id,
      clientId: req.get('X-Qwen-Client-Id'),
    });
    const status = opts.sourcesStatus ?? 200;
    if (status !== 200) {
      res.status(status).json(opts.sourcesErrorBody ?? { error: 'stub' });
      return;
    }
    const held = s110SourcesOf(req.params.id);
    res.status(200).json({ revision: held.revision, sources: held.sources });
  });

  app.post('/session/:id/sources', (req, res) => {
    const sessionId = req.params.id;
    s110.sourceCalls.push({
      method: 'POST',
      sessionId,
      clientId: req.get('X-Qwen-Client-Id'),
      body: req.body,
    });
    const status = opts.sourcesStatus ?? 200;
    if (status !== 200) {
      res.status(status).json(opts.sourcesErrorBody ?? { error: 'stub' });
      return;
    }
    if (s110ClientRefused(req, res)) return;
    const checked = stubValidateSource(req.body);
    if (typeof checked === 'string') {
      res.status(400).json({ error: checked, code: 'invalid_source' });
      return;
    }
    const held = s110SourcesOf(sessionId);
    const workspaceCwd =
      checked.locator['type'] === 'workspace_file' ? s110Home : undefined;
    const id = createHash('sha256')
      .update(
        JSON.stringify([sessionId, checked.locator, workspaceCwd ?? null]),
      )
      .digest('hex');
    const previous = held.sources.find((s) => s['id'] === id);
    const description =
      checked.description ?? (previous?.['description'] as string | undefined);
    if (
      previous &&
      previous['title'] === checked.title &&
      previous['description'] === description
    ) {
      res.status(200).json({
        revision: held.revision,
        source: previous,
        change: 'unchanged',
      });
      return;
    }
    if (!previous && held.sources.length >= 200) {
      res.status(409).json({
        error: 'A session can contain at most 200 sources',
        code: 'source_limit_reached',
      });
      return;
    }
    const now = new Date().toISOString();
    const source: Record<string, unknown> = {
      title: checked.title,
      locator: checked.locator,
      ...(description !== undefined ? { description } : {}),
      id,
      kind: checked.locator['type'] === 'url' ? 'link' : 'file',
      ...(workspaceCwd ? { workspaceCwd } : {}),
      createdAt: (previous?.['createdAt'] as string | undefined) ?? now,
      updatedAt: now,
    };
    // The daemon's order: newest first, then by id (session-sources.ts).
    held.sources = [...held.sources.filter((s) => s['id'] !== id), source].sort(
      (a, b) =>
        String(b['createdAt']).localeCompare(String(a['createdAt'])) ||
        String(a['id']).localeCompare(String(b['id'])),
    );
    held.revision += 1;
    res.status(200).json({
      revision: held.revision,
      source,
      change: previous ? 'updated' : 'created',
    });
  });

  app.delete('/session/:id/sources/:sourceId', (req, res) => {
    const sessionId = req.params.id;
    s110.sourceCalls.push({
      method: 'DELETE',
      sessionId,
      clientId: req.get('X-Qwen-Client-Id'),
      sourceId: req.params.sourceId,
    });
    const status = opts.sourcesStatus ?? 200;
    if (status !== 200) {
      res.status(status).json(opts.sourcesErrorBody ?? { error: 'stub' });
      return;
    }
    if (s110ClientRefused(req, res)) return;
    const held = s110SourcesOf(sessionId);
    const kept = held.sources.filter((s) => s['id'] !== req.params.sourceId);
    const removed = kept.length !== held.sources.length;
    if (removed) {
      held.sources = kept;
      held.revision += 1;
    }
    res.status(200).json({ revision: held.revision, removed });
  });

  // -- #135: the session goal ------------------------------------------------
  // The daemon's routes (cli/src/serve/routes/session.ts:7530, :7559, :7570)
  // over its reducer (core/src/goals/goal-reducer.ts): a create is refused
  // while a goal exists (409 goal_conflict), a replace must carry the current
  // id and revision, a clear answers { cleared, condition, snapshot } and
  // clearing nothing is an answer, not an error. Goal routes take no client
  // id. A daemon error is { error, code, current? } (error-response.ts:1119).
  const s135 = {
    goals: new Map<string, Record<string, unknown> | null>(),
    calls: [] as StubDaemon['goalCalls'],
    seq: 0,
  };
  const s135Fill = (
    seed: StubGoalSeed,
    revision = 1,
  ): Record<string, unknown> => ({
    goalId: `goal-stub-${(s135.seq += 1)}`,
    revision,
    status: 'active',
    evidenceCursor: { recordId: null },
    turnCount: 0,
    activeTimeMs: 0,
    tokensUsed: 0,
    createdAt: 1_761_800_000_000,
    updatedAt: 1_761_800_000_000,
    ...seed,
  });
  const s135Goal = (sessionId: string): Record<string, unknown> | null => {
    const moved = opts.goal?.change?.(sessionId);
    if (moved !== undefined) {
      s135.goals.set(sessionId, moved === null ? null : s135Fill(moved));
    }
    if (!s135.goals.has(sessionId)) {
      const seed = opts.goal?.seed?.[sessionId];
      s135.goals.set(sessionId, seed ? s135Fill(seed) : null);
    }
    return s135.goals.get(sessionId) ?? null;
  };
  const s135Snapshot = (
    goal: Record<string, unknown> | null,
    cleared?: Record<string, unknown>,
  ) => ({
    v: 2,
    goal,
    activity: opts.goal?.activity ?? 'idle',
    ...(cleared
      ? {
          clearedGoal: {
            goalId: cleared['goalId'],
            revision: cleared['revision'],
            updatedAt: 1_761_800_001_000,
          },
        }
      : {}),
  });
  const s135Refused = (
    req: express.Request,
    res: express.Response,
  ): boolean => {
    s135.calls.push({
      method: req.method,
      path: req.path,
      sessionId: req.params.id!,
      ...(req.method === 'POST' && req.path.endsWith('/goal')
        ? { body: req.body }
        : {}),
    });
    const status = opts.goal?.status ?? 200;
    if (status === 200) return false;
    res.status(status).json(opts.goal?.errorBody ?? { error: 'stub' });
    return true;
  };
  app.get('/session/:id/goal', (req, res) => {
    if (s135Refused(req, res)) return;
    res.status(200).json({ snapshot: s135Snapshot(s135Goal(req.params.id!)) });
  });
  app.post('/session/:id/goal', (req, res) => {
    if (s135Refused(req, res)) return;
    const sessionId = req.params.id!;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const action = body['action'];
    const objective =
      typeof body['objective'] === 'string' ? body['objective'].trim() : '';
    const keys = Object.keys(body).sort().join();
    const shapeOk =
      (action === 'create' && keys === 'action,objective') ||
      (action === 'replace' &&
        keys === 'action,expectedGoalId,expectedRevision,objective' &&
        typeof body['expectedGoalId'] === 'string' &&
        typeof body['expectedRevision'] === 'number');
    if (!shapeOk || objective === '') {
      res.status(400).json({
        error: 'Invalid Goal control request',
        code: 'invalid_goal_control_request',
      });
      return;
    }
    if (opts.goal?.untrusted) {
      res.status(403).json({
        error: 'Workspace is not trusted.',
        code: 'untrusted_workspace',
      });
      return;
    }
    const current = s135Goal(sessionId);
    if (
      action === 'create'
        ? current !== null
        : current === null ||
          current['goalId'] !== body['expectedGoalId'] ||
          current['revision'] !== body['expectedRevision']
    ) {
      res.status(409).json({
        error: 'Goal version does not match the current session Goal',
        code: 'goal_conflict',
        current: s135Snapshot(current),
      });
      return;
    }
    const next = s135Fill({ objective });
    s135.goals.set(sessionId, next);
    res.status(200).json({ snapshot: s135Snapshot(next) });
  });
  app.post('/session/:id/goal/clear', (req, res) => {
    if (s135Refused(req, res)) return;
    const sessionId = req.params.id!;
    const current = s135Goal(sessionId);
    s135.goals.set(sessionId, null);
    res.status(200).json({
      cleared: current !== null,
      condition: current ? current['objective'] : undefined,
      snapshot: s135Snapshot(null, current ?? undefined),
    });
  });

  // -- #135: the session hooks read ------------------------------------------
  // The daemon's GET /session/:id/hooks (cli/src/serve/routes/session.ts:7202,
  // answered by acpAgent.buildSessionHooksStatus): { v: 1, sessionId,
  // workspaceCwd, disabled, hooks, errors? }. The session's own hooks only, so
  // every entry is source 'session'; a settings-file hook is the workspace's.
  // An entry is configuration: no last run, exit code or output exists.
  const s135hooks = { calls: [] as string[] };
  app.get('/session/:id/hooks', (req, res) => {
    const sessionId = req.params.id!;
    s135hooks.calls.push(sessionId);
    const status = opts.hooks?.status ?? 200;
    if (status !== 200) {
      res.status(status).json(opts.hooks?.errorBody ?? { error: 'stub' });
      return;
    }
    const hooks =
      opts.hooks?.change?.(sessionId) ?? opts.hooks?.seed?.[sessionId] ?? [];
    res.status(200).json({
      v: 1,
      sessionId,
      workspaceCwd: opts.workspaceCwd ?? '/proj',
      disabled: opts.hooks?.disabled === true,
      hooks,
      ...(opts.hooks?.errors ? { errors: opts.hooks.errors } : {}),
    });
  });

  // -- #128: the artifact mutation pair --------------------------------------
  // The daemon's POST and DELETE (cli/src/serve/routes/session.ts:7347 and
  // :7396). Both refuse a request without a client id (403 client_id_required,
  // :468) and the bridge one the session never registered (400
  // invalid_client_id); both only with stampClientIds. A validation refusal is
  // the route's `{ v: 1, error: { code, message, field } }`, and a client may
  // not change an artifact another client owns (403 session_artifact_forbidden,
  // error-response.ts:830). The result is DaemonSessionArtifactMutationResult.
  const s128 = {
    artifacts: new Map<string, Map<string, Record<string, unknown>>>(),
    calls: [] as StubDaemon['artifactMutationCalls'],
    seq: 0,
  };
  // #127: the configured list's rows a DELETE took out, per session.
  const s127RemovedIds = new Map<string, Set<string>>();
  function s127Removed(sessionId: string): Set<string> {
    let set = s127RemovedIds.get(sessionId);
    if (!set) {
      set = new Set();
      s127RemovedIds.set(sessionId, set);
    }
    return set;
  }
  /** The rows the list was configured with, before any change. */
  function s127BaseRows(): Array<Record<string, unknown>> {
    const given = opts.artifactListResult as
      | { artifacts?: unknown }
      | undefined;
    if (given === undefined) return s127DefaultArtifacts;
    return Array.isArray(given.artifacts)
      ? (given.artifacts as Array<Record<string, unknown>>)
      : [];
  }
  /**
   * The list body with this session's changes applied: removed rows left out
   * and added ones appended, without the two fields the stub keeps for itself
   * (`locator`, and `clientId`, which the daemon's public artifact never
   * carries).
   */
  function s127Listed(sessionId: string, body: unknown): unknown {
    if (
      typeof body !== 'object' ||
      body === null ||
      !Array.isArray((body as { artifacts?: unknown }).artifacts)
    ) {
      return body;
    }
    const gone = s127RemovedIds.get(sessionId);
    const added = [...(s128.artifacts.get(sessionId)?.values() ?? [])].map(
      (a) => {
        const { locator: _l, clientId: _c, ...shown } = a;
        return shown;
      },
    );
    if (!gone?.size && added.length === 0) return body;
    const rows = (body as { artifacts: Array<Record<string, unknown>> })
      .artifacts;
    return {
      ...(body as Record<string, unknown>),
      artifacts: [...rows.filter((a) => !gone?.has(String(a['id']))), ...added],
    };
  }
  const s128Refused = (
    req: express.Request,
    res: express.Response,
  ): boolean => {
    if (!opts.stampClientIds) return false;
    const clientId = req.get('X-Qwen-Client-Id');
    if (clientId === undefined) {
      res.status(403).json({
        error: 'Session artifact access requires a session-bound client id',
        code: 'client_id_required',
        errorKind: 'client_id_required',
      });
      return true;
    }
    if (!s110.clientIds.get(req.params.id!)?.has(clientId)) {
      res.status(400).json({
        error: `Invalid client id "${clientId}" for session ${req.params.id}`,
        code: 'invalid_client_id',
        sessionId: req.params.id,
        clientId,
      });
      return true;
    }
    return false;
  };
  const s128Invalid = (
    res: express.Response,
    message: string,
    field?: string,
  ): void => {
    res.status(400).json({
      v: 1,
      error: {
        code: 'VALIDATION_FAILED',
        message,
        ...(field ? { field } : {}),
      },
    });
  };
  app.post('/session/:id/artifacts', (req, res) => {
    const sessionId = req.params.id;
    const clientId = req.get('X-Qwen-Client-Id');
    s128.calls.push({ method: 'POST', sessionId, clientId, body: req.body });
    const status = opts.artifactMutationStatus ?? 200;
    if (status !== 200) {
      res
        .status(status)
        .json(opts.artifactMutationErrorBody ?? { error: 'stub' });
      return;
    }
    if (s128Refused(req, res)) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body['title'] !== 'string' || body['title'].trim() === '') {
      return s128Invalid(res, 'title is required', 'title');
    }
    if (body['storage'] === 'published') {
      return s128Invalid(
        res,
        'published artifacts are reserved for trusted publishers',
        'storage',
      );
    }
    const locators = ['workspacePath', 'managedId', 'url'].filter(
      (k) => typeof body[k] === 'string' && body[k] !== '',
    );
    if (locators.length !== 1) {
      return s128Invalid(
        res,
        'provide exactly one of workspacePath, managedId, or url',
      );
    }
    if (
      typeof body['workspacePath'] === 'string' &&
      body['workspacePath'].startsWith('/')
    ) {
      // The bridge's own wording carries the host's error text.
      return s128Invalid(
        res,
        `workspacePath could not be inspected: ENOENT ${body['workspacePath']}`,
        'workspacePath',
      );
    }
    const held = s128.artifacts.get(sessionId) ?? new Map();
    s128.artifacts.set(sessionId, held);
    const locator = String(body[locators[0]!]);
    const existing = [...held.values()].find((a) => a['locator'] === locator);
    if (existing && existing['clientId'] !== clientId) {
      res.status(403).json({
        error: `Session artifact ${String(existing['id'])} belongs to another client`,
        code: 'session_artifact_forbidden',
        sessionId,
        artifactId: existing['id'],
      });
      return;
    }
    const now = '2026-10-29T12:00:00.000Z';
    const id = existing
      ? String(existing['id'])
      : `art-stub-${(s128.seq += 1)}`;
    const artifact: Record<string, unknown> = {
      id,
      // The bridge's inferKind when none is sent: a url is a link, a
      // workspace path a file (the daemon also reads its extension), anything
      // else other.
      kind:
        body['kind'] ??
        (body['url'] ? 'link' : body['workspacePath'] ? 'file' : 'other'),
      storage:
        body['storage'] ??
        (body['workspacePath']
          ? 'workspace'
          : body['managedId']
            ? 'managed'
            : 'external_url'),
      source: 'client',
      status: 'available',
      title: String(body['title']).trim(),
      ...(body['description'] ? { description: body['description'] } : {}),
      ...(body['workspacePath']
        ? { workspacePath: body['workspacePath'] }
        : {}),
      ...(body['managedId'] ? { managedId: body['managedId'] } : {}),
      ...(body['url'] ? { url: body['url'] } : {}),
      ...(body['mimeType'] ? { mimeType: body['mimeType'] } : {}),
      ...(typeof body['sizeBytes'] === 'number'
        ? { sizeBytes: body['sizeBytes'] }
        : {}),
      retention: body['retention'] ?? 'ephemeral',
      clientRetained: body['clientRetained'] === true,
      createdAt: now,
      updatedAt: now,
      ...(clientId ? { clientId } : {}),
    };
    held.set(id, { ...artifact, locator });
    res.status(200).json({
      v: 1,
      sessionId,
      changes: [
        {
          action: existing ? 'updated' : 'created',
          artifactId: id,
          artifact,
        },
      ],
    });
  });
  app.delete('/session/:id/artifacts/:artifactId', (req, res) => {
    const sessionId = req.params.id;
    const artifactId = req.params.artifactId;
    const clientId = req.get('X-Qwen-Client-Id');
    s128.calls.push({ method: 'DELETE', sessionId, clientId, artifactId });
    const status = opts.artifactMutationStatus ?? 200;
    if (status !== 200) {
      res
        .status(status)
        .json(opts.artifactMutationErrorBody ?? { error: 'stub' });
      return;
    }
    if (s128Refused(req, res)) return;
    const held = s128.artifacts.get(sessionId);
    const existing = held?.get(artifactId);
    if (!held || !existing) {
      // #127: a row of the configured list. The daemon lets any caller that
      // passed session mutation auth remove what a tool or a hook recorded,
      // and refuses a client's artifact to every other client
      // (acp-bridge sessionArtifacts.ts, denyCrossClientMutation). The
      // configured rows were not added through this stub, so a `client` row
      // is another client's.
      const listed = s127BaseRows().find(
        (a) =>
          a['id'] === artifactId && !s127Removed(sessionId).has(artifactId),
      );
      if (listed && listed['source'] === 'client') {
        res.status(403).json({
          error: `artifact ${artifactId} is owned by a different client`,
          code: 'session_artifact_forbidden',
          sessionId,
          artifactId,
        });
        return;
      }
      if (listed) {
        s127Removed(sessionId).add(artifactId);
        res.status(200).json({
          v: 1,
          sessionId,
          changes: [
            {
              action: 'removed',
              artifactId,
              artifact: listed,
              reason: 'explicit',
            },
          ],
        });
        return;
      }
      res.status(200).json({ v: 1, sessionId, changes: [] });
      return;
    }
    if (existing['clientId'] !== clientId) {
      res.status(403).json({
        error: `Session artifact ${artifactId} belongs to another client`,
        code: 'session_artifact_forbidden',
        sessionId,
        artifactId,
      });
      return;
    }
    held.delete(artifactId);
    res.status(200).json({
      v: 1,
      sessionId,
      changes: [{ action: 'removed', artifactId, reason: 'explicit' }],
    });
  });

  let crashed = false;
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  server.prependListener('connection', (sock) => {
    if (!crashed) return;
    if (typeof sock.resetAndDestroy === 'function') {
      sock.resetAndDestroy();
    } else {
      sock.destroy();
    }
  });
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    get lastEventIdHeader() {
      return state.lastEventIdHeader;
    },
    get eventsAbortedByClient() {
      return state.eventsAbortedByClient;
    },
    get lastEndedSessionId() {
      return state.lastEndedSessionId;
    },
    get lastCancelledSessionId() {
      return state.lastCancelledSessionId;
    },
    get cancelCount() {
      return state.cancelCount;
    },
    get createdSessionCount() {
      return state.createdSessionCount;
    },
    get lastCreateSessionBody() {
      return state.lastCreateSessionBody;
    },
    get lastResumeSessionBody() {
      return state.lastResumeSessionBody;
    },
    get lastLoadSessionBody() {
      return state.lastLoadSessionBody;
    },
    get lastPromptBody() {
      return state.lastPromptBody;
    },
    get lastRewindBody() {
      return state.lastRewindBody;
    },
    get lastApprovalModeBody() {
      return state.lastApprovalModeBody;
    },
    get lastMetadataBody() {
      return state.lastMetadataBody;
    },
    get lastRespondedPermission() {
      return state.lastRespondedPermission;
    },
    get promptCallLog() {
      return state.promptCallLog;
    },
    get lastPermissionRulesBody() {
      return state.lastPermissionRulesBody;
    },
    get lastTrustRequestBody() {
      return state.lastTrustRequestBody;
    },
    get trustGrantCount() {
      return state.trustGrantCount;
    },
    get lastSetSettingBody() {
      return state.lastSetSettingBody;
    },
    get setSettingBodies() {
      return state.setSettingBodies;
    },
    get lastUnsetSettingQuery() {
      return state.lastUnsetSettingQuery;
    },
    get lastToolToggleBody() {
      return state.lastToolToggleBody;
    },
    get lastToolToggleName() {
      return state.lastToolToggleName;
    },
    get lastMcpReloadBody() {
      return state.lastMcpReloadBody;
    },
    get lastMcpToolsServer() {
      return state.lastMcpToolsServer;
    },
    get lastMcpResourcesServer() {
      return state.lastMcpResourcesServer;
    },
    get mcpInitializeCalls() {
      return state.mcpInitializeCalls;
    },
    get lastMcpRestart() {
      return state.lastMcpRestart;
    },
    get lastMcpManage() {
      return state.lastMcpManage;
    },
    get lastMcpConfigToggle() {
      return state.lastMcpConfigToggle;
    },
    get lastUsageDashboardQuery() {
      return state.lastUsageDashboardQuery;
    },
    get lastListQuery() {
      return state.lastListQuery;
    },
    get lastGlobQuery() {
      return state.lastGlobQuery;
    },
    get lastMemoryQuery() {
      return state.lastMemoryQuery;
    },
    get lastFileQuery() {
      return state.lastFileQuery;
    },
    get lastFileBytesQuery() {
      return state.lastFileBytesQuery;
    },
    get lastStatQuery() {
      return state.lastStatQuery;
    },
    get lastFileWrite() {
      return state.lastFileWrite;
    },
    get memoryWrites() {
      return state.memoryWrites;
    },
    get reloadCount() {
      return state.reloadCount;
    },
    get lastReloadBody() {
      return state.lastReloadBody;
    },
    get lastFileEdit() {
      return state.lastFileEdit;
    },
    get lastFileUpload() {
      return state.lastFileUpload;
    },
    get lastFileDelete() {
      return state.lastFileDelete;
    },
    workspaceFiles: stubFiles.written,
    get lastDirectoryCreate() {
      return state.lastDirectoryCreate;
    },
    get lastDirectoryDelete() {
      return state.lastDirectoryDelete;
    },
    workspaceTree: stubTree,
    get lastTranscriptQuery() {
      return state.lastTranscriptQuery;
    },
    get lastTurnIndexQuery() {
      return state.lastTurnIndexQuery;
    },
    get currentTurnReads() {
      return state.currentTurnReads;
    },
    get lastRecapSessionId() {
      return state.lastRecapSessionId;
    },
    get lastBtwSessionId() {
      return state.lastBtwSessionId;
    },
    get lastBtwQuestion() {
      return state.lastBtwQuestion;
    },
    get lastWorktreeReset() {
      return state.lastWorktreeReset;
    },
    get detachCalls() {
      return state.detachCalls;
    },
    get lastStatsSessionId() {
      return state.lastStatsSessionId;
    },
    get lastResourcesSessionId() {
      return state.lastResourcesSessionId;
    },
    get lastArtifactListSessionId() {
      return state.lastArtifactListSessionId;
    },
    get lastArtifactContent() {
      return state.lastArtifactContent;
    },
    get lastAttachmentUpload() {
      return state.lastAttachmentUpload;
    },
    get lastAttachmentListSessionId() {
      return state.lastAttachmentListSessionId;
    },
    get lastAttachmentRead() {
      return state.lastAttachmentRead;
    },
    get lastAttachmentRemove() {
      return state.lastAttachmentRemove;
    },
    get lastPendingPromptsSessionId() {
      return state.lastPendingPromptsSessionId;
    },
    get lastPendingPromptRemove() {
      return state.lastPendingPromptRemove;
    },
    get lastMidTurnMessagesSessionId() {
      return state.lastMidTurnMessagesSessionId;
    },
    get lastMidTurnMessageRemove() {
      return state.lastMidTurnMessageRemove;
    },
    get lastEnqueueMidTurnMessage() {
      return state.lastEnqueueMidTurnMessage;
    },
    get lastSendMidTurnMessagesNowSessionId() {
      return state.lastSendMidTurnMessagesNowSessionId;
    },
    get lastLiveStateWorkspace() {
      return state.lastLiveStateWorkspace;
    },
    get lastAgentsSessionId() {
      return state.lastAgentsSessionId;
    },
    get agentsReadCount() {
      return state.agentsReadCount;
    },
    get lastAgentTraceQuery() {
      return state.lastAgentTraceQuery;
    },
    get lastSavedWorkflow() {
      return state.lastSavedWorkflow;
    },
    get tasksQueries() {
      return state.tasksQueries;
    },
    get taskCancels() {
      return state.taskCancels;
    },
    get workflowActions() {
      return state.workflowActions;
    },
    get subagentMessages() {
      return state.subagentMessages;
    },
    get subagentPauses() {
      return state.subagentPauses;
    },
    get subagentResumes() {
      return state.subagentResumes;
    },
    get subagentAbandons() {
      return state.subagentAbandons;
    },
    get catalogRequests() {
      return state.catalogRequests;
    },
    get sourceCalls() {
      return s110.sourceCalls;
    },
    get artifactMutationCalls() {
      return s128.calls;
    },
    get organizationCalls() {
      return s110.organizationCalls;
    },
    get groupCreates() {
      return s110.groupCreates;
    },
    get goalCalls() {
      return s135.calls;
    },
    get hooksCalls() {
      return s135hooks.calls;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        // Idempotent: a second server.close() would reject with
        // ERR_SERVER_NOT_RUNNING.
        if (!server.listening) {
          resolve();
          return;
        }
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
    crash: () => {
      // Destroy live SSE and HTTP sockets immediately while holding the
      // ephemeral loopback port bound until close() runs in teardown, so
      // parallel test workers cannot recycle the port mid-test (#262).
      crashed = true;
      server.closeAllConnections();
      server.unref();
      return Promise.resolve();
    },
  };
}

/**
 * #110: the daemon's source validation (`validateSessionSourceInput`,
 * core/src/services/session-sources.ts:95), restated because rc-gateway has
 * no core dependency. Returns the normalized input, or the daemon's own
 * message for an `invalid_source`, word for word.
 */
function stubValidateSource(value: unknown):
  | {
      title: string;
      description?: string;
      locator: Record<string, string>;
    }
  | string {
  const isObject = (v: unknown): v is Record<string, unknown> =>
    !!v && typeof v === 'object' && !Array.isArray(v);
  const only = (v: Record<string, unknown>, fields: string[]) =>
    Object.keys(v).every((k) => fields.includes(k));
  const text = (
    v: unknown,
    field: string,
    limit: number,
    empty = false,
    trim = true,
  ): string => {
    if (typeof v !== 'string' || /[\p{Cc}\p{Cf}]/u.test(v)) {
      throw new Error(`Invalid ${field}`);
    }
    const n = trim ? v.trim() : v;
    if ((!empty && !n) || n.length > limit) {
      throw new Error(`Invalid ${field} length (maximum ${limit})`);
    }
    return n;
  };
  try {
    if (!isObject(value)) return 'Source must be an object';
    if (!only(value, ['title', 'description', 'locator'])) {
      return 'Unknown source field';
    }
    const title = text(value['title'], 'title', 200);
    const description =
      value['description'] === undefined
        ? undefined
        : text(value['description'], 'description', 1000, true);
    const raw = value['locator'];
    if (!isObject(raw)) return 'Source must be an object';
    if (!only(raw, ['type', 'workspacePath', 'attachmentId', 'url'])) {
      return 'Unknown source field';
    }
    let locator: Record<string, string>;
    if (raw['type'] === 'workspace_file') {
      if (!only(raw, ['type', 'workspacePath'])) return 'Unknown source field';
      const p = text(
        raw['workspacePath'],
        'workspacePath',
        500,
        false,
        false,
      ).replaceAll('\\', '/');
      if (p.startsWith('/') || /^[a-z]:/iu.test(p)) {
        return 'Workspace path must be relative';
      }
      const segments: string[] = [];
      for (const segment of p.split('/')) {
        if (!segment || segment === '.') continue;
        if (segment === '..') {
          if (!segments.length) return 'Workspace path escapes its root';
          segments.pop();
        } else {
          segments.push(segment);
        }
      }
      if (!segments.length) return 'Workspace path must identify a file';
      locator = { type: 'workspace_file', workspacePath: segments.join('/') };
    } else if (raw['type'] === 'attachment') {
      if (!only(raw, ['type', 'attachmentId'])) return 'Unknown source field';
      locator = {
        type: 'attachment',
        attachmentId: text(
          raw['attachmentId'],
          'attachmentId',
          200,
          false,
          false,
        ),
      };
    } else if (raw['type'] === 'url') {
      if (!only(raw, ['type', 'url'])) return 'Unknown source field';
      const url = text(raw['url'], 'url', 2048);
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return 'Invalid source URL';
      }
      if (
        !['http:', 'https:'].includes(parsed.protocol) ||
        !parsed.hostname ||
        parsed.username ||
        parsed.password
      ) {
        return 'Source URL must be HTTP(S) without credentials';
      }
      locator = { type: 'url', url: parsed.href };
    } else {
      return 'Unknown source locator type';
    }
    return {
      title,
      locator,
      ...(description !== undefined ? { description } : {}),
    };
  } catch (err) {
    return err instanceof Error ? err.message : 'Invalid source';
  }
}
