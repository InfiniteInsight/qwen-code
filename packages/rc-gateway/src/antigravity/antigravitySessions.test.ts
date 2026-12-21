/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import {
  antigravityAnnotationsDir,
  antigravityCustomTitlesPath,
  archiveAntigravitySessionOnDisk,
  deleteAntigravitySessionOnDisk,
  findAntigravitySession,
  isAntigravitySessionOnDisk,
  listAntigravitySessions,
  listAntigravitySubagentsForParents,
  listExternallyActiveAntigravitySessions,
  normalizeAntigravityTimestamp,
  parseWorkspaceUris,
  readAntigravityCustomTitles,
  readAntigravitySessionStatuses,
  renameAntigravitySessionOnDisk,
  unarchiveAntigravitySessionOnDisk,
} from './antigravitySessions.js';

const SID_A = 'fb2aae06-b77d-4031-b3a1-f4fc2fc228fc';
const SID_B = '7e2fc594-551e-4db1-877f-acf10d805c3d';
const SID_SUB = '053c1834-e354-4ab0-97da-e9817c78efd7';

describe('antigravitySessions', () => {
  let appDataDir: string;

  beforeEach(() => {
    appDataDir = mkdtempSync(join(tmpdir(), 'rc-agy-sessions-'));
    mkdirSync(join(appDataDir, 'conversations'), { recursive: true });
    const db = new Database(join(appDataDir, 'conversation_summaries.db'));
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        preview TEXT NOT NULL DEFAULT '',
        step_count INTEGER NOT NULL DEFAULT 0,
        last_modified_time TIMESTAMP NOT NULL,
        workspace_uris TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT '',
        project_id TEXT NOT NULL DEFAULT '',
        agent_name TEXT NOT NULL DEFAULT '',
        parent_conversation_id TEXT NOT NULL DEFAULT '',
        nesting_depth INTEGER NOT NULL DEFAULT 0,
        battle_id TEXT NOT NULL DEFAULT '',
        winning_conversation_id TEXT NOT NULL DEFAULT '',
        not_fully_idle INTEGER NOT NULL DEFAULT 0,
        killed INTEGER NOT NULL DEFAULT 0,
        last_user_input_time TIMESTAMP,
        last_user_input_step_index INTEGER NOT NULL DEFAULT -1,
        app_data_dir TEXT NOT NULL DEFAULT '',
        raw_summary BLOB NOT NULL DEFAULT x'',
        group_id TEXT NOT NULL DEFAULT ''
      );
    `);

    const insert = db.prepare(`
      INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time,
        workspace_uris, status, agent_name, parent_conversation_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    insert.run(
      SID_A,
      'Troubleshooting CRR Web UI',
      'I want to add antigravity conversations into the qwen rc ui',
      42,
      '2026-11-27 21:29:05.772533867+00:00',
      JSON.stringify(['file:///home/evan/projects/Claude-Remote-Rescue']),
      'CASCADE_RUN_STATUS_IDLE',
      '',
      '',
    );
    insert.run(
      SID_B,
      'Recursive Flint Setup',
      'Recursive Flint Setup',
      18,
      '2026-11-25 23:37:58.601765611+00:00',
      JSON.stringify(['file:///home/evan/projects']),
      'CASCADE_RUN_STATUS_IDLE',
      '',
      '',
    );
    insert.run(
      SID_SUB,
      '',
      'Holistic review batch 6',
      54,
      '2026-11-25 19:58:26.139289589+00:00',
      JSON.stringify(['file:///home/evan/projects/Claude-Remote-Rescue']),
      'CASCADE_RUN_STATUS_IDLE',
      'self',
      '',
    );
    db.close();

    writeFileSync(join(appDataDir, 'conversations', `${SID_A}.db`), 'sqlite');
    writeFileSync(join(appDataDir, 'conversations', `${SID_B}.db`), 'sqlite');
    writeFileSync(join(appDataDir, 'conversations', `${SID_SUB}.db`), 'sqlite');
  });

  afterEach(() => {
    rmSync(appDataDir, { recursive: true, force: true });
  });

  it('parses file:// workspace URIs and normalizes nanosecond timestamps', () => {
    expect(
      parseWorkspaceUris('["file:///home/evan/projects/Claude-Remote-Rescue"]'),
    ).toEqual(['/home/evan/projects/Claude-Remote-Rescue']);
    expect(
      normalizeAntigravityTimestamp('2026-11-27 21:29:05.772533867+00:00'),
    ).toBe('2026-11-27T21:29:05.772Z');
  });

  it('lists all active Antigravity sessions with engine="antigravity" and spawnedBy for subagents', async () => {
    const all = await listAntigravitySessions({
      appDataDir,
      includeAllWorkspaces: true,
    });
    expect(all).toHaveLength(3);
    expect(all[0]).toMatchObject({
      sessionId: SID_A,
      engine: 'antigravity',
      cwd: '/home/evan/projects/Claude-Remote-Rescue',
      title: 'Troubleshooting CRR Web UI',
      titleSource: 'auto',
      preview: 'I want to add antigravity conversations into the qwen rc ui',
      forks: [],
    });
    // Duplicate preview===title is omitted
    expect(all[1]).toMatchObject({
      sessionId: SID_B,
      engine: 'antigravity',
      cwd: '/home/evan/projects',
      title: 'Recursive Flint Setup',
    });
    expect(all[1]?.preview).toBeUndefined();
    // Subagent/workflow run carries spawnedBy so Hide subagent threads filters it
    expect(all[2]).toMatchObject({
      sessionId: SID_SUB,
      engine: 'antigravity',
      spawnedBy: 'agent:self',
    });
  });

  it('filters by workspace when includeAllWorkspaces is false', async () => {
    const filtered = await listAntigravitySessions({
      appDataDir,
      workspaces: ['/home/evan/projects'],
    });
    expect(filtered.map((s) => s.sessionId)).toEqual([SID_B]);
  });

  it('supports rename, archive, unarchive, and delete on disk', async () => {
    expect(isAntigravitySessionOnDisk(SID_A, appDataDir)).toBe(true);
    expect(
      renameAntigravitySessionOnDisk(
        SID_A,
        'Renamed Antigravity Chat',
        appDataDir,
      ),
    ).toBe(true);
    expect(findAntigravitySession(SID_A, appDataDir)?.title).toBe(
      'Renamed Antigravity Chat',
    );

    expect(archiveAntigravitySessionOnDisk(SID_A, appDataDir)).toBe('archived');
    const archivedList = await listAntigravitySessions({
      appDataDir,
      includeAllWorkspaces: true,
      archiveState: 'archived',
    });
    expect(archivedList.map((s) => s.sessionId)).toEqual([SID_A]);

    expect(unarchiveAntigravitySessionOnDisk(SID_A, appDataDir)).toBe(
      'unarchived',
    );
    expect(deleteAntigravitySessionOnDisk(SID_A, appDataDir)).toBe(true);
    expect(isAntigravitySessionOnDisk(SID_A, appDataDir)).toBe(false);
    expect(readAntigravityCustomTitles(appDataDir)[SID_A]).toBeUndefined();
  });

  it('keeps manual renames durable in annotations and rc-custom-titles.json even if conversation_summaries.db reverts (#307)', async () => {
    const annDir = antigravityAnnotationsDir(appDataDir);
    mkdirSync(annDir, { recursive: true });
    const pbtxtPath = join(annDir, `${SID_A}.pbtxt`);
    writeFileSync(
      pbtxtPath,
      'title:"Troubleshooting CRR Web UI" last_user_view_time:{seconds:12345} marked_as_unread:false',
      'utf8',
    );

    expect(
      renameAntigravitySessionOnDisk(SID_A, 'My "Pinned" Audit', appDataDir),
    ).toBe(true);

    // Annotation pbtxt preserves existing fields while escaping the new title
    expect(readFileSync(pbtxtPath, 'utf8')).toBe(
      'title:"My \\"Pinned\\" Audit" last_user_view_time:{seconds:12345} marked_as_unread:false',
    );
    expect(readAntigravityCustomTitles(appDataDir)[SID_A]).toBe(
      'My "Pinned" Audit',
    );
    expect(antigravityCustomTitlesPath(appDataDir)).toContain(
      'rc-custom-titles.json',
    );

    // Simulate Antigravity language server regenerating conversation_summaries.db
    const db = new Database(join(appDataDir, 'conversation_summaries.db'));
    db.prepare(
      `UPDATE conversation_summaries
          SET title = ?, status = 'CASCADE_RUN_STATUS_RUNNING',
              last_modified_time = ?
        WHERE conversation_id = ?`,
    ).run('Auto Summary Reverted', new Date().toISOString(), SID_A);
    db.close();

    // Every read path must still honor the manual title
    expect(findAntigravitySession(SID_A, appDataDir)).toMatchObject({
      title: 'My "Pinned" Audit',
      titleSource: 'manual',
    });
    const listed = await listAntigravitySessions({
      appDataDir,
      includeAllWorkspaces: true,
    });
    expect(listed.find((s) => s.sessionId === SID_A)).toMatchObject({
      title: 'My "Pinned" Audit',
      titleSource: 'manual',
    });
    expect(
      readAntigravitySessionStatuses([SID_A], appDataDir).get(SID_A),
    ).toMatchObject({
      title: 'My "Pinned" Audit',
      titleSource: 'manual',
    });
    const external = listExternallyActiveAntigravitySessions(appDataDir);
    expect(external.find((s) => s.sessionId === SID_A)).toMatchObject({
      title: 'My "Pinned" Audit',
      titleSource: 'manual',
    });
  });

  it('propagates spawnedBy in readAntigravitySessionStatuses and listExternallyActiveAntigravitySessions for running subagents', () => {
    const SUB_WITH_PARENT = '33333333-3333-4333-8333-333333333333';
    const SUB_AGENT_ONLY = '44444444-4444-4444-8444-444444444444';
    writeFileSync(
      join(appDataDir, 'conversations', `${SUB_WITH_PARENT}.db`),
      'sqlite',
    );
    writeFileSync(
      join(appDataDir, 'conversations', `${SUB_AGENT_ONLY}.db`),
      'sqlite',
    );
    const nowIso = new Date().toISOString();
    const db = new Database(join(appDataDir, 'conversation_summaries.db'));
    db.prepare(
      `INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time,
        workspace_uris, status, agent_name, parent_conversation_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      SUB_WITH_PARENT,
      '',
      '',
      2,
      nowIso,
      JSON.stringify(['file:///home/evan/projects']),
      'CASCADE_RUN_STATUS_RUNNING',
      'self',
      SID_A,
    );
    db.prepare(
      `INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time,
        workspace_uris, status, agent_name, parent_conversation_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      SUB_AGENT_ONLY,
      '',
      '',
      2,
      nowIso,
      JSON.stringify(['file:///home/evan/projects']),
      'CASCADE_RUN_STATUS_RUNNING',
      'research',
      '',
    );
    db.close();

    const statuses = readAntigravitySessionStatuses(
      [SID_A, SUB_WITH_PARENT, SUB_AGENT_ONLY],
      appDataDir,
    );
    expect(statuses.get(SID_A)?.spawnedBy).toBeUndefined();
    expect(statuses.get(SUB_WITH_PARENT)?.spawnedBy).toBe(SID_A);
    expect(statuses.get(SUB_AGENT_ONLY)?.spawnedBy).toBe('agent:research');

    const external = listExternallyActiveAntigravitySessions(appDataDir);
    expect(
      external.find((s) => s.sessionId === SUB_WITH_PARENT)?.spawnedBy,
    ).toBe(SID_A);
    expect(
      external.find((s) => s.sessionId === SUB_AGENT_ONLY)?.spawnedBy,
    ).toBe('agent:research');

    const forParent = listAntigravitySubagentsForParents([SID_A], appDataDir);
    expect(forParent.map((s) => s.sessionId)).toEqual([SUB_WITH_PARENT]);
    expect(forParent[0]).toMatchObject({
      spawnedBy: SID_A,
      status: 'CASCADE_RUN_STATUS_RUNNING',
    });
  });
});
