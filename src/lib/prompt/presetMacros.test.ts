import { describe, expect, test } from 'bun:test';
import { evaluatePresetMacros, rollDice, type PresetMacroContext } from './presetMacros';

function context(over: Partial<PresetMacroContext> = {}): PresetMacroContext {
  return {
    char: 'Ada',
    user: 'Ivan',
    persona: 'Ivan',
    variables: new Map<string, string>(),
    allowRandom: true,
    // Deterministic: 0 picks the floor of every roll/random.
    random: () => 0,
    ...over,
  };
}

describe('evaluatePresetMacros', () => {
  test('removes readme comments and the newlines around {{trim}}', () => {
    const text = '{{// Welcome to Freaky Frankenstein}}{{trim}}\n\n<sys>rule</sys>';
    expect(evaluatePresetMacros(text, context())).toBe('<sys>rule</sys>');
  });

  test('substitutes char and user, leaving {{user}} literal without a persona', () => {
    expect(evaluatePresetMacros('{{char}} talks to {{user}}.', context())).toBe('Ada talks to Ivan.');
    expect(
      evaluatePresetMacros('{{char}} talks to {{user}}.', context({ user: null, persona: null })),
    ).toBe('Ada talks to {{user}}.');
  });

  test('setvar, getvar and the getvar default', () => {
    const ctx = context();
    expect(
      evaluatePresetMacros(
        '{{setvar::mood::calm}}{{getvar::mood}}|{{getvar::missing::None}}',
        ctx,
      ),
    ).toBe('calm|None');
    expect(ctx.variables.get('mood')).toBe('calm');
  });

  test('a variable set to empty does not fall back to the default', () => {
    const ctx = context();
    expect(evaluatePresetMacros('{{setvar::x::}}{{getvar::x::fallback}}', ctx)).toBe('');
  });

  test('addvar adds numbers and appends strings', () => {
    const ctx = context();
    expect(evaluatePresetMacros('{{setvar::n::2}}{{addvar::n::3}}{{getvar::n}}', ctx)).toBe('5');
    expect(evaluatePresetMacros('{{setvar::s::a}}{{addvar::s::b}}{{getvar::s}}', ctx)).toBe('ab');
  });

  test('incvar and decvar return the new value', () => {
    const ctx = context();
    expect(evaluatePresetMacros('{{incvar::k}} {{incvar::k}} {{decvar::k}}', ctx)).toBe('1 2 1');
  });

  test('nested macros resolve innermost-first inside setvar', () => {
    const text =
      '{{setvar::who::world}}{{setvar::tpl::hello {{getvar::who}}}}{{getvar::tpl}}';
    expect(evaluatePresetMacros(text, context())).toBe('hello world');
  });

  test('rolls with the ST double-colon, single-colon and space forms', () => {
    expect(evaluatePresetMacros('{{roll::1d20}}', context())).toBe('1');
    expect(evaluatePresetMacros('{{roll:1d20}}', context())).toBe('1');
    expect(evaluatePresetMacros('{{roll 1d20}}', context())).toBe('1');
    expect(evaluatePresetMacros('{{roll::2d6+3}}', context({ random: () => 0.99 }))).toBe('15');
  });

  test('rolls stay literal when random is not allowed (the cached head)', () => {
    const text = '<is>roll: {{roll::1d20}}</is>';
    expect(evaluatePresetMacros(text, context({ allowRandom: false }))).toBe(text);
  });

  test('random picks one option and stays literal when random is not allowed', () => {
    expect(evaluatePresetMacros('{{random::a::b::c}}', context())).toBe('a');
    expect(
      evaluatePresetMacros('{{random::a::b}}', context({ allowRandom: false })),
    ).toBe('{{random::a::b}}');
  });

  test('unknown macros are left untouched', () => {
    expect(evaluatePresetMacros('{{time}} {{unknown_macro}}', context())).toBe(
      '{{time}} {{unknown_macro}}',
    );
  });
});

describe('rollDice', () => {
  test('respects bounds and modifiers', () => {
    expect(rollDice('d20', () => 0)).toBe('1');
    expect(rollDice('d20', () => 0.9999)).toBe('20');
    expect(rollDice('2d6-1', () => 0)).toBe('1');
    expect(rollDice('20', () => 0)).toBe('1');
    expect(rollDice('not dice', () => 0)).toBe('');
  });
});
