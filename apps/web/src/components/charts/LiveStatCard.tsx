import type { ReactNode, RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import Highcharts from 'highcharts';
import { HighchartsReact } from 'highcharts-react-official';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { ChartSkeleton } from '@/components/ui/skeleton';
import { ChartEmpty } from './ChartEmpty';

export const LIVE_CHART_HEIGHT = 180;

// In highcharts-react's effect deps - inline literals would update per render.
// animation:false, or the default swing cancels the in-flight pan
const UPDATE_ARGS: [boolean, boolean, boolean] = [true, true, false];
// No height: a percentage resolves against the averages row too, and the
// wrapper grows by that row and pushes it out of the card
const CONTAINER_PROPS = { style: { width: '100%' } };

/** One series' average under a live chart, its dot in the series color. */
export function LiveStatAverage({ color, value }: { color: string; value: string }) {
  const { t } = useTranslation('pages');
  return (
    <span>
      <span style={{ color }}>{'\u25CF'}</span> {t('dashboard.resources.average')}{' '}
      <span className="text-foreground font-medium">{value}</span>
    </span>
  );
}

interface LiveStatCardProps {
  title: ReactNode;
  isLoading?: boolean;
  hasData: boolean;
  emptyMessage: string;
  chartRef: RefObject<HighchartsReact.RefObject | null>;
  options: Highcharts.Options;
  averages: ReactNode;
  /** Set on the card content, which is mounted in every state and whose content box is the chart's width */
  containerRef: RefObject<HTMLDivElement | null>;
  narrow: boolean;
}

export function LiveStatCard({
  title,
  isLoading,
  hasData,
  emptyMessage,
  chartRef,
  options,
  averages,
  containerRef,
  narrow,
}: LiveStatCardProps) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-sm font-medium">{title}</CardTitle>
      </CardHeader>
      <CardContent ref={containerRef}>
        {isLoading ? (
          <ChartSkeleton height={LIVE_CHART_HEIGHT} />
        ) : !hasData ? (
          <ChartEmpty height={LIVE_CHART_HEIGHT} message={emptyMessage} />
        ) : (
          <>
            {/* A fresh chart per layout: an update that changes the legend lays
                the y-axis ticks out for a stale plot height until the next redraw */}
            <HighchartsReact
              key={narrow ? 'narrow' : 'wide'}
              ref={chartRef}
              highcharts={Highcharts}
              options={options}
              updateArgs={UPDATE_ARGS}
              containerProps={CONTAINER_PROPS}
            />
            <div className="text-muted-foreground mt-1 flex flex-wrap justify-end gap-4 pr-2 text-xs">
              {averages}
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
