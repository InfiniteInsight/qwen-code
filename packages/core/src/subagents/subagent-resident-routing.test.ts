/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SubagentManager } from './subagent-manager.js';
import type { SubagentConfig } from './types.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { AuthType } from '../core/contentGenerator.js';
import { clearResidentModelProbeCache } from '../models/resident-model-probe.js';
import { TOOL_REGISTRY_REBUILT } from '../tools/agent/agent.js';
import type { Config } from '../config/config.js';
import type { ToolRegistry } from '../tools/tool-registry.js';

const mockAgentHeadlessCreate = vi.hoisted(() => vi.fn());
vi.mock('../agents/runtime/agent-headless.js', () => ({
  AgentHeadless: { create: mockAgentHeadlessCreate },
  ContextState: class {},
}));

const mockCreateContentGenerator = vi.hoisted(() => vi.fn());
vi.mock('../core/contentGenerator.js', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('../core/contentGenerator.js')>();
  return {
    ...original,
    createContentGenerator: mockCreateContentGenerator,
  };
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeTestSubagent(
  overrides: Partial<SubagentConfig> = {},
): SubagentConfig {
  return {
    name: 'Explore',
    description: 'Explore codebase',
    systemPrompt: 'Explore the repo.',
    level: 'builtin',
    isBuiltin: true,
    model: 'qwen-small',
    ...overrides,
  };
}

function makeConfiguredBase(opts: {
  parentModel: string;
  parentBaseUrl: string;
  preferResidentModel: boolean;
  models: Array<{
    id: string;
    baseUrl: string;
    fastOnly?: boolean;
    visionOnly?: boolean;
    voiceOnly?: boolean;
    imageOnly?: boolean;
    realtimeOnly?: boolean;
    capabilities?: {
      reasoning?: {
        thinking: true;
        efforts: Array<'low' | 'medium' | 'high'>;
        disableField: 'reasoning_effort';
      };
    };
  }>;
}): Config {
  const config = makeFakeConfig({
    model: opts.parentModel,
    authType: AuthType.USE_OPENAI,
    modelProvidersConfig: {
      [AuthType.USE_OPENAI]: opts.models.map((m) => ({
        id: m.id,
        name: m.id,
        baseUrl: m.baseUrl,
        fastOnly: m.fastOnly,
        visionOnly: m.visionOnly,
        voiceOnly: m.voiceOnly,
        imageOnly: m.imageOnly,
        realtimeOnly: m.realtimeOnly,
        capabilities: m.capabilities,
      })),
    },
    agents: {
      preferResidentModel: opts.preferResidentModel,
    },
  });

  // Populate parent content generator config + stub tool registry to avoid
  // initializing full MCP / filesystem tooling during headless creation.
  vi.spyOn(config, 'getContentGeneratorConfig').mockReturnValue({
    model: opts.parentModel,
    authType: AuthType.USE_OPENAI,
    baseUrl: opts.parentBaseUrl,
    apiKey: 'test-key',
  });
  vi.spyOn(config, 'getModel').mockReturnValue(opts.parentModel);

  const mockToolRegistry = {
    getAllTools: vi.fn().mockReturnValue([]),
    stop: vi.fn().mockResolvedValue(undefined),
  } as unknown as ToolRegistry;
  vi.spyOn(config, 'getToolRegistry').mockReturnValue(mockToolRegistry);
  // Stamp TOOL_REGISTRY_REBUILT so buildSubagentContextOverride doesn't try to
  // spin up a real ToolRegistry with filesystem tools.
  (config as unknown as Record<symbol, boolean>)[TOOL_REGISTRY_REBUILT] = true;

  return config;
}

describe('Config.setAgentsModelSettings', () => {
  it('updates exploreModel, modelGrades, allowedGrades, preferResidentModel while preserving runtime fields and notifying listeners', async () => {
    const config = makeFakeConfig({
      agents: {
        builtin: { exploreModel: 'inherit' },
        modelGrades: { small: 'qwen-small' },
        allowedGrades: ['small'],
        preferResidentModel: false,
        maxParallelAgents: 4,
        maxParallelAgentsByModel: { 'qwen-large': 2 },
        defaultBackground: false,
        displayMode: 'tmux',
        arena: {
          worktreeBaseDir: '/tmp/arena',
          preserveArtifacts: true,
        },
      },
    });

    const manager = new SubagentManager(config);
    // Bind our manager onto config so setAgentsModelSettings notifies it.
    (
      config as unknown as { subagentManager: SubagentManager }
    ).subagentManager = manager;

    const listener = vi.fn();
    manager.addChangeListener(listener);

    // Updating exploreModel + preferResidentModel only should NOT notify grade listeners.
    config.setAgentsModelSettings({
      builtin: { exploreModel: 'fast' },
      modelGrades: { small: 'qwen-small' },
      allowedGrades: ['small'],
      preferResidentModel: true,
    });
    expect(listener).not.toHaveBeenCalled();
    expect(config.getAgentsSettings()).toEqual({
      builtin: { exploreModel: 'fast' },
      modelGrades: { small: 'qwen-small' },
      allowedGrades: ['small'],
      preferResidentModel: true,
      maxParallelAgents: 4,
      maxParallelAgentsByModel: { 'qwen-large': 2 },
      defaultBackground: false,
      displayMode: 'tmux',
      arena: {
        worktreeBaseDir: '/tmp/arena',
        preserveArtifacts: true,
      },
    });
    expect((await manager.loadSubagent('Explore', 'builtin'))?.model).toBe(
      'fast',
    );

    // Changing modelGrades or allowedGrades notifies listeners and updates available grades.
    config.setAgentsModelSettings({
      builtin: { exploreModel: 'fast' },
      modelGrades: { small: 'qwen-small', big: 'qwen-large' },
      allowedGrades: ['small', 'big'],
      preferResidentModel: true,
    });
    expect(listener).toHaveBeenCalledTimes(1);
    expect([...manager.getAvailableModelGrades().entries()]).toEqual([
      ['small', 'qwen-small'],
      ['big', 'qwen-large'],
    ]);

    // Clearing settings removes routing fields while still preserving runtime fields.
    config.setAgentsModelSettings(undefined);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(config.getAgentsSettings().builtin).toBeUndefined();
    expect(config.getAgentsSettings().modelGrades).toBeUndefined();
    expect(config.getAgentsSettings().allowedGrades).toBeUndefined();
    expect(config.getAgentsSettings().preferResidentModel).toBeUndefined();
    expect(config.getAgentsSettings().maxParallelAgents).toBe(4);
    expect(config.getAgentsSettings().arena).toEqual({
      worktreeBaseDir: '/tmp/arena',
      preserveArtifacts: true,
    });
  });
});

describe('SubagentManager resident-model-aware routing', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    clearResidentModelProbeCache();
    mockAgentHeadlessCreate.mockReset();
    mockAgentHeadlessCreate.mockResolvedValue({
      getCore: () => ({ subagentId: 'test-subagent' }),
    });
    mockCreateContentGenerator.mockReset();
    mockCreateContentGenerator.mockResolvedValue({
      generateContent: vi.fn(),
    });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    clearResidentModelProbeCache();
    vi.restoreAllMocks();
  });

  it('keeps requested non-resident model without probing when preferResidentModel is false', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    globalThis.fetch = fetchMock;

    const base = makeConfiguredBase({
      parentModel: 'qwen-large',
      parentBaseUrl: 'http://lovelace:8090/v1',
      preferResidentModel: false,
      models: [
        { id: 'qwen-large', baseUrl: 'http://lovelace:8090/v1' },
        { id: 'qwen-small', baseUrl: 'http://lovelace:8090/v1' },
      ],
    });
    const manager = new SubagentManager(base);

    await manager.createAgentHeadless(makeTestSubagent(), base);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockCreateContentGenerator).toHaveBeenCalledTimes(1);
    const call = mockAgentHeadlessCreate.mock.calls[0]!;
    expect(call[3]).toMatchObject({ model: 'qwen-small' });
    expect(call[8]?.contentGeneratorConfig?.model).toBe('qwen-small');
  });

  it('keeps requested model when preferResidentModel is true but server is not llama-swap', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        object: 'list',
        data: [
          { id: 'qwen-large', object: 'model' },
          { id: 'qwen-small', object: 'model' },
        ],
      }),
    );
    globalThis.fetch = fetchMock;

    const base = makeConfiguredBase({
      parentModel: 'qwen-large',
      parentBaseUrl: 'http://lovelace:9091/v1',
      preferResidentModel: true,
      models: [
        { id: 'qwen-large', baseUrl: 'http://lovelace:9091/v1' },
        { id: 'qwen-small', baseUrl: 'http://lovelace:9091/v1' },
      ],
    });
    const manager = new SubagentManager(base);

    await manager.createAgentHeadless(makeTestSubagent(), base);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const call = mockAgentHeadlessCreate.mock.calls[0]!;
    expect(call[3]).toMatchObject({ model: 'qwen-small' });
    expect(call[8]?.contentGeneratorConfig?.model).toBe('qwen-small');
  });

  it('keeps requested model when llama-swap reports the requested model is already loaded', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        object: 'list',
        data: [
          { id: 'qwen-large', status: { value: 'unloaded' } },
          { id: 'qwen-small', status: { value: 'loaded' } },
        ],
      }),
    );
    globalThis.fetch = fetchMock;

    const base = makeConfiguredBase({
      parentModel: 'qwen-large',
      parentBaseUrl: 'http://lovelace:8090/v1',
      preferResidentModel: true,
      models: [
        { id: 'qwen-large', baseUrl: 'http://lovelace:8090/v1' },
        { id: 'qwen-small', baseUrl: 'http://lovelace:8090/v1' },
      ],
    });
    const manager = new SubagentManager(base);

    await manager.createAgentHeadless(makeTestSubagent(), base);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const call = mockAgentHeadlessCreate.mock.calls[0]!;
    expect(call[3]).toMatchObject({ model: 'qwen-small' });
    expect(call[8]?.contentGeneratorConfig?.model).toBe('qwen-small');
  });

  it('inherits parent resident model instead of swapping when requested model is unloaded on llama-swap', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        object: 'list',
        data: [
          { id: 'qwen-large', status: { value: 'loaded' } },
          { id: 'qwen-small', status: { value: 'unloaded' } },
        ],
      }),
    );
    globalThis.fetch = fetchMock;

    const base = makeConfiguredBase({
      parentModel: 'qwen-large',
      parentBaseUrl: 'http://lovelace:8090/v1',
      preferResidentModel: true,
      models: [
        { id: 'qwen-large', baseUrl: 'http://lovelace:8090/v1' },
        { id: 'qwen-small', baseUrl: 'http://lovelace:8090/v1' },
      ],
    });
    const manager = new SubagentManager(base);

    await manager.createAgentHeadless(makeTestSubagent(), base);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mockCreateContentGenerator).not.toHaveBeenCalled();
    const call = mockAgentHeadlessCreate.mock.calls[0]!;
    // modelConfig.model is cleared so AgentCore uses parent's model on parent's generator
    expect(call[3]?.model).toBeUndefined();
    expect(call[8]).toBeUndefined();
  });

  it('inherits parent model when parent runs on a different baseUrl than the non-resident llama-swap target', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        object: 'list',
        data: [
          { id: 'qwen-other', status: { value: 'loaded' } },
          { id: 'qwen-small', status: { value: 'unloaded' } },
        ],
      }),
    );
    globalThis.fetch = fetchMock;

    const base = makeConfiguredBase({
      parentModel: 'qwen-router-model',
      parentBaseUrl: 'http://lovelace:9091/v1',
      preferResidentModel: true,
      models: [
        { id: 'qwen-router-model', baseUrl: 'http://lovelace:9091/v1' },
        { id: 'qwen-small', baseUrl: 'http://lovelace:8090/v1' },
      ],
    });
    const manager = new SubagentManager(base);

    await manager.createAgentHeadless(makeTestSubagent(), base);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe('http://lovelace:8090/v1/models');
    expect(mockCreateContentGenerator).not.toHaveBeenCalled();
    const call = mockAgentHeadlessCreate.mock.calls[0]!;
    expect(call[3]?.model).toBeUndefined();
    expect(call[8]).toBeUndefined();
  });

  it('routes to another configured resident general-purpose model when parent is also unloaded on the same llama-swap endpoint', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        object: 'list',
        data: [
          { id: 'qwen-parent', status: { value: 'unloaded' } },
          { id: 'qwen-small', status: { value: 'unloaded' } },
          { id: 'qwen-fast-only', status: { value: 'loaded' } },
          { id: 'qwen-vision-only', status: { value: 'loaded' } },
          { id: 'qwen-resident-general', status: { value: 'loaded' } },
        ],
      }),
    );
    globalThis.fetch = fetchMock;

    const base = makeConfiguredBase({
      parentModel: 'qwen-parent',
      parentBaseUrl: 'http://lovelace:8090/v1',
      preferResidentModel: true,
      models: [
        { id: 'qwen-parent', baseUrl: 'http://lovelace:8090/v1' },
        { id: 'qwen-small', baseUrl: 'http://lovelace:8090/v1' },
        {
          id: 'qwen-fast-only',
          baseUrl: 'http://lovelace:8090/v1',
          fastOnly: true,
        },
        {
          id: 'qwen-vision-only',
          baseUrl: 'http://lovelace:8090/v1',
          visionOnly: true,
        },
        { id: 'qwen-resident-general', baseUrl: 'http://lovelace:8090/v1' },
      ],
    });
    const manager = new SubagentManager(base);

    await manager.createAgentHeadless(makeTestSubagent(), base);

    expect(mockCreateContentGenerator).toHaveBeenCalledTimes(1);
    const call = mockAgentHeadlessCreate.mock.calls[0]!;
    expect(call[3]).toMatchObject({ model: 'qwen-resident-general' });
    expect(call[8]?.contentGeneratorConfig?.model).toBe(
      'qwen-resident-general',
    );
  });

  it('preserves requested reasoningEffort when falling back to parent resident model', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        object: 'list',
        data: [
          { id: 'qwen-large', status: { value: 'loaded' } },
          { id: 'qwen-small', status: { value: 'unloaded' } },
        ],
      }),
    );
    globalThis.fetch = fetchMock;

    const base = makeConfiguredBase({
      parentModel: 'qwen-large',
      parentBaseUrl: 'http://lovelace:8090/v1',
      preferResidentModel: true,
      models: [
        {
          id: 'qwen-large',
          baseUrl: 'http://lovelace:8090/v1',
          capabilities: {
            reasoning: {
              thinking: true,
              efforts: ['low', 'medium', 'high'],
              disableField: 'reasoning_effort',
            },
          },
        },
        { id: 'qwen-small', baseUrl: 'http://lovelace:8090/v1' },
      ],
    });
    const manager = new SubagentManager(base);

    await manager.createAgentHeadless(makeTestSubagent(), base, {
      modelConfigOverrides: { reasoningEffort: 'low' },
    });

    expect(mockCreateContentGenerator).toHaveBeenCalledTimes(1);
    const call = mockAgentHeadlessCreate.mock.calls[0]!;
    expect(call[3]?.model).toBeUndefined();
    expect(call[8]?.contentGeneratorConfig?.model).toBe('qwen-large');
    expect(call[8]?.contentGeneratorConfig?.reasoning?.effort).toBe('low');
  });
});
