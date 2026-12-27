import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { makeServers } from '@/test/servers';
import { ServerNames } from './ServerNames';

const layout = vi.hoisted(() => ({ mobile: false }));
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => layout.mobile }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { count: number }) => (options ? `${key}:${options.count}` : key),
  }),
}));

describe('ServerNames', () => {
  it('names up to three servers', () => {
    layout.mobile = false;
    render(<ServerNames servers={makeServers(3)} />);

    expect(screen.getAllByText(/^Server \d$/)).toHaveLength(3);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('counts the rest and opens to all of them by keyboard', async () => {
    layout.mobile = false;
    render(<ServerNames servers={makeServers(10)} />);
    expect(screen.getAllByText(/^Server \d+$/)).toHaveLength(2);

    await userEvent.tab();
    expect(screen.getByRole('button', { name: 'media.posterCard.moreServers:8' })).toHaveFocus();
    await userEvent.keyboard('{Enter}');

    expect(screen.getAllByRole('listitem')).toHaveLength(10);
  });

  it('gives only the count of several on a phone', () => {
    layout.mobile = true;
    render(<ServerNames servers={makeServers(3)} />);

    expect(screen.queryByText('Server 1')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'common:count.server:3' })).toBeInTheDocument();
  });
});
