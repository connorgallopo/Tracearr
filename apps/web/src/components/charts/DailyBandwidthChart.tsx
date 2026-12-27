import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Highcharts from 'highcharts';
import { HighchartsReact } from 'highcharts-react-official';
import type { BandwidthSummary, DailyBandwidthRow, Server } from '@tracearr/shared';
// Direct paths, not the charts barrel: that pulls in highcharts-more, which fails to load under jsdom.
import { ChartEmpty } from '@/components/charts/ChartEmpty';
import { SERVER_ROWS_FROM } from '@/components/server';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { ChartSkeleton } from '@/components/ui/skeleton';
import { HOUR_MS } from '@/lib/dateFormat';
import { formatBytes, formatMbps, formatNumber } from '@/lib/formatters';
import {
  AXIS_LABEL_STYLE,
  AXIS_LINE_COLOR,
  baseChartOptions,
  chartLang,
  fadingFill,
  HOVER_MARKER,
  markedBucket,
  markedZones,
  mbpsTick,
  namedChartAbove,
  NO_TITLE,
  numberTick,
  PARTIAL_BUCKET_OPACITY,
  rangeTimeAxis,
  seriesBucketHeading,
  tooltipLine,
  TOOLTIP_SURFACE,
} from './chartUtils';
import { lineDash, serverLineColor, UNNAMED_LINE_COLOR } from './serverLines';
import { ServerPickList, useNamedServer, type ServerPickEntry } from './ServerPickList';
import { byteUnit } from './storageForecast';
import {
  usagePeriods,
  usageTotals,
  type UsagePeriod,
  type UsageRange,
  type UsageTotals,
} from './usagePeriods';

export type UsageView = 'data' | 'average';

const TOTAL_COLOR = 'oklch(var(--primary))';
const SESSIONS_COLOR = 'oklch(var(--muted-foreground) / 0.65)';
const PICKED_BAND = 'oklch(var(--muted-foreground) / 0.15)';
/** The two charts share these, so a day sits at the same place in both. */
const PLOT_MARGINS = { marginLeft: 76, marginRight: 10 };
const WHOLE_RANGE = 'range';
const NO_USAGE: UsageTotals = { bytes: 0, sessions: 0, averageMbps: null };

const SESSIONS_LABEL_KEYS = {
  day: 'pages:statsBandwidth.sessionsPerDay',
  week: 'pages:statsBandwidth.sessionsPerWeek',
  month: 'pages:statsBandwidth.sessionsPerMonth',
} as const;
const GROUPED_LABEL_KEYS = {
  week: 'pages:statsBandwidth.usageByWeek',
  month: 'pages:statsBandwidth.usageByMonth',
} as const;

const BUCKET_DAYS = { day: 1, week: 7, month: 28 } as const;

const mbps = (value: number | null) => (value === null ? '\u2014' : formatMbps(value));
const formatUsage = (totals: UsageTotals, view: UsageView) =>
  view === 'data' ? formatBytes(totals.bytes) : mbps(totals.averageMbps);

/** A value with nothing on either side of it, which a line alone would not show. */
function lonePoint(values: (number | null)[], index: number): boolean {
  const beside = [values[index - 1], values[index + 1]];
  return values[index] !== null && beside.every((value) => value === null || value === undefined);
}

interface DailyBandwidthChartProps {
  data: DailyBandwidthRow[] | undefined;
  range: UsageRange;
  view: UsageView;
  servers: Server[];
  /** The numbers of the cards above, so the list prints the same ones for the whole range. */
  summary?: BandwidthSummary;
  isLoading?: boolean;
  height?: number;
}

/**
 * Data transferred per day, or the average bitrate, which no chart may stack or add up. Below it
 * the sessions, and with several servers what each of them contributes.
 */
export function DailyBandwidthChart({
  data,
  range,
  view,
  servers,
  summary,
  isLoading,
  height = 230,
}: DailyBandwidthChartProps) {
  const { t } = useTranslation(['common', 'pages']);
  const [pickedStart, setPickedStart] = useState<number | null>(null);

  const usage = useMemo(() => (data?.length ? usagePeriods(data, range) : null), [data, range]);
  const many = servers.length >= SERVER_ROWS_FROM;
  const several = servers.length > 1;
  const { picked, named, onPick, onPoint } = useNamedServer(servers);
  const pickedPeriod = usage?.periods.find((period) => period.x === pickedStart);
  const pickedX = pickedPeriod?.x;

  const charts = useMemo(() => {
    if (!usage) return null;
    const { bucket, periods, meta } = usage;
    const xs = periods.map((period) => period.x);
    const heading = (x: number) => seriesBucketHeading(x, xs, meta, t);

    // The room of a column, also around the points of a line
    const width = Math.min(
      ...xs.slice(1).map((x, index) => x - (xs[index] ?? x)),
      BUCKET_DAYS[bucket] * 24 * HOUR_MS
    );
    const { time, xAxis } = rangeTimeAxis();
    const sharedAxis: Highcharts.XAxisOptions = {
      ...(xAxis as Highcharts.XAxisOptions),
      min: xs[0],
      max: xs[xs.length - 1],
      // No period is shorter, and one alone leaves the axis no span to choose its labels by
      minTickInterval: 24 * HOUR_MS,
      plotBands:
        pickedX === undefined
          ? []
          : [{ from: pickedX - width / 2, to: pickedX + width / 2, color: PICKED_BAND }],
    };

    const pickAt = (x: number) => {
      const near = xs.reduce((a, b) => (Math.abs(b - x) < Math.abs(a - x) ? b : a), xs[0] ?? x);
      setPickedStart((current) => (current === near ? null : near));
    };
    const base = (chartHeight: number): Highcharts.Options => ({
      lang: chartLang(),
      time,
      ...baseChartOptions({
        height: chartHeight,
        animation: false,
        ...PLOT_MARGINS,
        ...(several && {
          events: {
            click(event) {
              const at = (event as Highcharts.ChartClickEventObject).xAxis[0]?.value;
              if (at !== undefined) pickAt(at);
            },
          },
        }),
      }),
      legend: { enabled: false },
    });
    const series: Highcharts.PlotSeriesOptions = {
      animation: false,
      pointRange: width,
      states: { inactive: { opacity: 1 } },
      ...(several && {
        cursor: 'pointer',
        point: {
          events: {
            click() {
              pickAt(this.x);
            },
          },
        },
      }),
    };
    const column: Highcharts.PlotColumnOptions = {
      borderWidth: 0,
      borderRadius: 3,
      pointPadding: 0.12,
      groupPadding: 0.05,
      maxPointWidth: 48,
    };

    const { unit, divisor } = byteUnit(Math.max(...periods.map((period) => period.bytes), 0));
    const columnData = (valueOf: (period: UsagePeriod) => number) =>
      periods.map((period, index) => ({
        x: period.x,
        y: valueOf(period),
        ...(markedBucket(index, xs.length, meta.partial) && { opacity: PARTIAL_BUCKET_OPACITY }),
      }));
    const bytesOf = (period: UsagePeriod, id: string) => period.byServer.get(id)?.bytes ?? 0;
    const lineSeries = (
      name: string,
      color: string,
      valueOf: (period: UsagePeriod) => number | null,
      more: Partial<Highcharts.SeriesLineOptions> = {}
    ): Highcharts.SeriesLineOptions => {
      const line = periods.map(valueOf);
      return {
        type: 'line',
        name,
        color,
        zoneAxis: 'x',
        zones: markedZones(xs, meta.partial, color),
        ...more,
        data: line.map((y, index) => ({
          x: xs[index],
          y,
          ...(lonePoint(line, index) && { marker: { enabled: true, radius: 3, symbol: 'circle' } }),
        })),
      };
    };
    const averageOf = (id: string) => (period: UsagePeriod) =>
      period.byServer.get(id)?.averageMbps ?? null;
    const allServers = t('common:serverSelector.all');

    const dataSeries = (named: Server | undefined): Highcharts.SeriesOptionsType[] => {
      if (!several) {
        return [
          {
            type: 'column',
            name: t('pages:statsBandwidth.dataTransferred'),
            color: TOTAL_COLOR,
            data: columnData((period) => period.bytes / divisor),
          },
        ];
      }
      if (!many) {
        return servers.map((server, index) => ({
          type: 'column',
          name: server.name,
          color: serverLineColor(server, index),
          stacking: 'normal',
          borderWidth: 1,
          borderColor: 'oklch(var(--card))',
          data: columnData((period) => bytesOf(period, server.id) / divisor),
        }));
      }
      const part = (period: UsagePeriod) => (named ? bytesOf(period, named.id) : 0);
      return [
        {
          type: 'column',
          name: named?.name ?? '',
          color: named ? serverLineColor(named, servers.indexOf(named)) : 'transparent',
          stacking: 'normal',
          data: columnData((period) => part(period) / divisor),
        },
        {
          type: 'column',
          name: allServers,
          color: named ? UNNAMED_LINE_COLOR : TOTAL_COLOR,
          stacking: 'normal',
          data: columnData((period) => (period.bytes - part(period)) / divisor),
        },
      ];
    };
    const averageSeries = (named: Server | undefined): Highcharts.SeriesOptionsType[] => {
      const total = lineSeries(
        several ? allServers : t('pages:statsBandwidth.avgBitrate'),
        TOTAL_COLOR,
        (period) => period.averageMbps,
        { lineWidth: 2, zIndex: 3 }
      );
      if (!several) {
        return [
          {
            ...total,
            type: 'area',
            fillColor: fadingFill('--primary'),
          },
        ];
      }
      const lines = servers.map((server, index) => {
        const own = !many || server === named;
        return lineSeries(
          server.name,
          own ? serverLineColor(server, index) : UNNAMED_LINE_COLOR,
          averageOf(server.id),
          {
            id: server.id,
            ...(many
              ? { lineWidth: own ? 2.5 : 1, zIndex: own ? 4 : 1 }
              : { lineWidth: 1.5, dashStyle: lineDash(index) }),
          }
        );
      });
      return many ? [total, ...lines] : lines;
    };

    const tooltipText = (x: number, namedIds: (string | undefined)[]) => {
      const period = periods.find((p) => p.x === x);
      if (!period) return '';
      const listed = many
        ? servers.filter((server) => namedIds.includes(server.id))
        : several
          ? servers
          : [];
      const lines = listed.map((server) =>
        tooltipLine(
          serverLineColor(server, servers.indexOf(server)),
          server.name,
          formatUsage(period.byServer.get(server.id) ?? NO_USAGE, view)
        )
      );
      const totalName = several
        ? allServers
        : t(
            view === 'data'
              ? 'pages:statsBandwidth.dataTransferred'
              : 'pages:statsBandwidth.avgBitrate'
          );
      return [
        `<b>${heading(x)}</b>`,
        ...lines,
        many
          ? tooltipLine(TOTAL_COLOR, totalName, formatUsage(period, view))
          : `${totalName}: <b>${formatUsage(period, view)}</b>`,
        `${t('common:labels.sessions')}: <b>${formatNumber(period.sessions)}</b>`,
      ].join('<br/>');
    };
    const tooltip = (named: Server | undefined): Highcharts.TooltipOptions => ({
      ...TOOLTIP_SURFACE,
      style: { ...TOOLTIP_SURFACE.style, fontSize: '12px' },
      // Shared, a stacked column answers wherever the pointer is in it
      shared: view === 'data',
      formatter() {
        return tooltipText(this.x, [named?.id, this.series?.options.id]);
      },
    });

    const yAxis: Highcharts.YAxisOptions = {
      title: NO_TITLE,
      labels: { style: { ...AXIS_LABEL_STYLE, fontSize: '12px', whiteSpace: 'nowrap' } },
      gridLineColor: AXIS_LINE_COLOR,
      min: 0,
    };
    const plot = (named: Server | undefined): Highcharts.Options => ({
      ...base(height),
      xAxis: sharedAxis,
      yAxis: {
        ...yAxis,
        // A named server's part stands on the axis, where its days compare
        reversedStacks: !many,
        labels: {
          ...yAxis.labels,
          ...(view === 'data' ? { format: `{value} ${unit}` } : { formatter: mbpsTick }),
        },
      },
      plotOptions: {
        series,
        column,
        line: { marker: HOVER_MARKER },
        area: { marker: HOVER_MARKER, threshold: null },
      },
      tooltip: tooltip(named),
      series: view === 'data' ? dataSeries(named) : averageSeries(named),
    });
    const strip = (named: Server | undefined): Highcharts.Options => ({
      ...base(74),
      xAxis: { ...sharedAxis, labels: { enabled: false }, tickLength: 0 },
      yAxis: {
        ...yAxis,
        labels: { ...yAxis.labels, formatter: numberTick },
        tickAmount: 2,
        allowDecimals: false,
      },
      plotOptions: { series, column },
      // The strip is too low to hold it
      tooltip: { ...tooltip(named), outside: true },
      series: [
        {
          type: 'column',
          name: t('common:labels.sessions'),
          color: SESSIONS_COLOR,
          data: columnData((period) => period.sessions),
        },
      ],
    });
    return { plot, strip, heading };
  }, [usage, view, servers, several, many, pickedX, height, t]);
  const plotOptions = useMemo(() => charts?.plot(named), [charts, named]);
  // Its columns belong to all servers, so pointing at one in the list leaves it as it is
  const stripOptions = useMemo(() => charts?.strip(picked), [charts, picked]);

  const viewLabel = t(
    view === 'data' ? 'pages:statsBandwidth.dataTransferred' : 'pages:statsBandwidth.avgBitrate'
  );
  const sessionsLabel = t(SESSIONS_LABEL_KEYS[usage?.bucket ?? 'day']);
  const plotContainer = useMemo(() => namedChartAbove(viewLabel), [viewLabel]);
  const stripContainer = useMemo(() => namedChartAbove(sessionsLabel), [sessionsLabel]);

  if (isLoading) {
    return <ChartSkeleton height={height} />;
  }

  if (!usage || !charts || !data) {
    return <ChartEmpty height={height} message={t('pages:statsBandwidth.noData')} />;
  }

  const { bucket } = usage;
  const rangeTotals = (id?: string): UsageTotals => {
    const kpis = id === undefined ? summary : summary?.byServer?.[id];
    if (kpis) {
      return {
        bytes: kpis.totalBytes,
        sessions: kpis.totalSessions,
        averageMbps: kpis.avgBitrateMbps,
      };
    }
    return usageTotals(id === undefined ? data : data.filter((row) => row.serverId === id));
  };
  const listed = pickedPeriod ?? rangeTotals();
  const entries = servers.map((server): ServerPickEntry => {
    const own = pickedPeriod
      ? (pickedPeriod.byServer.get(server.id) ?? NO_USAGE)
      : rangeTotals(server.id);
    return {
      server,
      amount: view === 'data' ? own.bytes : own.averageMbps,
      value: formatUsage(own, view),
    };
  });

  return (
    <div>
      {bucket !== 'day' && (
        <p className="text-muted-foreground mb-2 text-xs">{t(GROUPED_LABEL_KEYS[bucket])}</p>
      )}
      <HighchartsReact
        highcharts={Highcharts}
        options={plotOptions}
        containerProps={plotContainer}
      />
      <p className="text-muted-foreground mt-3 text-xs font-medium">{sessionsLabel}</p>
      <HighchartsReact
        highcharts={Highcharts}
        options={stripOptions}
        containerProps={stripContainer}
      />
      {several && (
        <div className="mt-4 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-muted-foreground text-xs">{viewLabel}</span>
            <Select
              value={pickedX === undefined ? WHOLE_RANGE : String(pickedX)}
              onValueChange={(value) =>
                setPickedStart(value === WHOLE_RANGE ? null : Number(value))
              }
            >
              <SelectTrigger
                size="sm"
                aria-label={t('pages:statsBandwidth.listPeriod')}
                className="text-xs max-md:h-11!"
              >
                <SelectValue>
                  {pickedX === undefined
                    ? t('pages:statsBandwidth.wholeRange')
                    : charts.heading(pickedX)}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={WHOLE_RANGE}>{t('pages:statsBandwidth.wholeRange')}</SelectItem>
                {usage.periods.map(({ x }) => (
                  <SelectItem key={x} value={String(x)}>
                    {charts.heading(x)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <ServerPickList
            label={viewLabel}
            total={{
              name: t('common:serverSelector.all'),
              value: formatUsage(listed, view),
              color: many ? TOTAL_COLOR : undefined,
            }}
            entries={entries}
            marker={view === 'data' ? 'dot' : 'line'}
            bars={view === 'data'}
            picked={picked}
            named={named}
            onPick={onPick}
            onPoint={onPoint}
          />
        </div>
      )}
    </div>
  );
}
