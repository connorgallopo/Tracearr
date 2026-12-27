import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useIsNarrow } from './useIsNarrow';

describe('useIsNarrow', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('measures the content width on the first render, net of horizontal padding', () => {
    const element = document.createElement('div');
    element.style.paddingLeft = '10px';
    element.style.paddingRight = '10px';
    document.body.append(element);
    const ref = { current: element };
    const measure = (clientWidth: number) => {
      Object.defineProperty(element, 'clientWidth', { configurable: true, value: clientWidth });
      return renderHook(() => useIsNarrow(ref)).result.current;
    };

    expect(measure(420)).toBe(true);
    expect(measure(421)).toBe(false);
    // Not laid out yet, which says nothing about the room there will be
    expect(measure(0)).toBe(false);

    element.remove();
  });

  it('is narrow at 400 px of content width and wide one pixel past it', () => {
    let resize: ResizeObserverCallback = () => undefined;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: ResizeObserverCallback) {
          resize = callback;
        }
        observe() {}
        disconnect() {}
      }
    );
    const ref = { current: document.createElement('div') };
    const { result } = renderHook(() => useIsNarrow(ref));

    const resizeTo = (width: number) =>
      act(() => resize([{ contentRect: { width } } as ResizeObserverEntry], {} as ResizeObserver));

    resizeTo(400);
    expect(result.current).toBe(true);
    resizeTo(401);
    expect(result.current).toBe(false);
  });
});
