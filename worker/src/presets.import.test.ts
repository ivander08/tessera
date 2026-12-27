import { describe, expect, test } from 'bun:test';
import { duplicatePreset, getPreset, importPreset, listPresets } from './presets';
import { makeTestEnv } from './test/harness';

const MAIN_CONTENT =
  '{{// Welcome to Freaky Frankenstein 5.6: Internal States Argon Edition.}}{{trim}}\n\n<sys>GM rules</sys>';
const STATES_CONTENT = '{{// readme}}{{trim}}\n\n<is>{{getvar::bond}}</is>';

function ffPreset(): Record<string, unknown> {
  const prompts = [
    {
      identifier: 'main',
      name: '⚡️Main Prompt 🤖',
      role: 'system',
      content: MAIN_CONTENT,
      system_prompt: true,
      injection_position: 0,
      injection_depth: 4,
      injection_order: 100,
    },
    {
      identifier: '47c0e521-ec25-46fe-9d3a-ac837c4e2fe6',
      name: '💋Realism Gemini NSFW ❤️',
      role: 'system',
      content: 'GEMINI ONLY',
      injection_position: 0,
      injection_depth: 4,
      injection_order: 100,
    },
    {
      identifier: '019f62e8-892f-700d-b070-4add983aeae1',
      name: '🔞Freaky Mode / Jailbreak ❤️💋',
      role: 'system',
      content: 'FREAKY',
      injection_position: 0,
      injection_depth: 4,
      injection_order: 100,
    },
    {
      identifier: '019f62e8-892f-7027-93ef-159f3d55c410',
      name: '👾Internal States 💾🎮',
      role: 'user',
      content: STATES_CONTENT,
      injection_position: 1,
      injection_depth: 0,
      injection_order: 100,
    },
    {
      identifier: 'chatHistory',
      name: 'Chat History',
      role: null,
      content: '',
      marker: true,
    },
  ];
  return {
    prompts,
    prompt_order: [
      {
        character_id: 100001,
        order: prompts.map((prompt) => ({
          identifier: prompt.identifier,
          enabled: prompt.identifier !== '47c0e521-ec25-46fe-9d3a-ac837c4e2fe6' ? true : true,
        })),
      },
    ],
    extensions: {
      regex_scripts: [
        {
          scriptName: 'FF5 - Context Saver (Universal)',
          findRegex: '/(?:<internal_states>[\\s\\S]*?<\\/internal_states>)/gi',
          replaceString: '',
          placement: [2],
          markdownOnly: false,
          promptOnly: true,
          minDepth: 2,
          maxDepth: null,
        },
      ],
    },
  };
}

function post(body: unknown): Request {
  return new Request('http://localhost/api/presets/import', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('POST /api/presets/import', () => {
  test('imports an FF preset verbatim and applies the GLM-5.3 Flash profile', async () => {
    const { env } = makeTestEnv();
    const response = await importPreset(env, post({ preset: ffPreset(), profile: 'glm-5.3-flash' }));
    expect(response.status).toBe(201);
    const body = (await response.json()) as {
      id: string;
      name: string;
      knobs: Record<string, number>;
      config: Record<string, unknown>;
      imported: { family: string; promptCount: number; regexCount: number; profile: string };
    };

    expect(body.name).toBe('Freaky Frankenstein 5.6');
    expect(body.imported.family).toBe('ff5');
    expect(body.imported.promptCount).toBe(5);
    expect(body.imported.regexCount).toBe(1);
    expect(body.imported.profile).toBe('glm-5.3-flash');
    expect(body.knobs).toEqual({ temperature: 0.9, top_p: 0.95 });

    const config = body.config as {
      provider: string;
      model: string;
      reasoning: boolean;
      reasoningEffort: string;
      maxTokens: number;
      contextSize: number;
      prompts: Array<{ identifier: string; content: string }>;
      promptOrder: Array<{ identifier: string; enabled: boolean }>;
      regexScripts: unknown[];
      proseBans: string[];
    };
    expect(config.provider).toBe('opencode-go');
    expect(config.model).toBe('glm-5.3-flash');
    expect(config.reasoning).toBe(true);
    expect(config.reasoningEffort).toBe('high');
    expect(config.maxTokens).toBe(16384);
    expect(config.contextSize).toBe(131072);
    expect(config.regexScripts.length).toBe(1);
    expect(config.proseBans.length).toBe(37);

    // Prompt content is untouched, readme comment and trim macro included.
    expect(config.prompts.find((p) => p.identifier === 'main')?.content).toBe(MAIN_CONTENT);
    expect(
      config.prompts.find((p) => p.identifier === '019f62e8-892f-7027-93ef-159f3d55c410')
        ?.content,
    ).toBe(STATES_CONTENT);

    // Profile toggles: Gemini off, Freaky on.
    const enabled = Object.fromEntries(
      config.promptOrder.map((row) => [row.identifier, row.enabled]),
    );
    expect(enabled['47c0e521-ec25-46fe-9d3a-ac837c4e2fe6']).toBe(false);
    expect(enabled['019f62e8-892f-700d-b070-4add983aeae1']).toBe(true);
    expect(enabled['019f62e8-892f-7027-93ef-159f3d55c410']).toBe(true);
    expect(enabled.chatHistory).toBe(true);

    // The stored row reads back identically.
    const fetched = await getPreset(env, body.id);
    expect(fetched.status).toBe(200);
    const fetchedBody = (await fetched.json()) as { config: typeof config };
    expect(fetchedBody.config.prompts).toEqual(config.prompts);
    expect(fetchedBody.config.promptOrder).toEqual(config.promptOrder);
  });

  test('imports without a profile using FF-sized defaults and no sampler opinion', async () => {
    const { env } = makeTestEnv();
    const response = await importPreset(env, post({ preset: ffPreset(), name: 'My FF 5.6' }));
    expect(response.status).toBe(201);
    const body = (await response.json()) as {
      name: string;
      knobs: Record<string, number>;
      config: {
        provider: string;
        reasoning: boolean;
        maxTokens: number;
        contextSize: number;
        prompts: unknown[];
        promptOrder: Array<{ identifier: string; enabled: boolean }>;
      };
    };
    expect(body.name).toBe('My FF 5.6');
    expect(body.knobs).toEqual({});
    expect(body.config.provider).toBe('');
    expect(body.config.reasoning).toBe(false);
    expect(body.config.maxTokens).toBe(16384);
    expect(body.config.contextSize).toBe(65536);
    expect(body.config.prompts.length).toBe(5);
    // Shipped order kept (the Gemini prompt was enabled in the source file).
    expect(
      body.config.promptOrder.find(
        (row) => row.identifier === '47c0e521-ec25-46fe-9d3a-ac837c4e2fe6',
      )?.enabled,
    ).toBe(true);
  });

  test('accepts a bare preset object (no envelope)', async () => {
    const { env } = makeTestEnv();
    const response = await importPreset(env, post(ffPreset()));
    expect(response.status).toBe(201);
    const body = (await response.json()) as { config: { prompts: unknown[] } };
    expect(body.config.prompts.length).toBe(5);
  });

  test('rejects a body that is not a prompt-list preset', async () => {
    const { env } = makeTestEnv();
    const noPrompts = await importPreset(env, post({ preset: { hello: 'world' } }));
    expect(noPrompts.status).toBe(400);
    const noPromptsBody = (await noPrompts.json()) as { error: string };
    expect(noPromptsBody.error).toContain('no prompts list');

    const malformed = await importPreset(
      env,
      new Request('http://localhost/api/presets/import', {
        method: 'POST',
        body: '{not json',
      }),
    );
    expect(malformed.status).toBe(400);
  });

  test('list includes prompt_count and duplicate preserves the prompt list', async () => {
    const { env } = makeTestEnv();
    const response = await importPreset(env, post({ preset: ffPreset() }));
    const created = (await response.json()) as { id: string };

    const listed = await listPresets(env);
    const rows = (await listed.json()) as Array<{ id: string; prompt_count: number }>;
    expect(rows.find((row) => row.id === created.id)?.prompt_count).toBe(5);

    const copy = await duplicatePreset(
      env,
      new Request('http://localhost/api/presets/duplicate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: created.id }),
      }),
    );
    expect(copy.status).toBe(201);
    const copyBody = (await copy.json()) as {
      name: string;
      config: { prompts: Array<{ content: string }> };
    };
    expect(copyBody.name).toBe('Freaky Frankenstein 5.6 (copy)');
    expect(copyBody.config.prompts.find((p) => p.content === MAIN_CONTENT)).toBeDefined();
  });
});
