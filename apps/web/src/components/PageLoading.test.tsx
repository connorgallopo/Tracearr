import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import { FullPageSpinner, SlowSpinner, WaitStatus } from './PageLoading';

const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));

describe('WaitStatus', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('announces one slow wait once, whichever spinner shows it', () => {
    const { rerender } = render(<WaitStatus>{<FullPageSpinner />}</WaitStatus>);
    const status = screen.getByRole('status');
    wait(200);
    expect(status).toBeEmptyDOMElement();

    rerender(<WaitStatus>{<SlowSpinner />}</WaitStatus>);
    wait(100);
    expect(status).toHaveTextContent('common:states.loading');
    expect(screen.getAllByRole('status')).toEqual([status]);

    // A redirect shows its page for a moment before the next wait
    rerender(<WaitStatus>{<p>a redirect</p>}</WaitStatus>);
    wait(50);
    rerender(<WaitStatus>{<SlowSpinner />}</WaitStatus>);
    expect(status).toHaveTextContent('common:states.loading');

    rerender(<WaitStatus>{<p>the page</p>}</WaitStatus>);
    wait(100);
    expect(status).toBeEmptyDOMElement();
  });
});
