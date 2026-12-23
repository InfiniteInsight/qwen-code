/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { readFileSync } from 'node:fs';

// The model is a classic browser script (no module syntax); loading it in
// Node runs the IIFE, which assigns globalThis.TranscriptModel.
interface Sub {
  startedAt: number;
  endedAt: number | null;
  done: boolean;
  failed: boolean;
  type: string;
  text: string;
  time?: number;
  thinking?: boolean;
  thoughts?: Array<{
    text: string;
    textAt: number;
    toolIdx: number;
    time?: number;
    streaming: boolean;
  }>;
  textSpans?: Array<{
    from: number;
    to: number;
    toolIdx: number;
    thoughtIdx: number;
    time?: number;
  }>;
  // #110: textAt is how much of `text` had arrived when the call started.
  tools: Array<{
    id: string;
    label: string;
    status: string;
    textAt?: number;
    time?: number;
  }>;
}
interface Item {
  id: number;
  kind: string;
  text?: string;
  time?: number;
  startedAt?: number;
  live?: boolean;
  durLabel?: string | null;
  expanded?: boolean;
  toolCallId?: string;
  label?: string;
  status?: string;
  notSent?: string;
  input?: unknown;
  result?: unknown;
  open?: Array<{ text: string; status: string }>;
  done?: number;
  total?: number;
  sub?: Sub | null;
  err?: boolean;
  turn?: number;
  mode?: string;
  note?: string;
  busy?: boolean;
  parts?: Array<{
    kind: string;
    name: string;
    attachmentId?: string;
    mimeType: string;
    size: number;
    data?: string;
  }>;
}
interface Ev {
  type: 'append' | 'update' | 'reset';
  item?: Item;
}
interface Model {
  items: Item[];
  curAsst: Item | null;
  forkItem: Item | null;
  planItem: Item | null;
  subscribe(fn: (ev: Ev) => void): () => void;
  addUser(text: string, time?: number): Item;
  addUserPart(part: unknown, time?: number): { item: Item; merged: boolean };
  appendAssistant(text: string, time?: number): void;
  appendThought(text: string, time?: number): void;
  finishThought(): void;
  addSystem(text: string, err?: boolean): void;
  setPlan(entries: unknown[]): void;
  upsertTool(u: Record<string, unknown>, time?: number): void;
  setSubagentType(parentId: string, type: string): void;
  appendSubagentThought(parentId: string, text: string, time?: number): void;
  appendSubagentText(parentId: string, text: string, time?: number): void;
  upsertSubagentTool(
    u: Record<string, unknown>,
    parentId: string,
    time?: number,
  ): void;
  finishSubagent(parentId: string, status: string): void;
  settleAllSubagents(): void;
  resetTurn(): void;
  showProcessing(): void;
  hideProcessing(): void;
  placeFork(turn: number): void;
  clearFork(): void;
  userTurns(): Item[];
  cutAtUserTurn(keep: number): boolean;
  touch(item: Item): void;
  clear(): void;
  prependItems(list: Item[]): number;
}
interface Api {
  clean(t: unknown): string;
  createTranscriptModel(opts?: { now?: () => number }): Model;
  replayStoredPage(events: unknown[]): Item[];
  userPartOf(
    content: unknown,
  ): Item['parts'] extends Array<infer P> | undefined ? P | null : never;
}

let api: Api;

beforeAll(async () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const file = join(here, '..', 'public', 'transcript-model.js');
  await import(pathToFileURL(file).href);
  api = (globalThis as unknown as { TranscriptModel: Api }).TranscriptModel;
});

function setup(): { m: Model; events: string[]; clock: { t: number } } {
  const clock = { t: 1000 };
  const m = api.createTranscriptModel({ now: () => clock.t });
  const events: string[] = [];
  m.subscribe((ev) => events.push(ev.type));
  return { m, events, clock };
}

describe('TranscriptModel', () => {
  it('clean strips control chars but keeps newline and tab', () => {
    expect(api.clean('a\x00b\x07c\x1bd\x7fe\nf\tg')).toBe('abcde\nf\tg');
    expect(api.clean(42)).toBe('');
    expect(api.clean(undefined)).toBe('');
  });

  it('appendAssistant coalesces chunks into one asst item and emits update after the first chunk', () => {
    const { m, events } = setup();
    m.appendAssistant('he');
    m.appendAssistant('l');
    m.appendAssistant('lo');
    expect(m.items.length).toBe(1);
    expect(m.items[0].kind).toBe('asst');
    expect(m.items[0].text).toBe('hello');
    expect(m.curAsst).toBe(m.items[0]);
    expect(events).toEqual(['append', 'update', 'update']);
  });

  it('appendThought then appendAssistant folds the thought', () => {
    const { m, clock } = setup();
    m.appendThought('hmm ');
    m.appendThought('ok');
    const thought = m.items[0];
    expect(thought.kind).toBe('thought');
    expect(thought.text).toBe('hmm ok');
    expect(thought.live).toBe(true);
    expect(thought.startedAt).toBe(1000);
    clock.t = 1400;
    m.appendAssistant('answer');
    expect(thought.live).toBe(false);
    expect(thought.expanded).toBe(false);
    expect(thought.durLabel).toBe('<1s');
    expect(m.items[1].kind).toBe('asst');
    expect(m.items[1].text).toBe('answer');
  });

  it('whitespace-only thought is removed on finish', () => {
    const { m, events } = setup();
    m.appendThought('  \n ');
    expect(m.items.length).toBe(1);
    m.finishThought();
    expect(m.items.length).toBe(0);
    expect(events).toEqual(['append', 'reset']);
  });

  // #63. Every tool frame ends the current bubble (upsertTool calls
  // resetTurn), so the chunk right after a tool call opens a new item. A blank
  // chunk must not open an empty row, the way finishThought already refuses to
  // keep a blank thought.
  it('blank delta after a tool call opens no bubble (#63)', () => {
    const { m, events } = setup();
    m.appendAssistant('before');
    m.upsertTool({ toolCallId: 't1', title: 'Read file', status: 'pending' });
    const before = events.length;
    m.appendAssistant(' \n ');
    expect(m.items.map((i) => i.kind)).toEqual(['asst', 'tool']);
    expect(m.curAsst).toBeNull();
    expect(events.slice(before)).toEqual([]);
  });

  it('blank delta as the first frame of a turn opens no bubble (#63)', () => {
    const { m } = setup();
    m.appendAssistant('');
    m.appendAssistant('  ');
    m.appendAssistant('\x00\x07'); // control chars only: clean() empties it
    expect(m.items.length).toBe(0);
    expect(m.curAsst).toBeNull();
  });

  it('a delta that starts blank then carries text yields one bubble (#63)', () => {
    const { m } = setup();
    m.upsertTool({ toolCallId: 't1', status: 'pending' });
    m.appendAssistant(' ');
    m.appendAssistant('Hello');
    m.appendAssistant(' there');
    expect(m.items.map((i) => i.kind)).toEqual(['tool', 'asst']);
    expect(m.items[1].text).toBe('Hello there');
  });

  it('a blank delta inside a live bubble is kept (#63)', () => {
    const { m } = setup();
    m.appendAssistant('line\n');
    m.appendAssistant('   ');
    m.appendAssistant('next');
    expect(m.items.length).toBe(1);
    expect(m.items[0].text).toBe('line\n   next');
  });

  it('a turn with two tool calls keeps two bubbles in frame order (#63)', () => {
    const { m } = setup();
    m.appendAssistant('first');
    m.appendAssistant(' still first');
    m.upsertTool({ toolCallId: 't1', status: 'completed' });
    m.appendAssistant(' \n'); // the delta that used to become an empty row
    m.appendAssistant('between');
    m.upsertTool({ toolCallId: 't2', status: 'completed' });
    m.appendAssistant('last');
    expect(m.items.map((i) => `${i.kind}:${i.text ?? i.label}`)).toEqual([
      'asst:first still first',
      'tool:t1',
      'asst:between',
      'tool:t2',
      'asst:last',
    ]);
  });

  it('thought duration labels', () => {
    const labels: Array<[number, string]> = [
      [400, '<1s'],
      [12000, '12s'],
      [75000, '1m15s'],
    ];
    for (const [ms, want] of labels) {
      const { m, clock } = setup();
      m.appendThought('x');
      clock.t += ms;
      m.finishThought();
      expect(m.items[0].durLabel).toBe(want);
    }
  });

  it('upsertTool keeps one item per toolCallId and keeps the first label on a status-only update', () => {
    const { m, events } = setup();
    m.upsertTool({ toolCallId: 't1', title: 'Read file', status: 'pending' });
    m.upsertTool({ toolCallId: 't1', status: 'in_progress' });
    expect(m.items.length).toBe(1);
    expect(m.items[0]).toMatchObject({
      kind: 'tool',
      toolCallId: 't1',
      label: 'Read file',
      status: 'in_progress',
    });
    expect(events).toEqual(['append', 'update']);
    // kind is the fallback label, then the id, then 'tool'
    m.upsertTool({ toolCallId: 't2', kind: 'execute' });
    m.upsertTool({ toolCallId: 't3' });
    m.upsertTool({});
    expect(m.items.map((i) => i.label)).toEqual([
      'Read file',
      'execute',
      't3',
      'tool',
    ]);
  });

  it('upsertTool without a toolCallId always creates a new item', () => {
    const { m } = setup();
    m.upsertTool({ title: 'a' });
    m.upsertTool({ title: 'a' });
    expect(m.items.length).toBe(2);
    expect(m.items[0].id).not.toBe(m.items[1].id);
  });

  // #64. The real frames, from createTranscriptToolCallStartUpdate and
  // createTranscriptToolCallResultUpdate in acp-bridge: a start frame carries
  // rawInput and an empty content, a result frame carries content plus rawOutput,
  // and a status-only frame carries neither.
  describe('tool input and result (#64)', () => {
    const start = {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc1',
      status: 'pending',
      title: 'Read src/a.ts',
      kind: 'read',
      content: [],
      rawInput: { file_path: '/x/src/a.ts' },
    };
    const result = {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc1',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'hello' } }],
      rawOutput: { kind: 'text' },
    };

    it('the start frame keeps rawInput and starts collapsed', () => {
      const { m } = setup();
      m.upsertTool(start);
      const tool = m.items[0];
      expect(tool.expanded).toBe(false);
      expect(tool.input).toEqual({ file_path: '/x/src/a.ts' });
      expect(tool.result).toBeUndefined();
    });

    it('the result frame lands on the same item and keeps the input', () => {
      const { m } = setup();
      m.upsertTool(start);
      m.upsertTool(result);
      expect(m.items.length).toBe(1);
      const tool = m.items[0];
      expect(tool.status).toBe('completed');
      expect(tool.result).toEqual(result.content);
      expect(tool.input).toEqual({ file_path: '/x/src/a.ts' });
    });

    it('a status-only frame erases neither', () => {
      const { m } = setup();
      m.upsertTool(start);
      m.upsertTool(result);
      m.upsertTool({ toolCallId: 'tc1', status: 'in_progress' });
      const tool = m.items[0];
      expect(tool.status).toBe('in_progress');
      expect(tool.result).toEqual(result.content);
      expect(tool.input).toEqual({ file_path: '/x/src/a.ts' });
    });

    it('rawOutput is the result when content is empty', () => {
      const { m } = setup();
      m.upsertTool(start);
      m.upsertTool({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc1',
        status: 'completed',
        content: [],
        rawOutput: { stdout: 'hi' },
      });
      expect(m.items[0].result).toEqual({ stdout: 'hi' });
    });

    it('a frame with no input and no output has nothing to expand into', () => {
      const { m } = setup();
      m.upsertTool({ toolCallId: 'tc9', title: 'x', status: 'pending' });
      const tool = m.items[0];
      expect(tool.input).toBeUndefined();
      expect(tool.result).toBeUndefined();
    });

    it('an empty rawInput object still counts as the call', () => {
      const { m } = setup();
      m.upsertTool({ ...start, rawInput: {} });
      expect(m.items[0].input).toEqual({});
    });
  });

  it('terminal tool status finishes its subagent', () => {
    const cases: Array<[string, boolean]> = [
      ['completed', false],
      ['failed', true],
      ['cancelled', false],
    ];
    for (const [status, failed] of cases) {
      const { m, clock } = setup();
      m.upsertTool({ toolCallId: 'p', title: 'Agent', status: 'in_progress' });
      m.appendSubagentText('p', 'working');
      const tool = m.items[0];
      expect(tool.sub?.done).toBe(false);
      clock.t = 5000;
      m.upsertTool({ toolCallId: 'p', status });
      expect(tool.sub?.done).toBe(true);
      expect(tool.sub?.failed).toBe(failed);
      expect(tool.sub?.endedAt).toBe(5000);
    }
    // a non-terminal status leaves it running
    const { m } = setup();
    m.upsertTool({ toolCallId: 'p', status: 'in_progress' });
    m.appendSubagentText('p', 'x');
    m.upsertTool({ toolCallId: 'p', status: 'in_progress' });
    expect(m.items[0].sub?.done).toBe(false);
  });

  it('subagent text and tools accumulate on the parent tool item; frames for an unknown parent are dropped; first subagent type wins', () => {
    const { m, events } = setup();
    m.upsertTool({ toolCallId: 'p', title: 'Agent', status: 'in_progress' });
    const tool = m.items[0];
    expect(tool.sub).toBeNull();
    m.setSubagentType('p', 'explorer');
    m.setSubagentType('p', 'other');
    m.setSubagentType('p', '');
    m.appendSubagentText('p', 'one ');
    m.appendSubagentText('p', 'two');
    m.upsertSubagentTool(
      { toolCallId: 'c1', title: 'Grep', status: 'pending' },
      'p',
    );
    m.upsertSubagentTool({ toolCallId: 'c1', status: 'completed' }, 'p');
    m.upsertSubagentTool({ title: 'noid' }, 'p');
    m.upsertSubagentTool({ title: 'noid' }, 'p');
    expect(tool.sub).toMatchObject({
      done: false,
      failed: false,
      type: 'explorer',
      text: 'one two',
    });
    expect(tool.sub?.startedAt).toBe(1000);
    // #110: each call also records where it started in the child's words;
    // all three started after 'one two' (7 characters) had arrived.
    expect(tool.sub?.tools).toEqual([
      { id: 'c1', label: 'Grep', status: 'completed', textAt: 7 },
      { id: '', label: 'noid', status: '', textAt: 7 },
      { id: '', label: 'noid', status: '', textAt: 7 },
    ]);
    expect(m.items.length).toBe(1);

    const before = events.length;
    m.appendSubagentText('ghost', 'x');
    m.upsertSubagentTool({ toolCallId: 'c9', title: 'x' }, 'ghost');
    m.setSubagentType('ghost', 'x');
    m.finishSubagent('ghost', 'completed');
    expect(events.length).toBe(before);
    expect(m.items.length).toBe(1);
    // a type set before the first subagent frame is used when the sub is created
    m.upsertTool({ toolCallId: 'q', title: 'Agent' });
    m.setSubagentType('q', 'planner');
    m.appendSubagentText('q', 'hi');
    expect(m.items[1].sub?.type).toBe('planner');
  });

  it('a child call records where it started in the child words, and a status update does not move it (#110)', () => {
    const { m } = setup();
    m.upsertTool({ toolCallId: 'p', title: 'Agent', status: 'in_progress' });
    m.appendSubagentText('p', 'abc');
    m.upsertSubagentTool(
      { toolCallId: 'k1', title: 'one', status: 'pending' },
      'p',
    );
    m.appendSubagentText('p', 'de');
    m.upsertSubagentTool(
      { toolCallId: 'k2', title: 'two', status: 'pending' },
      'p',
    );
    m.upsertSubagentTool({ toolCallId: 'k1', status: 'completed' }, 'p');
    expect(m.items[0].sub?.tools.map((t) => [t.id, t.textAt])).toEqual([
      ['k1', 3],
      ['k2', 5],
    ]);
  });

  it('an older page folded in front shifts the later calls by the words it adds (#110)', () => {
    const { m } = setup();
    m.upsertTool({ toolCallId: 'p', title: 'Agent', status: 'in_progress' });
    m.appendSubagentText('p', 'de');
    m.upsertSubagentTool(
      { toolCallId: 'k2', title: 'two', status: 'pending' },
      'p',
    );
    const ev = (n: number, data: Record<string, unknown>) => ({
      v: 1,
      type: 'session_update',
      data: {
        ...data,
        _meta: {
          ...((data['_meta'] as object | undefined) ?? {}),
          timestamp: 1_000 + n,
          'qwen.session.recordId': 'rec-' + n,
        },
      },
    });
    const older = api.replayStoredPage([
      ev(1, {
        sessionUpdate: 'tool_call',
        toolCallId: 'p',
        title: 'Agent',
        status: 'in_progress',
      }),
      ev(2, {
        sessionUpdate: 'agent_message_chunk',
        content: { text: 'abc' },
        _meta: { parentToolCallId: 'p' },
      }),
      ev(3, {
        sessionUpdate: 'tool_call',
        toolCallId: 'k1',
        title: 'one',
        status: 'completed',
        _meta: { parentToolCallId: 'p' },
      }),
    ]);
    m.prependItems(older);
    const sub = m.items.find((i) => i.toolCallId === 'p')?.sub;
    expect(sub?.text).toBe('abcde');
    expect(sub?.tools.map((t) => [t.id, t.textAt])).toEqual([
      ['k1', 3],
      ['k2', 5],
    ]);
  });

  it('settleAllSubagents finishes every running subagent as completed', () => {
    const { m } = setup();
    m.upsertTool({ toolCallId: 'a', title: 'Agent' });
    m.upsertTool({ toolCallId: 'b', title: 'Agent' });
    m.appendSubagentText('a', 'x');
    m.appendSubagentText('b', 'y');
    m.finishSubagent('b', 'failed');
    m.settleAllSubagents();
    expect(m.items[0].sub).toMatchObject({ done: true, failed: false });
    expect(m.items[1].sub).toMatchObject({ done: true, failed: true });
  });

  it('showProcessing adds one processing item at the end; addUser, addSystem and upsertTool remove it', () => {
    const { m } = setup();
    m.addUser('hi');
    m.showProcessing();
    m.showProcessing();
    expect(m.items.map((i) => i.kind)).toEqual(['user', 'processing']);
    expect(m.items[1].startedAt).toBe(1000);
    m.addUser('again');
    expect(m.items.map((i) => i.kind)).toEqual(['user', 'user']);
    m.showProcessing();
    m.addSystem('note', true);
    expect(m.items.map((i) => i.kind)).toEqual(['user', 'user', 'system']);
    expect(m.items[2]).toMatchObject({ text: 'note', err: true });
    m.showProcessing();
    m.upsertTool({ toolCallId: 't' });
    expect(m.items.map((i) => i.kind)).toEqual([
      'user',
      'user',
      'system',
      'tool',
    ]);
    m.showProcessing();
    m.hideProcessing();
    expect(m.items.length).toBe(4);
  });

  it('placeFork needs curAsst, is idempotent, and moves to the end when a newer asst appears', () => {
    const { m } = setup();
    m.placeFork(1);
    expect(m.items.length).toBe(0);
    expect(m.forkItem).toBeNull();

    m.addUser('q');
    m.appendAssistant('a1');
    m.placeFork(1);
    const fork = m.forkItem as Item;
    expect(fork).toMatchObject({
      kind: 'fork',
      turn: 1,
      mode: 'include',
      note: '',
      busy: false,
    });
    expect(m.items.map((i) => i.kind)).toEqual(['user', 'asst', 'fork']);
    m.placeFork(1);
    expect(m.forkItem).toBe(fork);
    expect(m.items.length).toBe(3);

    // tool call, then a newer assistant item: the row moves under it
    m.upsertTool({ toolCallId: 't' });
    m.appendAssistant('a2');
    expect(m.items.map((i) => i.kind)).toEqual([
      'user',
      'asst',
      'fork',
      'tool',
      'asst',
    ]);
    m.placeFork(1);
    expect(m.forkItem).toBe(fork);
    expect(m.items.map((i) => i.kind)).toEqual([
      'user',
      'asst',
      'tool',
      'asst',
      'fork',
    ]);

    // a different turn replaces the row
    m.placeFork(2);
    expect(m.forkItem).not.toBe(fork);
    expect(m.forkItem?.turn).toBe(2);
    expect(m.items.filter((i) => i.kind === 'fork').length).toBe(1);
    expect(m.items[m.items.length - 1]).toBe(m.forkItem);

    m.clearFork();
    expect(m.forkItem).toBeNull();
    expect(m.items.some((i) => i.kind === 'fork')).toBe(false);
  });

  it('addUser returns the item it created so the caller can mark it later (#62)', () => {
    const { m, events } = setup();
    const item = m.addUser('do the thing');
    expect(item.kind).toBe('user');
    expect(item.text).toBe('do the thing');
    expect(m.items[0]).toBe(item);
    const before = events.length;
    item.notSent = 'session was busy';
    m.touch(item);
    expect(events.slice(before)).toEqual(['update']);
  });

  it('userTurns lists user items in order', () => {
    const { m } = setup();
    m.addUser('one');
    m.appendAssistant('r');
    m.addUser('two');
    expect(m.userTurns().map((i) => i.text)).toEqual(['one', 'two']);
  });

  it('cutAtUserTurn(1) removes the second user turn and everything after; a later update with an old toolCallId creates a fresh tool item; returns true', () => {
    const { m, events } = setup();
    m.addUser('one');
    m.upsertTool({ toolCallId: 'old', title: 'Agent', status: 'in_progress' });
    m.appendSubagentText('old', 'x');
    m.appendAssistant('r1');
    m.placeFork(1);
    m.addUser('two');
    m.appendThought('thinking');
    m.showProcessing();
    const firstTool = m.items[1];
    events.length = 0;

    expect(m.cutAtUserTurn(1)).toBe(true);
    expect(m.items.map((i) => i.kind)).toEqual(['user', 'tool', 'asst']);
    expect(events).toContain('reset');
    expect(m.curAsst).toBeNull();
    expect(m.forkItem).toBeNull();

    m.upsertTool({ toolCallId: 'old', status: 'completed' });
    const fresh = m.items[m.items.length - 1];
    expect(fresh).not.toBe(firstTool);
    expect(fresh).toMatchObject({
      kind: 'tool',
      label: 'old',
      status: 'completed',
      sub: null,
    });
    // the subagent state went with the cut: a frame for the old parent
    // attaches to the fresh item, not the stale one
    m.appendSubagentText('old', 'y');
    expect(fresh.sub?.text).toBe('y');
    expect(firstTool.sub?.text).toBe('x');
  });

  it('cutAtUserTurn(5) with two user turns returns false but still clears the tool index', () => {
    const { m } = setup();
    m.addUser('one');
    m.upsertTool({ toolCallId: 't', title: 'Read' });
    m.appendAssistant('r');
    m.placeFork(1);
    m.showProcessing();
    m.addUser('two');
    m.showProcessing();
    const n = m.items.length;
    expect(m.cutAtUserTurn(5)).toBe(false);
    // fork row and processing item are still dropped; nothing else is
    expect(m.items.map((i) => i.kind)).toEqual([
      'user',
      'tool',
      'asst',
      'user',
    ]);
    expect(m.items.length).toBe(n - 2);
    expect(m.curAsst).toBeNull();
    expect(m.forkItem).toBeNull();
    const old = m.items[1];
    m.upsertTool({ toolCallId: 't', status: 'completed' });
    expect(m.items.length).toBe(5);
    expect(m.items[4]).not.toBe(old);
    expect(old.status).toBe('');
  });

  it('clear empties items, resets pointers and emits reset', () => {
    const { m, events } = setup();
    m.addUser('q');
    m.appendThought('t');
    m.appendAssistant('a');
    m.placeFork(1);
    m.upsertTool({ toolCallId: 't' });
    const arr = m.items;
    events.length = 0;
    m.clear();
    expect(events).toEqual(['reset']);
    expect(m.items).toBe(arr);
    expect(m.items.length).toBe(0);
    expect(m.curAsst).toBeNull();
    expect(m.forkItem).toBeNull();
    m.appendAssistant('fresh');
    expect(m.items.length).toBe(1);
    m.finishThought(); // no stale thought pointer
    expect(m.items.length).toBe(1);
  });

  it('prependItems puts stored history ahead of live items, re-keys them, keeps the array and emits reset', () => {
    const { m, events } = setup();
    m.addUser('live question');
    m.appendAssistant('live answer');
    const live = m.items.slice();

    // A stored page is built by a throwaway model, so its ids restart at 1.
    const stored = api.createTranscriptModel();
    stored.addUser('older question');
    stored.appendAssistant('older answer');
    expect(stored.items[0].id).toBe(1);

    events.length = 0;
    const arr = m.items;
    expect(m.prependItems(stored.items)).toBe(2);

    expect(events).toEqual(['reset']);
    expect(m.items).toBe(arr); // the view holds this array by reference
    expect(m.items.map((it) => it.text)).toEqual([
      'older question',
      'older answer',
      'live question',
      'live answer',
    ]);
    // Re-keyed off the live counter, so no id collides with a mounted row.
    const ids = m.items.map((it) => it.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.slice(0, 2)).not.toEqual([1, 2]);
    expect(m.items.slice(2).map((it) => it.id)).toEqual(
      live.map((it) => it.id),
    );
    // Live turn pointers are untouched, so the next chunk still joins the live answer.
    m.appendAssistant(' more');
    expect(m.items[3].text).toBe('live answer more');
    expect(m.items.length).toBe(4);
  });

  it('prependItems with nothing is a no-op that emits nothing', () => {
    const { m, events } = setup();
    m.addUser('q');
    events.length = 0;
    expect(m.prependItems([])).toBe(0);
    expect(m.prependItems(undefined as unknown as Item[])).toBe(0);
    expect(events).toEqual([]);
    expect(m.items.length).toBe(1);
  });

  describe('replayStoredPage', () => {
    // Frames in the shape the route relays: the DaemonEvent envelope with the
    // ACP update under data.update and the send time on the envelope's _meta.
    function frame(
      sessionUpdate: string,
      extra: Record<string, unknown> = {},
      ts?: number,
    ): Record<string, unknown> {
      return {
        v: 1,
        type: 'session_update',
        data: { update: { sessionUpdate, ...extra } },
        ...(ts ? { _meta: { serverTimestamp: ts } } : {}),
      };
    }
    const text = (t: string) => ({ content: { text: t } });

    function kindsInPage(): string[] {
      const here = dirname(fileURLToPath(import.meta.url));
      const transcriptJs = readFileSync(
        join(here, '..', 'public', 'modules', 'core-transcript.js'),
        'utf8',
      );
      const found = new Set<string>();
      for (const m of transcriptJs.matchAll(/su === '([a-z_]+)'/g)) found.add(m[1]);
      // Footer metadata updates carry no transcript row.
      found.delete('config_options_update');
      found.delete('config_option_update');
      return [...found].sort();
    }

    it('draws one row for every frame kind the live handler dispatches', () => {
      // Drift guard: a kind added to renderSessionUpdate must be handled here
      // too, or it silently never appears when the reader pages back.
      const kinds = kindsInPage();
      expect(kinds.length).toBeGreaterThan(0);
      for (const kind of kinds) {
        const extra =
          kind === 'plan'
            ? { entries: [{ content: 'step one', status: 'pending' }] }
            : text('x');
        const rows = api.replayStoredPage([frame(kind, extra)]);
        if (rows.length !== 1) {
          throw new Error(
            `live handler dispatches ${kind}, but the reducer drew ${rows.length} rows from it`,
          );
        }
      }
    });

    it('reduces a page to rows in the order the daemon stored them', () => {
      const rows = api.replayStoredPage([
        frame('user_message_chunk', text('first question'), 1000),
        frame('agent_thought_chunk', text('hmm'), 1500),
        frame('agent_message_chunk', text('first answer'), 2000),
        frame(
          'tool_call',
          { toolCallId: 't1', title: 'read_file', status: 'in_progress' },
          2500,
        ),
        frame(
          'plan',
          { entries: [{ content: 'step', status: 'pending' }] },
          3000,
        ),
      ]);
      expect(rows.map((r) => r.kind)).toEqual([
        'user',
        'thought',
        'asst',
        'tool',
        'plan',
      ]);
      expect(rows[0].text).toBe('first question');
      expect(rows[2].text).toBe('first answer');
    });

    it('draws the user row that the live path leaves to the local echo', () => {
      // A stored page carries no echo, so without this the reader's own half of
      // the conversation would be missing from paged history.
      const rows = api.replayStoredPage([
        frame('user_message_chunk', text('mine')),
      ]);
      expect(rows.map((r) => r.kind)).toEqual(['user']);
    });

    it('keeps the stamps the frames carry rather than the moment of the read', () => {
      const rows = api.replayStoredPage([
        frame('user_message_chunk', text('q'), 1_700_000_000_000),
      ]);
      expect(rows[0].time).toBe(1_700_000_000_000);
    });

    it('folds a thought the page ends inside, timed off the frames own stamps', () => {
      // Date.now would date a historical thought at the read and fold it to
      // <1s, which is a duration the run never had.
      const rows = api.replayStoredPage([
        frame('agent_thought_chunk', text('a '), 5_000),
        frame('agent_thought_chunk', text('b'), 64_000),
      ]);
      expect(rows.length).toBe(1);
      expect(rows[0].kind).toBe('thought');
      expect(rows[0].live).toBe(false);
      expect(rows[0].durLabel).toBe('59s');
    });

    it('nests child frames under the parent tool instead of the transcript', () => {
      // The parenting tag rides the INNER update's _meta (the envelope's own
      // _meta carries the clock), which is where the live handler reads it.
      const rows = api.replayStoredPage([
        frame('tool_call', {
          toolCallId: 'p1',
          title: 'agent',
          status: 'in_progress',
        }),
        frame('agent_message_chunk', {
          content: { text: 'child says' },
          _meta: { parentToolCallId: 'p1', subagentType: 'Explore' },
        }),
      ]);
      expect(rows.map((r) => r.kind)).toEqual(['tool']);
      expect(rows[0].sub?.text).toBe('child says');
      expect(rows[0].sub?.type).toBe('Explore');
    });

    it('draws rows from the flat page shape as well as the nested one', () => {
      // The stored page carries the update two ways and the SDK reads
      // data.update first then falls back to data itself (hydrateEvent). The
      // daemon's own transcript contract serves that flat form, so a reducer
      // that reads only data.update draws nothing from a real page.
      const flat = {
        v: 1,
        type: 'session_update',
        data: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'hello transcript' },
        },
      };
      const rows = api.replayStoredPage([
        flat,
        frame('agent_message_chunk', text('and the answer')),
      ]);
      expect(rows.map((r) => r.kind)).toEqual(['user', 'asst']);
      expect(rows[0].text).toBe('hello transcript');
    });

    it('ignores frames that are not session updates and junk it is handed', () => {
      expect(
        api.replayStoredPage([
          { v: 1, type: 'client_joined', data: {} },
          { v: 1, type: 'turn_complete', data: {} },
          { v: 1, type: 'session_update', data: {} },
          null,
          'nope',
        ]),
      ).toEqual([]);
      expect(api.replayStoredPage(undefined as unknown as unknown[])).toEqual(
        [],
      );
    });
  });

  it('item ids are unique and strictly increasing across a cut', () => {
    const { m } = setup();
    m.addUser('one');
    m.appendAssistant('a');
    m.addUser('two');
    m.appendAssistant('b');
    expect(m.cutAtUserTurn(1)).toBe(true);
    m.addUser('three');
    m.upsertTool({ toolCallId: 'x' });
    m.addSystem('s');
    const all: number[] = [];
    m.subscribe((ev) => {
      if (ev.type === 'append' && ev.item) all.push(ev.item.id);
    });
    m.appendAssistant('c');
    m.addUser('four');
    const ids = m.items.map((i) => i.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (let i = 1; i < ids.length; i++)
      expect(ids[i]).toBeGreaterThan(ids[i - 1]);
    expect(all.length).toBe(2);
    expect(all[0]).toBeGreaterThan(ids[ids.length - 3]);
  });

  it('subscribe returns an unsubscribe function', () => {
    const { m } = setup();
    const seen: string[] = [];
    const off = m.subscribe((ev) => seen.push(ev.type));
    m.addUser('a');
    off();
    m.addUser('b');
    expect(seen).toEqual(['append']);
  });

  describe('assistant image (#100)', () => {
    // A real 1x1 PNG, so the byte count is checked against Node's own decoder
    // rather than a literal that could be wrong in the same way the code is.
    const PNG =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

    it('makes one image row from the frame bytes and starts a new bubble after it', () => {
      const { m, events } = setup();
      m.appendAssistant('here is the chart:');
      m.addImage('image/png', PNG);
      m.appendAssistant('as you can see');
      expect(m.items.map((i) => i.kind)).toEqual(['asst', 'image', 'asst']);
      const img = m.items[1];
      expect(img.mime).toBe('image/png');
      expect(img.data).toBe(PNG);
      expect(img.bytes).toBe(Buffer.from(PNG, 'base64').length);
      expect(img.note).toBe('');
      // The image is its own row, so the text that follows is a second bubble.
      expect(m.curAsst).toBe(m.items[2]);
      expect(events).toEqual(['append', 'append', 'append']);
    });

    it('folds a live thought the way any other assistant frame does', () => {
      const { m, clock } = setup();
      m.appendThought('looking');
      clock.t = 2600;
      m.addImage('image/png', PNG);
      expect(m.items[0].live).toBe(false);
      expect(m.items[0].durLabel).toBe('2s');
    });

    it('lowercases the type, since the wire is not case-controlled', () => {
      const { m } = setup();
      m.addImage('IMAGE/PNG', PNG);
      expect(m.items[0].mime).toBe('image/png');
      expect(m.items[0].data).toBe(PNG);
    });

    it('opens no document for a type that could carry script', () => {
      const { m } = setup();
      m.addImage('image/svg+xml', PNG);
      const img = m.items[0];
      expect(img.data).toBeNull();
      expect(img.note).toContain('image/svg+xml');
      // The row still exists: the reader learns what arrived.
      expect(img.kind).toBe('image');
    });

    it('keeps a huge frame out of the DOM but says what it was', () => {
      const { m } = setup();
      // Just over the cap once decoded, so it is the boundary that fails.
      const big = 'A'.repeat(4 * 1024 * 1024 + 4);
      m.addImage('image/png', big);
      const img = m.items[0];
      expect(img.data).toBeNull();
      expect(img.bytes).toBe(Buffer.from(big, 'base64').length);
      expect(img.note).toContain('MB');
    });

    it('a frame with no bytes still leaves a row', () => {
      const { m } = setup();
      m.addImage('image/png', '');
      expect(m.items[0].data).toBeNull();
      expect(m.items[0].note).toContain('carried no data');
    });
  });

  describe('a user message that is an attachment (#197)', () => {
    const REF = {
      type: 'image',
      attachmentId: 'IMG_0001.jpg',
      mimeType: 'image/jpeg',
      size: 123456,
    };

    it('reads a reference block as an image part named by its id', () => {
      expect(api.userPartOf(REF)).toEqual({
        kind: 'image',
        name: 'IMG_0001.jpg',
        attachmentId: 'IMG_0001.jpg',
        mimeType: 'image/jpeg',
        size: 123456,
      });
    });

    it('reads a resource reference, and any image type it will not open, as a file', () => {
      expect(
        api.userPartOf({
          type: 'resource',
          attachmentId: 'crash.log',
          mimeType: 'text/plain',
          size: 10,
        }),
      ).toMatchObject({ kind: 'file', name: 'crash.log', size: 10 });
      // SVG is script in a blob: document on this origin: never a thumbnail.
      expect(
        api.userPartOf({
          ...REF,
          attachmentId: 'a.svg',
          mimeType: 'image/svg+xml',
        }),
      ).toMatchObject({ kind: 'file' });
    });

    it('reads inline image bytes and a resource link', () => {
      expect(
        api.userPartOf({ type: 'image', data: 'AAAA', mimeType: 'image/png' }),
      ).toMatchObject({ kind: 'image', data: 'AAAA', size: 3 });
      expect(
        api.userPartOf({
          type: 'resource_link',
          uri: 'file:///x/report.pdf',
          name: 'report.pdf',
          mimeType: 'application/pdf',
          size: 99,
        }),
      ).toMatchObject({
        kind: 'file',
        name: 'report.pdf',
        mimeType: 'application/pdf',
        size: 99,
      });
    });

    it('leaves text and junk to the text path', () => {
      expect(api.userPartOf({ text: 'hi' })).toBeNull();
      expect(api.userPartOf({ type: 'text', text: 'hi' })).toBeNull();
      expect(api.userPartOf(null)).toBeNull();
      expect(api.userPartOf({ type: 'image' })).toBeNull();
      expect(api.userPartOf('x')).toBeNull();
    });

    it('makes one user row with no text when the part comes alone', () => {
      const { m, events } = setup();
      const part = api.userPartOf(REF)!;
      const r = m.addUserPart(part, 5);
      expect(r.merged).toBe(false);
      expect(m.items.map((i) => i.kind)).toEqual(['user']);
      expect(m.items[0].text).toBe('');
      expect(m.items[0].parts).toEqual([part]);
      expect(events).toEqual(['append']);
    });

    it('adds to the user row before it, skipping the processing row, instead of opening a second bubble', () => {
      const { m, events } = setup();
      m.addUser('what is this?');
      m.showProcessing();
      const r = m.addUserPart(api.userPartOf(REF)!);
      expect(r.merged).toBe(true);
      expect(m.items.map((i) => i.kind)).toEqual(['user']);
      expect(m.items[0].text).toBe('what is this?');
      expect(m.items[0].parts).toHaveLength(1);
      // Counting user rows (fork and rewind turns) still sees one message.
      expect(m.userTurns()).toHaveLength(1);
      expect(events).toContain('update');
    });

    it('opens a new row after an answer', () => {
      const { m } = setup();
      m.addUser('first');
      m.appendAssistant('reply');
      const r = m.addUserPart(api.userPartOf(REF)!);
      expect(r.merged).toBe(false);
      expect(m.items.map((i) => i.kind)).toEqual(['user', 'asst', 'user']);
    });

    it('draws a stored page the same way: text then picture is one message', () => {
      const frame = (content: unknown) => ({
        type: 'session_update',
        data: { update: { sessionUpdate: 'user_message_chunk', content } },
      });
      const rows = api.replayStoredPage([
        frame({ text: 'look at this' }),
        frame(REF),
        frame({
          type: 'resource',
          attachmentId: 'n.txt',
          mimeType: 'text/plain',
          size: 4,
        }),
        frame(REF),
      ]);
      expect(rows.map((i) => i.kind)).toEqual(['user']);
      expect(rows[0].text).toBe('look at this');
      expect(rows[0].parts!.map((p) => p.kind)).toEqual([
        'image',
        'file',
        'image',
      ]);
    });
  });

  describe('to-do list (#65)', () => {
    const entry = (content: string, status: string) => ({
      content,
      priority: 'medium',
      status,
    });

    const plans = (m: Model) =>
      m.items.filter((i) => i.kind === 'plan').map((i) => i.id);

    it('one row per session, updated in place by the newest frame', () => {
      const { m, events } = setup();
      m.addUser('go');
      m.setPlan([entry('a', 'pending'), entry('b', 'pending')]);
      const first = m.planItem;
      expect(first!.kind).toBe('plan');
      m.setPlan([entry('a', 'completed'), entry('b', 'in_progress')]);
      // The daemon re-emits the whole list on every change: one append, then
      // updates only.
      expect(events).toEqual(['append', 'append', 'update']);
      expect(m.planItem).toBe(first);
      expect(plans(m)).toHaveLength(1);
      expect(first!.open).toEqual([{ text: 'b', status: 'in_progress' }]);
      expect(first!.done).toBe(1);
      expect(first!.total).toBe(2);
    });

    it('completed entries leave the list and are counted, not dropped silently', () => {
      const { m } = setup();
      m.setPlan([
        entry('a', 'pending'),
        entry('b', 'pending'),
        entry('c', 'pending'),
      ]);
      m.setPlan([
        entry('a', 'completed'),
        entry('b', 'completed'),
        entry('c', 'pending'),
      ]);
      const p = m.planItem;
      expect(p!.open.map((e) => e.text)).toEqual(['c']);
      expect([p!.done, p!.total]).toEqual([2, 3]);
    });

    it('a failed entry stays on screen, since dropping it hides the news', () => {
      const { m } = setup();
      m.setPlan([entry('a', 'failed'), entry('b', 'completed')]);
      const p = m.planItem;
      expect(p!.open).toEqual([{ text: 'a', status: 'failed' }]);
      expect([p!.done, p!.total]).toEqual([1, 2]);
    });

    it('a frame with nothing usable leaves no row at all', () => {
      const { m } = setup();
      m.setPlan([]);
      m.setPlan(undefined as unknown as []);
      m.setPlan([null, { content: '', status: 'pending' }] as unknown as []);
      expect(m.items).toEqual([]);
      expect(m.planItem).toBe(null);
    });

    it('a blank entry is not counted, so the total stays what is readable', () => {
      const { m } = setup();
      m.setPlan([entry('a', 'pending'), { status: 'pending' } as unknown]);
      const p = m.planItem;
      expect(p!.open.map((e) => e.text)).toEqual(['a']);
      expect([p!.done, p!.total]).toEqual([0, 1]);
    });

    it('the row keeps its place while the transcript grows around it', () => {
      const { m } = setup();
      m.addUser('one');
      m.setPlan([entry('a', 'pending')]);
      const first = m.planItem;
      const place = m.items.indexOf(first!);
      for (let k = 0; k < 20; k++) {
        m.appendAssistant(`chunk ${k}`);
        m.upsertTool({ toolCallId: `t${k}`, title: 'x', status: 'completed' });
      }
      m.setPlan([entry('a', 'completed'), entry('b', 'pending')]);
      expect(m.planItem).toBe(first);
      expect(m.items.indexOf(first!)).toBe(place);
      expect(m.items.filter((i) => i.kind === 'plan')).toHaveLength(1);
    });

    it('clear drops the row and a later frame starts a fresh one', () => {
      const { m } = setup();
      m.setPlan([entry('a', 'pending')]);
      const first = m.planItem;
      m.clear();
      expect(m.planItem).toBe(null);
      m.setPlan([entry('z', 'pending')]);
      expect(m.planItem).not.toBe(first);
      expect(plans(m)).toHaveLength(1);
    });

    it('a rewind that never reached the row keeps updating that row', () => {
      const { m } = setup();
      m.addUser('one');
      m.setPlan([entry('a', 'pending')]);
      const first = m.planItem;
      m.addUser('two');
      expect(m.cutAtUserTurn(1)).toBe(true);
      expect(m.planItem).toBe(first);
      m.setPlan([entry('a', 'completed'), entry('b', 'pending')]);
      // Without the pointer the next frame would push a second row under it.
      expect(plans(m)).toHaveLength(1);
      expect(m.planItem!.open.map((e) => e.text)).toEqual(['b']);
    });

    it('a rewind that drops the row lets the next frame start a fresh one', () => {
      const { m } = setup();
      m.addUser('one');
      m.setPlan([entry('a', 'pending')]);
      const first = m.planItem;
      m.addUser('two');
      expect(m.cutAtUserTurn(0)).toBe(true);
      expect(m.planItem).toBe(null);
      m.setPlan([entry('z', 'pending')]);
      expect(plans(m)).toHaveLength(1);
      expect(m.planItem!.id).not.toBe(first!.id);
    });
  });

  describe('a throwing subscriber', () => {
    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    });

    // Listener errors are reported (reportError, else console.error), never
    // thrown into the mutation that triggered them.
    function throwOnce(m: Model): void {
      let armed = true;
      m.subscribe(() => {
        if (armed) {
          armed = false;
          throw new Error('view render bug');
        }
      });
    }
    function quietReports(): ReturnType<typeof vi.fn> {
      vi.stubGlobal('reportError', undefined);
      const spy = vi.fn();
      vi.spyOn(console, 'error').mockImplementation(spy);
      return spy;
    }

    it('does not stop the next assistant chunk from coalescing into the same item', () => {
      const reported = quietReports();
      const { m } = setup();
      throwOnce(m);
      m.appendAssistant('he');
      m.appendAssistant('llo');
      expect(m.items.length).toBe(1);
      expect(m.items[0].text).toBe('hello');
      expect(m.curAsst).toBe(m.items[0]);
      expect(reported).toHaveBeenCalledTimes(1);
    });

    it('does not orphan a live thought: finishThought still folds it', () => {
      quietReports();
      const { m } = setup();
      throwOnce(m);
      m.appendThought('pondering');
      m.appendAssistant('answer');
      expect(m.items.map((i) => i.kind)).toEqual(['thought', 'asst']);
      expect(m.items[0].live).toBe(false);
      expect(m.items[0].durLabel).toBe('<1s');
    });

    it('does not leave the processing or fork row uncleareable', () => {
      quietReports();
      const { m } = setup();
      throwOnce(m);
      m.showProcessing();
      m.hideProcessing();
      expect(m.items.length).toBe(0);

      const { m: m2 } = setup();
      m2.appendAssistant('a');
      throwOnce(m2);
      m2.placeFork(1);
      expect(m2.forkItem).not.toBeNull();
      m2.clearFork();
      expect(m2.items.some((i) => i.kind === 'fork')).toBe(false);
    });

    it('does not stop other subscribers from receiving the event', () => {
      const reported = quietReports();
      const { m } = setup();
      const seen: string[] = [];
      m.subscribe(() => {
        throw new Error('first listener fails');
      });
      m.subscribe((ev) => seen.push(ev.type));
      m.addUser('hi');
      expect(seen).toEqual(['append']);
      expect(reported).toHaveBeenCalledTimes(1);
    });

    it('reports through reportError when the host provides it', () => {
      const reportError = vi.fn();
      vi.stubGlobal('reportError', reportError);
      const { m } = setup();
      const boom = new Error('boom');
      m.subscribe(() => {
        throw boom;
      });
      m.addUser('hi');
      expect(reportError).toHaveBeenCalledWith(boom);
    });
  });

  describe('cancelled tool call resolution (#249)', () => {
    it('resolves _meta.toolStatus = cancelled, preparationDiscarded, and toolLifecycle.outcome = cancelled as cancelled despite wire status failed', () => {
      const { m } = setup();

      // 1. Live lifecycle cancelled frame followed by wire status: 'failed'
      m.upsertTool({
        sessionUpdate: 'tool_call',
        toolCallId: 't_life',
        title: 'Run shell',
        status: 'in_progress',
      });
      m.upsertTool({
        sessionUpdate: 'tool_call_update',
        toolCallId: 't_life',
        _meta: {
          toolLifecycle: {
            phase: 'ended',
            outcome: 'cancelled',
            executionStatus: 'cancelled',
          },
        },
      });
      expect(m.items[0].status).toBe('cancelled');
      m.upsertTool({
        sessionUpdate: 'tool_call_update',
        toolCallId: 't_life',
        status: 'failed',
      });
      expect(m.items[0].status).toBe('cancelled');

      // 2. Replay/live terminal update carrying _meta.toolStatus = 'cancelled'
      m.upsertTool({
        sessionUpdate: 'tool_call',
        toolCallId: 't_meta',
        title: 'Write file',
        status: 'pending',
      });
      m.upsertTool({
        sessionUpdate: 'tool_call_update',
        toolCallId: 't_meta',
        status: 'failed',
        _meta: { toolName: 'write_file', toolStatus: 'cancelled' },
      });
      expect(m.items[1].status).toBe('cancelled');

      // 3. Discarded preparation frame carrying _meta.preparationDiscarded = true
      m.upsertTool({
        sessionUpdate: 'tool_call',
        toolCallId: 't_prep',
        title: 'Read file',
        status: 'pending',
      });
      m.upsertTool({
        sessionUpdate: 'tool_call_update',
        toolCallId: 't_prep',
        status: 'failed',
        _meta: { phase: 'preparing', preparationDiscarded: true },
      });
      expect(m.items[2].status).toBe('cancelled');
    });

    it('resolves subagent tool cancellation and lifecycle outcomes via toolStatusOf', () => {
      const { m } = setup();
      m.upsertTool({ toolCallId: 'p', title: 'Agent', status: 'in_progress' });
      m.upsertSubagentTool(
        {
          toolCallId: 'sub_1',
          title: 'Grep',
          status: 'failed',
          _meta: { toolStatus: 'cancelled' },
        },
        'p',
      );
      expect(m.items[0].sub?.tools[0]?.status).toBe('cancelled');
    });

    it('clears orphanSubs on clear() and cutAtUserTurn() (#477)', () => {
      const m = api.createTranscriptModel({ keepOrphans: true });
      m.appendSubagentText('p_orphan', 'stale orphan text');
      expect(m.heldSubagents()).toHaveLength(1);
      m.clear();
      expect(m.heldSubagents()).toHaveLength(0);
      m.upsertTool({
        toolCallId: 'p_orphan',
        title: 'Agent',
        status: 'in_progress',
      });
      expect(m.items[0].sub).toBeNull();
    });

    it('tags subagents settled by settleAllSubagents() with settledBySweep = true while explicit tool_call_update sets settledBySweep = false', () => {
      const { m } = setup();
      m.upsertTool({
        toolCallId: 'bg_sub',
        title: 'Agent',
        status: 'completed',
      });
      m.appendSubagentText('bg_sub', 'background agent still running');
      expect(m.items[0].sub?.done).toBe(false);
      expect(m.items[0].sub?.settledBySweep).toBe(false);

      m.settleAllSubagents();
      expect(m.items[0].sub?.done).toBe(true);
      expect(m.items[0].sub?.settledBySweep).toBe(true);

      // Explicit terminal tool_call_update marks settledBySweep = false
      m.upsertTool({
        toolCallId: 'fg_sub',
        title: 'Agent',
        status: 'in_progress',
      });
      m.appendSubagentText('fg_sub', 'foreground agent');
      m.upsertTool({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'fg_sub',
        status: 'completed',
      });
      expect(m.items[1].sub?.done).toBe(true);
      expect(m.items[1].sub?.settledBySweep).toBe(false);
    });
  });

  describe('thought and tool server timestamps (#268)', () => {
    it('appendThought keeps the opening timestamp across chunks and after finishThought', () => {
      const { m, clock } = setup();
      m.appendThought('step 1 ', 1_700_000_000_000);
      m.appendThought('step 2', 1_700_000_005_000);
      const thought = m.items[0];
      expect(thought.live).toBe(true);
      expect(thought.time).toBe(1_700_000_000_000);
      clock.t = 4_000;
      m.finishThought();
      expect(thought.live).toBe(false);
      expect(thought.durLabel).toBe('3s');
      expect(thought.time).toBe(1_700_000_000_000);
    });

    it('appendThought adopts a later chunk timestamp when opened without one, and leaves unstamped thoughts undefined', () => {
      const { m } = setup();
      m.appendThought('no clock ');
      expect(m.items[0].time).toBeUndefined();
      m.appendThought('now clocked', 1_700_000_002_000);
      expect(m.items[0].time).toBe(1_700_000_002_000);
      m.appendThought(' later', 1_700_000_009_000);
      expect(m.items[0].time).toBe(1_700_000_002_000);
      m.finishThought();

      m.appendThought('synthetic', Number.NaN);
      expect(m.items[1].time).toBeUndefined();
      m.finishThought();
      expect(m.items[1].time).toBeUndefined();
    });

    it('upsertTool preserves the earliest start timestamp across updates and omits missing timestamps', () => {
      const { m } = setup();
      m.upsertTool(
        { toolCallId: 't1', title: 'Read file', status: 'in_progress' },
        1_700_000_010_000,
      );
      m.upsertTool(
        { toolCallId: 't1', status: 'completed' },
        1_700_000_018_000,
      );
      expect(m.items[0].time).toBe(1_700_000_010_000);

      // Out-of-order frames: earlier start timestamp replaces later update timestamp.
      m.upsertTool(
        { toolCallId: 't2', status: 'completed' },
        1_700_000_030_000,
      );
      m.upsertTool(
        { toolCallId: 't2', title: 'Grep', status: 'in_progress' },
        1_700_000_022_000,
      );
      expect(m.items[1].time).toBe(1_700_000_022_000);

      // Synthetic tool call with no timestamp leaves time undefined.
      m.upsertTool({ toolCallId: 't3', title: 'Bare', status: 'completed' });
      expect(m.items[2].time).toBeUndefined();
    });

    it('records subagent thoughts, text spans, and child tool timestamps across live and replay (#274)', () => {
      const m = api.createTranscriptModel({ now: () => 5000 });
      m.upsertTool(
        { toolCallId: 'parent-1', title: 'Agent', status: 'in_progress' },
        1_700_000_000_000,
      );
      m.setSubagentType('parent-1', 'Explore');
      m.appendSubagentThought('parent-1', 'first ', 1_700_000_001_000);
      m.appendSubagentThought('parent-1', 'thought', 1_700_000_002_000);
      expect(m.items[0].sub?.thinking).toBe(true);
      expect(m.items[0].sub?.thoughts).toEqual([
        {
          text: 'first thought',
          textAt: 0,
          toolIdx: 0,
          time: 1_700_000_001_000,
          streaming: true,
        },
      ]);

      m.appendSubagentText('parent-1', 'found routes', 1_700_000_003_000);
      expect(m.items[0].sub?.thinking).toBe(false);
      expect(m.items[0].sub?.thoughts?.[0]?.streaming).toBe(false);
      expect(m.items[0].sub?.textSpans).toEqual([
        {
          from: 0,
          to: 12,
          toolIdx: 0,
          thoughtIdx: 1,
          time: 1_700_000_003_000,
        },
      ]);

      m.upsertSubagentTool(
        {
          toolCallId: 'child-t1',
          title: 'Read server.ts',
          status: 'in_progress',
        },
        'parent-1',
        1_700_000_005_000,
      );
      m.upsertSubagentTool(
        { toolCallId: 'child-t1', status: 'completed' },
        'parent-1',
        1_700_000_009_000,
      );
      expect(m.items[0].sub?.tools[0]).toMatchObject({
        id: 'child-t1',
        label: 'Read server.ts',
        status: 'completed',
        textAt: 12,
        time: 1_700_000_005_000,
      });

      const replayed = api.replayStoredPage([
        {
          type: 'session_update',
          _meta: { serverTimestamp: 1_700_000_100_000 },
          data: {
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'parent-r',
              title: 'Agent',
              status: 'in_progress',
            },
          },
        },
        {
          type: 'session_update',
          _meta: { serverTimestamp: 1_700_000_102_000 },
          data: {
            update: {
              sessionUpdate: 'agent_thought_chunk',
              content: { text: 'analyzing' },
              _meta: { parentToolCallId: 'parent-r', subagentType: 'Explore' },
            },
          },
        },
        {
          type: 'session_update',
          _meta: { serverTimestamp: 1_700_000_106_000 },
          data: {
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'child-r1',
              title: 'Grep',
              status: 'completed',
              _meta: { parentToolCallId: 'parent-r', subagentType: 'Explore' },
            },
          },
        },
      ]);
      expect(replayed[0].sub?.thoughts).toEqual([
        {
          text: 'analyzing',
          textAt: 0,
          toolIdx: 0,
          time: 1_700_000_102_000,
          streaming: false,
        },
      ]);
      expect(replayed[0].sub?.tools[0]?.time).toBe(1_700_000_106_000);
    });
  });

  describe('unsettled subagent tracking (#136)', () => {
    it('settleAllSubagents and failTurn touch only unsettled subagents rather than sweeping every tool in toolIndex', () => {
      const { m, events } = setup();
      for (let i = 0; i < 6_000; i++) {
        m.upsertTool({
          toolCallId: `plain-${i}`,
          title: 'Read',
          status: 'completed',
        });
      }
      // Plant two subagents: one already finished, one still unsettled.
      m.upsertTool({
        toolCallId: 'sub-finished',
        title: 'Agent',
        status: 'in_progress',
      });
      m.appendSubagentText('sub-finished', 'done early');
      m.finishSubagent('sub-finished', 'completed');

      m.upsertTool({
        toolCallId: 'sub-open',
        title: 'Agent',
        status: 'in_progress',
      });
      m.appendSubagentText('sub-open', 'still running');

      events.length = 0;
      const t0 = performance.now();
      m.settleAllSubagents();
      for (let turn = 0; turn < 2_000; turn++) {
        m.settleAllSubagents();
      }
      const elapsedMs = performance.now() - t0;

      // Only the single unsettled subagent emitted an update across 2,001 sweeps.
      expect(events).toEqual(['update']);
      const openItem = m.items.find((it) => it.toolCallId === 'sub-open');
      expect(openItem?.sub).toMatchObject({
        done: true,
        failed: false,
        settledBySweep: true,
      });
      expect(elapsedMs).toBeLessThan(100);

      // Verify failTurn settles a newly opened subagent (including orphan-adopted).
      const orphanModel = api.createTranscriptModel({ keepOrphans: true });
      orphanModel.appendSubagentText('sub-orphan', 'before parent');
      orphanModel.upsertTool({
        toolCallId: 'sub-orphan',
        title: 'Agent',
        status: 'in_progress',
      });
      orphanModel.failTurn('stream dropped', 'err-1');
      expect(orphanModel.items[0]?.sub).toMatchObject({
        done: true,
        failed: true,
      });
    });
  });

  describe('O(1) itemSet membership for upsertTool (#137)', () => {
    it('keeps itemSet synchronized across push, detach, placeFork, cutAtUserTurn, prependItems, and clear', () => {
      const { m } = setup();
      m.addUser('u1');
      m.upsertTool({ toolCallId: 't1', title: 'Read', status: 'in_progress' });
      m.appendAssistant('a1');
      m.placeFork(1);

      m.addUser('u2');
      m.upsertTool({ toolCallId: 't2', title: 'Edit', status: 'in_progress' });
      m.appendAssistant('a2');
      m.placeFork(2);

      // Truncate turn 2: t2 must be dropped and re-addable under the same id.
      expect(m.cutAtUserTurn(1)).toBe(true);
      expect(m.items.some((i) => i.toolCallId === 't2')).toBe(false);
      m.upsertTool({
        toolCallId: 't2',
        title: 'Edit retry',
        status: 'completed',
      });
      expect(m.items.filter((i) => i.toolCallId === 't2')).toHaveLength(1);

      // Adopt a nameless live tool update across prependItems, then update it again.
      m.clear();
      expect(m.items).toHaveLength(0);
      m.upsertTool({ toolCallId: 'split-tool', status: 'completed' });
      const olderPage = api.replayStoredPage([
        {
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text: 'earlier' },
            },
          },
        },
        {
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'split-tool',
              title: 'Bash',
              status: 'in_progress',
            },
          },
        },
      ]);
      m.prependItems(olderPage);
      m.upsertTool({
        toolCallId: 'split-tool',
        rawOutput: 'done',
        status: 'completed',
      });
      expect(m.items.filter((i) => i.toolCallId === 'split-tool')).toHaveLength(
        1,
      );
      expect(m.items.find((i) => i.toolCallId === 'split-tool')?.label).toBe(
        'Bash',
      );
    });

    it('upserts 10,000 distinct tools and 10,000 updates in linear time (#137)', () => {
      const { m } = setup();
      const t0 = performance.now();
      for (let i = 0; i < 10_000; i++) {
        m.upsertTool({
          toolCallId: `tool-${i}`,
          title: 'Read',
          status: 'in_progress',
        });
        m.upsertTool({
          toolCallId: `tool-${i}`,
          status: 'completed',
        });
      }
      const elapsedMs = performance.now() - t0;
      expect(m.items).toHaveLength(10_000);
      expect(elapsedMs).toBeLessThan(500);
    });
  });
});
