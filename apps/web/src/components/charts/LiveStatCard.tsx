import { useMemo, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import Highcharts from 'highcharts';
import { HighchartsReact } from 'highcharts-react-official';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { ChartSkeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import { ChartEmpty } from './ChartEmpty';
import { namedChartAbove } from './chartUtils';

export const LIVE_CHART_HEIGHT = 180;
/** With the list of servers below in place of the legend inside the chart. */
export const LIVE_CHART_HEIGHT_LISTED = 150;

// In highcharts-react's effect deps - inline literals would update per render.
// animation:false, or the default swing cancels the in-flight pan
const UPDATE_ARGS: [boolean, boolean, boolean] = [true, true, false];

/** One series' name and average under a live chart, its dot in the series color. */
export function LiveStatAverage({
  color,
  name,
  value,
}: {
  color: string;
  name?: string;
  value: string;
}) {
  const { t } = useTranslation('pages');
  return (
    <span>
      <span style={{ color }}>{'\u25CF'}</span> {name} {t('dashboard.resources.average')}{' '}
      <span className="text-foreground font-medium">{value}</span>
    </span>
  );
}

/** The live cards beside each other where each has room for its chart, by the width they are given. */
export function LiveChartGrid({
  bandwidth,
  children,
}: {
  /** Whether there is a third card, which is as wide as the two above it when they are in pairs. */
  bandwidth: boolean;
  children: ReactNode;
}) {
  return (
    <div className="@container">
      <div
        className={cn(
          'grid gap-4 @2xl:grid-cols-2',
          bandwidth && '@max-4xl:@2xl:*:last:col-span-2 @4xl:grid-cols-3'
        )}
      >
        {children}
      </div>
    </div>
  );
}

interface LiveStatCardProps {
  title: ReactNode;
  isLoading?: boolean;
  hasData: boolean;
  emptyMessage: ReactNode;
  chartRef: RefObject<HighchartsReact.RefObject | null>;
  options: Highcharts.Options;
  height?: number;
  /** Shown under a drawn chart */
  averages?: ReactNode;
  /** The servers behind the lines, shown whether or not there is a line to draw */
  list?: ReactNode;
  /** Names the chart for screen readers */
  label: string;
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
  height = LIVE_CHART_HEIGHT,
  averages,
  list,
  label,
  containerRef,
  narrow,
}: LiveStatCardProps) {
  const containerProps = useMemo(() => namedChartAbove(label), [label]);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-sm font-medium">{title}</CardTitle>
      </CardHeader>
      <CardContent ref={containerRef}>
        {isLoading ? (
          <ChartSkeleton height={height} />
        ) : !hasData ? (
          <ChartEmpty height={height} message={emptyMessage} />
        ) : (
          <>
            {/* The library draws in an effect: without this height the page jumps */}
            <div style={{ minHeight: height }}>
              {/* A fresh chart per layout: an update that changes the legend lays
                  the y-axis ticks out for a stale plot height until the next redraw */}
              <HighchartsReact
                key={narrow ? 'narrow' : 'wide'}
                ref={chartRef}
                highcharts={Highcharts}
                options={options}
                updateArgs={UPDATE_ARGS}
                containerProps={containerProps}
              />
            </div>
            {averages && (
              <div className="text-muted-foreground mt-1 flex flex-wrap justify-end gap-x-4 gap-y-1 pr-2 text-xs">
                {averages}
              </div>
            )}
          </>
        )}
        {list}
      </CardContent>
    </Card>
  );
}
