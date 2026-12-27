import { describe, expect, test } from 'bun:test';
import { applyScripts, parsePattern, placementForRole } from './regexScripts';
import type { PresetRegexScript } from './promptList';

function script(over: Partial<PresetRegexScript> = {}): PresetRegexScript {
  return {
    scriptName: 'test',
    findRegex: '/x/g',
    replaceString: '',
    placement: [2],
    markdownOnly: false,
    promptOnly: false,
    disabled: false,
    minDepth: null,
    maxDepth: null,
    ...over,
  };
}

describe('parsePattern', () => {
  test('reads ST /pattern/flags including escaped slashes', () => {
    const pattern = parsePattern('/a\\/b/gi');
    expect(pattern).not.toBeNull();
    expect(pattern!.source).toBe('a\\/b');
    expect(pattern!.flags).toContain('g');
    expect(pattern!.flags).toContain('i');
    expect('A/B'.replace(pattern!, '')).toBe('');
  });

  test('accepts a bare pattern and adds the global flag', () => {
    const pattern = parsePattern('foo');
    expect(pattern!.source).toBe('foo');
    expect(pattern!.flags).toContain('g');
  });

  test('drops the sticky flag and invalid patterns become null', () => {
    expect(parsePattern('/x/y')!.flags).not.toContain('y');
    expect(parsePattern('/(/')).toBeNull();
    expect(parsePattern('   ')).toBeNull();
  });
});

describe('applyScripts — targeting', () => {
  test('promptOnly scripts never touch the display and markdownOnly never touches the prompt', () => {
    const scripts = [
      script({
        scriptName: 'prompt',
        findRegex: '/SECRET/g',
        replaceString: '',
        promptOnly: true,
      }),
      script({
        scriptName: 'display',
        findRegex: '/gold/g',
        replaceString: 'shiny',
        markdownOnly: true,
      }),
    ];
    expect(applyScripts('SECRET gold', scripts, 'prompt')).toBe(' gold');
    expect(applyScripts('SECRET gold', scripts, 'display')).toBe('SECRET shiny');
  });

  test('placement filters user vs AI text; absent placement means AI output', () => {
    const scripts = [script({ placement: [1], findRegex: '/user/g', replaceString: 'U' })];
    expect(applyScripts('user text', scripts, 'prompt', { placement: 1 })).toBe('U text');
    expect(applyScripts('user text', scripts, 'prompt', { placement: 2 })).toBe('user text');
    const noPlacement = script({ placement: undefined, findRegex: '/ai/g', replaceString: 'A' });
    expect(applyScripts('ai text', [noPlacement], 'prompt', { placement: 2 })).toBe('A text');
    expect(applyScripts('ai text', [noPlacement], 'prompt', { placement: 1 })).toBe('ai text');
  });

  test('minDepth and maxDepth bound a script relative to the newest message', () => {
    const scripts = [script({ findRegex: '/STATE/g', replaceString: '', minDepth: 2 })];
    expect(applyScripts('STATE', scripts, 'prompt', { depth: 1 })).toBe('STATE');
    expect(applyScripts('STATE', scripts, 'prompt', { depth: 2 })).toBe('');
    expect(applyScripts('STATE', scripts, 'prompt', { depth: 3 })).toBe('');
    const capped = [script({ findRegex: '/x/g', replaceString: 'y', maxDepth: 1 })];
    expect(applyScripts('x', capped, 'prompt', { depth: 1 })).toBe('y');
    expect(applyScripts('x', capped, 'prompt', { depth: 2 })).toBe('x');
  });

  test('disabled scripts are skipped and placementForRole maps user to 1 and assistant to 2', () => {
    expect(placementForRole('user')).toBe(1);
    expect(placementForRole('assistant')).toBe(2);
    expect(placementForRole('system')).toBe(2);
    expect(
      applyScripts('x', [script({ disabled: true, findRegex: '/x/g', replaceString: 'y' })], 'prompt'),
    ).toBe('x');
  });
});

describe('applyScripts — replacement', () => {
  test('numbered groups, named groups and {{match}}', () => {
    expect(
      applyScripts(
        'Ada: hello',
        [script({ findRegex: '/(\\w+): (\\w+)/g', replaceString: '$1 says $2' })],
        'prompt',
      ),
    ).toBe('Ada says hello');
    expect(
      applyScripts(
        'Ada: hello',
        [script({ findRegex: '/(?<name>\\w+): (?<word>\\w+)/g', replaceString: '$<name>—$<word>' })],
        'prompt',
      ),
    ).toBe('Ada—hello');
    expect(
      applyScripts(
        'Ada: hello',
        [script({ findRegex: '/(\\w+): (\\w+)/g', replaceString: '[$0]' })],
        'prompt',
      ),
    ).toBe('[Ada: hello]');
    expect(
      applyScripts(
        'Ada: hello',
        [script({ findRegex: '/(\\w+): (\\w+)/g', replaceString: '[{{match}}]' })],
        'prompt',
      ),
    ).toBe('[Ada: hello]');
  });

  test('trimStrings are removed from expanded groups', () => {
    expect(
      applyScripts(
        'a<tag>X</tag>b',
        [script({ findRegex: '/<tag>([\\s\\S]*?)<\\/tag>/g', replaceString: '$1', trimStrings: ['X'] })],
        'prompt',
      ),
    ).toBe('ab');
    expect(
      applyScripts(
        '<tag>X</tag>',
        [script({ findRegex: '/(<tag>)([\\s\\S]*?)(<\\/tag>)/g', replaceString: '$2', trimStrings: ['X'] })],
        'prompt',
      ),
    ).toBe('');
  });

  test('scripts run in list order as a pipeline', () => {
    const scripts = [
      script({ findRegex: '/<gold>/g', replaceString: '<color>' }),
      script({ findRegex: '/<color>/g', replaceString: '<span style="color:gold;">' }),
    ];
    expect(applyScripts('<gold>hi', scripts, 'display')).toBe('<span style="color:gold;">hi');
  });

  test('a broken script is skipped and later scripts still run', () => {
    const scripts = [
      script({ findRegex: '/(unclosed/g', replaceString: 'x' }),
      script({ findRegex: '/a/g', replaceString: 'b' }),
    ];
    expect(applyScripts('a', scripts, 'prompt')).toBe('b');
  });

  test('empty input and empty script list pass through unchanged', () => {
    expect(applyScripts('', [script()], 'prompt')).toBe('');
    expect(applyScripts('x', [], 'prompt')).toBe('x');
  });
});
