import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router';
import { formatMediaTech } from '@tracearr/shared';
import { DeviceMatrix } from '@/components/charts/DeviceMatrix';
import { PlaybackHoursChart, playbackHoursNameKey } from '@/components/charts/PlaybackHoursChart';
import { InlineErrorState } from '@/components/library/ErrorState';
import { TranscodingDevices } from '@/components/stats/TranscodingDevices';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  useDeviceFormats,
  useFormatDevices,
  usePlaybackHours,
  useTranscodingDevices,
} from '@/hooks/queries';
import { useServer } from '@/hooks/useServer';
import { useTimeRange } from '@/hooks/useTimeRange';
import { deviceMatrixOf, type PickedCell } from '@/lib/deviceStats';
import { cn } from '@/lib/utils';

/**
 * No answer for this range yet: still loading, paused while the server is out of reach, or an
 * empty list kept from the range before, which says nothing about this one.
 */
function isUnanswered(query: {
  data: { data: unknown[] } | undefined;
  error: Error | null;
  isPlaceholderData: boolean;
}): boolean {
  if (query.error) return false;
  return !query.data || (query.isPlaceholderData && query.data.data.length === 0);
}

export function StatsDevices() {
  const { t } = useTranslation(['pages', 'common']);
  const { apiParams } = useTimeRange();
  const { selectedServerIds } = useServer();
  const [searchParams, setSearchParams] = useSearchParams();
  const pickedDevice = searchParams.get('device');
  const pickedCodec = searchParams.get('format');
  const picked =
    pickedDevice && pickedCodec
      ? { device: pickedDevice, codec: formatMediaTech(pickedCodec) }
      : null;
  const matrixCard = useRef<HTMLDivElement>(null);
  const listCard = useRef<HTMLDivElement>(null);
  const wasJustPicked = useRef(false);

  const hours = usePlaybackHours(apiParams, selectedServerIds);
  const formats = useDeviceFormats(apiParams, selectedServerIds);
  const transcoding = useTranscodingDevices(apiParams, selectedServerIds);

  const rows = formats.data?.data;
  const matrix = useMemo(() => rows && deviceMatrixOf(rows), [rows]);
  const pickedPlays =
    picked && matrix?.devices.find(({ device }) => device === picked.device)?.codecs[picked.codec];

  const setPicked = useCallback(
    (next: PickedCell | null) => {
      setSearchParams(
        (current) => {
          const params = new URLSearchParams(current);
          params.delete('device');
          params.delete('format');
          if (next) {
            params.set('device', next.device);
            params.set('format', next.codec);
          }
          return params;
        },
        { replace: true }
      );
    },
    [setSearchParams]
  );

  // Another range or server may not have the cell
  const isPickGone = picked !== null && rows !== undefined && !pickedPlays;
  useEffect(() => {
    if (isPickGone) setPicked(null);
  }, [isPickGone, setPicked]);

  const cell =
    picked && pickedPlays
      ? { cell: { ...picked, rawCodecs: pickedPlays.rawCodecs }, plays: pickedPlays }
      : null;
  const inCell = useFormatDevices(
    cell && cell.plays.videoTranscoded > 0 ? cell.cell : null,
    apiParams,
    selectedServerIds
  );
  const devices = cell ? inCell : transcoding;
  // The counts above the list are still those of the range before
  const isCellOutdated = cell !== null && formats.isPlaceholderData;

  const cellKey = cell && `${cell.cell.device} ${cell.cell.codec}`;
  // Under 1024 px the list is below the matrix, out of sight of the cell that was tapped
  useEffect(() => {
    if (!cellKey || !wasJustPicked.current) return;
    wasJustPicked.current = false;
    if (window.matchMedia('(min-width: 1024px)').matches) return;
    listCard.current?.querySelector('h3')?.focus({ preventScroll: true });
    listCard.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [cellKey]);

  const pick = (next: PickedCell | null) => {
    wasJustPicked.current = next !== null;
    setPicked(next);
  };

  const clearFromList = () => {
    // The button that was pressed goes away and would take keyboard focus with it
    matrixCard.current?.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus();
    pick(null);
  };

  return (
    <div className="space-y-6">
      <Card data-retry-scope>
        <CardHeader>
          <CardTitle tabIndex={-1} data-retry-focus className="outline-none">
            {t(playbackHoursNameKey(hours.data?.meta.bucket))}
          </CardTitle>
        </CardHeader>
        <CardContent>
          {hours.isError ? (
            <InlineErrorState
              message={hours.error.message || t('common:errors.unexpectedError')}
              onRetry={() => void hours.refetch()}
            />
          ) : (
            <PlaybackHoursChart
              data={hours.data?.data}
              meta={hours.data?.meta}
              isLoading={isUnanswered(hours)}
            />
          )}
        </CardContent>
      </Card>

      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-5">
        <Card ref={matrixCard} data-retry-scope className="lg:col-span-3">
          <CardHeader>
            <CardTitle tabIndex={-1} data-retry-focus className="outline-none max-md:leading-tight">
              {t('devices.matrix')}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <DeviceMatrix
              data={matrix}
              isLoading={isUnanswered(formats)}
              error={formats.error}
              onRetry={() => void formats.refetch()}
              surface="bg-card"
              picked={picked}
              onPick={pick}
            />
          </CardContent>
        </Card>
        {/* Room to scroll a picked cell's card to the top, however few devices it lists */}
        <div ref={listCard} className={cn('scroll-mt-4 lg:col-span-2', cell && 'max-lg:min-h-svh')}>
          <TranscodingDevices
            devices={isCellOutdated ? undefined : devices.data?.data}
            cell={cell}
            onClear={clearFromList}
            isLoading={isCellOutdated || isUnanswered(devices)}
            error={isCellOutdated ? null : devices.error}
            onRetry={() => void devices.refetch()}
          />
        </div>
      </div>
    </div>
  );
}
