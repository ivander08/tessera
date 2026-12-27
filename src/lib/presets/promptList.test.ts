import { describe, expect, test } from 'bun:test';
import {
  completeOrder,
  parsePromptOrder,
  parseRegexScripts,
  parsePresetPrompts,
  parseProseBans,
  resolveOrder,
  resolvePromptList,
  summarizePromptList,
} from './promptList';

const prompt = (over: Record<string, unknown>) => ({
  identifier: 'p',
  name: 'Prompt',
  role: 'system',
  content: '',
  injection_position: 0,
  injection_depth: 4,
  injection_order: 100,
  ...over,
});

describe('parsePresetPrompts', () => {
  test('keeps content verbatim, including readmes, spacing and trim macros', () => {
    const content = '{{// readme}}{{trim}}\n\n  <sys>Keep  double spaces</sys>\n\n';
    const [entry] = parsePresetPrompts([
      prompt({ identifier: 'main', name: 'Main', content, system_prompt: true }),
    ]);
    expect(entry.content).toBe(content);
    expect(entry.systemPrompt).toBe(true);
    expect(entry.role).toBe('system');
  });

  test('recognises markers and defaults role/depth/position', () => {
    const parsed = parsePresetPrompts([
      { identifier: 'charDescription', name: 'Char Description', role: null, content: '' },
      prompt({ identifier: 'is', role: 'user', injection_position: 1, injection_depth: 0, content: 'x' }),
      prompt({ identifier: 'weird', role: 'tool', content: 'y' }),
    ]);
    expect(parsed[0].marker).toBe(true);
    expect(parsed[0].role).toBe('system');
    expect(parsed[1].injectionPosition).toBe(1);
    expect(parsed[1].injectionDepth).toBe(0);
    expect(parsed[2].role).toBe('system');
    expect(parsed[2].injectionDepth).toBe(4);
    expect(parsed[2].injectionOrder).toBe(100);
  });

  test('drops duplicate identifiers and non-objects, and bounds the list', () => {
    const parsed = parsePresetPrompts([
      prompt({ identifier: 'a', content: 'first' }),
      null,
      prompt({ identifier: 'a', content: 'second' }),
      prompt({ identifier: 'b', content: 'third' }),
    ]);
    expect(parsed.map((entry) => entry.identifier)).toEqual(['a', 'b']);
    expect(parsed[0].content).toBe('first');
  });

  test('non-arrays become an empty list', () => {
    expect(parsePresetPrompts(null)).toEqual([]);
    expect(parsePresetPrompts({ prompts: [] })).toEqual([]);
  });
});

describe('parsePromptOrder', () => {
  test('prefers character_id 100001 over 100000 and over the first block', () => {
    const order = parsePromptOrder([
      { character_id: 100000, order: [{ identifier: 'solo', enabled: true }] },
      { character_id: 100001, order: [{ identifier: 'group', enabled: true }] },
    ]);
    expect(order).toEqual([{ identifier: 'group', enabled: true }]);
  });

  test('falls back to 100000, then the first list', () => {
    expect(
      parsePromptOrder([
        { character_id: 77, order: [{ identifier: 'other', enabled: true }] },
        { character_id: 100000, order: [{ identifier: 'solo', enabled: true }] },
      ]),
    ).toEqual([{ identifier: 'solo', enabled: true }]);
    expect(
      parsePromptOrder([{ character_id: 77, order: [{ identifier: 'only', enabled: false }] }]),
    ).toEqual([{ identifier: 'only', enabled: false }]);
  });

  test('accepts a flat array of {identifier, enabled}', () => {
    expect(
      parsePromptOrder([
        { identifier: 'a', enabled: true },
        { identifier: 'b', enabled: false },
        { identifier: 'a', enabled: false },
      ]),
    ).toEqual([
      { identifier: 'a', enabled: true },
      { identifier: 'b', enabled: false },
    ]);
  });
});

describe('parseRegexScripts', () => {
  test('accepts an array and an {regex_scripts} wrapper, keeping flags and depths', () => {
    const script = {
      scriptName: 'Strip',
      findRegex: '/x/g',
      replaceString: '',
      placement: [2, 1],
      markdownOnly: false,
      promptOnly: true,
      minDepth: 2,
      maxDepth: null,
    };
    expect(parseRegexScripts([script])[0]).toMatchObject(script);
    expect(parseRegexScripts({ regex_scripts: [script] })[0]).toMatchObject(script);
  });

  test('drops entries without a pattern and non-arrays', () => {
    expect(parseRegexScripts([{ scriptName: 'bad', findRegex: '' }])).toEqual([]);
    expect(parseRegexScripts('nope')).toEqual([]);
  });
});

describe('parseProseBans', () => {
  test('dedupes case-insensitively and drops blanks', () => {
    expect(parseProseBans(['fresh meat', ' Fresh meat ', '', 4, 'spine'])).toEqual([
      'fresh meat',
      'spine',
    ]);
  });
});

describe('resolveOrder / completeOrder', () => {
  const prompts = parsePresetPrompts([
    prompt({ identifier: 'a', content: 'A' }),
    prompt({ identifier: 'b', content: 'B' }),
    prompt({ identifier: 'unlisted', content: 'U', enabled: true }),
  ]);

  test('the order is the authority; unlisted prompts are appended disabled', () => {
    const resolved = resolveOrder(prompts, [
      { identifier: 'b', enabled: true },
      { identifier: 'a', enabled: false },
    ]);
    expect(resolved.map((row) => [row.prompt.identifier, row.enabled])).toEqual([
      ['b', true],
      ['a', false],
      ['unlisted', false],
    ]);
  });

  test('completeOrder names every prompt and disables the ones outside the order', () => {
    expect(completeOrder(prompts, [{ identifier: 'a', enabled: true }])).toEqual([
      { identifier: 'a', enabled: true },
      { identifier: 'b', enabled: false },
      { identifier: 'unlisted', enabled: false },
    ]);
  });

  test('with no order, prompt enabled flags decide', () => {
    expect(completeOrder(prompts, [])).toEqual([
      { identifier: 'a', enabled: false },
      { identifier: 'b', enabled: false },
      { identifier: 'unlisted', enabled: true },
    ]);
  });
});

describe('resolvePromptList', () => {
  const prompts = parsePresetPrompts([
    prompt({
      identifier: 'main',
      name: 'Main',
      content: '{{// readme}}{{trim}}\n\n<sys>{{setvar::flag::ready}}</sys>',
      system_prompt: true,
    }),
    prompt({ identifier: 'style', name: 'Style', content: '<style>{{char}}</style>' }),
    prompt({ identifier: 'charDescription', name: 'Char Description', marker: true, content: '' }),
    prompt({ identifier: 'worldInfoBefore', name: 'Lorebook Before', marker: true, content: '' }),
    prompt({ identifier: 'chatHistory', name: 'Chat History', marker: true, content: '' }),
    prompt({
      identifier: 'is',
      name: 'Internal States',
      role: 'user',
      injection_position: 1,
      injection_depth: 0,
      content: '{{// readme}}{{trim}}\n\n<is>{{getvar::flag}} {{roll::1d20}}</is>',
    }),
    prompt({
      identifier: 'post',
      name: 'Post-History Instructions',
      role: 'system',
      content: '<post>stay in character</post>',
    }),
    prompt({ identifier: 'unlisted', name: 'Unlisted', content: '<unlisted>never sent</unlisted>', enabled: true }),
  ]);

  const order = [
    { identifier: 'main', enabled: true },
    { identifier: 'style', enabled: true },
    { identifier: 'worldInfoBefore', enabled: true },
    { identifier: 'charDescription', enabled: true },
    { identifier: 'chatHistory', enabled: true },
    { identifier: 'is', enabled: true },
    { identifier: 'post', enabled: true },
  ];

  test('places relative prompts, markers, absolute depth-0 injections and after-history prompts', () => {
    const resolved = resolvePromptList({
      prompts,
      order,
      markers: {
        worldInfoBefore: 'LORE',
        charDescription: 'DESC',
      },
      context: { char: 'Ada', user: 'Ivan', persona: 'Ivan' },
      random: () => 0,
    });

    expect(resolved.head.map((entry) => entry.content)).toEqual([
      '<sys></sys>',
      '<style>Ada</style>',
      'LORE',
      'DESC',
    ]);
    expect(resolved.afterHistory).toEqual([
      { role: 'system', content: '<post>stay in character</post>' },
    ]);
    expect(resolved.injected).toEqual([
      { depth: 0, role: 'user', content: '<is>ready 1</is>' },
    ]);
    expect(resolved.warnings).toEqual([]);
  });

  test('groups same depth/order/role with newlines and orders depths, orders and roles like ST', () => {
    const list = parsePresetPrompts([
      prompt({ identifier: 'u1', role: 'user', injection_position: 1, injection_depth: 0, content: 'U1' }),
      prompt({ identifier: 's1', role: 'system', injection_position: 1, injection_depth: 0, content: 'S1' }),
      prompt({ identifier: 'u2', role: 'user', injection_position: 1, injection_depth: 0, content: 'U2' }),
      prompt({ identifier: 'deep', role: 'user', injection_position: 1, injection_depth: 2, content: 'DEEP' }),
      prompt({ identifier: 'a1', role: 'assistant', injection_position: 1, injection_depth: 0, content: 'A1' }),
      prompt({ identifier: 'hi-order', role: 'user', injection_position: 1, injection_depth: 0, injection_order: 200, content: 'HI' }),
      prompt({ identifier: 'lo-order', role: 'user', injection_position: 1, injection_depth: 0, injection_order: 50, content: 'LO' }),
    ]);
    const resolved = resolvePromptList({
      prompts: list,
      order: list.map((entry) => ({ identifier: entry.identifier, enabled: true })),
      markers: {},
      context: { char: 'Ada', user: null },
    });
    expect(resolved.injected).toEqual([
      { depth: 0, role: 'user', content: 'HI' },
      { depth: 0, role: 'system', content: 'S1' },
      { depth: 0, role: 'user', content: 'U1\nU2' },
      { depth: 0, role: 'assistant', content: 'A1' },
      { depth: 0, role: 'user', content: 'LO' },
      { depth: 2, role: 'user', content: 'DEEP' },
    ]);
  });

  test('relative prompts after chatHistory land in afterHistory, and unknown markers warn', () => {
    const list = parsePresetPrompts([
      prompt({ identifier: 'chatHistory', marker: true, content: '' }),
      prompt({ identifier: 'later', content: 'LATER' }),
      prompt({ identifier: 'mystery', marker: true, content: '' }),
    ]);
    const resolved = resolvePromptList({
      prompts: list,
      order: [
        { identifier: 'chatHistory', enabled: true },
        { identifier: 'later', enabled: true },
        { identifier: 'mystery', enabled: true },
      ],
      markers: {},
      context: { char: 'Ada', user: null },
    });
    expect(resolved.head).toEqual([]);
    expect(resolved.afterHistory).toEqual([{ role: 'system', content: 'LATER' }]);
    expect(resolved.warnings.length).toBe(1);
  });
});

describe('summarizePromptList', () => {
  test('lists enabled entries in list order with where each one lands', () => {
    const list = parsePresetPrompts([
      prompt({ identifier: 'main', name: 'Main', content: 'sys' }),
      prompt({ identifier: 'charDescription', name: 'Char Description', marker: true, content: '' }),
      prompt({ identifier: 'chatHistory', name: 'Chat History', marker: true, content: '' }),
      prompt({
        identifier: 'is',
        name: 'Internal States',
        role: 'user',
        content: 'state',
        injection_position: 1,
        injection_depth: 0,
      }),
      prompt({ identifier: 'off', name: 'Off', content: 'off' }),
      prompt({ identifier: 'post', name: 'Post-History', content: 'post' }),
      prompt({
        identifier: 'deep',
        name: 'Deep Injection',
        content: 'deep',
        injection_position: 1,
        injection_depth: 2,
      }),
    ]);

    const summary = summarizePromptList(list, [
      { identifier: 'main', enabled: true },
      { identifier: 'charDescription', enabled: true },
      { identifier: 'chatHistory', enabled: true },
      { identifier: 'is', enabled: true },
      { identifier: 'off', enabled: false },
      { identifier: 'post', enabled: true },
      { identifier: 'deep', enabled: true },
    ]);

    expect(summary.map((entry) => entry.identifier)).toEqual([
      'main',
      'charDescription',
      'chatHistory',
      'is',
      'post',
      'deep',
    ]);
    expect(summary.map((entry) => entry.placement)).toEqual([
      'head',
      'marker',
      'marker',
      'injected',
      'afterHistory',
      'injected',
    ]);
    expect(summary.find((entry) => entry.identifier === 'is')).toEqual({
      identifier: 'is',
      name: 'Internal States',
      role: 'user',
      injectionPosition: 1,
      injectionDepth: 0,
      placement: 'injected',
    });
    expect(summary.find((entry) => entry.identifier === 'deep')?.injectionDepth).toBe(2);
  });

  test('unlisted prompts stay off, and an empty order uses the enabled flags', () => {
    const list = parsePresetPrompts([
      prompt({ identifier: 'a', name: 'A', content: 'a', enabled: true }),
      prompt({ identifier: 'b', name: 'B', content: 'b', enabled: false }),
      prompt({ identifier: 'unlisted', name: 'Unlisted', content: 'u', enabled: true }),
    ]);

    expect(
      summarizePromptList(list, [
        { identifier: 'a', enabled: true },
        { identifier: 'b', enabled: false },
      ]).map((entry) => entry.identifier),
    ).toEqual(['a']);

    expect(summarizePromptList(list, []).map((entry) => entry.identifier)).toEqual([
      'a',
      'unlisted',
    ]);
  });
});
