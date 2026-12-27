import { useTranslation } from 'react-i18next';
import { Monitor } from 'lucide-react';
import { formatMediaTech, type DeviceCompatibilityMatrix, type Server } from '@tracearr/shared';
import { InlineErrorState } from '@/components/library/ErrorState';
import { ServerTable, type ServerColumn, type ServerQuery } from '@/components/server';
import { Badge } from '@/components/ui/badge';
import { EmptyState } from '@/components/ui/empty-state';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import type { useDeviceCompatibilityMatrix } from '@/hooks/queries';
import { formatNumber } from '@/lib/formatters';
import { cn } from '@/lib/utils';

const DIRECT_PLAY_TONES = {
  high: { text: 'text-success', tint: 'bg-success/10', fill: 'bg-success' },
  mid: { text: 'text-warning', tint: 'bg-warning/10', fill: 'bg-warning' },
  low: { text: 'text-destructive', tint: 'bg-destructive/10', fill: 'bg-destructive' },
} as const;

export function directPlayTone(pct: number) {
  return DIRECT_PLAY_TONES[pct >= 80 ? 'high' : pct >= 50 ? 'mid' : 'low'];
}

type Device = DeviceCompatibilityMatrix['devices'][number];
type CodecCell = Device['codecs'][string];

const sessionsOf = (device: Device) =>
  Object.values(device.codecs).reduce((sum, cell) => sum + cell.sessions, 0);

function DirectPlayLegend({ className }: { className?: string }) {
  const { t } = useTranslation('pages');
  return (
    <div
      className={cn(
        'flex flex-wrap items-center gap-x-4 gap-y-2 text-sm max-md:gap-x-2',
        className
      )}
    >
      <span className="text-muted-foreground">{t('devices.legend')}</span>
      <Badge variant="success">{t('devices.directPlayHigh')}</Badge>
      <Badge variant="warning">{t('devices.directPlayMid')}</Badge>
      <Badge variant="danger">{t('devices.directPlayLow')}</Badge>
    </div>
  );
}

function DeviceRows({
  data,
  surface,
  codecs = data.codecs.filter((codec) => data.devices.some((device) => device.codecs[codec])),
}: {
  data: DeviceCompatibilityMatrix;
  surface: string;
  /** The columns, for rows that open under a table with columns of its own. */
  codecs?: string[];
}) {
  const { t } = useTranslation('common');
  const devices = [...data.devices].sort((a, b) => sessionsOf(b) - sessionsOf(a));
  const nameColumn = cn(surface, 'sticky left-0 z-10');

  if (devices.length === 0) return <NoDevices />;
  return (
    <Table>
      <TableHeader>
        <TableRow className="hover:bg-transparent">
          <TableHead className={nameColumn}>{t('labels.device')}</TableHead>
          {codecs.map((codec) => (
            <TableHead key={codec} className="min-w-[80px] text-center">
              {formatMediaTech(codec)}
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {devices.map((device) => (
          <TableRow key={device.device} className="hover:bg-transparent">
            <TableCell className={cn(nameColumn, 'font-medium')}>
              <div>{device.device}</div>
              <div className="text-muted-foreground text-xs">
                {t('count.session', { count: sessionsOf(device) })}
              </div>
            </TableCell>
            {codecs.map((codec) => {
              const cell = device.codecs[codec];
              if (!cell) {
                return (
                  <TableCell key={codec} className="text-center">
                    <span className="text-muted-foreground">-</span>
                  </TableCell>
                );
              }
              return (
                <TableCell
                  key={codec}
                  className={cn('text-center', directPlayTone(cell.directPct).tint)}
                >
                  <div className={cn('font-medium', directPlayTone(cell.directPct).text)}>
                    {cell.directPct}%
                  </div>
                  <div className="text-muted-foreground text-xs">{formatNumber(cell.sessions)}</div>
                </TableCell>
              );
            })}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function NoDevices() {
  const { t } = useTranslation('pages');
  return <EmptyState icon={Monitor} title={t('devices.noDeviceDataPeriod')} className="py-8" />;
}

interface DeviceMatrixProps {
  data: DeviceCompatibilityMatrix | undefined;
  isLoading: boolean;
  error?: Error | null;
  onRetry?: () => void;
  /** The background it stands on, which its first column needs to cover the columns under it. */
  surface?: string;
}

/** Direct play rates of one server by device and video codec. */
export function DeviceMatrix({
  data,
  isLoading,
  error,
  onRetry,
  surface = 'bg-background',
}: DeviceMatrixProps) {
  const { t } = useTranslation('common');

  if (error) {
    return (
      <InlineErrorState
        message={error.message ?? t('errors.unexpectedError')}
        onRetry={() => onRetry?.()}
      />
    );
  }

  if (isLoading) {
    return (
      <div className="space-y-2">
        {Array.from({ length: 5 }).map((_, i) => (
          <Skeleton key={i} className="h-10 w-full" />
        ))}
      </div>
    );
  }

  if (!data || data.devices.length === 0) return <NoDevices />;

  return (
    <>
      <DeviceRows data={data} surface={surface} />
      <DirectPlayLegend className="mt-4" />
    </>
  );
}

/** A server's rate for one codec, its devices weighted by their sessions. */
function codecTotal(data: DeviceCompatibilityMatrix, codec: string): CodecCell | null {
  let sessions = 0;
  let direct = 0;
  for (const device of data.devices) {
    const cell = device.codecs[codec];
    if (!cell) continue;
    sessions += cell.sessions;
    direct += cell.sessions * cell.directPct;
  }
  return sessions > 0 ? { sessions, directPct: Math.round(direct / sessions) } : null;
}

const NO_DEVICES: DeviceCompatibilityMatrix = { codecs: [], devices: [] };

/** Direct play rates as one row per server. A row opens to the server's devices. */
export function DeviceMatrixTable({
  servers,
  matrix,
}: {
  servers: Server[];
  matrix: Pick<ReturnType<typeof useDeviceCompatibilityMatrix>, 'byServer'>;
}) {
  const { t } = useTranslation(['pages', 'common']);
  const results = servers.map((server) => ({ server, result: matrix.byServer.get(server.id) }));

  // One request answers for all of them, so when it fails there is one thing to try again
  const [first] = results;
  if (first?.result?.error && results.every(({ result }) => result?.error && !result.data)) {
    const { error, refetch } = first.result;
    return (
      <InlineErrorState
        message={error.message ?? t('common:errors.unexpectedError')}
        onRetry={() => void refetch()}
      />
    );
  }

  const queries = new Map(
    results.map(({ server, result }): [string, ServerQuery<DeviceCompatibilityMatrix>] => [
      server.id,
      {
        data:
          result?.data ?? (result && !result.isLoading && !result.error ? NO_DEVICES : undefined),
        isError: Boolean(result?.error),
        refetch: () => void result?.refetch(),
      },
    ])
  );

  const sessionsPerCodec = new Map<string, number>();
  for (const { result } of results) {
    for (const codec of result?.data?.codecs ?? []) {
      const total = (result?.data && codecTotal(result.data, codec)?.sessions) ?? 0;
      if (total > 0) sessionsPerCodec.set(codec, (sessionsPerCodec.get(codec) ?? 0) + total);
    }
  }
  const codecs = [...sessionsPerCodec].sort((a, b) => b[1] - a[1]).map(([codec]) => codec);

  const columns: ServerColumn<DeviceCompatibilityMatrix>[] = [
    {
      id: 'sessions',
      header: t('common:labels.sessions'),
      width: 6,
      phoneWidth: 4.5,
      numeric: true,
      sortValue: (data) => data.devices.reduce((sum, device) => sum + sessionsOf(device), 0),
      cell: (data) =>
        formatNumber(data.devices.reduce((sum, device) => sum + sessionsOf(device), 0)),
    },
    ...codecs.map((codec): ServerColumn<DeviceCompatibilityMatrix> => ({
      id: codec,
      header: formatMediaTech(codec),
      width: 5.5,
      phoneWidth: 4.5,
      sortValue: (data) => codecTotal(data, codec)?.directPct,
      cell: (data) => {
        const cell = codecTotal(data, codec);
        if (!cell) return <span className="text-muted-foreground">-</span>;
        const tone = directPlayTone(cell.directPct);
        return (
          <div className={cn('rounded-sm px-2 py-0.5 text-center tabular-nums', tone.tint)}>
            <div className={cn('text-sm font-medium', tone.text)}>{cell.directPct}%</div>
            <div className="text-muted-foreground text-xs">
              {formatNumber(cell.sessions)}
              <span className="sr-only"> {t('common:labels.sessions')}</span>
            </div>
          </div>
        );
      },
    })),
  ];

  return (
    <div className="space-y-2">
      <DirectPlayLegend />
      <ServerTable
        label={t('devices.compatibilityMatrix')}
        servers={servers}
        queries={queries}
        columns={columns}
        errorMessage={t('common:errors.unexpectedError')}
        renderDetail={(data) => <DeviceRows data={data} surface="bg-card-raised" codecs={codecs} />}
      />
    </div>
  );
}
