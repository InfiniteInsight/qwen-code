import { randomUUID } from '../../utils/random-uuid.js';
import { useWorkspaceFileChanges } from './useWorkspaceFileChanges';
import { useDaemonAvailabilityController } from '../../daemon/availability-context.js';
import { isDaemonUnavailableError } from '../../daemon/availability.js';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DaemonSessionProvider,
  useActions,
  useConnection,
  useWorkspace,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type {
  DaemonSessionAgentTaskStatus,
  DaemonSessionArtifact,
} from '@qwen-code/sdk/daemon';
import {
  SubagentOverviewBar,
  findAgentTaskForSubagent,
  readExecutionSummary,
  readPositiveNumber,
  useSubagentDetailHost,
  type SubagentResolutionMetrics,
} from './SubagentOverviewBar';
import type { ACPToolCall, Message } from '../../adapters/types';
import { WEB_SHELL_MAX_TRANSCRIPT_BLOCKS } from '../../constants/sessions';
import { useAnimationFrameTranscriptSnapshot } from '../../hooks/useAnimationFrameTranscriptBlocks';
import { useBackgroundTasks } from '../../hooks/useBackgroundTasks';
import { useMessagesFromBlocks } from '../../hooks/useMessages';
import { useSessionArtifacts } from '../../hooks/useSessionArtifacts';
import {
  OptionalShellDetailsProvider,
  useShellDetailsOpener,
  useShellDetailsValue,
} from '../../shellDetailsContext';
import {
  resolveWebShellBackendCapabilities,
  useWebShellCustomization,
} from '../../customization';
import {
  getTaskActivityKey,
  hasActiveTaskActivity,
} from '../../utils/taskActivity';
import { ReportedArtifactRegistration } from '../ReportedArtifactRegistration';
import { useI18n } from '../../i18n';
import {
  SubagentDetailsProvider,
  type OpenSubagentDetails,
} from '../../subagentDetailsContext';
import { MessageList } from '../MessageList';
import { getAgentDescription } from '../messages/toolFormatting';
import { TaskStatusActions } from '../../tasks-core/TaskStatusActions';
import { TaskStatusBadge } from '../../tasks-core/TaskStatusBadge';
import { TaskStopButton } from '../../tasks-core/TaskStopButton';
import { normalizeTaskStatus } from '../../tasks-core/task-status';
import type { TurnOutputOpenRequest } from './TurnOutputs';
import {
  getArtifactsByTurn,
  getFileChangesByTurn,
} from './turnOutputSelectors';
import { fileChangeOwnerSessionId } from './workspace-file-changes';
import styles from './SubagentDetail.module.css';

interface SubagentResolution {
  sessionId: string;
  taskId?: string;
  status: string;
  durationMs?: number;
  toolCalls?: number;
  totalTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
}

type SubagentMetrics = SubagentResolutionMetrics & {
  status: string;
  toolCalls?: number;
};

function preferLargerMetric(
  first: number | undefined,
  second: number | undefined,
): number | undefined {
  if (first !== undefined && second !== undefined) {
    return Math.max(first, second);
  }
  return first ?? second;
}

function getSubagentMetrics(
  rootTool: ACPToolCall,
  resolution: SubagentResolution,
): SubagentMetrics {
  const raw =
    typeof rootTool.rawOutput === 'object' && rootTool.rawOutput !== null
      ? (rootTool.rawOutput as Record<string, unknown>)
      : undefined;
  const summary = readExecutionSummary(rootTool);
  const summaryDuration =
    readPositiveNumber(summary?.['totalDurationMs']) ??
    (rootTool.endTime && rootTool.startTime
      ? Math.max(0, rootTool.endTime - rootTool.startTime)
      : undefined);
  const toolCalls = readPositiveNumber(summary?.['totalToolCalls']);
  const totalTokens =
    readPositiveNumber(summary?.['totalTokens']) ??
    readPositiveNumber(raw?.['tokenCount']);
  const inputTokens = readPositiveNumber(summary?.['inputTokens']);
  const outputTokens = readPositiveNumber(summary?.['outputTokens']);
  const cachedTokens = readPositiveNumber(summary?.['cachedTokens']);
  const resolvedToolCalls = preferLargerMetric(
    toolCalls,
    readPositiveNumber(resolution.toolCalls),
  );
  const resolvedTotalTokens = preferLargerMetric(
    totalTokens,
    readPositiveNumber(resolution.totalTokens),
  );

  return {
    status: resolution.status,
    durationMs: preferLargerMetric(
      summaryDuration,
      readPositiveNumber(resolution.durationMs),
    ),
    ...(resolvedToolCalls !== undefined
      ? { toolCalls: resolvedToolCalls }
      : {}),
    ...(resolvedTotalTokens !== undefined
      ? { totalTokens: resolvedTotalTokens }
      : {}),
    inputTokens: preferLargerMetric(
      inputTokens,
      readPositiveNumber(resolution.inputTokens),
    ),
    outputTokens: preferLargerMetric(
      outputTokens,
      readPositiveNumber(resolution.outputTokens),
    ),
    cachedTokens: preferLargerMetric(
      cachedTokens,
      readPositiveNumber(resolution.cachedTokens),
    ),
  };
}

function createDetailClientId(): string {
  return `subagent-detail:${randomUUID()}`;
}

export function findSubagentRootTool(
  messages: readonly Message[],
  rootToolCallId: string,
): ACPToolCall | undefined {
  for (const message of messages) {
    if (message.role !== 'tool_group') continue;
    const tool = message.tools.find(
      (candidate) => candidate.callId === rootToolCallId,
    );
    if (tool) return tool;
  }
  return undefined;
}

function statusLabel(status: string, t: ReturnType<typeof useI18n>['t']) {
  switch (normalizeTaskStatus(status)) {
    case 'completed':
      return t('subagent.completed');
    case 'failed':
      return t('subagent.failed');
    case 'cancelled':
      return t('subagent.cancelled');
    case 'paused':
      return t('subagent.paused');
    default:
      return t('subagent.running');
  }
}

function SubagentDetailContent({
  rootTool,
  resolution,
  agentTask,
  onStop,
  onSendMessage,
  onAbandon,
  onLocateInTranscript,
  onRightPanelOpen,
  onArtifactsChange,
  onOpenSubagent,
  onError,
}: {
  rootTool: ACPToolCall;
  resolution: SubagentResolution;
  agentTask?: DaemonSessionAgentTaskStatus;
  onStop?: () => Promise<{ cancelled: boolean }>;
  onSendMessage?: (message: string) => Promise<{
    delivered: boolean;
    action?: 'queued' | 'resumed' | 'continued' | 'revived';
    status?: string;
    reason?: string;
  }>;
  onAbandon?: () => Promise<void>;
  onLocateInTranscript?: () => void;
  onRightPanelOpen?: (request: TurnOutputOpenRequest) => void;
  onArtifactsChange?: (
    sessionId: string,
    artifacts: readonly DaemonSessionArtifact[],
  ) => void;
  onOpenSubagent?: OpenSubagentDetails;
  onError?: (error: unknown, fallback: string) => void;
}) {
  const { t } = useI18n();
  const connection = useConnection();
  const actions = useActions();
  const { blocks, blockChangeSummary } = useAnimationFrameTranscriptSnapshot();
  const messages = useMessagesFromBlocks(t, blocks, blockChangeSummary);
  const { artifacts, hydrated, refresh } = useSessionArtifacts();
  const shellDetailsOpener = useShellDetailsOpener();
  const { backendCapabilities } = useWebShellCustomization();
  const tasksSupported = useMemo(
    () => resolveWebShellBackendCapabilities(backendCapabilities).tasks,
    [backendCapabilities],
  );
  const workflowsEnabled =
    connection.supportedCommands?.workflowsEnabled === true;
  const taskActivityKey = useMemo(
    () => getTaskActivityKey(messages),
    [messages],
  );
  const taskActivityActive = useMemo(
    () => hasActiveTaskActivity(messages, { workflowsEnabled }),
    [messages, workflowsEnabled],
  );
  const sessionTasks = useBackgroundTasks(
    connection.sessionId,
    taskActivityKey,
    taskActivityActive,
    tasksSupported && connection.status === 'connected',
    0,
    workflowsEnabled,
  );
  const shellDetails = useShellDetailsValue({
    tasks: sessionTasks,
    sessionId: connection.sessionId,
    sessionActions: actions,
    onOpenShell: shellDetailsOpener,
  });
  const artifactsByTurn = useMemo(
    () =>
      getArtifactsByTurn(messages, artifacts, connection.workspaceCwd || ''),
    [artifacts, connection.workspaceCwd, messages],
  );
  const fileChangesByTurn = useWorkspaceFileChanges(
    messages,
    artifactsByTurn,
    connection.workspaceCwd ||
      connection.standaloneSession?.projectlessOutputDirectory ||
      '',
    connection.sessionId
      ? fileChangeOwnerSessionId(connection.sessionId)
      : undefined,
    connection.workspaceCwd ? undefined : null,
  );
  const description = getAgentDescription(rootTool);
  const metrics = useMemo(
    () => getSubagentMetrics(rootTool, resolution),
    [resolution, rootTool],
  );
  const effectiveStatus =
    agentTask?.status === 'paused' && metrics.status !== 'cancelled'
      ? 'paused'
      : metrics.status;
  const isRunning = normalizeTaskStatus(effectiveStatus) === 'running';
  const canMessage =
    Boolean(onSendMessage) &&
    (isRunning ||
      effectiveStatus === 'paused' ||
      metrics.status === 'completed' ||
      metrics.status === 'success');
  const transcriptToolCount = useMemo(
    () =>
      messages.reduce(
        (sum, msg) => sum + (msg.role === 'tool_group' ? msg.tools.length : 0),
        0,
      ),
    [messages],
  );
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState('');
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [sendFeedback, setSendFeedback] = useState<{
    text: string;
    error?: boolean;
  } | null>(null);

  useEffect(() => {
    const sessionId = connection.sessionId;
    if (!sessionId) return;
    onArtifactsChange?.(sessionId, artifacts);
    return () => {
      onArtifactsChange?.(sessionId, []);
    };
  }, [artifacts, connection.sessionId, onArtifactsChange]);

  const reviewSourceRef = useRef({ messages, artifactsByTurn });
  reviewSourceRef.current = { messages, artifactsByTurn };
  const handleRightPanelOpen = useCallback(
    (request: TurnOutputOpenRequest) => {
      const source = reviewSourceRef.current;
      onRightPanelOpen?.({
        ...request,
        ...(request.kind === 'review'
          ? {
              unfilteredChanges:
                getFileChangesByTurn(
                  source.messages,
                  source.artifactsByTurn,
                  connection.workspaceCwd ||
                    connection.standaloneSession?.projectlessOutputDirectory ||
                    '',
                ).get(request.turnId) ?? request.changes,
            }
          : {}),
        sourceSessionId: connection.sessionId,
      });
    },
    [
      connection.sessionId,
      connection.workspaceCwd,
      connection.standaloneSession?.projectlessOutputDirectory,
      onRightPanelOpen,
    ],
  );

  useEffect(() => {
    actions?.setDaemonActivePrompt?.(isRunning, {
      workspaceCwd: connection.workspaceCwd,
      sessionId: resolution.sessionId,
    });
  }, [actions, connection.workspaceCwd, isRunning, resolution.sessionId]);

  useEffect(() => {
    if (isRunning) return;
    setStopping(false);
    setStopError('');
  }, [isRunning]);

  const handleStop = async () => {
    if (stopping || !onStop) return;
    setStopping(true);
    setStopError('');
    try {
      const result = await onStop();
      if (!result.cancelled) {
        setStopping(false);
      }
    } catch {
      setStopping(false);
      setStopError(t('tasks.cancelFailed'));
    } finally {
      setStopping(false);
    }
  };

  const handleSend = async () => {
    const text = draft.trim();
    if (!text || sending || !onSendMessage) return;
    setSending(true);
    setSendFeedback(null);
    try {
      const res = await onSendMessage(text);
      if (res.delivered) {
        setDraft('');
        setSendFeedback(null);
      } else {
        setSendFeedback({
          text: res.reason || 'Could not deliver message to subagent.',
          error: true,
        });
      }
    } catch (err) {
      setSendFeedback({
        text:
          err instanceof Error
            ? err.message
            : 'Could not deliver message to subagent.',
        error: true,
      });
    } finally {
      setSending(false);
    }
  };

  const transcript = (
    <OptionalShellDetailsProvider value={shellDetails}>
      <MessageList
        messages={messages}
        pendingApproval={null}
        loadingTranscript={connection.loadingTranscript}
        catchingUp={connection.catchingUp}
        isResponding={isRunning}
        activeTurnStartedAt={isRunning ? rootTool.startTime : undefined}
        workspaceCwd={connection.workspaceCwd || ''}
        hideSessionTimeline
        firstTurnMetrics={metrics}
        includeSubagentToolUsageInMetrics={false}
        turnFileChanges={fileChangesByTurn}
        sourceSessionId={connection.sessionId}
        turnArtifacts={artifactsByTurn}
        onTurnOutputOpen={handleRightPanelOpen}
        onError={onError}
      />
    </OptionalShellDetailsProvider>
  );

  return (
    <div className={styles.detail}>
      {/* The detail view runs under its own DaemonSessionProvider for the
          subagent session; App's registration mount only covers the main
          session, so register this session's reported artifacts here. */}
      <ReportedArtifactRegistration
        registered={artifacts}
        hydrated={hydrated}
        refresh={refresh}
      />
      <div className={styles.overview}>
        <div className={styles.descriptionRow}>
          {description && (
            <div className={styles.description}>{description}</div>
          )}
          <TaskStatusActions>
            <TaskStatusBadge
              status={effectiveStatus}
              label={statusLabel(effectiveStatus, t)}
            />
            {isRunning && onStop && (
              <TaskStopButton
                busy={stopping}
                onClick={() => void handleStop()}
              />
            )}
          </TaskStatusActions>
        </div>
        {stopError && <div className={styles.stopError}>{stopError}</div>}
      </div>
      <SubagentOverviewBar
        rootTool={rootTool}
        agentTask={agentTask}
        effectiveStatus={effectiveStatus}
        resolutionMetrics={metrics}
        transcriptToolCount={transcriptToolCount}
        onLocateInTranscript={onLocateInTranscript}
        onAbandon={onAbandon}
      />
      <div className={styles.transcript}>
        {onOpenSubagent ? (
          <SubagentDetailsProvider onOpen={onOpenSubagent}>
            {transcript}
          </SubagentDetailsProvider>
        ) : (
          transcript
        )}
      </div>
      {canMessage && (
        <form
          className={styles.composer}
          data-testid="subagent-composer"
          onSubmit={(e) => {
            e.preventDefault();
            void handleSend();
          }}
        >
          <div className={styles.composerRow}>
            <textarea
              className={styles.composerInput}
              rows={1}
              value={draft}
              disabled={sending}
              placeholder={
                isRunning
                  ? 'Message running subagent (Enter to send)...'
                  : effectiveStatus === 'paused'
                    ? 'Resume subagent with a message...'
                    : 'Continue subagent with a follow-up message...'
              }
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (
                  e.key === 'Enter' &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing
                ) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
            />
            <button
              type="submit"
              className={styles.sendButton}
              disabled={sending || !draft.trim()}
            >
              {sending ? t('common.loading') : 'Send'}
            </button>
          </div>
          {sendFeedback && (
            <div
              className={
                sendFeedback.error ? styles.stopError : styles.sendFeedback
              }
            >
              {sendFeedback.text}
            </div>
          )}
        </form>
      )}
    </div>
  );
}

export function SubagentDetail({
  sessionId,
  rootToolCallId,
  initialRootTool,
  workspaceCwd,
  onRightPanelOpen,
  onArtifactsChange,
  onOpenSubagent,
  onError,
}: {
  sessionId: string;
  rootToolCallId: string;
  initialRootTool: ACPToolCall;
  workspaceCwd?: string;
  onRightPanelOpen?: (request: TurnOutputOpenRequest) => void;
  onArtifactsChange?: (
    sessionId: string,
    artifacts: readonly DaemonSessionArtifact[],
  ) => void;
  onOpenSubagent?: (
    tool: ACPToolCall,
    sessionId: string,
    workspaceCwd?: string,
  ) => void;
  onError?: (error: unknown, fallback: string) => void;
}) {
  const { t } = useI18n();
  const host = useSubagentDetailHost();
  const workspace = useWorkspace();
  const subagentClient = useMemo(() => {
    if (!workspace?.client) return null;
    if (workspaceCwd && typeof workspace.client.workspaceByCwd === 'function') {
      return workspace.client.workspaceByCwd(workspaceCwd) ?? workspace.client;
    }
    return workspace.client;
  }, [workspace?.client, workspaceCwd]);
  const parentConnection = useConnection();
  const { blocks: parentBlocks, blockChangeSummary: parentBlockChangeSummary } =
    useAnimationFrameTranscriptSnapshot();
  const parentMessages = useMessagesFromBlocks(
    t,
    parentBlocks,
    parentBlockChangeSummary,
  );
  const rootTool =
    (parentConnection.sessionId === sessionId
      ? findSubagentRootTool(parentMessages, rootToolCallId)
      : undefined) ?? initialRootTool;
  const [instance, setInstance] = useState(() => ({
    key: 0,
    clientId: createDetailClientId(),
  }));
  const availability = useDaemonAvailabilityController();
  const [resolution, setResolution] = useState<SubagentResolution>();
  const [loadError, setLoadError] = useState(false);
  const [pollTrigger, setPollTrigger] = useState(0);
  const refreshRef = useRef<() => Promise<void>>(undefined);
  const ensurePollingRef = useRef<() => void>(undefined);
  const refreshResolutionRef = useRef<(() => void) | null>(null);
  const hostAgentTask =
    host && host.sessionId === sessionId
      ? findAgentTaskForSubagent(
          host.agentTasks,
          rootToolCallId,
          resolution?.taskId,
        )
      : undefined;
  const observedHostTaskRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    const signature = hostAgentTask
      ? `${hostAgentTask.id}:${hostAgentTask.status}`
      : undefined;
    const previous = observedHostTaskRef.current;
    observedHostTaskRef.current = signature;
    if (previous !== undefined && previous !== signature) {
      refreshResolutionRef.current?.();
    }
  }, [hostAgentTask]);

  useEffect(() => {
    let cancelled = false;
    let hasResolved = false;
    let retryCount = 0;
    let lastResolvedRunning = false;
    let inFlight = false;
    let refreshOnRecovery = false;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    setResolution(undefined);
    setLoadError(false);
    const clearRefreshTimer = () => {
      if (refreshTimer !== undefined) {
        clearTimeout(refreshTimer);
        refreshTimer = undefined;
      }
    };
    const scheduleRefresh = (delayMs: number) => {
      clearRefreshTimer();
      refreshTimer = setTimeout(() => {
        refreshTimer = undefined;
        void refresh();
      }, delayMs);
    };
    const refresh = async () => {
      clearRefreshTimer();
      if (!subagentClient || inFlight) return;
      if (availability && availability.getSnapshot() !== 'available') {
        refreshOnRecovery = true;
        return;
      }
      inFlight = true;
      try {
        const resolveClient =
          typeof subagentClient.resolveSubagentSession === 'function'
            ? subagentClient
            : workspace?.client;
        if (!resolveClient) return;
        const resolved = await resolveClient.resolveSubagentSession(
          sessionId,
          rootToolCallId,
        );
        if (cancelled) return;
        hasResolved = true;
        retryCount = 0;
        lastResolvedRunning = resolved.status === 'running';
        setResolution(resolved);
        setLoadError(false);
        if (
          resolved.status === 'running' &&
          (!availability || availability.getSnapshot() === 'available')
        ) {
          scheduleRefresh(3_000);
        }
      } catch (error) {
        if (
          cancelled ||
          isDaemonUnavailableError(error) ||
          (availability && availability.getSnapshot() !== 'available')
        )
          return;
        if (retryCount < 3) {
          retryCount += 1;
          scheduleRefresh(3_000);
        } else if (!hasResolved) {
          setLoadError(true);
        } else if (lastResolvedRunning) {
          scheduleRefresh(30_000);
        }
      } finally {
        inFlight = false;
        if (
          refreshOnRecovery &&
          !cancelled &&
          (!availability || availability.getSnapshot() === 'available')
        ) {
          refreshOnRecovery = false;
          clearRefreshTimer();
          void refresh();
        }
      }
    };
    refreshRef.current = refresh;
    ensurePollingRef.current = () => {
      if (cancelled) return;
      lastResolvedRunning = true;
      retryCount = 0;
      if (
        refreshTimer === undefined &&
        (!availability || availability.getSnapshot() === 'available')
      ) {
        scheduleRefresh(3_000);
      }
    };
    const triggerRefresh = () => {
      clearRefreshTimer();
      if (inFlight) {
        refreshOnRecovery = true;
      } else {
        void refresh();
      }
    };
    refreshResolutionRef.current = triggerRefresh;
    let wasAvailable = availability?.getSnapshot() === 'available';
    const unsubscribeAvailability = availability?.subscribe(() => {
      const available = availability.getSnapshot() === 'available';
      if (available === wasAvailable) return;
      wasAvailable = available;
      clearRefreshTimer();
      if (
        available &&
        (refreshOnRecovery || !hasResolved || lastResolvedRunning)
      ) {
        if (inFlight) {
          refreshOnRecovery = true;
        } else {
          refreshOnRecovery = false;
          void refresh();
        }
      }
    });
    void refresh();
    return () => {
      cancelled = true;
      if (refreshResolutionRef.current === triggerRefresh) {
        refreshResolutionRef.current = null;
      }
      unsubscribeAvailability?.();
      clearRefreshTimer();
      if (refreshRef.current === refresh) {
        refreshRef.current = undefined;
      }
      if (ensurePollingRef.current !== undefined) {
        ensurePollingRef.current = undefined;
      }
    };
  }, [availability, instance.key, rootToolCallId, sessionId, subagentClient]);

  useEffect(() => {
    if (resolution?.status === 'running') {
      ensurePollingRef.current?.();
    }
  }, [pollTrigger, resolution?.status]);

  if (loadError) {
    return (
      <div className={styles.state}>
        <div>{t('subagent.detailsLoadFailed')}</div>
        <button
          type="button"
          className={styles.retry}
          onClick={() =>
            setInstance((current) => ({
              key: current.key + 1,
              clientId: createDetailClientId(),
            }))
          }
        >
          {t('common.retry')}
        </button>
      </div>
    );
  }
  if (!resolution) {
    return <div className={styles.state}>{t('subagent.detailsLoading')}</div>;
  }

  const isWorkflowRoot = Boolean(
    initialRootTool.rawOutput &&
      typeof initialRootTool.rawOutput === 'object' &&
      'workflowRunId' in initialRootTool.rawOutput,
  );
  const resolvedAgentTask = hostAgentTask;
  const locateInTranscript =
    host?.onLocateToolCall && host.sessionId === sessionId
      ? () =>
          host.onLocateToolCall!(
            resolvedAgentTask &&
              rootToolCallId === resolvedAgentTask.id &&
              resolvedAgentTask.toolUseId
              ? resolvedAgentTask.toolUseId
              : rootToolCallId,
            sessionId,
          )
      : undefined;
  const markCancelled = () => {
    setResolution((current) =>
      current ? { ...current, status: 'cancelled' } : current,
    );
    refreshResolutionRef.current?.();
  };
  const handleAbandon =
    resolvedAgentTask && host?.onCancelAgentTask
      ? async () => {
          try {
            await host.onCancelAgentTask!(resolvedAgentTask.id);
            markCancelled();
          } catch (error) {
            const code = error instanceof Error ? error.message.trim() : '';
            if (code === 'not_running' || code === 'not_found') {
              refreshResolutionRef.current?.();
            }
            throw error;
          }
        }
      : !subagentClient || isWorkflowRoot
        ? undefined
        : async () => {
            const result = await subagentClient.cancelSubagentSession(
              sessionId,
              rootToolCallId,
            );
            if (!result.cancelled) {
              refreshResolutionRef.current?.();
              throw new Error(t('tasks.alreadyStopped'));
            }
            markCancelled();
          };

  return (
    <DaemonSessionProvider
      key={`${instance.key}:${resolution.sessionId}`}
      sessionId={resolution.sessionId}
      workspaceCwd={workspaceCwd}
      clientId={instance.clientId}
      maxQueued={256}
      maxBlocks={WEB_SHELL_MAX_TRANSCRIPT_BLOCKS}
      subagentTranscriptMode="full"
      suppressOwnUserEcho
    >
      <SubagentDetailContent
        rootTool={rootTool}
        resolution={resolution}
        agentTask={resolvedAgentTask}
        onLocateInTranscript={locateInTranscript}
        onAbandon={handleAbandon}
        onRightPanelOpen={onRightPanelOpen}
        onArtifactsChange={onArtifactsChange}
        onOpenSubagent={
          onOpenSubagent
            ? (tool, parentSessionId) =>
                onOpenSubagent(
                  tool,
                  parentSessionId ?? resolution?.sessionId ?? sessionId,
                  workspaceCwd,
                )
            : undefined
        }
        onError={onError}
        onStop={
          !subagentClient || isWorkflowRoot
            ? undefined
            : async () => {
                const res = await subagentClient.cancelSubagentSession(
                  sessionId,
                  rootToolCallId,
                );
                await refreshRef.current?.();
                return res;
              }
        }
        onSendMessage={
          !subagentClient || isWorkflowRoot
            ? undefined
            : typeof subagentClient.messageSubagentSession === 'function'
              ? async (message: string) => {
                  const res = await subagentClient.messageSubagentSession(
                    sessionId,
                    rootToolCallId,
                    message,
                  );
                  if (res.delivered) {
                    setResolution((prev) =>
                      prev
                        ? { ...prev, status: res.status || 'running' }
                        : prev,
                    );
                    setPollTrigger((current) => current + 1);
                    await refreshRef.current?.();
                    ensurePollingRef.current?.();
                  }
                  return res;
                }
              : undefined
        }
      />
    </DaemonSessionProvider>
  );
}
