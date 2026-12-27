import { afterEach, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { DEFAULT_CRAFT } from '../lib/scene/setup';
import type { PromptListSummary } from '../lib/presets/promptList';

/**
 * A DOM for React to render into, registered before `react-dom/client` is imported, as in
 * `KnobEditor.test.tsx`.
 */
const window = new Window({ url: 'http://localhost/' });
const globals = globalThis as unknown as Record<string, unknown>;
globals.window = window;
globals.document = window.document;
globals.navigator = window.navigator;
globals.HTMLElement = window.HTMLElement;
globals.HTMLInputElement = window.HTMLInputElement;
globals.Event = window.Event;
globals.Node = window.Node;
globals.localStorage = window.localStorage;
globals.IS_REACT_ACT_ENVIRONMENT = true;

// Dynamic imports because `react-dom/client` reads `document` at import time and the DOM
// globals above must exist first; a static import would be hoisted ahead of them.
const { createRoot } = await import('react-dom/client');
const { act, createElement } = await import('react');
const { MemoryRouter } = await import('react-router');
const { ToastProvider } = await import('./Toast');
const { CraftPanel } = await import('./CraftPanel');

const realFetch = globalThis.fetch;

function scenePayload(promptList: PromptListSummary | null) {
  return {
    setup: {
      craft: DEFAULT_CRAFT,
      timePace: 'auto',
      proseGuard: 'button',
      proseBans: [],
      proseSample: '',
      proseGuardApply: false,
    },
    updatedAt: 0,
    promptList,
  };
}

const promptList: PromptListSummary = {
  presetId: 'ff',
  presetName: 'Freaky Frankenstein 6.0',
  promptCount: 4,
  entries: [
    {
      identifier: 'main',
      name: 'Main Prompt',
      role: 'system',
      injectionPosition: 0,
      injectionDepth: 4,
      placement: 'head',
    },
    {
      identifier: 'charDescription',
      name: 'Char Description',
      role: 'system',
      injectionPosition: 0,
      injectionDepth: 4,
      placement: 'marker',
    },
    {
      identifier: 'chatHistory',
      name: 'Chat History',
      role: 'system',
      injectionPosition: 0,
      injectionDepth: 4,
      placement: 'marker',
    },
    {
      identifier: 'is',
      name: 'Internal States',
      role: 'user',
      injectionPosition: 1,
      injectionDepth: 0,
      placement: 'injected',
    },
  ],
};

async function mount(payload: unknown) {
  globals.fetch = (async () =>
    new Response(JSON.stringify(payload), {
      headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch;

  const container = window.document.createElement('div');
  window.document.body.appendChild(container);
  const root = createRoot(container as unknown as Parameters<typeof createRoot>[0]);

  await act(async () => {
    root.render(
      createElement(
        MemoryRouter,
        null,
        createElement(ToastProvider, null, createElement(CraftPanel, { chatId: 'chat-1' })),
      ),
    );
  });
  // `useAsync` settles a promise before it can render the panel's body.
  await act(async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 0);
    await promise;
  });

  return {
    container,
    dispose: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

function sectionWith(container: HTMLElement, heading: string): Element {
  const section = [...container.querySelectorAll('section')].find((candidate) =>
    candidate.textContent?.includes(heading),
  );
  if (!section) throw new Error(`No section containing "${heading}"`);
  return section;
}

describe('CraftPanel with a prompt-list preset', () => {
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test('names the owning preset and disables the craft controls', async () => {
    const { container, dispose } = await mount(scenePayload(promptList));
    const text = container.textContent ?? '';

    expect(text).toContain('Freaky Frankenstein 6.0 owns the prompt (4 of 4 entries on)');
    expect(text).toContain("Tessera's craft settings are not sent while it is active");

    for (const heading of ['Written into the cached prefix', 'Sent with every turn']) {
      const section = sectionWith(container as unknown as HTMLElement, heading);
      const controls = [...section.querySelectorAll('input, select, button')];
      expect(controls.length).toBeGreaterThan(0);
      expect(controls.every((control) => (control as HTMLInputElement).disabled)).toBe(true);
    }

    // Time pace is scene state, not a craft prompt, and still works.
    const timePace = [...container.querySelectorAll('select')].find((select) =>
      select.closest('label')?.textContent?.includes('Time pace'),
    ) as HTMLSelectElement | undefined;
    expect(timePace?.disabled).toBe(false);

    await dispose();
  });

  test('the preview says the craft blocks are omitted and lists the preset entries', async () => {
    const { container, dispose } = await mount(scenePayload(promptList));

    const tab = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'What the model is told',
    ) as unknown as HTMLButtonElement | undefined;
    expect(tab).toBeDefined();
    await act(async () => {
      tab?.click();
    });

    const text = container.textContent ?? '';
    expect(text).toContain('Not sent: Freaky Frankenstein 6.0 owns the prompt');
    expect(text).toContain('Main Prompt');
    expect(text).toContain('marker · charDescription');
    expect(text).toContain('user · injected after the user message');
    expect(text).toContain('4 of 4 entries on');
    expect(text).not.toContain('Craft block');

    await dispose();
  });

  test('a chat without a prompt list keeps the craft controls enabled and the craft preview', async () => {
    const { container, dispose } = await mount(scenePayload(null));
    const text = container.textContent ?? '';

    expect(text).not.toContain('owns the prompt');
    for (const heading of ['Written into the cached prefix', 'Sent with every turn']) {
      const section = sectionWith(container as unknown as HTMLElement, heading);
      const controls = [...section.querySelectorAll('input, select')];
      expect(controls.length).toBeGreaterThan(0);
      expect(controls.some((control) => (control as HTMLInputElement).disabled)).toBe(false);
    }

    const tab = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'What the model is told',
    ) as unknown as HTMLButtonElement | undefined;
    await act(async () => {
      tab?.click();
    });
    expect(container.textContent ?? '').toContain('Craft block · prefix');

    await dispose();
  });
});
