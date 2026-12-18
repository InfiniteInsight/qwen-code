/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  applyConfigOptionUpdateToDaemonState,
  readDaemonModels,
  readDaemonModes,
  readDaemonReasoningEffort,
  resolveDaemonModelArg,
} from './daemon-session-state.js';

const STATE = {
  models: {
    currentModelId: 'flint(openai)',
    availableModels: [
      { modelId: 'flint(openai)', name: 'flint', description: 'local' },
      { modelId: 'qwen3-coder(openai)', name: 'qwen3-coder' },
      { modelId: 'qwen3-coder(qwen-oauth)', name: 'qwen3-coder' },
      { nope: true },
    ],
  },
  modes: {
    currentModeId: 'default',
    availableModes: [
      { id: 'default', name: 'Default' },
      { id: 'yolo', name: 'YOLO' },
      7,
    ],
  },
};

describe('readDaemonModels', () => {
  it('reads the current id and the usable entries', () => {
    const m = readDaemonModels(STATE);
    expect(m.currentModelId).toBe('flint(openai)');
    expect(m.availableModels.map((x) => x.modelId)).toEqual([
      'flint(openai)',
      'qwen3-coder(openai)',
      'qwen3-coder(qwen-oauth)',
    ]);
    expect(m.availableModels[0]).toMatchObject({
      name: 'flint',
      description: 'local',
    });
  });

  it('is empty for missing or malformed state', () => {
    for (const s of [undefined, null, {}, { models: 'x' }, { models: {} }]) {
      const m = readDaemonModels(s as never);
      expect(m.currentModelId).toBeUndefined();
      expect(m.availableModels).toEqual([]);
    }
  });
});

describe('readDaemonModes', () => {
  it('reads the current id and the usable entries', () => {
    const m = readDaemonModes(STATE);
    expect(m.currentModeId).toBe('default');
    expect(m.availableModes.map((x) => x.id)).toEqual(['default', 'yolo']);
  });

  it('is empty for missing state', () => {
    expect(readDaemonModes(undefined).currentModeId).toBeUndefined();
    expect(readDaemonModes({}).availableModes).toEqual([]);
  });
});

describe('resolveDaemonModelArg', () => {
  const { availableModels } = readDaemonModels(STATE);

  it('matches a full id exactly', () => {
    expect(resolveDaemonModelArg(availableModels, 'flint(openai)')).toEqual({
      kind: 'ok',
      modelId: 'flint(openai)',
    });
  });

  it('matches a bare name when it is unique', () => {
    expect(resolveDaemonModelArg(availableModels, 'flint')).toEqual({
      kind: 'ok',
      modelId: 'flint(openai)',
    });
  });

  it('reports an ambiguous bare name', () => {
    const r = resolveDaemonModelArg(availableModels, 'qwen3-coder');
    expect(r.kind).toBe('ambiguous');
  });

  it('reports an unknown model', () => {
    expect(resolveDaemonModelArg(availableModels, 'nope').kind).toBe('unknown');
  });
});

describe('readDaemonReasoningEffort', () => {
  it('reads currentValue when reasoning_effort is present in configOptions', () => {
    expect(
      readDaemonReasoningEffort({
        configOptions: [
          { id: 'other_opt', currentValue: 'foo' },
          { id: 'reasoning_effort', currentValue: 'high' },
        ],
      }),
    ).toBe('high');
  });

  it('returns undefined across empty, missing, or malformed configOptions', () => {
    for (const s of [
      undefined,
      null,
      {},
      { configOptions: 'invalid' },
      { configOptions: [] },
      { configOptions: [null, 42, { id: 'other', currentValue: 'low' }] },
      { configOptions: [{ id: 'reasoning_effort', currentValue: '' }] },
      { configOptions: [{ id: 'reasoning_effort', currentValue: 123 }] },
    ]) {
      expect(readDaemonReasoningEffort(s as never)).toBeUndefined();
    }
  });
});

describe('applyConfigOptionUpdateToDaemonState', () => {
  it('replaces configOptions and models from _meta["qwen.models"] on config_option_update', () => {
    const state: { models?: unknown; configOptions?: unknown } = {
      models: {
        currentModelId: 'flint(openai)',
        availableModels: [{ modelId: 'flint(openai)', name: 'flint' }],
      },
      configOptions: [],
    };
    const nextModels = {
      currentModelId: 'flint(openai)',
      availableModels: [
        { modelId: 'flint(openai)', name: 'flint' },
        {
          modelId: 'nemo-chonk-nano-95b(openai)',
          name: 'NemoChonk',
          _meta: { contextLimit: 1048576 },
        },
      ],
    };
    const nextConfigOptions = [
      {
        id: 'model',
        category: 'model',
        type: 'select',
        currentValue: 'flint(openai)',
        options: [
          { value: 'flint(openai)', name: 'flint' },
          { value: 'nemo-chonk-nano-95b(openai)', name: 'NemoChonk' },
        ],
      },
    ];

    expect(
      applyConfigOptionUpdateToDaemonState(state, {
        sessionUpdate: 'config_option_update',
        configOptions: nextConfigOptions,
        _meta: { 'qwen.models': nextModels },
      }),
    ).toBe(true);

    expect(state.configOptions).toEqual(nextConfigOptions);
    const { availableModels } = readDaemonModels(state);
    expect(
      resolveDaemonModelArg(availableModels, 'nemo-chonk-nano-95b'),
    ).toEqual({
      kind: 'ok',
      modelId: 'nemo-chonk-nano-95b(openai)',
    });
  });

  it('derives availableModels from the model config option when _meta is absent and preserves existing _meta', () => {
    const state: { models?: unknown; configOptions?: unknown } = {
      models: {
        currentModelId: 'flint(openai)',
        availableModels: [
          {
            modelId: 'flint(openai)',
            name: 'flint',
            _meta: { contextLimit: 262144 },
          },
        ],
      },
    };
    expect(
      applyConfigOptionUpdateToDaemonState(state, {
        sessionUpdate: 'config_option_update',
        configOptions: [
          {
            id: 'model',
            category: 'model',
            type: 'select',
            currentValue: 'flint(openai)',
            options: [
              { value: 'flint(openai)', name: 'flint', description: 'fast' },
              {
                value: 'nemo-chonk-nano-95b(openai)',
                name: 'NemoChonk',
                description: '1M',
              },
            ],
          },
        ],
      }),
    ).toBe(true);

    const models = state.models as {
      currentModelId: string;
      availableModels: Array<Record<string, unknown>>;
    };
    expect(models.availableModels).toEqual([
      {
        modelId: 'flint(openai)',
        name: 'flint',
        description: 'fast',
        _meta: { contextLimit: 262144 },
      },
      {
        modelId: 'nemo-chonk-nano-95b(openai)',
        name: 'NemoChonk',
        description: '1M',
      },
    ]);
  });

  it('ignores unrelated session updates', () => {
    const state = { models: STATE.models };
    expect(
      applyConfigOptionUpdateToDaemonState(state, {
        sessionUpdate: 'agent_message_chunk',
      }),
    ).toBe(false);
    expect(state.models).toBe(STATE.models);
  });
});
