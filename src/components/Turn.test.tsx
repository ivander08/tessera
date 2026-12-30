import { describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import type { MessageProse } from '../lib/apiTypes';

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
globals.HTMLInputElement = window.HTMLInputElement;
globals.Event = window.Event;
globals.Node = window.Node;
globals.localStorage = window.localStorage;
globals.IS_REACT_ACT_ENVIRONMENT = true;

// Dynamic imports because `react-dom/client` reads `document` at import time and the DOM
// globals above must exist first; a static import would be hoisted ahead of them.
const { createRoot } = await import('react-dom/client');
const { act, createElement } = await import('react');
const { Turn, thinkingLabel, THINKING_AFTER_MS } = await import('./Turn');

const flagged: MessageProse = {
  status: 'issues',
  count: 1,
  violations: [{ detail: 'opens on the previous reply’s phrase' }] as unknown as MessageProse['violations'],
};

async function render(hideProseFlags?: boolean) {
  const container = window.document.createElement('div');
  window.document.body.appendChild(container);
  const root = createRoot(container as unknown as Parameters<typeof createRoot>[0]);
  await act(async () => {
    root.render(
      createElement(Turn, {
        message: { id: 'm1', role: 'assistant', content: 'Steam curls off the water.', prose: flagged },
        name: 'Sydney',
        macros: { char: 'Sydney', user: 'User' },
        ...(hideProseFlags ? { hideProseFlags: true } : {}),
      }),
    );
  });
  const text = container.textContent ?? '';
  await act(async () => root.unmount());
  container.remove();
  return text;
}

describe('thinkingLabel', () => {
  test('waiting ages into thinking after the threshold, other phases pass through', () => {
    expect(thinkingLabel('waiting', 0)).toBe('waiting');
    expect(thinkingLabel('waiting', THINKING_AFTER_MS - 1)).toBe('waiting');
    expect(thinkingLabel('waiting', THINKING_AFTER_MS)).toBe('thinking');
    expect(thinkingLabel('waiting', 60_000)).toBe('thinking');
    expect(thinkingLabel('thinking', 0)).toBe('thinking');
    expect(thinkingLabel('assembling', 60_000)).toBe('assembling');
    expect(thinkingLabel(undefined, 60_000)).toBeUndefined();
  });
});

describe('Turn prose flag line', () => {
  test('shows the Flagged line by default', async () => {
    const text = await render();
    expect(text).toContain('Flagged');
    expect(text).toContain('opens on the previous reply’s phrase');
    expect(text).toContain('Steam curls off the water.');
  });

  test('hideProseFlags drops the line but keeps the reply', async () => {
    const text = await render(true);
    expect(text).not.toContain('Flagged');
    expect(text).toContain('Steam curls off the water.');
  });
});
