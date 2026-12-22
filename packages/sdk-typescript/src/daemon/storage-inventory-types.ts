/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface DaemonStorageInventoryTopLevelDir {
  name: string;
  path: string;
  exists: boolean;
  bytes: number;
  files: number;
}

export interface DaemonStorageInventoryWorktree {
  workspaceCwd: string;
  path: string;
  bytes: number;
  reclaimableBytes: number;
  inUse: boolean;
  inUseReasons: Array<'registered-workspace' | 'active-session'>;
}

export interface DaemonStorageInventoryTranscript {
  workspaceCwd: string;
  path: string;
  bytes: number;
  mtimeMs: number;
}

export interface DaemonStorageInventoryBackupFile {
  path: string;
  bytes: number;
  mtimeMs: number;
}

export interface DaemonStorageInventoryReclaimableSummary {
  totalWorktreeBytes: number;
  reclaimableWorktreeBytes: number;
  inUseWorktreeBytes: number;
  worktreeCount: number;
  inUseWorktreeCount: number;
  topLevelDirsBytes: number;
  largeTranscriptsBytes: number;
  backupBytes: number;
}

export interface DaemonStorageInventory {
  generatedAt: string;
  truncated: boolean;
  qwenHome: string;
  topLevelDirs: DaemonStorageInventoryTopLevelDir[];
  worktrees: DaemonStorageInventoryWorktree[];
  largeTranscripts: DaemonStorageInventoryTranscript[];
  backups: DaemonStorageInventoryBackupFile[];
  reclaimableSummary: DaemonStorageInventoryReclaimableSummary;
}

export interface DaemonStorageInventoryOptions {
  topN?: number;
  maxDurationMs?: number;
  signal?: AbortSignal;
}
