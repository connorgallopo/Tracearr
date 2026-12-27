import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { BingeShow } from '@tracearr/shared';
import { makeServers } from '@/test/servers';
import { BingeHighlightsTable } from './BingeHighlightsTable';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const show: BingeShow = {
  showMediaId: 'show-1',
  showTitle: 'Severance',
  primaryServerId: 'srv-1',
  thumbPath: null,
  totalEpisodeWatches: 9,
  consecutiveEpisodes: 6,
  consecutivePct: 66.6,
  maxEpisodesInOneDay: 5,
  people: 2,
  serverIds: ['srv-1'],
};

describe('BingeHighlightsTable', () => {
  it('labels its columns from translations', () => {
    render(<BingeHighlightsTable data={[show]} />);
    for (const key of [
      'library.watch.binge.columns.show',
      'common:media.episode_plural',
      'library.watch.binge.columns.consecutive',
      'library.watch.binge.columns.people',
      'library.watch.binge.columns.maxPerDay',
    ]) {
      expect(screen.getByRole('columnheader', { name: key })).toBeInTheDocument();
    }
  });

  it('shows the loading and empty states from translations', () => {
    const { rerender } = render(<BingeHighlightsTable data={undefined} isLoading />);
    expect(screen.getByText('common:states.loading')).toBeInTheDocument();

    rerender(<BingeHighlightsTable data={[]} />);
    expect(screen.getByText('library.watch.binge.empty.title')).toBeInTheDocument();
    expect(screen.getByText('library.watch.binge.empty.description')).toBeInTheDocument();
  });

  it('shows the people count after the consecutive plays', () => {
    render(<BingeHighlightsTable data={[show]} />);
    const cells = screen.getAllByRole('cell').map((cell) => cell.textContent);
    expect(cells.slice(1, 4)).toEqual(['9', '6(67%)', '2']);
  });

  it('keeps two shows with the same title as separate rows', () => {
    render(<BingeHighlightsTable data={[show, { ...show, showMediaId: 'show-2' }]} />);
    expect(screen.getAllByText('Severance')).toHaveLength(2);
  });

  it('names the servers of a show', () => {
    render(
      <BingeHighlightsTable
        data={[{ ...show, serverIds: ['srv-1', 'srv-3'] }]}
        selectedServers={makeServers(3)}
        isMultiServer
      />
    );

    expect(screen.getByText('Server 1')).toBeInTheDocument();
    expect(screen.getByText('Server 3')).toBeInTheDocument();
    expect(screen.queryByText('Server 2')).not.toBeInTheDocument();
  });
});
