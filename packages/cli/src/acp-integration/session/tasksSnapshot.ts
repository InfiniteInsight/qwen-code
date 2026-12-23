/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  AgentTask,
  Config,
  MonitorTask,
  ShellTask,
  WorkflowEvent,
  WorkflowSnapshot,
  WorkflowTask,
} from '@qwen-code/qwen-code-core';
import {
  buildBackgroundEntryLabel,
  MAX_RETAINED_TERMINAL_AGENTS,
  type BackgroundAgentMessage,
} from '@qwen-code/qwen-code-core/agents/background-tasks.js';
import {
  CONTAINER_EXECUTION_BLOCKED_REASON,
  WORKTREE_ISOLATION_BLOCKED_REASON,
} from '@qwen-code/qwen-code-core/agents/background-agent-resume.js';
import {
  getAgentMetaTerminalSummary,
  getSubagentSessionDir,
  MAX_AGENT_TRACE_NODES,
  readAgentMetaAsync,
  readTranscriptMessagesSync,
  sanitizeFilenameComponent,
  type AgentMeta,
} from '@qwen-code/qwen-code-core/agents/agent-transcript.js';
import { serializeWorkflowSnapshot } from '@qwen-code/acp-bridge/workflowHistory';
import {
  nextCronJobFireMs,
  type CronJob,
} from '@qwen-code/qwen-code-core/services/cronScheduler.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import pLimit from 'p-limit';
import {
  STATUS_SCHEMA_VERSION,
  type ServeSessionAgentsStatus,
  type ServeSessionAgentTaskStatus,
  type ServeSessionMonitorTaskStatus,
  type ServeSessionScheduledTaskStatus,
  type ServeSessionShellTaskStatus,
  type ServeSessionTaskStatus,
  type ServeSessionTasksStatus,
  type ServeSessionWorkflowTaskStatus,
} from '@qwen-code/acp-bridge/status';

const MAX_AGENT_SIDECAR_CACHE_ENTRIES = 20;
const MAX_AGENT_SIDECAR_READ_CONCURRENCY = 8;

/**
 * Maximum preview length for single-string agent fields (`prompt`,
 * `latestText`, `latestThought`) serialized over ACP JSON-RPC snapshots.
 * Full transcripts remain untouched on disk for `/tasks/:taskId/output`
 * and `/agent-transcript`.
 */
export const MAX_TASK_TEXT_PREVIEW_CHARS = 4_000;

const MAX_TASK_ERROR_PREVIEW_CHARS = 1_000;
const MAX_TASK_COMMAND_PREVIEW_CHARS = 1_000;
const MAX_TASK_DESCRIPTION_PREVIEW_CHARS = 500;
const MAX_ACTIVITY_NAME_CHARS = 120;
const MAX_ACTIVITY_DESCRIPTION_CHARS = 240;
const TASKS_MAX_RECENT_ACTIVITIES = 8;
const AGENTS_MAX_RECENT_ACTIVITIES = 10;

// When `/tasks` carries many tasks at once (e.g. 23+ agents), adaptively tighten
// per-task preview budgets so even worst-case saturated rosters stay well below
// the 256 KB ACP large-frame threshold (#327).
const LARGE_TASKS_LIST_THRESHOLD = 10;
const LARGE_TASKS_LATEST_TEXT_BUDGET_CHARS = 22_000;
const LARGE_TASKS_PROMPT_BUDGET_CHARS = 16_000;
const LARGE_TASKS_THOUGHT_BUDGET_CHARS = 10_000;
const LARGE_TASKS_ERROR_PREVIEW_CHARS = 400;
const LARGE_TASKS_RECENT_ACTIVITIES_LIMIT = 4;
const LARGE_TASKS_ACTIVITY_NAME_CHARS = 80;
const LARGE_TASKS_ACTIVITY_DESCRIPTION_CHARS = 160;
const LARGE_TASKS_ACTIVE_TOTAL_MESSAGE_BUDGET_CHARS = 24_000;

const MAX_MONITOR_RECENT_EVENTS = 20;
const MAX_MONITOR_EVENT_LINE_CHARS = 500;
const MAX_WORKFLOW_RECENT_LOGS = 50;
const MAX_WORKFLOW_LOG_LINE_CHARS = 500;
const MAX_WORKFLOW_EVENTS = 100;
const MAX_WORKFLOW_EVENT_TEXT_CHARS = 500;
const MAX_WORKFLOW_DISPATCH_PROMPT_CHARS = 1_000;

const TRUNCATION_ELLIPSIS = '...';
const MIN_PARTIAL_MESSAGE_BUDGET_CHARS = 64;

interface AgentMessageBounds {
  maxMessages: number;
  maxMessageChars: number;
  maxTotalMessageChars: number;
}

interface RecentActivityBounds {
  maxEntries: number;
  maxNameChars: number;
  maxDescriptionChars: number;
}

interface SerializeAgentTaskOptions extends Partial<AgentMessageBounds> {
  includeMessages?: boolean;
  maxPromptChars?: number;
  maxLatestTextChars?: number;
  maxLatestThoughtChars?: number;
  maxErrorChars?: number;
  recentActivitiesBounds?: RecentActivityBounds;
}

const DEFAULT_TASKS_RECENT_ACTIVITY_LIMITS: RecentActivityBounds = {
  maxEntries: TASKS_MAX_RECENT_ACTIVITIES,
  maxNameChars: MAX_ACTIVITY_NAME_CHARS,
  maxDescriptionChars: MAX_ACTIVITY_DESCRIPTION_CHARS,
};

const AGENTS_RECENT_ACTIVITY_LIMITS: RecentActivityBounds = {
  maxEntries: AGENTS_MAX_RECENT_ACTIVITIES,
  maxNameChars: MAX_ACTIVITY_NAME_CHARS,
  maxDescriptionChars: MAX_ACTIVITY_DESCRIPTION_CHARS,
};

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function boundRecentActivities(
  activities:
    | ReadonlyArray<{ name: string; description: string; at: number }>
    | undefined,
  bounds: RecentActivityBounds,
): Array<{ name: string; description: string; at: number }> {
  if (!activities || activities.length === 0 || bounds.maxEntries <= 0) {
    return [];
  }
  const tail =
    activities.length > bounds.maxEntries
      ? activities.slice(-bounds.maxEntries)
      : activities;
  return tail.map((a) => ({
    name: truncateHead(a.name, bounds.maxNameChars) ?? '',
    description: truncateHead(a.description, bounds.maxDescriptionChars) ?? '',
    at: a.at,
  }));
}

function boundWorkflowEvent(event: WorkflowEvent): WorkflowEvent {
  if (event.type === 'log') {
    return {
      ...event,
      message: truncateHead(event.message, MAX_WORKFLOW_EVENT_TEXT_CHARS) ?? '',
    };
  }
  if (event.type === 'dispatch-failed' || event.type === 'workflow-failed') {
    return {
      ...event,
      error: truncateHead(event.error, MAX_WORKFLOW_EVENT_TEXT_CHARS) ?? '',
    };
  }
  return { ...event };
}

/**
 * Message bounds for active/paused agent tasks in `GET /session/:id/tasks`.
 * Terminal agent tasks omit `messages` altogether in `/tasks` (their summary,
 * `latestText`, `stats`, and `recentActivities` remain present, and full
 * transcripts remain on disk and in `/agents` or `/tasks/:id/output`).
 */
const TASKS_ACTIVE_AGENT_MESSAGE_LIMITS: AgentMessageBounds = {
  maxMessages: 6,
  maxMessageChars: 2_000,
  maxTotalMessageChars: 8_000,
};

/**
 * Message bounds for live and disk-sidecar agent entries in
 * `GET /session/:id/agents`.
 */
const AGENTS_STATUS_MESSAGE_LIMITS: AgentMessageBounds = {
  maxMessages: 16,
  maxMessageChars: 4_000,
  maxTotalMessageChars: 24_000,
};

function isTerminalAgentStatus(status: AgentTask['status']): boolean {
  return (
    status === 'completed' || status === 'failed' || status === 'cancelled'
  );
}

/** Keeps the leading `maxChars` of `text`, appending `...` when truncated. */
function truncateHead(
  text: string | undefined,
  maxChars: number,
): string | undefined {
  if (text === undefined || text.length <= maxChars) return text;
  if (maxChars <= TRUNCATION_ELLIPSIS.length) {
    return text.slice(0, Math.max(0, maxChars));
  }
  return `${text.slice(0, maxChars - TRUNCATION_ELLIPSIS.length)}${TRUNCATION_ELLIPSIS}`;
}

/** Keeps the trailing `maxChars` of `text`, prefixing `...` when truncated. */
function truncateTail(
  text: string | undefined,
  maxChars: number,
): string | undefined {
  if (text === undefined || text.length <= maxChars) return text;
  if (maxChars <= TRUNCATION_ELLIPSIS.length) {
    return text.slice(-Math.max(0, maxChars));
  }
  return `${TRUNCATION_ELLIPSIS}${text.slice(-(maxChars - TRUNCATION_ELLIPSIS.length))}`;
}

/**
 * Bounds an agent's serialized `messages[]` window to the most recent tail
 * while enforcing per-message and total character budgets. Small transcripts
 * within the budgets pass through unmodified.
 */
function boundAgentMessages(
  messages: readonly BackgroundAgentMessage[],
  bounds: AgentMessageBounds,
): BackgroundAgentMessage[] {
  if (
    messages.length === 0 ||
    bounds.maxMessages <= 0 ||
    bounds.maxMessageChars <= 0 ||
    bounds.maxTotalMessageChars <= 0
  ) {
    return [];
  }
  const tail =
    messages.length > bounds.maxMessages
      ? messages.slice(-bounds.maxMessages)
      : messages;
  const boundedReversed: BackgroundAgentMessage[] = [];
  let remainingChars = bounds.maxTotalMessageChars;
  for (let i = tail.length - 1; i >= 0 && remainingChars > 0; i--) {
    const msg = tail[i]!;
    if (
      boundedReversed.length > 0 &&
      msg.content.length > remainingChars &&
      remainingChars < MIN_PARTIAL_MESSAGE_BUDGET_CHARS
    ) {
      break;
    }
    const perMessageBudget = Math.min(bounds.maxMessageChars, remainingChars);
    const content =
      msg.content.length <= perMessageBudget
        ? msg.content
        : msg.role === 'user'
          ? (truncateHead(msg.content, perMessageBudget) ?? '')
          : (truncateTail(msg.content, perMessageBudget) ?? '');
    remainingChars -= content.length;
    boundedReversed.push({
      ...msg,
      content,
    });
  }
  boundedReversed.reverse();
  return boundedReversed;
}
const agentSidecarCache = new Map<
  string,
  {
    directoryMtimeNs: bigint;
    tasks: ServeSessionAgentTaskStatus[];
    metaSignatures: Map<string, string>;
  }
>();

/**
 * Elapsed task time. Exported because the `task_changed` frame computes the
 * same field: with the roster poll and the frame both live, a second formula
 * would have them report different runtimes for one task.
 */
export function runtimeMs(
  entry: { startTime: number; endTime?: number },
  now: number,
): number {
  return Math.max(0, (entry.endTime ?? now) - entry.startTime);
}

/** Include `{key: value}` in a spread only when `value` is defined; empty object otherwise. */
function optionalField<K extends string, V>(
  key: K,
  value: V | undefined,
): { [P in K]: V } | Record<string, never> {
  return value !== undefined
    ? ({ [key]: value } as { [P in K]: V })
    : ({} as Record<string, never>);
}

function retainAgentTasks(
  tasks: ServeSessionAgentTaskStatus[],
): ServeSessionAgentTaskStatus[] {
  const pausedIds = new Set(
    tasks
      .filter((task) => task.status === 'paused')
      .sort(
        (a, b) =>
          (b.endTime ?? b.startTime) - (a.endTime ?? a.startTime) ||
          b.id.localeCompare(a.id),
      )
      .slice(0, MAX_RETAINED_TERMINAL_AGENTS)
      .map((task) => task.id),
  );
  const terminalIds = new Set(
    tasks
      .filter(
        (task) =>
          task.status === 'completed' ||
          task.status === 'failed' ||
          task.status === 'cancelled',
      )
      .sort(
        (a, b) =>
          (b.endTime ?? b.startTime) - (a.endTime ?? a.startTime) ||
          b.startTime - a.startTime ||
          b.id.localeCompare(a.id),
      )
      .slice(0, MAX_RETAINED_TERMINAL_AGENTS)
      .map((task) => task.id),
  );
  return tasks
    .filter(
      (task) =>
        task.status === 'running' ||
        pausedIds.has(task.id) ||
        terminalIds.has(task.id),
    )
    .sort((a, b) => a.startTime - b.startTime || a.id.localeCompare(b.id));
}

function persistedTerminalSummary(
  meta: AgentMeta,
): Pick<ServeSessionAgentTaskStatus, 'stats' | 'recentActivities'> {
  const summary = getAgentMetaTerminalSummary(
    meta.stats,
    meta.recentActivities,
  );
  const recentActivities = boundRecentActivities(
    summary.recentActivities,
    AGENTS_RECENT_ACTIVITY_LIMITS,
  );
  return {
    ...optionalField('stats', summary.stats),
    ...(recentActivities.length > 0 ? { recentActivities } : {}),
  };
}

function findLatestAssistantContent(
  messages: readonly BackgroundAgentMessage[],
  thought: boolean,
): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (
      msg.role === 'assistant' &&
      Boolean(msg.thought) === thought &&
      msg.content.trim().length > 0
    ) {
      return msg.content;
    }
  }
  return undefined;
}

function computePauseBlockedReason(entry: AgentTask): string | undefined {
  if (entry.status !== 'running' || entry.isBackgrounded !== true) {
    return undefined;
  }
  if (entry.resumeBlockedReason) {
    return entry.resumeBlockedReason;
  }
  if (entry.isolation === 'worktree') {
    return WORKTREE_ISOLATION_BLOCKED_REASON;
  }
  if (entry.isolation === 'container' || entry.executionBackend !== undefined) {
    return CONTAINER_EXECUTION_BLOCKED_REASON;
  }
  if (entry.executor !== undefined) {
    return `External executor "${entry.executor}" background runs cannot be paused and resumed.`;
  }
  if (!entry.metaPath) {
    return `Background agent "${entry.id}" has no metadata sidecar path and cannot be paused safely.`;
  }
  return undefined;
}

function serializeAgentTask(
  entry: AgentTask,
  now: number,
  opts?: SerializeAgentTaskOptions,
): ServeSessionAgentTaskStatus {
  const pauseBlockedReason = computePauseBlockedReason(entry);
  const canPause =
    entry.status === 'running' &&
    entry.isBackgrounded === true &&
    !pauseBlockedReason;
  const diskTranscript =
    !entry.messages?.length && entry.outputFile
      ? readTranscriptMessagesSync(entry.outputFile, entry.status === 'running')
      : undefined;
  const baseMessages = entry.messages?.length
    ? [...entry.messages]
    : (diskTranscript?.messages ?? []);
  const liveThought = entry.liveThought || diskTranscript?.liveThought;
  const liveText = entry.liveText || diskTranscript?.liveText;
  const includeMessages = opts?.includeMessages !== false;
  let messages: BackgroundAgentMessage[] = [];
  if (includeMessages) {
    const rawMessages: BackgroundAgentMessage[] = baseMessages.map((m) => ({
      ...m,
    }));
    if (entry.status === 'running') {
      if (liveThought && liveThought.trim().length > 0) {
        rawMessages.push({
          role: 'assistant',
          content: liveThought,
          timestamp: now,
          thought: true,
          streaming: true,
        });
      }
      if (liveText && liveText.trim().length > 0) {
        rawMessages.push({
          role: 'assistant',
          content: liveText,
          timestamp: now,
          streaming: true,
        });
      }
    }
    messages = boundAgentMessages(rawMessages, {
      maxMessages:
        opts?.maxMessages ?? AGENTS_STATUS_MESSAGE_LIMITS.maxMessages,
      maxMessageChars:
        opts?.maxMessageChars ?? AGENTS_STATUS_MESSAGE_LIMITS.maxMessageChars,
      maxTotalMessageChars:
        opts?.maxTotalMessageChars ??
        AGENTS_STATUS_MESSAGE_LIMITS.maxTotalMessageChars,
    });
  }
  const maxPromptChars = opts?.maxPromptChars ?? MAX_TASK_TEXT_PREVIEW_CHARS;
  const maxLatestTextChars =
    opts?.maxLatestTextChars ?? MAX_TASK_TEXT_PREVIEW_CHARS;
  const maxLatestThoughtChars =
    opts?.maxLatestThoughtChars ?? MAX_TASK_TEXT_PREVIEW_CHARS;
  const maxErrorChars = opts?.maxErrorChars ?? MAX_TASK_ERROR_PREVIEW_CHARS;
  const recentActivities = boundRecentActivities(
    entry.recentActivities,
    opts?.recentActivitiesBounds ?? DEFAULT_TASKS_RECENT_ACTIVITY_LIMITS,
  );
  const latestText = truncateTail(
    liveText ||
      entry.latestText ||
      entry.result ||
      findLatestAssistantContent(baseMessages, false),
    maxLatestTextChars,
  );
  const latestThought = truncateTail(
    liveThought ||
      entry.latestThought ||
      findLatestAssistantContent(baseMessages, true),
    maxLatestThoughtChars,
  );
  const prompt = truncateHead(
    entry.prompt ??
      (baseMessages[0]?.role === 'user' ? baseMessages[0].content : undefined),
    maxPromptChars,
  );
  const error = truncateHead(entry.error, maxErrorChars);
  const description =
    truncateHead(entry.description, MAX_TASK_DESCRIPTION_PREVIEW_CHARS) ?? '';
  const label =
    truncateHead(
      buildBackgroundEntryLabel(entry),
      MAX_TASK_DESCRIPTION_PREVIEW_CHARS,
    ) ?? '';
  const activityPhase =
    entry.activityPhase ??
    (entry.status === 'running'
      ? entry.pendingApprovals?.length
        ? 'waiting_approval'
        : liveText
          ? 'responding'
          : entry.activeTool
            ? 'tool'
            : undefined
      : undefined);

  return {
    kind: 'agent',
    id: entry.id,
    label,
    description,
    status: entry.status,
    startTime: entry.startTime,
    runtimeMs: runtimeMs(entry, now),
    outputFile: entry.outputFile,
    ...optionalField('endTime', entry.endTime),
    ...optionalField('subagentType', entry.subagentType),
    ...optionalField('model', entry.model),
    isBackgrounded: entry.isBackgrounded,
    canPause,
    ...optionalField('pauseBlockedReason', pauseBlockedReason),
    // Nested-agent lineage for client-side tree rendering. AgentTask uses
    // `null` parentAgentId for top-level launches — normalize to absent.
    ...optionalField('parentAgentId', entry.parentAgentId ?? undefined),
    ...optionalField('parentName', entry.parentName),
    ...optionalField('depth', entry.depth),
    ...optionalField('error', error),
    ...optionalField('resumeBlockedReason', entry.resumeBlockedReason),
    ...optionalField('stats', entry.stats),
    ...(recentActivities.length > 0 ? { recentActivities } : {}),
    ...optionalField('prompt', prompt),
    ...optionalField('toolUseId', entry.toolUseId),
    ...optionalField('activityPhase', activityPhase),
    ...optionalField('latestText', latestText),
    ...optionalField('latestThought', latestThought),
    ...optionalField(
      'activeTool',
      entry.activeTool ? { ...entry.activeTool } : undefined,
    ),
    ...(messages.length > 0 ? { messages } : {}),
  };
}

export function serializeShellTask(
  entry: Pick<
    ShellTask,
    | 'id'
    | 'description'
    | 'status'
    | 'startTime'
    | 'endTime'
    | 'outputFile'
    | 'command'
    | 'cwd'
    | 'pid'
    | 'exitCode'
    | 'error'
    | 'toolUseId'
  >,
  now: number,
): ServeSessionShellTaskStatus {
  const command =
    truncateHead(entry.command, MAX_TASK_COMMAND_PREVIEW_CHARS) ?? '';
  const description =
    truncateHead(entry.description, MAX_TASK_DESCRIPTION_PREVIEW_CHARS) ?? '';
  const error = truncateHead(entry.error, MAX_TASK_ERROR_PREVIEW_CHARS);
  return {
    kind: 'shell',
    id: entry.id,
    label: description || command,
    description,
    status: entry.status,
    startTime: entry.startTime,
    runtimeMs: runtimeMs(entry, now),
    outputFile: entry.outputFile,
    command,
    cwd: entry.cwd,
    ...optionalField('endTime', entry.endTime),
    ...optionalField('pid', entry.pid),
    ...optionalField('exitCode', entry.exitCode),
    ...optionalField('error', error),
    ...optionalField('toolUseId', entry.toolUseId),
  };
}

function serializeMonitorTask(
  entry: MonitorTask,
  now: number,
  includeRecentEvents: boolean,
): ServeSessionMonitorTaskStatus {
  const shouldIncludeEvents = includeRecentEvents || entry.status === 'running';
  const command =
    truncateHead(entry.command, MAX_TASK_COMMAND_PREVIEW_CHARS) ?? '';
  const description =
    truncateHead(entry.description, MAX_TASK_DESCRIPTION_PREVIEW_CHARS) ?? '';
  const error = truncateHead(entry.error, MAX_TASK_ERROR_PREVIEW_CHARS);
  const boundedEvents =
    shouldIncludeEvents && entry.recentEvents && entry.recentEvents.length > 0
      ? (entry.recentEvents.length > MAX_MONITOR_RECENT_EVENTS
          ? entry.recentEvents.slice(-MAX_MONITOR_RECENT_EVENTS)
          : entry.recentEvents
        ).map((ev) => ({
          at: ev.at,
          line: truncateHead(ev.line, MAX_MONITOR_EVENT_LINE_CHARS) ?? '',
        }))
      : [];
  return {
    kind: 'monitor',
    id: entry.id,
    label: description,
    description,
    status: entry.status,
    startTime: entry.startTime,
    runtimeMs: runtimeMs(entry, now),
    command,
    eventCount: entry.eventCount,
    lastEventTime: entry.lastEventTime,
    droppedLines: entry.droppedLines,
    ...optionalField('cwd', entry.cwd),
    ...optionalField('maxEvents', entry.maxEvents),
    ...optionalField('idleTimeoutMs', entry.idleTimeoutMs),
    ...optionalField('source', entry.source),
    ...(boundedEvents.length > 0 ? { recentEvents: boundedEvents } : {}),
    ...optionalField('endTime', entry.endTime),
    ...optionalField('pid', entry.pid),
    ...optionalField('exitCode', entry.exitCode),
    ...optionalField('error', error),
    ...optionalField('ownerAgentId', entry.ownerAgentId),
    ...optionalField('toolUseId', entry.toolUseId),
  };
}

function plannedPhases(
  meta: WorkflowTask['meta'] | undefined,
): ServeSessionWorkflowTaskStatus['plannedPhases'] {
  if (!meta?.phases?.length) return undefined;
  return meta.phases.map(({ title, detail }) =>
    detail === undefined ? { title } : { title, detail },
  );
}

function serializeWorkflowTask(
  entry: WorkflowTask,
  now: number,
): ServeSessionWorkflowTaskStatus {
  const recentLogs = (
    entry.recentLogs.length > MAX_WORKFLOW_RECENT_LOGS
      ? entry.recentLogs.slice(-MAX_WORKFLOW_RECENT_LOGS)
      : entry.recentLogs
  ).map((line) => truncateHead(line, MAX_WORKFLOW_LOG_LINE_CHARS) ?? '');
  const events = (
    entry.events.length > MAX_WORKFLOW_EVENTS
      ? entry.events.slice(-MAX_WORKFLOW_EVENTS)
      : entry.events
  ).map(boundWorkflowEvent);
  const error = truncateHead(entry.error, MAX_TASK_ERROR_PREVIEW_CHARS);
  return {
    kind: 'workflow',
    id: entry.runId,
    ...optionalField('parentSessionId', entry.parentSessionId),
    ...optionalField('toolUseId', entry.toolUseId),
    ...optionalField('workflowName', entry.workflowName),
    ...optionalField('sourceRef', entry.sourceRef && { ...entry.sourceRef }),
    ...optionalField(
      'workflowCalls',
      entry.workflowCalls?.map((call) => ({ ...call })),
    ),
    ...optionalField('workflowCallsTruncated', entry.workflowCallsTruncated),
    ...optionalField('sourceRunId', entry.sourceRunId),
    ...optionalField('startMode', entry.startMode),
    label:
      entry.meta?.name ??
      entry.workflowName ??
      entry.description ??
      entry.runId,
    description: entry.meta?.description ?? entry.description,
    status: entry.status,
    startTime: entry.startTime,
    runtimeMs: runtimeMs(entry, now),
    outputFile: entry.outputFile,
    ...optionalField('endTime', entry.endTime),
    isBackgrounded: entry.isBackgrounded === true,
    currentPhase: entry.currentPhase,
    phaseVisits: entry.phaseVisits.map((visit) => ({ ...visit })),
    ...optionalField('plannedPhases', plannedPhases(entry.meta)),
    dispatches: entry.dispatches.map((dispatch) => ({
      ...dispatch,
      prompt:
        truncateHead(dispatch.prompt, MAX_WORKFLOW_DISPATCH_PROMPT_CHARS) ?? '',
      ...optionalField(
        'error',
        truncateHead(dispatch.error, MAX_TASK_ERROR_PREVIEW_CHARS),
      ),
      dependsOn: [...dispatch.dependsOn],
    })),
    agentsDispatched: entry.agentsDispatched,
    agentsCompleted: entry.agentsCompleted,
    agentsRespawned: entry.agentsRespawned ?? 0,
    ...optionalField(
      'sizeWarning',
      entry.sizeWarning ? { ...entry.sizeWarning } : undefined,
    ),
    tokensSpent: entry.tokensSpent,
    tokenBudgetTotal: entry.tokenBudgetTotal,
    recentLogs,
    events,
    pendingApprovalCount: entry.pendingApprovals.length,
    pendingApprovals: entry.pendingApprovals.map((approval) => ({
      approvalId: approval.approvalId,
      subagentId: approval.subagentId,
      name: truncateHead(approval.name, MAX_ACTIVITY_NAME_CHARS) ?? '',
      description:
        truncateHead(approval.description, MAX_WORKFLOW_EVENT_TEXT_CHARS) ?? '',
      at: approval.at,
    })),
    ...optionalField('error', error),
  };
}

export { serializeWorkflowSnapshot };

function serializeSessionScheduledTask(
  job: CronJob,
  schedulerDisabled: boolean,
): ServeSessionScheduledTaskStatus {
  return {
    id: job.id,
    source: job.cronExpr === '@wakeup' ? 'wakeup' : 'cron',
    cronExpr: job.cronExpr,
    prompt: truncateHead(job.prompt, MAX_TASK_TEXT_PREVIEW_CHARS) ?? '',
    recurring: job.recurring,
    createdAt: job.createdAt,
    expiresAt: Number.isFinite(job.expiresAt) ? job.expiresAt : null,
    lastFiredAt: job.lastFiredAt ?? null,
    nextRunAt: nextCronJobFireMs(job),
    enabled: !schedulerDisabled,
    ...optionalField(
      'gate',
      truncateHead(job.gate, MAX_TASK_COMMAND_PREVIEW_CHARS),
    ),
  };
}

export function buildSessionTasksStatus(
  sessionId: string,
  config: Config,
  now = Date.now(),
  workflowHistory: readonly WorkflowSnapshot[] = [],
  options: { includeWorkflows?: boolean; includeMonitorEvents?: boolean } = {},
): ServeSessionTasksStatus {
  const includeWorkflows = options.includeWorkflows === true;
  const includeMonitorEvents = options.includeMonitorEvents === true;
  const workflowTasks = includeWorkflows
    ? config.getWorkflowRunRegistry().list()
    : [];
  const inMemoryWorkflowIds = new Set(
    workflowTasks.map((entry) => entry.runId),
  );
  const agentEntries = config.getBackgroundTaskRegistry().getAll();
  const shellEntries = config.getBackgroundShellRegistry().getAll();
  const monitorEntries = config.getMonitorRegistry().getAll();
  const historicalWorkflowSnapshots = includeWorkflows
    ? workflowHistory.filter(
        (snapshot) => !inMemoryWorkflowIds.has(snapshot.runId),
      )
    : [];
  const totalTaskCount =
    agentEntries.length +
    shellEntries.length +
    monitorEntries.length +
    workflowTasks.length +
    historicalWorkflowSnapshots.length;
  const isLargeTaskList = totalTaskCount > LARGE_TASKS_LIST_THRESHOLD;
  const agentCountForBudget = Math.max(1, agentEntries.length);
  const activeAgentCount = agentEntries.filter(
    (entry) => !isTerminalAgentStatus(entry.status),
  ).length;
  const agentPreviewOpts: SerializeAgentTaskOptions = isLargeTaskList
    ? {
        maxLatestTextChars: clampInt(
          LARGE_TASKS_LATEST_TEXT_BUDGET_CHARS / agentCountForBudget,
          200,
          1_600,
        ),
        maxPromptChars: clampInt(
          LARGE_TASKS_PROMPT_BUDGET_CHARS / agentCountForBudget,
          160,
          1_200,
        ),
        maxLatestThoughtChars: clampInt(
          LARGE_TASKS_THOUGHT_BUDGET_CHARS / agentCountForBudget,
          120,
          800,
        ),
        maxErrorChars: LARGE_TASKS_ERROR_PREVIEW_CHARS,
        recentActivitiesBounds: {
          maxEntries: LARGE_TASKS_RECENT_ACTIVITIES_LIMIT,
          maxNameChars: LARGE_TASKS_ACTIVITY_NAME_CHARS,
          maxDescriptionChars: LARGE_TASKS_ACTIVITY_DESCRIPTION_CHARS,
        },
      }
    : {
        maxLatestTextChars: MAX_TASK_TEXT_PREVIEW_CHARS,
        maxPromptChars: MAX_TASK_TEXT_PREVIEW_CHARS,
        maxLatestThoughtChars: MAX_TASK_TEXT_PREVIEW_CHARS,
        maxErrorChars: MAX_TASK_ERROR_PREVIEW_CHARS,
        recentActivitiesBounds: DEFAULT_TASKS_RECENT_ACTIVITY_LIMITS,
      };
  const activeAgentMessageLimits: AgentMessageBounds =
    isLargeTaskList || activeAgentCount > 3
      ? (() => {
          const maxTotalMessageChars = Math.min(
            TASKS_ACTIVE_AGENT_MESSAGE_LIMITS.maxTotalMessageChars,
            Math.max(
              512,
              Math.floor(
                LARGE_TASKS_ACTIVE_TOTAL_MESSAGE_BUDGET_CHARS /
                  Math.max(1, activeAgentCount),
              ),
            ),
          );
          return {
            maxMessages: TASKS_ACTIVE_AGENT_MESSAGE_LIMITS.maxMessages,
            maxMessageChars: Math.min(
              TASKS_ACTIVE_AGENT_MESSAGE_LIMITS.maxMessageChars,
              maxTotalMessageChars,
            ),
            maxTotalMessageChars,
          };
        })()
      : TASKS_ACTIVE_AGENT_MESSAGE_LIMITS;

  const tasks: ServeSessionTaskStatus[] = [
    ...agentEntries.map((entry) =>
      serializeAgentTask(
        entry,
        now,
        isTerminalAgentStatus(entry.status)
          ? { ...agentPreviewOpts, includeMessages: false }
          : {
              ...agentPreviewOpts,
              includeMessages: true,
              ...activeAgentMessageLimits,
            },
      ),
    ),
    ...shellEntries.map((entry) => serializeShellTask(entry, now)),
    ...monitorEntries.map((entry) =>
      serializeMonitorTask(entry, now, includeMonitorEvents),
    ),
    ...(includeWorkflows
      ? workflowTasks.map((entry) => serializeWorkflowTask(entry, now))
      : []),
    ...(includeWorkflows
      ? historicalWorkflowSnapshots.map(serializeWorkflowSnapshot)
      : []),
  ].sort((a, b) => a.startTime - b.startTime);

  const scheduler = config.isCronEnabled?.()
    ? config.getCronScheduler?.()
    : undefined;
  const scheduledTasks: ServeSessionScheduledTaskStatus[] = (
    scheduler?.list() ?? []
  )
    .filter((job) => !job.durable)
    .map((job) =>
      serializeSessionScheduledTask(job, scheduler?.disabled === true),
    )
    .sort((a, b) => a.createdAt - b.createdAt);

  const videoTasks = config.getVideoTaskManager?.().list();
  return {
    v: STATUS_SCHEMA_VERSION,
    sessionId,
    now,
    tasks,
    ...(videoTasks?.length ? { videoTasks } : {}),
    scheduledTasks,
  };
}

export async function buildSessionAgentsStatus(
  sessionId: string,
  config: Config,
  now = Date.now(),
): Promise<ServeSessionAgentsStatus> {
  const projectDir = config.storage.getProjectDir();
  const dir = getSubagentSessionDir(projectDir, sessionId);
  const cacheKey = `${dir}\0${sessionId}`;
  const agents = new Map<string, ServeSessionAgentTaskStatus>();
  const metaSignatures = new Map<string, string>();
  let directoryMtimeNs: bigint | undefined;
  let files: string[] = [];
  try {
    directoryMtimeNs = (await fs.promises.stat(dir, { bigint: true })).mtimeNs;
    const cached = agentSidecarCache.get(cacheKey);
    const cachedSidecarsUnchanged =
      cached?.directoryMtimeNs === directoryMtimeNs &&
      (
        await Promise.all(
          [...cached.metaSignatures].map(async ([agentId, signature]) => {
            const meta = await readAgentMetaAsync(
              path.join(
                dir,
                `agent-${sanitizeFilenameComponent(agentId)}.meta.json`,
              ),
            );
            return meta !== undefined && JSON.stringify(meta) === signature;
          }),
        )
      ).every(Boolean);
    if (cached && cachedSidecarsUnchanged) {
      for (const task of cached.tasks) {
        agents.set(task.id, task);
      }
    } else {
      files = (await fs.promises.readdir(dir))
        .filter((fileName) => fileName.endsWith('.meta.json'))
        .sort()
        .slice(0, MAX_AGENT_TRACE_NODES);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  const limitAgentSidecarRead = pLimit(MAX_AGENT_SIDECAR_READ_CONCURRENCY);
  let sidecarScanIncomplete = false;
  await Promise.all(
    files.map((fileName) =>
      limitAgentSidecarRead(async () => {
        if (!fileName.endsWith('.meta.json')) return;
        let meta;
        try {
          meta = await readAgentMetaAsync(path.join(dir, fileName), {
            throwOnReadError: true,
          });
        } catch {
          sidecarScanIncomplete = true;
          return;
        }
        if (
          !meta ||
          typeof meta.agentId !== 'string' ||
          meta.agentId.length === 0 ||
          typeof meta.agentType !== 'string' ||
          typeof meta.description !== 'string' ||
          typeof meta.createdAt !== 'string' ||
          meta.parentSessionId !== sessionId ||
          (meta.subagentName !== undefined &&
            typeof meta.subagentName !== 'string') ||
          (meta.lastUpdatedAt !== undefined &&
            typeof meta.lastUpdatedAt !== 'string') ||
          (meta.lastError !== undefined &&
            typeof meta.lastError !== 'string') ||
          (meta.toolUseId !== undefined &&
            typeof meta.toolUseId !== 'string') ||
          (meta.parentAgentId !== null &&
            typeof meta.parentAgentId !== 'string') ||
          (meta.depth !== undefined && !Number.isFinite(meta.depth)) ||
          (meta.isBackgrounded !== undefined &&
            typeof meta.isBackgrounded !== 'boolean') ||
          fileName !==
            `agent-${sanitizeFilenameComponent(meta.agentId)}.meta.json` ||
          (meta.status !== undefined &&
            !['running', 'paused', 'completed', 'failed', 'cancelled'].includes(
              meta.status,
            ))
        ) {
          sidecarScanIncomplete = true;
          return;
        }
        metaSignatures.set(meta.agentId, JSON.stringify(meta));
        // An agent the user abandoned leaves the roster (#259); its sidecar
        // and transcript stay on disk, and the signature above keeps the
        // cache honest about it.
        if (typeof meta.abandonedAt === 'string') return;
        const startTime = Date.parse(meta.createdAt);
        if (!Number.isFinite(startTime) || !meta.status) {
          sidecarScanIncomplete = true;
          return;
        }
        if (meta.status === 'running' && meta.isBackgrounded !== true) return;
        const status = meta.status === 'running' ? 'paused' : meta.status;
        const endTime = Date.parse(meta.lastUpdatedAt ?? meta.createdAt);
        const subagentType = meta.subagentName ?? meta.agentType;
        const outputFile = path.join(
          dir,
          `agent-${sanitizeFilenameComponent(meta.agentId)}.jsonl`,
        );
        const diskTranscript = readTranscriptMessagesSync(outputFile, false);
        const diskMessages = diskTranscript.messages;
        const latestText = truncateTail(
          findLatestAssistantContent(diskMessages, false),
          MAX_TASK_TEXT_PREVIEW_CHARS,
        );
        const latestThought = truncateTail(
          findLatestAssistantContent(diskMessages, true),
          MAX_TASK_TEXT_PREVIEW_CHARS,
        );
        const initialPrompt = truncateHead(
          diskMessages[0]?.role === 'user'
            ? diskMessages[0].content
            : undefined,
          MAX_TASK_TEXT_PREVIEW_CHARS,
        );
        const boundedMessages = boundAgentMessages(
          diskMessages,
          AGENTS_STATUS_MESSAGE_LIMITS,
        );
        agents.set(meta.agentId, {
          kind: 'agent',
          id: meta.agentId,
          label: buildBackgroundEntryLabel({
            description: meta.description,
            subagentType,
          }),
          description: meta.description,
          status,
          startTime,
          ...(Number.isFinite(endTime) ? { endTime } : {}),
          runtimeMs: Math.max(
            0,
            (Number.isFinite(endTime) ? endTime : startTime) - startTime,
          ),
          outputFile,
          subagentType,
          ...optionalField(
            'model',
            typeof meta.model === 'string' && meta.model.length > 0
              ? meta.model
              : typeof meta.persistedCliFlags?.model === 'string' &&
                  meta.persistedCliFlags.model.length > 0
                ? meta.persistedCliFlags.model
                : undefined,
          ),
          isBackgrounded: meta.isBackgrounded === true,
          ...optionalField(
            'error',
            truncateHead(meta.lastError, MAX_TASK_ERROR_PREVIEW_CHARS),
          ),
          // The sidecar's terminal summary, same shape as the live fields;
          // absent on legacy sidecars and on agents that never finished.
          ...persistedTerminalSummary(meta),
          ...optionalField('prompt', initialPrompt),
          ...optionalField('toolUseId', meta.toolUseId),
          ...optionalField('parentAgentId', meta.parentAgentId ?? undefined),
          ...optionalField('depth', meta.depth),
          ...optionalField('latestText', latestText),
          ...optionalField('latestThought', latestThought),
          ...(boundedMessages.length > 0 ? { messages: boundedMessages } : {}),
        });
      }),
    ),
  );

  if (
    directoryMtimeNs !== undefined &&
    files.length > 0 &&
    !sidecarScanIncomplete
  ) {
    const tasks = retainAgentTasks([...agents.values()]);
    agentSidecarCache.delete(cacheKey);
    agentSidecarCache.set(cacheKey, {
      directoryMtimeNs,
      tasks,
      metaSignatures,
    });
    while (agentSidecarCache.size > MAX_AGENT_SIDECAR_CACHE_ENTRIES) {
      const oldest = agentSidecarCache.keys().next().value;
      if (!oldest) break;
      agentSidecarCache.delete(oldest);
    }
  }

  for (const entry of config.getBackgroundTaskRegistry().getAll()) {
    agents.set(
      entry.id,
      serializeAgentTask(entry, now, {
        includeMessages: true,
        ...AGENTS_STATUS_MESSAGE_LIMITS,
        recentActivitiesBounds: AGENTS_RECENT_ACTIVITY_LIMITS,
      }),
    );
  }

  return {
    v: STATUS_SCHEMA_VERSION,
    sessionId,
    now,
    tasks: retainAgentTasks([...agents.values()]),
  };
}
