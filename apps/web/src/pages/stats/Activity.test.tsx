import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { StatsActivity } from './Activity';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: object) => (vars ? `${key}:${JSON.stringify(vars)}` : key),
  }),
}));

const { seriesChart } = vi.hoisted(() => ({ seriesChart: vi.fn((_props: unknown) => null) }));
vi.mock('@/components/charts', () => ({
  MediaTypeSeriesChart: seriesChart,
  useChartLink: () => ({}),
  PlatformChart: () => null,
  DayOfWeekChart: () => null,
  HourOfDayChart: () => null,
  QualityChart: () => null,
  ConcurrentChart: () => null,
  EngagementBreakdownChart: () => null,
  PlaysVsSessionsChart: () => null,
}));

vi.mock('@/hooks/queries', () => ({
  usePlaysSeries: vi.fn(),
  usePlaysByDayOfWeek: vi.fn(),
  usePlaysByHourOfDay: vi.fn(),
  usePlatformStats: vi.fn(),
  useQualityStats: vi.fn(),
  useConcurrentStats: vi.fn(),
  useEngagementStats: vi.fn(),
}));

const auth = vi.hoisted(() => ({ role: 'owner' }));
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => ({ user: { role: auth.role } }) }));
vi.mock('@/hooks/useServer', () => ({
  useServer: () => ({ selectedServerIds: ['srv-1', 'srv-2'] }),
}));

import * as queries from '@/hooks/queries';

const idle = { data: undefined, isLoading: false, isError: false, error: null, refetch: vi.fn() };

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/stats/activity?period=week']}>
      <StatsActivity />
    </MemoryRouter>
  );
}

function cardTitled(title: string) {
  return screen.getByText(title).closest('[data-slot="card"]');
}

describe('StatsActivity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.role = 'owner';
    for (const hook of Object.values(queries)) {
      vi.mocked(hook as () => unknown).mockReturnValue(idle);
    }
  });

  it('reads the series once and draws it in plays and in hours, linked', () => {
    renderPage();

    const serverIds = ['srv-1', 'srv-2'];
    expect(queries.usePlaysSeries).toHaveBeenCalledWith(expect.anything(), serverIds);
    for (const hook of [queries.usePlaysByDayOfWeek, queries.usePlaysByHourOfDay]) {
      expect(hook).toHaveBeenCalledWith(expect.anything(), serverIds, { groupBy: 'mediaType' });
    }
    const [plays, hours] = seriesChart.mock.calls.map(
      ([props]) => props as { unit: string; link: unknown }
    );
    expect(plays?.unit).toBe('plays');
    expect(hours?.unit).toBe('hours');
    expect(plays?.link).toBe(hours?.link);
  });

  it('puts Hours Over Time directly after Plays Over Time', () => {
    renderPage();

    const titles = [...document.querySelectorAll('[data-slot="card-title"]')].map(
      (title) => title.textContent
    );
    expect(titles.slice(0, 2)).toEqual(['activity.playsOverTime', 'activity.hoursOverTime']);
  });

  it('gives Concurrent Streams a full-width row for staff and Engagement Breakdown one for members', () => {
    const { unmount } = renderPage();
    expect(cardTitled('activity.concurrentStreams')).toHaveClass('md:col-span-2');
    expect(cardTitled('activity.engagementBreakdown')).not.toHaveClass('md:col-span-2');
    unmount();

    auth.role = 'member';
    renderPage();
    expect(cardTitled('activity.engagementBreakdown')).toHaveClass('md:col-span-2');
  });

  it('shows the range total on the hours card', () => {
    vi.mocked(queries.usePlaysSeries).mockReturnValue({
      ...idle,
      data: {
        data: [
          {
            date: '2026-10-12',
            serverId: 'srv-1',
            mediaType: 'movie',
            count: 1,
            durationMs: 5_400_000,
          },
          {
            date: '2026-10-13',
            serverId: 'srv-2',
            mediaType: 'show',
            count: 1,
            durationMs: 1_800_000,
          },
        ],
        meta: {
          bucket: 'day',
          rangeStart: null,
          rangeEnd: '2026-10-14T00:00:00.000Z',
          partial: { first: false, last: false },
          inProgress: false,
        },
      },
    } as unknown as ReturnType<typeof queries.usePlaysSeries>);

    renderPage();

    expect(screen.getByText('activity.totalHours:{"value":"2h"}')).toBeInTheDocument();
  });
});
