// Shared control tooltip: hover waits the fixed delay, keyboard focus opens
// directly, pointer leave, blur and Escape dismiss, touch pointers never
// open a bubble, and the trigger keeps its accessible name without any
// native title fallback.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Tooltip, TOOLTIP_DELAY_MS } from './Tooltip';
import '../i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Array<{ root: Root; container: HTMLElement }> = [];

function renderTooltip(label: string): HTMLButtonElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push({ root, container });
  act(() => {
    root.render(
      <Tooltip label={label}>
        <button type="button" aria-label={label}>
          act
        </button>
      </Tooltip>,
    );
  });
  const trigger = container.querySelector('button');
  if (trigger == null) throw new Error('tooltip trigger missing');
  return trigger;
}

// React derives enter and leave from the delegated over and out events,
// so the simulation drives those with an outside relatedTarget.
function pointerOver(pointerType: string): PointerEvent {
  return new PointerEvent('pointerover', { bubbles: true, pointerType, relatedTarget: document.body });
}

function pointerOut(pointerType: string): PointerEvent {
  return new PointerEvent('pointerout', { bubbles: true, pointerType, relatedTarget: document.body });
}

function bubble(): Element | null {
  return document.querySelector('[data-testid="tooltip"]');
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  for (const { root, container } of roots.splice(0)) {
    act(() => {
      root.unmount();
    });
    container.remove();
  }
  document.body.querySelectorAll('[data-testid="tooltip"]').forEach((node) => node.remove());
});

describe('shared tooltip', () => {
  it('waits the hover delay before showing, then shows the label', async () => {
    const trigger = renderTooltip('Add to queue');
    act(() => {
      trigger.dispatchEvent(pointerOver('mouse'));
    });
    expect(bubble()).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(TOOLTIP_DELAY_MS - 1);
    });
    expect(bubble()).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(bubble()?.textContent).toBe('Add to queue');
    expect(bubble()?.getAttribute('role')).toBe('tooltip');
  });

  it('keeps the trigger accessible and free of a native title', () => {
    const trigger = renderTooltip('Play next');
    expect(trigger.getAttribute('aria-label')).toBe('Play next');
    expect(trigger.hasAttribute('title')).toBe(false);
  });

  it('cancels a pending hover when the pointer leaves early', async () => {
    const trigger = renderTooltip('Play next');
    act(() => {
      trigger.dispatchEvent(pointerOver('mouse'));
    });
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    act(() => {
      trigger.dispatchEvent(pointerOut('mouse'));
    });
    await act(async () => {
      vi.advanceTimersByTime(TOOLTIP_DELAY_MS);
    });
    expect(bubble()).toBeNull();
  });

  it('dismisses an open bubble on pointer leave', async () => {
    const trigger = renderTooltip('Queue');
    act(() => {
      trigger.dispatchEvent(pointerOver('mouse'));
    });
    await act(async () => {
      vi.advanceTimersByTime(TOOLTIP_DELAY_MS);
    });
    expect(bubble()).not.toBeNull();
    act(() => {
      trigger.dispatchEvent(pointerOut('mouse'));
    });
    expect(bubble()).toBeNull();
  });

  it('opens directly on keyboard focus and dismisses on blur', () => {
    const trigger = renderTooltip('Mute');
    act(() => {
      trigger.focus();
    });
    expect(bubble()?.textContent).toBe('Mute');
    act(() => {
      trigger.blur();
    });
    expect(bubble()).toBeNull();
  });

  it('dismisses on Escape while focus stays on the trigger', () => {
    const trigger = renderTooltip('Mute');
    act(() => {
      trigger.focus();
    });
    expect(bubble()).not.toBeNull();
    act(() => {
      trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(bubble()).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('never opens for touch pointers', async () => {
    const trigger = renderTooltip('Queue');
    act(() => {
      trigger.dispatchEvent(pointerOver('touch'));
    });
    await act(async () => {
      vi.advanceTimersByTime(TOOLTIP_DELAY_MS * 2);
    });
    expect(bubble()).toBeNull();
  });
});
