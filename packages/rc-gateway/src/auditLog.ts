/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Append-only JSONL audit log with daily rotation and prevHash chain.
 *
 * Spec: openspec/changes/add-remote-control/specs/pairing-auth/spec.md
 *   "Requirement: Audit log integrity"
 *     - Every line carries `v: 1` and `prevHash`: lowercase hex SHA-256 of
 *       the preceding line's exact bytes (excluding the trailing `\n`). The
 *       first line of each file hashes the literal string `genesis:<filename>`
 *       (e.g. `genesis:audit-2026-07-06.log`). Each file's chain is
 *       independent - daily rotation starts a fresh chain.
 *     - Files are created mode 0600 inside a 0700 directory.
 *     - `AuditLog.verifyChain(dir)` walks ALL retained `audit-*.log` files
 *       and reports the FIRST broken link per failing file.
 *     - Crash recovery: a trailing unterminated partial line is truncated
 *       before the fd is opened for append, so the chain stays valid.
 *
 * Design notes:
 *   - `record()` is async and fire-and-forget safe (never throws).
 *   - Writes are serialised via a promise chain to prevent interleaving.
 *   - Daily rotation is keyed on a `nowDate` injection seam (UTC YYYY-MM-DD),
 *     making rotation testable deterministically without real clock delays.
 *   - The constructor signature `(filePath, nowFn?, opts?)` is preserved from
 *     the previous implementation so existing callers need no changes.
 *     `filePath` drives `dir = dirname(filePath)`; actual files are named
 *     `audit-YYYY-MM-DD.log` inside that directory.
 *   - Synchronous fs is used for the write path; the public API is async.
 *   - The constructor attempts dir creation but swallows errors (e.g. when
 *     `dir` is actually a file) - the write failure is caught in doRecord().
 */

import { createHash } from 'node:crypto';
import {
  closeSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  statSync,
  truncateSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

/** Days of `audit-YYYY-MM-DD.log` files kept by default (#165). 0 = forever. */
export const DEFAULT_AUDIT_RETENTION_DAYS = 30;
/**
 * Default ceiling on all audit files together (#165). Older days are removed,
 * oldest first, to stay under it; the file being written is never removed.
 * 0 = no ceiling.
 */
export const DEFAULT_AUDIT_MAX_TOTAL_BYTES = 1024 * 1024 * 1024;
/** How many bytes may be appended between two size checks. */
const DEFAULT_PRUNE_CHECK_BYTES = 8 * 1024 * 1024;
const DAY_MS = 86_400_000;
const DATED_FILE_RE = /^audit-(\d{4}-\d{2}-\d{2})\.log$/;

/**
 * Parse a non-negative integer from an env var (`QWEN_RC_AUDIT_RETENTION_DAYS`,
 * `QWEN_RC_AUDIT_MAX_BYTES`). Anything else reads as unset, so a typo falls
 * back to the default instead of to 0 (which would disable pruning).
 */
export function parseAuditEnvNumber(
  raw: string | undefined,
): number | undefined {
  if (raw === undefined || !/^\d+$/.test(raw.trim())) return undefined;
  const n = Number(raw.trim());
  return Number.isSafeInteger(n) ? n : undefined;
}

export type AuditAction =
  | 'pairing_redeemed'
  | 'token_minted'
  | 'token_revoked'
  | 'auth_failed'
  | 'scope_denied'
  | 'token_expired_max_age'
  | 'session_created'
  | 'terminal_requested'
  | 'session_attached'
  | 'session_detached'
  | 'permission_voted'
  | 'prompt_sent'
  | 'prompt_timed_out'
  | 'push_subscribed'
  | 'push_unsubscribed'
  | 'push_sent'
  | 'push_send_failed'
  | 'push_subscription_expired'
  | 'policy_decision'
  | 'policy_reloaded'
  | 'policy_reload_failed'
  | 'push_suppressed'
  | 'push_rate_limited'
  | 'push_payload_truncated'
  | 'routing_snoozed'
  | 'routing_unsnoozed'
  | 'routing_reloaded'
  | 'routing_reload_failed'
  | 'push_prefs_updated'
  | 'share_created'
  | 'share_revoked'
  | 'share_redeemed'
  | 'share_exhausted'
  | 'search_performed'
  | 'command_collision_workspace_wins'
  | 'slash_command_invoked'
  | 'slash_command_parse_failed'
  | 'slash_command_arg_missing'
  | 'session_forked'
  | 'session_lineage_read'
  | 'session_list_read'
  | 'idle_suggested'
  | 'idle_suggest_rate_limited'
  | 'idle_config_parse_failed'
  | 'idle_toggle_set'
  | 'bridge_registered'
  | 'bridge_registration_rejected'
  | 'bridge_deregistered'
  | 'sub_actor_rate_limited'
  | 'token_rate_limited'
  | 'sub_actor_banned'
  | 'sub_actor_unbanned'
  | 'bridge_invite_minted'
  | 'bridge_invite_redeemed'
  | 'bridge_invite_redeem_failed'
  | 'bridge_heartbeat_unknown'
  | 'bridge_stale_deregistered'
  | 'rate_table_parse_failed'
  | 'rate_table_miss'
  | 'usage_model_unresolved'
  | 'apns_registered'
  | 'apns_subscription_removed'
  | 'push_routed'
  | 'session_ended'
  | 'session_cancelled'
  | 'agent_spawned'
  | 'agent_message_sent'
  | 'agent_cancelled'
  | 'hook_ingest_rejected'
  | 'workflow_started'
  | 'workflow_cancelled'
  | 'session_rewound'
  | 'review_started'
  | 'review_cancelled'
  | 'session_approval_mode_set'
  | 'policy_explained'
  | 'session_resumed'
  | 'cors_denied'
  | 'cors_origin_admitted'
  | 'cors_origin_removed'
  | 'daemon_died'
  | 'session_interrupted'
  | 'session_recovered'
  | 'workspace_permission_rules_set'
  | 'workspace_trust_requested'
  | 'workspace_tool_enabled'
  | 'workspace_mcp_reloaded'
  | 'workspace_mcp_server_set'
  | 'workspace_mcp_server_removed'
  | 'permission_overlay_set'
  | 'permission_overlay_revoked'
  | 'session_command_invoked'
  | 'session_command_unavailable'
  | 'sessions_archived'
  | 'sessions_unarchived'
  | 'sessions_deleted'
  | 'sessions_archive_failed'
  | 'sessions_unarchive_failed'
  | 'sessions_delete_failed'
  | 'subagent_cancelled'
  | 'subagent_cancel_failed'
  | 'subagent_messaged'
  | 'subagent_message_failed'
  | 'subagent_paused'
  | 'subagent_pause_failed'
  | 'subagent_resumed'
  | 'subagent_resume_failed'
  | 'subagent_abandoned'
  | 'subagent_abandon_failed'
  | 'session_exported'
  | 'attachment_uploaded'
  | 'attachment_removed'
  | 'pending_prompt_removed'
  | 'mid_turn_message_withdrawn'
  | 'mid_turn_message_queued'
  | 'mid_turn_messages_sent_now'
  | 'task_cancelled'
  | 'task_cancel_failed'
  | 'workflow_action'
  | 'workflow_action_failed'
  | 'session_renamed'
  | 'session_rename_failed'
  | 'ui_prefs_set'
  | 'session_transcript_read'
  | 'session_turn_index_read'
  | 'session_recap_generated'
  | 'session_btw_answered'
  | 'session_worktree_reset'
  | 'host_action_started'
  | 'host_attached'
  | 'host_attach_rejected'
  | 'daemon_auth_failed'
  | 'wal_pruned'
  | 'workspace_file_written'
  | 'workspace_file_edited'
  | 'workspace_file_uploaded'
  | 'workspace_file_deleted'
  | 'workspace_directory_created'
  | 'workspace_directory_deleted'
  | 'workspace_memory_written'
  | 'workspace_reloaded'
  // #110: filing a conversation and its sources.
  | 'session_organized'
  | 'session_organize_failed'
  | 'session_group_created'
  | 'session_group_create_failed'
  | 'session_group_updated'
  | 'session_group_update_failed'
  | 'session_group_deleted'
  | 'session_group_delete_failed'
  | 'workspace_agent_created'
  | 'workspace_agent_create_failed'
  | 'workspace_agent_deleted'
  | 'workspace_agent_delete_failed'
  | 'session_source_added'
  | 'session_source_add_failed'
  | 'session_source_removed'
  | 'session_source_remove_failed'
  // #128: recording and dropping a conversation's artifacts.
  | 'session_artifact_added'
  | 'session_artifact_add_failed'
  | 'session_artifact_removed'
  | 'session_artifact_remove_failed'
  // #135: the session goal.
  | 'session_goal_set'
  | 'session_goal_set_failed'
  | 'session_goal_cleared'
  | 'session_goal_clear_failed'
  // #212: host tabs, from the wrapper's start and end and the phone's verbs.
  | 'host_tab_started'
  | 'host_tab_ended'
  | 'host_tab_reopened'
  | 'host_tab_dismissed'
  | 'host_tab_removed'
  // #257: GitHub accounts and clones. No row carries a token or a user code.
  | 'github_oauth_connected'
  | 'github_oauth_failed'
  | 'github_oauth_forgotten'
  | 'github_clone'
  | 'github_clone_acknowledged'
  // #220: workspace daemon pool exhaustion refusal.
  | 'workspace_pool_full'
  // #242: watched workspace policy/routing approval gate.
  | 'policy_workspace_held'
  | 'routing_workspace_held'
  | 'workspace_config_approved'
  | 'session_daemon_restarted'
  // #319: daemon storage cleanup run (dry-run or live).
  | 'daemon_cleanup'
  // #320: scheduled tasks and PR triage / inline merge actions.
  | 'scheduled_task_created'
  | 'scheduled_task_updated'
  | 'scheduled_task_deleted'
  | 'scheduled_task_triggered'
  | 'pr_merged'
  | 'pr_auto_merge_enabled'
  | 'pr_auto_merge_disabled'
  | 'pr_branch_updated'
  | 'pr_checks_rerun'
  | 'pr_fleet_paused'
  | 'pr_fleet_resumed'
  // #321: streaming search, turn bookmarks, and resumable session ZIP portability.
  | 'search_stream_performed'
  | 'turn_bookmarked'
  | 'turn_bookmark_removed'
  | 'session_bundle_exported'
  | 'session_bundle_imported'
  // #324: workspace git mutations and offline transcript compaction.
  | 'workspace_git_checkout'
  | 'workspace_git_branch_created'
  | 'workspace_git_committed'
  | 'workspace_git_pulled'
  | 'workspace_git_pushed'
  | 'workspace_git_worktree_removed'
  | 'session_transcript_compacted'
  // #325: model configuration, preferences, extensions, and skills management.
  | 'workspace_model_updated'
  | 'workspace_model_deleted'
  | 'workspace_models_reloaded'
  | 'workspace_model_preferences_updated'
  | 'extension_installed'
  | 'extension_updates_checked'
  | 'extension_updated'
  | 'extension_uninstalled'
  | 'extension_activation_set'
  | 'extension_runtime_refreshed'
  | 'workspace_skill_toggled'
  | 'user_skills_activation_set'
  | 'workspace_skill_installed'
  | 'workspace_skill_deleted'
  | 'workspace_skills_refreshed'
  // #329: MCP server lifecycle control.
  | 'workspace_mcp_initialized'
  | 'workspace_mcp_server_restarted'
  | 'workspace_mcp_server_action'
  // #330: workspace settings mutations and OWNER interactive web terminal.
  | 'workspace_setting_updated'
  | 'workspace_setting_unset'
  | 'web_terminal_attached'
  | 'web_terminal_released'
  // #333: PR discussion/actions, Git remotes, trust grant, and workspace management.
  | 'pr_comment_posted'
  | 'pr_review_submitted'
  | 'pr_state_changed'
  | 'pr_labels_updated'
  | 'pr_review_dismissed'
  | 'workspace_git_remote_added'
  | 'workspace_git_remote_removed'
  | 'workspace_trust_granted'
  | 'workspace_added'
  | 'workspace_updated'
  | 'workspace_removed'
  | 'workspace_order_updated';

const AUDIT_ACTIONS_LIST = [
  'pairing_redeemed',
  'token_minted',
  'token_revoked',
  'auth_failed',
  'scope_denied',
  'token_expired_max_age',
  'session_attached',
  'session_created',
  'session_detached',
  'terminal_requested',
  'permission_voted',
  'prompt_sent',
  'prompt_timed_out',
  'push_subscribed',
  'push_unsubscribed',
  'push_sent',
  'push_send_failed',
  'push_subscription_expired',
  'policy_decision',
  'policy_reloaded',
  'policy_reload_failed',
  'push_suppressed',
  'push_rate_limited',
  'push_payload_truncated',
  'routing_snoozed',
  'routing_unsnoozed',
  'routing_reloaded',
  'routing_reload_failed',
  'push_prefs_updated',
  'share_created',
  'share_revoked',
  'share_redeemed',
  'share_exhausted',
  'search_performed',
  'command_collision_workspace_wins',
  'slash_command_invoked',
  'slash_command_parse_failed',
  'slash_command_arg_missing',
  'session_forked',
  'session_lineage_read',
  'session_list_read',
  'idle_suggested',
  'idle_suggest_rate_limited',
  'idle_config_parse_failed',
  'idle_toggle_set',
  'bridge_registered',
  'bridge_registration_rejected',
  'bridge_deregistered',
  'sub_actor_rate_limited',
  'token_rate_limited',
  'sub_actor_banned',
  'sub_actor_unbanned',
  'bridge_invite_minted',
  'bridge_invite_redeemed',
  'bridge_invite_redeem_failed',
  'bridge_heartbeat_unknown',
  'bridge_stale_deregistered',
  'rate_table_parse_failed',
  'rate_table_miss',
  'usage_model_unresolved',
  'apns_registered',
  'apns_subscription_removed',
  'push_routed',
  'session_ended',
  'session_cancelled',
  'agent_spawned',
  'agent_message_sent',
  'agent_cancelled',
  'hook_ingest_rejected',
  'workflow_started',
  'workflow_cancelled',
  'session_rewound',
  'review_started',
  'review_cancelled',
  'session_approval_mode_set',
  'policy_explained',
  'session_resumed',
  'cors_denied',
  'cors_origin_admitted',
  'cors_origin_removed',
  'daemon_died',
  'session_interrupted',
  'session_recovered',
  'workspace_permission_rules_set',
  'workspace_trust_requested',
  'workspace_tool_enabled',
  'workspace_mcp_reloaded',
  'workspace_mcp_server_set',
  'workspace_mcp_server_removed',
  'permission_overlay_set',
  'permission_overlay_revoked',
  'session_command_invoked',
  'session_command_unavailable',
  'sessions_archived',
  'sessions_unarchived',
  'sessions_deleted',
  'sessions_archive_failed',
  'sessions_unarchive_failed',
  'sessions_delete_failed',
  'subagent_cancelled',
  'subagent_cancel_failed',
  'subagent_messaged',
  'subagent_message_failed',
  'subagent_paused',
  'subagent_pause_failed',
  'subagent_resumed',
  'subagent_resume_failed',
  'subagent_abandoned',
  'subagent_abandon_failed',
  'session_exported',
  'attachment_uploaded',
  'attachment_removed',
  'pending_prompt_removed',
  'mid_turn_message_withdrawn',
  'mid_turn_message_queued',
  'mid_turn_messages_sent_now',
  'task_cancelled',
  'task_cancel_failed',
  'workflow_action',
  'workflow_action_failed',
  'session_renamed',
  'session_rename_failed',
  'ui_prefs_set',
  'session_transcript_read',
  'session_turn_index_read',
  'session_recap_generated',
  'session_btw_answered',
  'session_worktree_reset',
  'host_action_started',
  'host_attached',
  'host_attach_rejected',
  'daemon_auth_failed',
  'wal_pruned',
  'workspace_file_written',
  'workspace_file_edited',
  'workspace_file_uploaded',
  'workspace_file_deleted',
  'workspace_directory_created',
  'workspace_directory_deleted',
  'workspace_memory_written',
  'workspace_reloaded',
  'session_organized',
  'session_organize_failed',
  'session_group_created',
  'session_group_create_failed',
  'session_group_updated',
  'session_group_update_failed',
  'session_group_deleted',
  'session_group_delete_failed',
  'workspace_agent_created',
  'workspace_agent_create_failed',
  'workspace_agent_deleted',
  'workspace_agent_delete_failed',
  'session_source_added',
  'session_source_add_failed',
  'session_source_removed',
  'session_source_remove_failed',
  'session_artifact_added',
  'session_artifact_add_failed',
  'session_artifact_removed',
  'session_artifact_remove_failed',
  'session_goal_set',
  'session_goal_set_failed',
  'session_goal_cleared',
  'session_goal_clear_failed',
  'host_tab_started',
  'host_tab_ended',
  'host_tab_reopened',
  'host_tab_dismissed',
  'host_tab_removed',
  'github_oauth_connected',
  'github_oauth_failed',
  'github_oauth_forgotten',
  'github_clone',
  'github_clone_acknowledged',
  'workspace_pool_full',
  'policy_workspace_held',
  'routing_workspace_held',
  'workspace_config_approved',
  'session_daemon_restarted',
  'daemon_cleanup',
  'scheduled_task_created',
  'scheduled_task_updated',
  'scheduled_task_deleted',
  'scheduled_task_triggered',
  'pr_merged',
  'pr_auto_merge_enabled',
  'pr_auto_merge_disabled',
  'pr_branch_updated',
  'pr_checks_rerun',
  'pr_fleet_paused',
  'pr_fleet_resumed',
  'search_stream_performed',
  'turn_bookmarked',
  'turn_bookmark_removed',
  'session_bundle_exported',
  'session_bundle_imported',
  'workspace_git_checkout',
  'workspace_git_branch_created',
  'workspace_git_committed',
  'workspace_git_pulled',
  'workspace_git_pushed',
  'workspace_git_worktree_removed',
  'session_transcript_compacted',
  'workspace_model_updated',
  'workspace_model_deleted',
  'workspace_models_reloaded',
  'workspace_model_preferences_updated',
  'extension_installed',
  'extension_updates_checked',
  'extension_updated',
  'extension_uninstalled',
  'extension_activation_set',
  'extension_runtime_refreshed',
  'workspace_skill_toggled',
  'user_skills_activation_set',
  'workspace_skill_installed',
  'workspace_skill_deleted',
  'workspace_skills_refreshed',
  'workspace_mcp_initialized',
  'workspace_mcp_server_restarted',
  'workspace_mcp_server_action',
  'workspace_setting_updated',
  'workspace_setting_unset',
  'web_terminal_attached',
  'web_terminal_released',
  'pr_comment_posted',
  'pr_review_submitted',
  'pr_state_changed',
  'pr_labels_updated',
  'pr_review_dismissed',
  'workspace_git_remote_added',
  'workspace_git_remote_removed',
  'workspace_trust_granted',
  'workspace_added',
  'workspace_updated',
  'workspace_removed',
  'workspace_order_updated',
] as const satisfies readonly AuditAction[];

type MissingAuditActions = Exclude<
  AuditAction,
  (typeof AUDIT_ACTIONS_LIST)[number]
>;
const _AUDIT_ACTION_PARITY: [MissingAuditActions] extends [never]
  ? true
  : ['Missing from AUDIT_ACTIONS:', MissingAuditActions] = true;
void _AUDIT_ACTION_PARITY;

/** Runtime list of valid actions (for validating query params). */
export const AUDIT_ACTIONS: readonly AuditAction[] = AUDIT_ACTIONS_LIST;

const AUDIT_ACTION_SET: ReadonlySet<string> = new Set(AUDIT_ACTIONS);

/** True iff `action` is a registered {@link AuditAction}. */
export function isValidAuditAction(action: unknown): action is AuditAction {
  return typeof action === 'string' && AUDIT_ACTION_SET.has(action);
}

export interface AuditEntry {
  action: AuditAction;
  /** Resolved caller token id, when known. Never a raw token or hash. */
  actorTokenId?: string;
  /** Affected resource: a token id or a session id. */
  target?: string;
  /**
   * The share token id this action was taken under (a token id; never secret).
   * Set on share-lifecycle rows and on actions a guest takes via a share.
   */
  shareId?: string;
  /** The operator-chosen share label, denormalized so it survives token expiry. */
  shareLabel?: string;
  /**
   * The underlying human a BRIDGE token acted on behalf of (e.g. `telegram:alice`),
   * asserted via `X-RC-SubActor` and resolved only for bridge tokens. Lets the
   * audit answer "who actually pressed the button", not just "which bridge".
   * Flows onto the `/rc/events` SSE frame automatically (the frame serializes the
   * whole record).
   */
  subActor?: string;
  /** Small extras (granted scopes, required scope, request path). No secrets. */
  detail?: Record<string, unknown>;
  /** Outcome of a binary-result action (e.g. mid-turn recovery). */
  outcome?: 'ok' | 'failed';
}

/** A persisted entry: an AuditEntry plus stamped fields. */
export type AuditRecord = AuditEntry & {
  ts: number;
  /** Schema version. Always 1. */
  v: 1;
  /** SHA-256 of the previous line's bytes (no trailing newline), or genesis hash. */
  prevHash: string;
};

export interface AuditQuery {
  /** Max rows returned. Default 100, capped at 1000. */
  limit?: number;
  /** Include only entries with ts >= since (epoch ms). */
  since?: number;
  /** Exact action match. */
  action?: AuditAction;
  /** Exact actorTokenId match. */
  actor?: string;
  /**
   * Collect a share's whole lifecycle: matches a row whose top-level `shareId`,
   * `actorTokenId` (a guest's actor id IS the share id), or `detail.shareId`
   * (historical owner-side create/revoke rows) equals this id.
   */
  shareId?: string;
  /**
   * Exact match on `detail.tool` (issue #32): the tool kind/name recorded by
   * `policy_decision` rows. Rows without a `detail.tool` never match.
   */
  tool?: string;
  /**
   * Exact match on `detail.ruleId` (issue #32): the rule that produced a
   * `policy_decision`. Rows without a `detail.ruleId` never match.
   */
  rule?: string;
}

/** Write side. */
export interface AuditRecorder {
  record(entry: AuditEntry): Promise<void>;
}

/** Read side. */
export interface AuditReader {
  query(q: AuditQuery): Promise<AuditRecord[]>;
}

/** Result of {@link AuditLog.verifyChain} over a directory of audit files. */
export interface VerifyChainResult {
  ok: boolean;
  /** FIRST broken chain link per failing file (absolute path, 1-based line). */
  failures: Array<{ file: string; line: number }>;
  /**
   * How many audit files were actually read. 0 means nothing was checked (no
   * directory, or no `audit-*.log` in it), which `ok: true` alone cannot tell
   * apart from a clean pass.
   */
  filesChecked: number;
}

/** Result of {@link AuditLog.recover} over a single audit file. */
export interface RecoverResult {
  /** Whether any bytes were truncated (i.e. a torn final line was found). */
  truncated: boolean;
  /** Number of bytes removed from the tail of the file. */
  removedBytes: number;
  /** Path that was inspected. */
  filePath: string;
}

function clampLimit(n: number | undefined): number {
  if (n === undefined || !Number.isFinite(n) || n < 1) return 100;
  return Math.min(Math.trunc(n), 1000);
}

/** Lowercase hex SHA-256. */
function sha256Hex(input: Buffer | string): string {
  return createHash('sha256').update(input).digest('hex');
}

/** UTC `YYYY-MM-DD` for a given Date. */
function dateKey(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Append-only, best-effort audit log with daily rotation and prevHash chain.
 *
 * Constructor: `new AuditLog(filePath, nowFn?, opts?)` - preserves the
 * existing interface. `filePath` supplies the base directory via
 * `dirname(filePath)`; the actual log files are named `audit-YYYY-MM-DD.log`
 * inside that directory.
 *
 * `record()` is async and fire-and-forget safe (never throws).
 * `query()` streams `audit-*.log` files newest day first and stops once it
 * has `limit` rows. Days past retention, or past the size ceiling, are
 * removed whole when a file is opened (#165).
 */
export class AuditLog implements AuditRecorder, AuditReader {
  /** Base directory where `audit-YYYY-MM-DD.log` files are written. */
  private readonly dir: string;

  /**
   * Returns the current timestamp in epoch ms. Used for the `ts` field.
   * When `opts.nowDate` is absent the Date for rotation is derived from the
   * same value (avoids double-advance of a monotonic test counter).
   */
  private readonly nowMs: () => number;

  /**
   * Optional injected Date clock for daily rotation (test seam).
   * When absent, `doRecord` derives the Date from the already-computed `ts`.
   */
  private readonly nowDateOverride: (() => Date) | undefined;

  /** Optional live sink, invoked once per durably-appended record. */
  private readonly onRecord: ((record: AuditRecord) => void) | undefined;

  /** Serializes writes so concurrent record() calls do not interleave. */
  private writeChain: Promise<void> = Promise.resolve();

  /** Currently open fd and the date key it was opened for (lazy). */
  private fd: number | null = null;
  private openDateKey: string | null = null;

  /**
   * `prevHash` for the NEXT line appended to the currently open file.
   * Seeded from the file's last surviving line on open/rotation, or the
   * genesis string when the file is new/empty.
   */
  private chainPrevHash = '';

  private readonly retentionDays: number;
  private readonly maxTotalBytes: number;
  private readonly pruneCheckBytes: number;
  /** Bytes appended since the last size check. */
  private bytesSincePrune = 0;

  constructor(
    filePath: string,
    nowFn: () => number = Date.now,
    opts: {
      /** Override the Date clock for daily rotation (test seam). */
      nowDate?: () => Date;
      onRecord?: (record: AuditRecord) => void;
      /** @deprecated - no longer used; daily rotation replaces size rotation. */
      maxBytes?: number;
      /** @deprecated - no longer used; daily rotation replaces size rotation. */
      maxFiles?: number;
      /**
       * Days of dated files to keep (#165). A file is removed once its day is
       * more than this many days before the day being written. Default
       * {@link DEFAULT_AUDIT_RETENTION_DAYS}; 0 keeps everything.
       */
      retentionDays?: number;
      /**
       * Ceiling on all `audit-*.log` bytes together (#165). Default
       * {@link DEFAULT_AUDIT_MAX_TOTAL_BYTES}; 0 = no ceiling.
       */
      maxTotalBytes?: number;
      /** Bytes appended between size checks (test seam). */
      pruneCheckBytes?: number;
    } = {},
  ) {
    this.dir = dirname(filePath);
    this.nowMs = nowFn;
    this.nowDateOverride = opts.nowDate;
    this.onRecord = opts.onRecord;
    this.retentionDays = Math.max(
      0,
      Math.trunc(opts.retentionDays ?? DEFAULT_AUDIT_RETENTION_DAYS),
    );
    this.maxTotalBytes = Math.max(
      0,
      Math.trunc(opts.maxTotalBytes ?? DEFAULT_AUDIT_MAX_TOTAL_BYTES),
    );
    this.pruneCheckBytes = opts.pruneCheckBytes ?? DEFAULT_PRUNE_CHECK_BYTES;
    // Best-effort: create the audit dir (mode 0700 per spec). Swallow errors
    // so callers whose dir path is a file (the "never throws" test case)
    // do not see a constructor throw. The actual write failure is caught in
    // doRecord(), which never propagates.
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    } catch {
      // swallow - doRecord() will catch the write failure gracefully
    }
  }

  async record(entry: AuditEntry): Promise<void> {
    // Serialize writes: concurrent fire-and-forget calls must not interleave.
    // doRecord never rejects, so the chain never rejects.
    this.writeChain = this.writeChain.then(() => this.doRecord(entry));
    return this.writeChain;
  }

  private async doRecord(entry: AuditEntry): Promise<void> {
    try {
      // Call nowMs() exactly ONCE per record. Derive the Date from the same
      // value so a monotonic test counter (e.g. `() => ++t`) advances by 1,
      // not 2 (which would happen if nowDateFn also called nowMs()).
      const ts = this.nowMs();
      const when = this.nowDateOverride ? this.nowDateOverride() : new Date(ts);
      const key = dateKey(when);
      // Ensure the fd is open for today's file (rotates if day changed).
      const fd = this.fdFor(key);
      // Build the full record with v:1, ts, and prevHash.
      const record: AuditRecord = {
        ...entry,
        v: 1,
        ts,
        prevHash: this.chainPrevHash,
      };
      const line = JSON.stringify(record) + '\n';
      const buf = Buffer.from(line, 'utf8');
      // Single synchronous write of the whole line. With O_APPEND each write
      // positions itself at EOF - closest to atomic for a local fs.
      let written = 0;
      while (written < buf.length) {
        written += writeSync(fd, buf, written, buf.length - written, null);
      }
      // Advance the chain: hash covers the line bytes minus the trailing newline.
      this.chainPrevHash = sha256Hex(buf.subarray(0, buf.length - 1));
      // A day can grow past the size ceiling on its own; recheck as it does.
      this.bytesSincePrune += buf.length;
      if (
        this.maxTotalBytes > 0 &&
        this.bytesSincePrune >= this.pruneCheckBytes
      ) {
        this.prune(key);
      }
      // Broadcast ONLY after a successful append.
      if (this.onRecord) {
        try {
          this.onRecord(record);
        } catch {
          // A sink failure is non-fatal to the audit write.
        }
      }
    } catch (err) {
      // Best-effort: audit failure must not affect the request path.
      // eslint-disable-next-line no-console
      console.warn('audit record failed:', err);
    }
  }

  /**
   * Ensure an fd is open for `key`s file. Closes the previous fd when the
   * day key changes (rotation). Auto-recovers a torn tail before seeding the
   * hash chain so the chain stays valid without external intervention.
   */
  private fdFor(key: string): number {
    if (this.fd !== null && this.openDateKey === key) {
      return this.fd;
    }
    // Close the previous fd (day boundary rotation).
    if (this.fd !== null) {
      try {
        closeSync(this.fd);
      } catch {
        // best-effort
      }
      this.fd = null;
      this.openDateKey = null;
    }
    const fileName = 'audit-' + key + '.log';
    const filePath = join(this.dir, fileName);
    // Auto-recover: truncate any trailing partial line before seeding the chain.
    if (existsSync(filePath)) {
      const size = statSync(filePath).size;
      if (size > 0) {
        const cutAt = truncateToLastCompleteLine(filePath, size);
        if (cutAt < size) {
          truncateSync(filePath, cutAt);
        }
      }
    }
    // Seed the hash chain from the file's surviving last complete line, or the
    // genesis string when the file is new/empty.
    const lastLine = lastCompleteLineBytes(filePath);
    this.chainPrevHash =
      lastLine === null
        ? sha256Hex('genesis:' + fileName)
        : sha256Hex(lastLine);
    // O_APPEND: each write is positioned at the current end of file.
    // Mode 0600 per spec.
    this.fd = openSync(filePath, 'a', 0o600);
    this.openDateKey = key;
    // A new file means a new day (or a restart): the moment to drop old days.
    this.prune(key);
    return this.fd;
  }

  /**
   * Remove dated audit files that fall outside retention or the size ceiling
   * (#165). Only whole `audit-YYYY-MM-DD.log` files are removed, and never the
   * one for `todayKey`, so every surviving file's chain stays intact. A day
   * after `todayKey` (a clock that went backwards) is never removed for age.
   * Best-effort: a failure here must not stop the write.
   */
  private prune(todayKey: string): void {
    this.bytesSincePrune = 0;
    try {
      const dated: Array<{ name: string; key: string }> = [];
      for (const name of readdirSync(this.dir)) {
        const m = DATED_FILE_RE.exec(name);
        if (m) dated.push({ name, key: m[1]! });
      }
      dated.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

      let kept = dated;
      if (this.retentionDays > 0) {
        const todayMs = Date.parse(todayKey + 'T00:00:00Z');
        if (Number.isFinite(todayMs)) {
          const cutoff = dateKey(
            new Date(todayMs - this.retentionDays * DAY_MS),
          );
          kept = [];
          for (const f of dated) {
            if (f.key < cutoff && f.key !== todayKey) {
              this.unlinkQuietly(f.name);
            } else {
              kept.push(f);
            }
          }
        }
      }

      if (this.maxTotalBytes > 0) {
        const sized = kept.map((f) => {
          let size = 0;
          try {
            size = statSync(join(this.dir, f.name)).size;
          } catch {
            // vanished: counts as nothing
          }
          return { ...f, size };
        });
        let total = sized.reduce((n, f) => n + f.size, 0);
        for (const f of sized) {
          if (total <= this.maxTotalBytes) break;
          if (f.key >= todayKey) continue; // never today's or a later day
          if (this.unlinkQuietly(f.name)) {
            total -= f.size;
            // eslint-disable-next-line no-console
            console.warn(
              `audit: removed ${f.name} to stay under ${this.maxTotalBytes} bytes`,
            );
          }
        }
      }
    } catch {
      // dir unreadable: nothing to prune
    }
  }

  private unlinkQuietly(name: string): boolean {
    try {
      unlinkSync(join(this.dir, name));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Newest rows first, at most `limit` of them. Files are read newest day
   * first and streamed line by line (#165): each file keeps at most about
   * `2 * limit` matching rows in memory, and once `limit` rows are in hand no
   * older day is opened at all. Older days hold older rows because a file is
   * named for the day its rows were written.
   */
  async query(q: AuditQuery = {}): Promise<AuditRecord[]> {
    const limit = clampLimit(q.limit);
    let fileNames: string[] = [];
    try {
      fileNames = readdirSync(this.dir)
        .filter((f) => /^audit-.*\.log$/.test(f))
        .sort()
        .reverse();
    } catch {
      // dir does not exist yet (or is a file - the "never throws" scenario)
    }
    const out: AuditRecord[] = [];
    for (const name of fileNames) {
      if (out.length >= limit) break;
      out.push(...(await scanFile(join(this.dir, name), q, limit)));
    }
    out.sort((a, b) => b.ts - a.ts);
    return out.slice(0, limit);
  }

  /**
   * Crash-recovery pass over a single audit file. Detects a trailing
   * unterminated partial line and truncates the file back to the end of the
   * last complete, valid line.
   *
   * Note: `record()` calls this automatically on every file open (via `fdFor`).
   * This public static method exists so callers can detect whether truncation
   * occurred and emit `wal_truncated_audit` notifications.
   */
  static recover(filePath: string): RecoverResult {
    const base: RecoverResult = {
      truncated: false,
      removedBytes: 0,
      filePath,
    };
    if (!existsSync(filePath)) {
      return base;
    }
    const size = statSync(filePath).size;
    if (size === 0) {
      return base;
    }
    const cutAt = truncateToLastCompleteLine(filePath, size);
    if (cutAt === size) {
      return base;
    }
    truncateSync(filePath, cutAt);
    return { truncated: true, removedBytes: size - cutAt, filePath };
  }

  /**
   * Verify the per-file prevHash chains of ALL retained `audit-*.log` files
   * in `dir`. Each file's chain is independent: line 1 must carry
   * `prevHash == sha256("genesis:<filename>")` and every subsequent line must
   * hash the previous line's exact bytes (excluding the trailing newline).
   *
   * Reports the FIRST broken link per failing file as
   * `{ file: <absolute path>, line: <1-based> }`.
   *
   * A trailing unterminated partial line is silently ignored (recovery domain).
   * Unknown extra fields on a line are tolerated (schema v1 forward compat).
   *
   * This is the library behind the `qwen rc audit verify` CLI.
   */
  static verifyChain(dir: string): VerifyChainResult {
    const failures: Array<{ file: string; line: number }> = [];
    if (!existsSync(dir)) {
      return { ok: true, failures, filesChecked: 0 };
    }
    let names: string[];
    try {
      names = readdirSync(dir)
        .filter((f) => /^audit-.*\.log$/.test(f))
        .sort();
    } catch {
      return { ok: true, failures, filesChecked: 0 };
    }
    let filesChecked = 0;
    for (const name of names) {
      const filePath = join(dir, name);
      let bytes: Buffer;
      try {
        bytes = readFileSync(filePath);
      } catch {
        continue;
      }
      filesChecked += 1;
      let expected = sha256Hex('genesis:' + name);
      let lineNo = 0;
      let start = 0;
      while (start < bytes.length) {
        const nl = bytes.indexOf(0x0a, start);
        if (nl === -1) {
          // Trailing partial line (no newline): recovery domain, not ours.
          break;
        }
        lineNo += 1;
        const lineBytes = bytes.subarray(start, nl);
        start = nl + 1;
        let prevHash: unknown;
        try {
          const parsed = JSON.parse(lineBytes.toString('utf8')) as {
            prevHash?: unknown;
          };
          prevHash = parsed.prevHash;
        } catch {
          failures.push({ file: filePath, line: lineNo });
          break;
        }
        if (prevHash !== expected) {
          failures.push({ file: filePath, line: lineNo });
          break;
        }
        expected = sha256Hex(lineBytes);
      }
    }
    return { ok: failures.length === 0, failures, filesChecked };
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** True when `r` passes every filter in `q` except `limit`. */
function matchesQuery(r: AuditRecord, q: AuditQuery): boolean {
  if (q.since !== undefined && !(r.ts >= q.since)) return false;
  if (q.action !== undefined && r.action !== q.action) return false;
  if (q.actor !== undefined && r.actorTokenId !== q.actor) return false;
  if (
    q.shareId !== undefined &&
    !(
      r.shareId === q.shareId ||
      r.actorTokenId === q.shareId ||
      (typeof r.detail?.shareId === 'string' && r.detail.shareId === q.shareId)
    )
  ) {
    return false;
  }
  if (q.tool !== undefined && r.detail?.tool !== q.tool) return false;
  if (q.rule !== undefined && r.detail?.ruleId !== q.rule) return false;
  return true;
}

/**
 * Stream one audit file and return its newest `limit` matching rows (by ts).
 * Memory stays at about `2 * limit` rows however long the file is. A missing
 * or unreadable file yields whatever was read before the error; a corrupt
 * line is skipped.
 */
async function scanFile(
  filePath: string,
  q: AuditQuery,
  limit: number,
): Promise<AuditRecord[]> {
  let kept: AuditRecord[] = [];
  const trim = (): void => {
    kept.sort((a, b) => b.ts - a.ts);
    kept = kept.slice(0, limit);
  };
  const stream = createReadStream(filePath, { encoding: 'utf8' });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let obj: AuditRecord;
      try {
        obj = JSON.parse(trimmed) as AuditRecord;
      } catch {
        continue; // skip corrupt line
      }
      if (!obj || typeof obj.ts !== 'number' || !matchesQuery(obj, q)) continue;
      kept.push(obj);
      if (kept.length >= limit * 2) trim();
    }
  } catch {
    // missing/unreadable file - keep what was read
  } finally {
    lines.close();
    stream.destroy();
  }
  trim();
  return kept;
}

/**
 * Determine the byte offset at which `filePath` should be truncated so it
 * ends at the last complete, valid (JSON-parseable) newline-terminated line.
 * Returns the current `size` unchanged when the file is already clean.
 */
function truncateToLastCompleteLine(filePath: string, size: number): number {
  // Read a bounded tail window large enough to contain the final line(s).
  // Grow the window until we find a newline boundary or reach start of file.
  let windowSize = Math.min(size, 64 * 1024);
  let buf: Buffer;
  let windowStart: number;
  for (;;) {
    windowStart = size - windowSize;
    buf = readTailBytes(filePath, windowStart, windowSize);
    const hasInteriorNewline = buf.lastIndexOf(0x0a, buf.length - 2) !== -1;
    if (hasInteriorNewline || windowStart === 0) {
      break;
    }
    windowSize = Math.min(size, windowSize * 2);
  }

  const lastNewlineInWindow = buf.lastIndexOf(0x0a);

  if (lastNewlineInWindow === buf.length - 1) {
    // File ends with a newline: the final line is terminated. Validate it.
    const prevNewline = buf.lastIndexOf(0x0a, buf.length - 2);
    const lineStart = prevNewline === -1 ? 0 : prevNewline + 1;
    const lineBytes = buf.subarray(lineStart, buf.length - 1);
    if (isValidJsonLine(lineBytes)) {
      // Clean tail; no truncation needed.
      return size;
    }
    // Final terminated line is corrupt: cut back to end of previous line.
    return prevNewline === -1 ? 0 : windowStart + prevNewline + 1;
  }

  // File does NOT end with a newline: trailing partial line.
  if (lastNewlineInWindow === -1 && windowStart === 0) {
    return 0;
  }
  return windowStart + lastNewlineInWindow + 1;
}

/**
 * Bytes of the last complete (newline-terminated) line in `filePath`,
 * excluding the trailing newline, or `null` when the file is missing/empty or
 * contains no terminated line. A trailing unterminated partial line is skipped.
 */
function lastCompleteLineBytes(filePath: string): Buffer | null {
  if (!existsSync(filePath)) {
    return null;
  }
  const size = statSync(filePath).size;
  if (size === 0) {
    return null;
  }
  let windowSize = Math.min(size, 64 * 1024);
  for (;;) {
    const windowStart = size - windowSize;
    const buf = readTailBytes(filePath, windowStart, windowSize);
    const endsWithNewline = buf[buf.length - 1] === 0x0a;
    const contentEnd = endsWithNewline ? buf.length - 1 : buf.lastIndexOf(0x0a);
    if (contentEnd === -1) {
      if (windowStart === 0) {
        // Whole file is a single unterminated partial line.
        return null;
      }
      windowSize = Math.min(size, windowSize * 2);
      continue;
    }
    const prevNewline =
      contentEnd === 0 ? -1 : buf.lastIndexOf(0x0a, contentEnd - 1);
    if (prevNewline === -1 && windowStart > 0) {
      windowSize = Math.min(size, windowSize * 2);
      continue;
    }
    const lineStart = prevNewline === -1 ? 0 : prevNewline + 1;
    return Buffer.from(buf.subarray(lineStart, contentEnd));
  }
}

/** Read `length` bytes starting at `start` from `filePath`. */
function readTailBytes(
  filePath: string,
  start: number,
  length: number,
): Buffer {
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(length);
    let read = 0;
    while (read < length) {
      const n = readSync(fd, buf, read, length - read, start + read);
      if (n === 0) break;
      read += n;
    }
    return read === length ? buf : buf.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

/** True iff `bytes` (a single line content, no trailing newline) is valid JSON. */
function isValidJsonLine(bytes: Buffer): boolean {
  const text = bytes.toString('utf8').trim();
  if (text.length === 0) {
    return false;
  }
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}
