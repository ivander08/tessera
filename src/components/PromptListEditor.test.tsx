import { describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import type { PresetPrompt } from '../lib/presets/promptList';

/**
 * A DOM for React to render into, registered before `react-dom/client` is imported, as in
 * `CraftPanel.test.tsx`.
 */
const window = new Window({ url: 'http://localhost/' });
const globals = globalThis as unknown as Record<string, unknown>;
globals.window = window;
globals.document = window.document;
globals.navigator = window.navigator;
globals.HTMLElement = window.HTMLElement;
globals.HTMLTextAreaElement = window.HTMLTextAreaElement;
globals.Event = window.Event;
globals.Node = window.Node;
globals.localStorage = window.localStorage;
globals.IS_REACT_ACT_ENVIRONMENT = true;

// Dynamic imports because `react-dom/client` reads `document` at import time and the DOM
// globals above must exist first; a static import would be hoisted ahead of them.
const { createRoot } = await import('react-dom/client');
const { act, createElement } = await import('react');
const { PromptListEditor } = await import('./PromptListEditor');

const prompt: PresetPrompt = {
  identifier: 'len',
  name: '📝Total Output Length🚦',
  role: 'system',
  content: 'AI Response Length: 4 to 8 paragraphs, 400 to 600 words.',
};

async function mount(onPromptsChange?: (next: PresetPrompt[]) => void) {
  const container = window.document.createElement('div');
  window.document.body.appendChild(container);
  const root = createRoot(container as unknown as Parameters<typeof createRoot>[0]);
  await act(async () => {
    root.render(
      createElement(PromptListEditor, {
        prompts: [prompt],
        order: [{ identifier: 'len', enabled: true }],
        onChange: () => {},
        ...(onPromptsChange ? { onPromptsChange } : {}),
      }),
    );
  });
  return {
    container,
    dispose: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

describe('PromptListEditor prompt text', () => {
  test('without onPromptsChange the entry previews read-only, as before', async () => {
    const { container, dispose } = await mount();
    const view = [...container.querySelectorAll('button')].find((b) => b.textContent === 'View') as unknown as
      | HTMLButtonElement
      | undefined;
    await act(async () => view?.click());
    expect(container.querySelector('textarea')).toBeNull();
    expect(container.querySelector('pre')?.textContent).toContain('4 to 8 paragraphs');
    await dispose();
  });

  test('with onPromptsChange the entry is a textarea writing the edited text back', async () => {
    const seen: PresetPrompt[][] = [];
    const { container, dispose } = await mount((next) => seen.push(next));
    const view = [...container.querySelectorAll('button')].find((b) => b.textContent === 'View') as unknown as
      | HTMLButtonElement
      | undefined;
    await act(async () => view?.click());

    const area = container.querySelector('textarea') as unknown as HTMLTextAreaElement | null;
    expect(area).not.toBeNull();
    expect(area?.value).toBe(prompt.content);

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        'value',
      )?.set;
      setter?.call(area, 'AI Response Length: 6 to 10 paragraphs, 500 to 800 words.');
      const HappyEvent = window.Event as unknown as typeof Event;
      area?.dispatchEvent(new HappyEvent('input', { bubbles: true }));
    });

    expect(seen.length).toBeGreaterThan(0);
    expect(seen[seen.length - 1][0].content).toBe(
      'AI Response Length: 6 to 10 paragraphs, 500 to 800 words.',
    );
    await dispose();
  });
});
