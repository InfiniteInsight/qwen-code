/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import OpenAI from 'openai';
import type { Config } from '../../../config/config.js';
import { retryContext } from '../../../utils/retryContext.js';
import type { ContentGeneratorConfig } from '../../contentGenerator.js';
import type { ExtendedChatCompletionAssistantMessageParam } from '../converter.js';
import { CerebrasOpenAICompatibleProvider } from './cerebras.js';
import { MistralOpenAICompatibleProvider } from './mistral.js';
import {
  filterIsolatedModelOverrides,
  stripReasoningContent,
  wrapFetchForFlatOpenAIErrorNormalization,
} from './utils.js';

type Message = OpenAI.Chat.ChatCompletionMessageParam;
type AssistantPayload = Partial<
  Omit<ExtendedChatCompletionAssistantMessageParam, 'role'>
> & { provider_payload?: { opaque: string } };

it('strips configured model fallback, hosted plugins, and background execution from isolated calls', () => {
  const overrides = {
    models: ['fallback-model'],
    plugins: [{ id: 'web' }],
    background: true,
    temperature: 0.2,
  };
  const isolated = retryContext.run(
    {
      attempt: 1,
      retryTotalDelayMs: 0,
      requestSetupMs: 0,
      singleAttempt: true,
    },
    () => filterIsolatedModelOverrides(overrides),
  );

  expect(isolated).toEqual({ temperature: 0.2 });
  expect(filterIsolatedModelOverrides(overrides)).toBe(overrides);
});

describe('stripReasoningContent', () => {
  it.each([
    { content: undefined },
    { content: null },
    { content: '' },
    { content: [] },
  ])(
    'drops a reasoning-only assistant segment with $content',
    ({ content }) => {
      const message = {
        role: 'assistant',
        content,
        reasoning_content: 'Let me reconsider.',
      } as Message;
      const before = structuredClone(message);

      expect(stripReasoningContent(message)).toEqual([]);
      expect(message).toEqual(before);
    },
  );

  it.each<AssistantPayload>([
    { content: 'Visible answer' },
    { content: ' ' },
    { content: [{ type: 'text', text: 'Visible answer' }] },
    {
      tool_calls: [
        {
          id: 'call_1',
          type: 'function',
          function: { name: 'read_file', arguments: '{}' },
        },
      ],
    },
    { function_call: { name: 'read_file', arguments: '{}' } },
    { audio: { id: 'audio_1' } },
    { refusal: 'I cannot help with that.' },
    { provider_payload: { opaque: 'keep' } },
  ])('preserves assistant payload %j', (payload) => {
    const message: ExtendedChatCompletionAssistantMessageParam = {
      role: 'assistant',
      content: null,
      ...payload,
      reasoning_content: 'Reasoning to remove.',
    };
    const before = structuredClone(message);

    expect(stripReasoningContent(message)).toEqual([
      { role: 'assistant', content: null, ...payload },
    ]);
    expect(message).toEqual(before);
  });

  it('removes only reasoning-only segments from ordered history', () => {
    const messages = [
      { role: 'user', content: 'Check the file.' },
      {
        role: 'assistant',
        content: '',
        name: 'agent',
        tool_calls: [],
        reasoning_content: 'First thought.',
      },
      { role: 'assistant', content: 'I will check it.' },
      {
        role: 'assistant',
        content: '',
        reasoning_content: 'Second thought.',
      },
      { role: 'assistant', content: 'Here is the result.' },
    ] as Message[];
    const before = structuredClone(messages);

    expect(messages.flatMap(stripReasoningContent)).toEqual([
      messages[0],
      messages[2],
      messages[4],
    ]);
    expect(messages).toEqual(before);
  });

  it.each([{}, { reasoning_content: '' }, { reasoning_content: null }])(
    'keeps a pre-existing empty assistant without populated reasoning: %j',
    (reasoning) => {
      const message = {
        role: 'assistant',
        content: '',
        ...reasoning,
      } as Message;

      expect(stripReasoningContent(message)).toEqual([
        { role: 'assistant', content: '' },
      ]);
    },
  );

  it('does not drop other roles when stripping an unexpected reasoning field', () => {
    const message = {
      role: 'user',
      content: '',
      reasoning_content: 'Unexpected extension.',
    } as Message;

    expect(stripReasoningContent(message)).toEqual([
      { role: 'user', content: '' },
    ]);
  });

  it.each([
    { Provider: MistralOpenAICompatibleProvider, host: 'api.mistral.ai' },
    { Provider: CerebrasOpenAICompatibleProvider, host: 'api.cerebras.ai' },
  ])(
    'omits empty reasoning segments at the $host boundary',
    ({ Provider, host }) => {
      const provider = new Provider(
        {
          apiKey: 'test-key',
          baseUrl: `https://${host}/v1`,
          model: 'strict-chat',
        } as ContentGeneratorConfig,
        { getCliVersion: () => 'test' } as Config,
      );
      const messages = [
        { role: 'user', content: 'Check the file.' },
        { role: 'assistant', content: '', reasoning_content: 'Thinking.' },
        { role: 'assistant', content: 'I will check it.' },
      ] as Message[];
      const before = structuredClone(messages);

      const result = provider.buildRequest(
        { model: 'strict-chat', messages },
        'test-prompt',
      );

      expect(result.messages).toEqual([messages[0], messages[2]]);
      expect(messages).toEqual(before);
    },
  );
});

describe('wrapFetchForFlatOpenAIErrorNormalization (#339)', () => {
  it('wraps flat SGLang/vLLM JSON error objects so OpenAI SDK preserves the message instead of "(no body)"', async () => {
    const flatBody = {
      object: 'error',
      message:
        "Requested token count exceeds the model's maximum context length. This model's maximum context length is 524288 tokens on this server.",
      type: 'BadRequestError',
      param: null,
      code: 400,
    };
    const rawJson = JSON.stringify(flatBody);
    const baseFetch = vi.fn(
      async () =>
        new Response(rawJson, {
          status: 400,
          statusText: 'Bad Request',
          headers: {
            'content-type': 'application/json',
            'content-length': String(rawJson.length),
          },
        }),
    );

    const wrappedFetch = wrapFetchForFlatOpenAIErrorNormalization(baseFetch);
    const res = await wrappedFetch('http://127.0.0.1:9090/v1/chat/completions');
    expect(res.status).toBe(400);
    const parsed = (await res.json()) as { error?: typeof flatBody };
    expect(parsed).toEqual({ error: flatBody });

    const sdkError = OpenAI.APIError.generate(
      res.status,
      parsed,
      undefined,
      res.headers,
    );
    expect(sdkError.message).toContain('maximum context length');
    expect(sdkError.message).not.toContain('(no body)');
    expect(sdkError.type).toBe('BadRequestError');
  });

  it('passes standard nested OpenAI error objects and 200 responses through untouched', async () => {
    const nestedBody = {
      error: { message: 'Invalid api key', type: 'invalid_request_error' },
    };
    const okRes = new Response('data: {}\n\n', {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
    const baseFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(okRes)
      .mockResolvedValueOnce(
        new Response(JSON.stringify(nestedBody), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        }),
      );

    const wrappedFetch = wrapFetchForFlatOpenAIErrorNormalization(baseFetch);
    expect(await wrappedFetch('http://127.0.0.1/ok')).toBe(okRes);

    const errRes = await wrappedFetch('http://127.0.0.1/err');
    expect(await errRes.json()).toEqual(nestedBody);
  });

  it('passes non-JSON or unparseable error bodies through untouched', async () => {
    const baseFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response('Bad Gateway', {
          status: 502,
          headers: { 'content-type': 'text/plain' },
        }),
      )
      .mockResolvedValueOnce(
        new Response('{not-json', {
          status: 500,
          headers: { 'content-type': 'application/json' },
        }),
      );

    const wrappedFetch = wrapFetchForFlatOpenAIErrorNormalization(baseFetch);
    expect(await (await wrappedFetch('http://127.0.0.1/a')).text()).toBe(
      'Bad Gateway',
    );
    expect(await (await wrappedFetch('http://127.0.0.1/b')).text()).toBe(
      '{not-json',
    );
  });
});
