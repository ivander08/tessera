import { describe, expect, test } from 'bun:test';
import { kenari } from './kenari';
import { opencodeGo } from './opencodeGo';
import { openrouter } from './openrouter';

describe('openrouter adapter', () => {
  test('sends session_id and require_parameters, and no provider pinning', () => {
    const { url, init } = openrouter.buildRequest(
      {
        model: 'anthropic/claude-sonnet-5.5',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
        maxTokens: 100,
        knobs: { temperature: 0.9 },
        sessionId: 'session-abc',
        disableReasoning: false,
      },
      'sk-test',
    );

    expect(url).toBe('https://openrouter.ai/api/v1/chat/completions');
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.session_id).toBe('session-abc');
    expect(body.provider).toEqual({ require_parameters: true });
    expect(body.temperature).toBe(0.9);

    // Any of these disables load balancing and pins the provider, which silently
    // disables sticky routing — the mechanism caching depends on.
    expect(body.provider).not.toHaveProperty('order');
    expect(body.provider).not.toHaveProperty('sort');
    expect(body.provider).not.toHaveProperty('only');
    expect(body.provider).not.toHaveProperty('ignore');

    // Deprecated and ineffective; full usage is always returned inline.
    expect(body).not.toHaveProperty('usage');
  });

  test('reads text and usage from the terminal accounting frame', () => {
    expect(openrouter.parseFrame(JSON.stringify({ choices: [{ delta: { content: 'Hello' } }] }))).toEqual({
      text: 'Hello',
    });

    const terminal = openrouter.parseFrame(
      JSON.stringify({
        choices: [{ delta: {}, finish_reason: 'stop' }],
        usage: {
          prompt_tokens: 1200,
          completion_tokens: 40,
          cost: 0.0031,
          prompt_tokens_details: { cached_tokens: 1024, cache_write_tokens: 0 },
        },
      }),
    );
    expect(terminal?.usage).toEqual({
      promptTokens: 1200,
      completionTokens: 40,
      cachedTokens: 1024,
      cacheWriteTokens: 0,
      costUsd: 0.0031,
    });
    // An accounting frame carries no text, so it must not be treated as a delta.
    expect(terminal?.text).toBeUndefined();
  });

  test('surfaces a mid-stream error that arrives with HTTP 200', () => {
    const frame = openrouter.parseFrame(
      JSON.stringify({ error: { message: 'rate limited', code: 429 } }),
    );
    expect(frame?.error).toBe('rate limited');
  });

  test('ignores frames that carry neither text nor usage', () => {
    expect(openrouter.parseFrame(JSON.stringify({ choices: [{ delta: { role: 'assistant' } }] }))).toBeNull();
  });

  test('does not throw on a malformed payload', () => {
    expect(openrouter.parseFrame('not json')).toBeNull();
  });

  test('carries finish_reason, including the terminal frame that has nothing else', () => {
    // The reason is the ONLY way anything downstream can tell a finished reply from one
    // cut off at the cap, and it arrives on a frame that carries no text.
    const terminal = openrouter.parseFrame(
      JSON.stringify({ choices: [{ delta: {}, finish_reason: 'length' }] }),
    );
    expect(terminal).not.toBeNull();
    expect(terminal?.finishReason).toBe('length');

    expect(
      openrouter.parseFrame(JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }))
        ?.finishReason,
    ).toBe('stop');
  });

  test('a frame with no reason, no text and no usage is still dropped', () => {
    expect(openrouter.parseFrame(JSON.stringify({ choices: [{ delta: {} }] }))).toBeNull();
  });

  /**
   * The reasoning flag, which is the difference between a reply and no reply on a model
   * that reasons by default.
   *
   * `require_parameters: true` makes the model check load-bearing rather than tidy:
   * OpenRouter refuses to route to any provider that would drop a parameter, so the
   * parameter must never be sent to a model that does not advertise it.
   */
  test('suppresses reasoning only for models whose id says they reason', () => {
    const bodyFor = (model: string) => {
      const { init } = openrouter.buildRequest(
        {
          model,
          messages: [{ role: 'user', content: 'hi' }],
          stream: true,
          maxTokens: 100,
          knobs: {},
          sessionId: 'session-abc',
          disableReasoning: true,
        },
        'sk-test',
      );
      return JSON.parse(String(init.body)) as Record<string, unknown>;
    };

    expect(bodyFor('deepseek/deepseek-r1').reasoning).toEqual({ enabled: false });
    expect(bodyFor('openai/o3-mini').reasoning).toEqual({ enabled: false });

    // A model that does not reason must not be sent the parameter at all: under
    // `require_parameters` that request would have no eligible provider and fail.
    expect(bodyFor('anthropic/claude-sonnet-5.5')).not.toHaveProperty('reasoning');
    expect(bodyFor('meta-llama/llama-3.3-70b-instruct')).not.toHaveProperty('reasoning');
  });

  test('sends no reasoning parameter when the setting is off', () => {
    const { init } = openrouter.buildRequest(
      {
        model: 'deepseek/deepseek-r1',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
        maxTokens: 100,
        knobs: {},
        sessionId: 'session-abc',
        disableReasoning: false,
      },
      'sk-test',
    );
    expect(JSON.parse(String(init.body))).not.toHaveProperty('reasoning');
  });
});

describe('kenari adapter', () => {
  test('uses bare model ids and no session_id', () => {
    const { url, init } = kenari.buildRequest(
      {
        model: 'deepseek-v4-1-flash',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
        maxTokens: 100,
        knobs: {},
        sessionId: 'ignored',
        disableReasoning: false,
      },
      'kn-test',
    );
    expect(url).toBe('https://kenari.id/v1/chat/completions');
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.model).toBe('deepseek-v4-1-flash');
    expect(body).not.toHaveProperty('session_id');
    // Nothing is sent unless the setting asks for it: this is the flag that has to be
    // absent for a model whose reasoning the reader wants.
    expect(body).not.toHaveProperty('enable_thinking');
  });

  test('uses enable_thinking, which is the flag the backend actually honours', () => {
    // Measured on `deepseek-v4-flash`, which reasons by default and spent a whole reply
    // on it: `enable_thinking: false` produced zero reasoning tokens and a normal answer,
    // while the OpenRouter-style `reasoning: { enabled: false }` that kenari documents as
    // the unified control still produced 10,000 characters of reasoning and no content.
    const { init } = kenari.buildRequest(
      {
        model: 'deepseek-v4-flash',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
        maxTokens: 100,
        knobs: {},
        sessionId: 'ignored',
        disableReasoning: true,
      },
      'kn-test',
    );
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.enable_thinking).toBe(false);
    // The documented control is NOT what gets sent — the measurement is the contract.
    expect(body).not.toHaveProperty('reasoning');
  });

  test('reports no cost — Kenari sends no cost field', () => {
    const frame = kenari.parseFrame(
      JSON.stringify({
        choices: [{ delta: { content: 'x' } }],
        usage: { prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 8 } },
      }),
    );
    expect(frame?.usage?.costUsd).toBeNull();
    expect(frame?.usage?.cachedTokens).toBe(8);
  });

  test('reads thinking sent under the plain reasoning key', () => {
    expect(
      kenari.parseFrame(JSON.stringify({ choices: [{ delta: { reasoning: 'thinking...' } }] })),
    ).toEqual({ reasoning: 'thinking...' });
  });

  test('reads a plain-text 401 rather than assuming JSON', () => {
    expect(kenari.readError(401, 'Invalid API key')).toBe('kenari 401: Invalid API key');
  });

  test('still reads a JSON error envelope when one is sent', () => {
    expect(kenari.readError(429, JSON.stringify({ error: { message: 'slow down' } }))).toBe(
      'kenari 429: slow down',
    );
  });

  test('carries finish_reason, including the terminal frame that has nothing else', () => {
    // Whether Kenari actually sends this was not observable from the code, so it is read
    // when present and the turn falls back to the token count when it is not.
    const terminal = kenari.parseFrame(
      JSON.stringify({ choices: [{ delta: {}, finish_reason: 'length' }] }),
    );
    expect(terminal).not.toBeNull();
    expect(terminal?.finishReason).toBe('length');

    expect(
      kenari.parseFrame(JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }))
        ?.finishReason,
    ).toBe('stop');
  });

  test('a frame with no reason, no text and no usage is still dropped', () => {
    expect(kenari.parseFrame(JSON.stringify({ choices: [{ delta: {} }] }))).toBeNull();
  });
});

describe('opencode-go adapter', () => {
  test('sends the routing session and turns reasoning off with reasoning_effort', () => {
    const { url, init } = opencodeGo.buildRequest(
      {
        model: 'hy4-flash-free',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
        maxTokens: 100,
        knobs: { temperature: 0.9 },
        sessionId: 'session-abc',
        disableReasoning: true,
      },
      'sk-test',
    );

    expect(url).toBe('https://opencode.ai/inference/go/openai/v1/chat/completions');
    const headers = init.headers as Record<string, string>;
    // Measured: a chat request without this is rejected outright with 400 MissingSessionID.
    expect(headers['x-opencode-session']).toBe('session-abc');
    // Cloudflare answers 403 (error code 1010) to a user-agent it dislikes.
    expect(headers['User-Agent']).toBe('tessera');
    expect(headers.Authorization).toBe('Bearer sk-test');

    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.model).toBe('hy4-flash-free');
    expect(body.temperature).toBe(0.9);
    // Measured against hy4-flash-free, glm-5.3-flash and deepseek-v4.1-flash: accepted by
    // all three, zero `reasoning_content` produced.
    expect(body.reasoning_effort).toBe('none');
  });

  test('sends the chosen reasoning effort, and omits auto', () => {
    const bodyFor = (reasoningEffort: 'auto' | 'off' | 'low' | 'medium' | 'high') => {
      const { init } = opencodeGo.buildRequest(
        {
          model: 'glm-5.3-flash',
          messages: [{ role: 'user', content: 'hi' }],
          stream: true,
          maxTokens: 100,
          knobs: {},
          sessionId: 's',
          disableReasoning: false,
          reasoningEffort,
        },
        'k',
      );
      return JSON.parse(String(init.body)) as Record<string, unknown>;
    };

    expect(bodyFor('low').reasoning_effort).toBe('low');
    expect(bodyFor('medium').reasoning_effort).toBe('medium');
    expect(bodyFor('high').reasoning_effort).toBe('high');
    expect(bodyFor('off').reasoning_effort).toBe('none');
    expect(bodyFor('auto')).not.toHaveProperty('reasoning_effort');
  });

  test('leaves reasoning alone when the caller did not ask to disable it', () => {
    const { init } = opencodeGo.buildRequest(
      {
        model: 'hy4-flash-free',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
        maxTokens: 100,
        knobs: {},
        sessionId: 's',
        disableReasoning: false,
      },
      'k',
    );
    expect(JSON.parse(String(init.body))).not.toHaveProperty('reasoning_effort');
  });

  test('reads content and keeps the reasoning channel separate', () => {
    expect(
      opencodeGo.parseFrame(JSON.stringify({ choices: [{ delta: { content: 'Hello' } }] })),
    ).toEqual({ text: 'Hello' });

    // The consult's thinking tab is fed by this field, never by `text`. Treating it as
    // the answer would show the model's scratch work as the reply.
    expect(
      opencodeGo.parseFrame(
        JSON.stringify({ choices: [{ delta: { reasoning_content: 'thinking...' } }] }),
      ),
    ).toEqual({ reasoning: 'thinking...' });

    // The other spelling some opencode-go upstreams send for the same channel. Reading
    // only `reasoning_content` dropped these frames whole — the model thought, the pane
    // showed nothing, and a working consult read as hung.
    expect(
      opencodeGo.parseFrame(
        JSON.stringify({ choices: [{ delta: { reasoning: 'thinking...' } }] }),
      ),
    ).toEqual({ reasoning: 'thinking...' });

    const terminal = opencodeGo.parseFrame(
      JSON.stringify({
        choices: [{ delta: {}, finish_reason: 'length' }],
        usage: { prompt_tokens: 10, completion_tokens: 2 },
      }),
    );
    expect(terminal?.finishReason).toBe('length');
    expect(terminal?.usage?.promptTokens).toBe(10);
  });

  test('names itself in a provider error', () => {
    expect(opencodeGo.readError(400, '{"error":{"message":"MissingSessionID"}}')).toBe(
      'opencode-go 400: MissingSessionID',
    );
  });
});
