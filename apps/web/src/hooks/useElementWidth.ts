import { useCallback, useState } from 'react';

/** Reports the content width of `element`, now and on every change. It is 0 without a layout. */
export function observeWidth(element: HTMLElement, onWidth: (width: number) => void): () => void {
  const { paddingLeft, paddingRight } = getComputedStyle(element);
  const padding = (parseFloat(paddingLeft) || 0) + (parseFloat(paddingRight) || 0);
  onWidth(Math.max(element.clientWidth - padding, 0));
  const observer = new ResizeObserver(([entry]) => {
    if (entry) onWidth(entry.contentRect.width);
  });
  observer.observe(element);
  return () => observer.disconnect();
}

/** The width of the element `ref` is put on, or 0 while it has no layout, such as in a hidden tab. */
export function useElementWidth() {
  const [width, setWidth] = useState(0);

  const ref = useCallback(
    (element: HTMLElement | null) => (element ? observeWidth(element, setWidth) : undefined),
    []
  );

  return { ref, width };
}
