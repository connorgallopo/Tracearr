import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import Highcharts from 'highcharts';
import { HighchartsReact } from 'highcharts-react-official';
import { BarChart3 } from 'lucide-react';
import {
  RESOLUTION_LABELS,
  resolutionBucket,
  type LibraryQualityResponse,
  type ResolutionLabel,
} from '@tracearr/shared';
import { ChartSkeleton } from '@/components/ui/skeleton';
import { EmptyState } from '@/components/ui/empty-state';
import { formatDate, axisDateTimeLabelFormats, parseChartDate } from '@/lib/dateFormat';
import { RESOLUTION_COLORS } from '@/lib/resolutionColors';
import {
  AXIS_LABEL_STYLE,
  AXIS_LINE_COLOR,
  baseChartOptions,
  chartLang,
  LEGEND_MUTED,
  namedChart,
  NO_TITLE,
  TOOLTIP_SURFACE,
} from './chartUtils';
import { ChartEmpty } from './ChartEmpty';

// Neighboring ramp steps are close in color, so each tier also gets its own stroke pattern.
const TIER_DASH: Record<ResolutionLabel, Highcharts.DashStyleValue> = {
  '8K': 'Solid',
  '4K': 'ShortDash',
  '1440p': 'ShortDot',
  '1080p': 'LongDash',
  '720p': 'DashDot',
  '480p': 'Dot',
  SD: 'LongDashDot',
};

// Dash and gap lengths Highcharts draws for each pattern, in line widths
const DASH_LENGTHS: Partial<Record<Highcharts.DashStyleValue, number[]>> = {
  ShortDash: [3, 1],
  ShortDot: [1, 1],
  LongDash: [8, 3],
  DashDot: [4, 3, 1, 3],
  Dot: [1, 3],
  LongDashDot: [8, 3, 1, 3],
};
const KEY_LINE_WIDTH = 2;

/** The tiers any of these servers has at some point in the range, highest first. */
export function qualityTiers(all: LibraryQualityResponse[]): ResolutionLabel[] {
  return RESOLUTION_LABELS.filter((label) =>
    all.some(({ data }) => data.some((day) => day.counts[resolutionBucket(label) ?? 'sd'] > 0))
  );
}

/** The line color and pattern of each tier, for charts that share one legend. */
export function QualityLegend({ tiers }: { tiers: ResolutionLabel[] }) {
  return (
    <ul className="text-muted-foreground flex flex-wrap gap-x-4 gap-y-1 text-xs">
      {tiers.map((tier) => (
        <li key={tier} className="flex items-center gap-1.5">
          <svg aria-hidden="true" width={30} height={8} viewBox="0 0 30 8">
            <path
              d="M0 4H30"
              stroke={RESOLUTION_COLORS[tier]}
              strokeWidth={KEY_LINE_WIDTH}
              strokeDasharray={DASH_LENGTHS[TIER_DASH[tier]]
                ?.map((length) => length * KEY_LINE_WIDTH)
                .join(' ')}
            />
          </svg>
          {tier}
        </li>
      ))}
    </ul>
  );
}

interface QualityTimelineChartProps {
  /** Names the chart for screen readers. */
  label: string;
  data: LibraryQualityResponse | undefined;
  isLoading?: boolean;
  height?: number;
  /** For small charts beside each other under a QualityLegend: no legend or axis title of its own. */
  compact?: boolean;
}

export function QualityTimelineChart({
  label,
  data,
  isLoading,
  height = 250,
  compact = false,
}: QualityTimelineChartProps) {
  const { t } = useTranslation(['pages', 'common']);
  const options = useMemo<Highcharts.Options>(() => {
    if (!data?.data || data.data.length === 0) {
      return {};
    }

    const totalByDay = new Map(data.data.map((d) => [parseChartDate(d.day), d.totalItems]));
    const countOf = (label: (typeof RESOLUTION_LABELS)[number], d: (typeof data.data)[number]) =>
      d.counts[resolutionBucket(label) ?? 'sd'];
    // Worst tier first so the legend and stacking read upward; a tier nobody has stays off the chart
    const shownLabels = [...RESOLUTION_LABELS]
      .reverse()
      .filter((label) => data.data.some((d) => countOf(label, d) > 0));

    return {
      lang: chartLang(),
      ...baseChartOptions({
        type: 'line',
        height,
        ...(compact && { spacing: [8, 8, 4, 4] }),
      }),
      legend: {
        enabled: !compact,
        align: 'right',
        verticalAlign: 'top',
        floating: false,
        itemStyle: { ...LEGEND_MUTED.itemStyle, fontWeight: 'normal', fontSize: '12px' },
        itemHoverStyle: LEGEND_MUTED.itemHoverStyle,
      },
      xAxis: {
        type: 'datetime',
        tickPixelInterval: compact ? 80 : 120,
        dateTimeLabelFormats: axisDateTimeLabelFormats(),
        labels: {
          style: { ...AXIS_LABEL_STYLE, fontSize: '12px' },
        },
        lineColor: AXIS_LINE_COLOR,
        tickColor: AXIS_LINE_COLOR,
        tickLength: 5,
        startOnTick: false,
        endOnTick: false,
      },
      yAxis: {
        title: compact
          ? NO_TITLE
          : {
              text: t('common:labels.items'),
              style: {
                color: 'oklch(var(--muted-foreground))',
                fontSize: '12px',
              },
            },
        tickAmount: compact ? 3 : undefined,
        labels: {
          style: { ...AXIS_LABEL_STYLE, fontSize: '12px' },
          formatter: function () {
            // Format large numbers with K suffix
            const value = this.value as number;
            if (value >= 1000) {
              return (value / 1000).toFixed(value >= 10000 ? 0 : 1) + 'K';
            }
            return String(value);
          },
        },
        gridLineColor: AXIS_LINE_COLOR,
        min: 0,
      },
      plotOptions: {
        line: {
          marker: {
            // Enable markers for single data points, otherwise hide them
            enabled: data.data.length < 3,
            radius: 4,
            states: {
              hover: {
                enabled: true,
                radius: 5,
              },
            },
          },
          lineWidth: compact ? 2 : 3,
          states: {
            hover: {
              lineWidth: compact ? 2 : 3,
            },
          },
        },
      },
      tooltip: {
        ...TOOLTIP_SURFACE,
        shared: true,
        // A small chart has no room for its own tooltip
        outside: compact,
        formatter: function () {
          const points = this.points || [];
          const dateStr = formatDate(this.x, { month: 'short', day: 'numeric', year: 'numeric' });

          // Tiers overlap (a 4K+1080p title counts in both), so the
          // denominator is the day's real title count, never the tier sum
          const total = totalByDay.get(Number(this.x)) ?? 0;
          let html = `<b>${dateStr}</b>`;
          [...points].reverse().forEach((point) => {
            const pct = total > 0 ? (((point.y || 0) / total) * 100).toFixed(1) : '0';
            html += `<br/><span style="color:${point.color}">●</span> ${point.series.name}: ${point.y?.toLocaleString()} (${pct}%)`;
          });
          html += `<br/><b>${t('library.charts.qualityTimeline.titles', { count: total })}</b>`;
          return html;
        },
      },
      series: shownLabels.map((label) => ({
        type: 'line' as const,
        name: label,
        data: data.data.map((d) => [parseChartDate(d.day), countOf(label, d)]),
        color: RESOLUTION_COLORS[label],
        dashStyle: TIER_DASH[label],
      })),
      responsive: {
        rules: [
          {
            condition: {
              maxWidth: 400,
            },
            chartOptions: {
              legend: {
                align: 'center',
                verticalAlign: 'bottom',
              },
            },
          },
        ],
      },
    };
  }, [data, height, compact, t]);

  // Highcharts updates the chart whenever this is a new object
  const containerProps = useMemo(() => namedChart(label), [label]);

  if (isLoading) {
    return <ChartSkeleton height={height} />;
  }

  if (!data || qualityTiers([data]).length === 0) {
    if (compact) {
      return (
        <ChartEmpty height={height} message={t('library.charts.qualityTimeline.empty.title')} />
      );
    }
    return (
      <EmptyState
        icon={BarChart3}
        title={t('library.charts.qualityTimeline.empty.title')}
        description={t('library.charts.qualityTimeline.empty.description')}
      />
    );
  }

  return (
    // The library draws in an effect: without this height the page jumps
    <div style={{ minHeight: height }}>
      <HighchartsReact highcharts={Highcharts} options={options} containerProps={containerProps} />
    </div>
  );
}
