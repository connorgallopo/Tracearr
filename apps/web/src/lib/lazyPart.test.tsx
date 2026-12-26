import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: { item: string }) => (values ? `${key}:${values.item}` : key),
  }),
}));

import { isChunkError } from './chunkErrors';
import { lazyPart } from './lazyPart';

const Editor = ({ text }: { text: string }) => <p>editor with {text}</p>;

describe('lazyPart', () => {
  it('says what is missing, offers a reload, and gets it on another try', async () => {
    const error = new TypeError('Failed to fetch');
    const load = vi
      .fn<() => Promise<typeof Editor>>()
      .mockRejectedValueOnce(error)
      .mockResolvedValue(Editor);
    const Part = lazyPart(load);
    render(<Part text="hello" label="Intro" boxClassName="h-32" />);

    expect(await screen.findByText('common:errors.failedToLoad:Intro')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'common:actions.reload' })).toBeInTheDocument();
    expect(isChunkError(error)).toBe(true);

    await userEvent.click(screen.getByRole('button', { name: 'common:actions.tryAgain' }));
    expect(await screen.findByText('editor with hello')).toBeInTheDocument();
    expect(screen.queryByText('common:errors.failedToLoad:Intro')).toBeNull();
  });
});
