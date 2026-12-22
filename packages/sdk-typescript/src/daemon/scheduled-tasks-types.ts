/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface DaemonScheduledTaskRun {
  at: number;
  kind?: 'scheduled' | 'catch-up' | 'manual' | string;
  runId?: string;
  sessionId?: string;
  sessionDispatchFailed?: boolean;
  gate?: 'delivered' | 'failed' | 'blocked';
  withheld?: boolean;
}

export interface DaemonScheduledTaskDelivery {
  kind: 'channel';
  target: {
    channelName: string;
    type: 'user' | 'chat';
    id: string;
  };
}

export interface DaemonScheduledTaskGateStatus {
  lastAt: number;
  lastOutcome: 'quiet' | 'delivered' | 'failed' | 'blocked';
  quietSinceDelivery: number;
  lastDeliveredAt?: number;
  consecutiveFailures: number;
  lastError?: string;
}

export interface DaemonScheduledTaskLifecycle {
  role: string;
  repo: string;
  pr: number;
  state?: 'active' | 'paused' | 'closed' | 'merged';
  revision: string;
}

export interface DaemonScheduledTask {
  lifecycle?: DaemonScheduledTaskLifecycle;
  id: string;
  name: string | null;
  cron: string;
  prompt: string;
  recurring: boolean;
  enabled: boolean;
  createdAt: number;
  lastFiredAt: number | null;
  nextRunAt: number | null;
  sessionId: string | null;
  sessionMode: 'persistent' | 'per_run';
  modelServiceId: string | null;
  groupId: string | null;
  runs: DaemonScheduledTaskRun[];
  delivery?: DaemonScheduledTaskDelivery;
  deliveries: DaemonScheduledTaskDelivery[];
  gate: string | null;
  gateStatus: DaemonScheduledTaskGateStatus | null;
}

export interface DaemonScheduledTaskListResponse {
  v: 1;
  tasks: DaemonScheduledTask[];
}

export interface DaemonCreateScheduledTaskRequest {
  cron: string;
  prompt: string;
  name?: string;
  recurring?: boolean;
  enabled?: boolean;
  sessionMode?: 'persistent' | 'per_run';
  modelServiceId?: string;
  groupId?: string;
  sessionId?: string;
  delivery?: DaemonScheduledTaskDelivery;
  deliveries?: DaemonScheduledTaskDelivery[];
  gate?: string;
}

export interface DaemonUpdateScheduledTaskRequest {
  cron?: string;
  prompt?: string;
  name?: string | null;
  recurring?: boolean;
  enabled?: boolean;
  sessionMode?: 'persistent' | 'per_run';
  modelServiceId?: string | null;
  groupId?: string | null;
  delivery?: DaemonScheduledTaskDelivery | null;
  deliveries?: DaemonScheduledTaskDelivery[];
  gate?: string | null;
}

export interface DaemonScheduledTaskDeleteResponse {
  deleted: true;
  id: string;
}

export type DaemonScheduledTaskRunResponse = DaemonScheduledTask;

export interface DaemonScheduledTaskRequestOptions {
  signal?: AbortSignal;
  expectedSessionId?: string | null;
}
