import { describe, expect, test } from 'bun:test';
import { opencodeGo } from './opencodeGo';
import { kenari } from './kenari';
import { fetchProviderRequest, nearestEffort } from './request';

const URL = 'https://opencode.ai/inference/go/openai/v1/chat/completions';

function initFor(model: string, effort: string): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, reasoning_effort: effort, messages: [] }),
  };
}

const MUSE_EMBER_REJECTION =
  '{"error":{"message":"Upstream request failed: [invalid_request_error] reasoning_effort \'none\' is not supported for model \'muse-ember-1.1\'. Supported values: [minimal, low, medium, high, xhigh, max]"}}';

describe('nearestEffort', () => {
  test('off maps onto the lowest rung a model supports', () => {
    expect(
      nearestEffort('none', ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']),
    ).toBe('minimal');
    expect(nearestEffort('none', ['none', 'low', 'high'])).toBe('none');
    expect(nearestEffort('none', ['low', 'high', 'max'])).toBe('low');
  });

  test('explicit levels snap to the closest rung, ties going lower', () => {
    expect(nearestEffort('medium', ['low', 'high', 'max'])).toBe('low');
    expect(nearestEffort('high', ['low', 'medium', 'high', 'xhigh', 'max'])).toBe('high');
    expect(nearestEffort('low', ['high', 'max'])).toBe('high');
    expect(nearestEffort('high', ['low'])).toBe('low');
  });

  test('returns null when nothing is comparable', () => {
    expect(nearestEffort('none', [])).toBeNull();
    expect(nearestEffort('medium', ['banana'])).toBeNull();
    expect(nearestEffort('unknown', ['low', 'high'])).toBeNull();
  });
});

describe('fetchProviderRequest — opencode-go reasoning ladder', () => {
  test('learns the ladder from the 400, retries with an allowed rung, and remembers it', async () => {
    const original = globalThis.fetch;
    const sent: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      if (sent.length === 1) return new Response(MUSE_EMBER_REJECTION, { status: 400 });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    try {
      const res = await fetchProviderRequest(
        opencodeGo,
        'muse-ember-1.1',
        URL,
        initFor('muse-ember-1.1', 'none'),
      );
      expect(res.status).toBe(200);
      // The bug: 'none' 400s on this model, and the model is told 'minimal' — the
      // quietest rung its ladder actually has.
      expect(sent.map((body) => body.reasoning_effort)).toEqual(['none', 'minimal']);
    } finally {
      globalThis.fetch = original;
    }

    // The next request starts from the learned ladder: no second 400.
    const second: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
      second.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    try {
      await fetchProviderRequest(
        opencodeGo,
        'muse-ember-1.1',
        URL,
        initFor('muse-ember-1.1', 'none'),
      );
    } finally {
      globalThis.fetch = original;
    }
    expect(second).toHaveLength(1);
    expect(second[0].reasoning_effort).toBe('minimal');
  });

  test('remaps an explicit effort to the nearest supported rung', async () => {
    const original = globalThis.fetch;
    const sent: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      if (sent.length === 1) {
        return new Response(
          JSON.stringify({
            error: {
              message:
                "Upstream request failed: [invalid_request_error] reasoning_effort 'medium' is not supported for model 'strict-effort-model'. Supported values: [high, max]",
            },
          }),
          { status: 400 },
        );
      }
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;

    try {
      const res = await fetchProviderRequest(
        opencodeGo,
        'strict-effort-model',
        URL,
        initFor('strict-effort-model', 'medium'),
      );
      expect(res.status).toBe(200);
      expect(sent.map((body) => body.reasoning_effort)).toEqual(['medium', 'high']);
    } finally {
      globalThis.fetch = original;
    }
  });

  test('omits reasoning_effort for a model whose thinking cannot be disabled, and remembers it', async () => {
    const original = globalThis.fetch;
    const sent: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      // The destination refuses the request only while thinking is being turned off;
      // with no reasoning_effort key at all it answers at its own default.
      if (!('reasoning_effort' in sent[sent.length - 1])) {
        return new Response('{}', { status: 200 });
      }
      return new Response(
        JSON.stringify({
          error: {
            message:
              'Upstream request failed: [unsupported_value] Thinking cannot be disabled for this model.',
          },
        }),
        { status: 400 },
      );
    }) as unknown as typeof fetch;

    try {
      const res = await fetchProviderRequest(
        opencodeGo,
        'savant-1.5',
        URL,
        initFor('savant-1.5', 'none'),
      );
      expect(res.status).toBe(200);
      expect(sent.map((body) => body.reasoning_effort)).toEqual(['none', undefined]);

      // Remembered: the next request omits the parameter from the start — no 400 spent.
      sent.length = 0;
      const again = await fetchProviderRequest(
        opencodeGo,
        'savant-1.5',
        URL,
        initFor('savant-1.5', 'none'),
      );
      expect(again.status).toBe(200);
      expect(sent).toHaveLength(1);
      expect(sent[0].reasoning_effort).toBeUndefined();
    } finally {
      globalThis.fetch = original;
    }
  });

  test('keeps an explicit effort (consult High) after the model is locked to default thinking', async () => {
    const original = globalThis.fetch;
    const sent: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      sent.push(body);
      // The destination only refuses requests that try to turn thinking off.
      if (body.reasoning_effort === 'none') {
        return new Response(
          JSON.stringify({
            error: {
              message:
                'Upstream request failed: [unsupported_value] Thinking cannot be disabled for this model.',
            },
          }),
          { status: 400 },
        );
      }
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;

    try {
      // First, the chat path: reasoning off gets refused, retried without the key, and locked.
      const off = await fetchProviderRequest(
        opencodeGo,
        'consult-effort-model',
        URL,
        initFor('consult-effort-model', 'none'),
      );
      expect(off.status).toBe(200);
      expect(sent.map((body) => body.reasoning_effort)).toEqual(['none', undefined]);

      // Then the consult path: an explicit High is a legitimate request and must still be
      // sent verbatim — the lock is about "cannot disable", never about "cannot think".
      sent.length = 0;
      const high = await fetchProviderRequest(
        opencodeGo,
        'consult-effort-model',
        URL,
        initFor('consult-effort-model', 'high'),
      );
      expect(high.status).toBe(200);
      expect(sent).toHaveLength(1);
      expect(sent[0].reasoning_effort).toBe('high');
    } finally {
      globalThis.fetch = original;
    }
  });

  test('leaves unrelated 400s, other statuses, and other providers alone', async () => {
    const original = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response('{"error":{"message":"bad temperature"}}', { status: 400 });
    }) as unknown as typeof fetch;
    try {
      const res = await fetchProviderRequest(
        opencodeGo,
        'other-model-x',
        URL,
        initFor('other-model-x', 'none'),
      );
      expect(res.status).toBe(400);
      expect(calls).toBe(1);
      // Kenari has no ladder translation — its `enable_thinking` path is untouched.
      const kenariInit: RequestInit = {
        method: 'POST',
        headers: {},
        body: JSON.stringify({ model: 'm', enable_thinking: false }),
      };
      await fetchProviderRequest(kenari, 'default', 'https://kenari.id/v1/chat/completions', kenariInit);
      expect(calls).toBe(2);
    } finally {
      globalThis.fetch = original;
    }
  });
});
