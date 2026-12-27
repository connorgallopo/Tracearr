import { describe, it, expect } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter } from 'react-router';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { ShareList } from './ShareList';

const renderList = () =>
  render(
    <MemoryRouter>
      <ShareList
        label="Video codecs"
        rows={[
          { id: 'h264', name: 'H.264', count: 14080, percent: 63.4, target: { href: '/browse' } },
          {
            id: 'hevc',
            name: 'HEVC',
            count: 12,
            percent: 1.2,
            target: {
              menu: (
                <DropdownMenuItem asChild>
                  <Link to="/browse?type=show">Browse shows</Link>
                </DropdownMenuItem>
              ),
            },
          },
          { id: 'other', name: 'Other', count: 3, percent: 0.3, detail: 'MP2, PCM' },
        ]}
      />
    </MemoryRouter>
  );

describe('ShareList', () => {
  it('prints name, exact count and share of every row, and what an Other row holds', () => {
    renderList();
    const rows = within(screen.getByRole('list', { name: 'Video codecs' })).getAllByRole(
      'listitem'
    );
    expect(rows.map((row) => row.textContent)).toEqual([
      'H.26414,08063.4%',
      'HEVC121.2%',
      'OtherMP2, PCM30.3%',
    ]);
  });

  it('links a row, opens a menu from a row, and leaves a row without a target alone', async () => {
    renderList();
    expect(screen.getByRole('link', { name: /H\.264/ })).toHaveAttribute('href', '/browse');
    expect(screen.getAllByRole('button')).toHaveLength(1);

    screen.getByRole('button', { name: /HEVC/ }).focus();
    await userEvent.keyboard('{Enter}');
    expect(screen.getByRole('menuitem', { name: 'Browse shows' })).toHaveAttribute(
      'href',
      '/browse?type=show'
    );
  });
});
