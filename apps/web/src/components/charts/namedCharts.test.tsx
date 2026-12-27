import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render } from '@testing-library/react';
import type { LibraryQualityResponse, LibraryStorageResponse } from '@tracearr/shared';
import { QualityTimelineChart } from './QualityTimelineChart';
import { StoragePredictionChart } from './StoragePredictionChart';

const t = vi.hoisted(() => (key: string) => key);
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t }) }));

const drawn = vi.hoisted(() => [] as { options: unknown; containerProps: unknown }[]);
vi.mock('highcharts-react-official', () => ({
  HighchartsReact: (props: { options: unknown; containerProps: unknown }) => {
    drawn.push(props);
    return null;
  },
}));

const QUALITY = {
  data: [{ day: '2026-12-01', totalItems: 10, counts: { sd: 4 } }],
} as unknown as LibraryQualityResponse;
const STORAGE = {
  current: { totalSizeBytes: '10' },
  history: [{ day: '2026-12-01', totalSizeBytes: '10' }],
  growthRate: { bytesPerDay: '0' },
  predictions: { confidence: null },
} as unknown as LibraryStorageResponse;

describe('named charts', () => {
  beforeEach(() => {
    drawn.length = 0;
  });

  // Highcharts updates a chart whenever either object is a new one
  it.each([
    ['quality', () => <QualityTimelineChart label="Quality" data={QUALITY} />],
    ['storage', () => <StoragePredictionChart label="Storage" data={STORAGE} />],
  ])('leaves a drawn %s chart alone when nothing about it changed', (_, chart) => {
    const { rerender } = render(chart());
    rerender(chart());

    expect(drawn).toHaveLength(2);
    expect(drawn[1]?.options).toBe(drawn[0]?.options);
    expect(drawn[1]?.containerProps).toBe(drawn[0]?.containerProps);
    expect(drawn[0]?.containerProps).toMatchObject({ role: 'img' });
  });
});
