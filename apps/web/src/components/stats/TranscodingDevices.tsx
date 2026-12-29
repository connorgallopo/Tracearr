import { useId, useMemo, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { Link, useLocation } from 'react-router';
import { X } from 'lucide-react';
import {
  formatMediaTech,
  type DeviceChange,
  type DeviceFormatPlays,
  type FormatDevice,
  type TranscodingDevice,
} from '@tracearr/shared';
import { PLAYBACK_COLORS } from '@/components/charts/chartUtils';
import { InlineErrorState } from '@/components/library/ErrorState';
import { ShareTrack } from '@/components/library/ShareList';
import { Button } from '@/components/ui/button';
import { Card, CardAction, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { UserCell } from '@/components/users/UserCell';
import { formatDate, formatHoursMinutes, formatKpiHours, HOUR_MS } from '@/lib/dateFormat';
import {
  changesOf,
  deviceHints,
  devicePlaysHref,
  deviceRowId,
  mainChange,
  type DeviceCell,
} from '@/lib/deviceStats';
import { formatDecimal } from '@/lib/formatters';
import { withRangeParams } from '@/lib/rangeParams';
import { cn } from '@/lib/utils';

const SHOWN = 10;
const SHOWN_IN_CELL = 8;

type ListedDevice = TranscodingDevice | FormatDevice;

const isInCell = (device: ListedDevice): device is FormatDevice => 'changes' in device;

function changeText(
  t: TFunction<['pages', 'common']>,
  wording: 'mostly' | 'change',
  change: DeviceChange | null
): string | null {
  if (!change || change.kind === 'unknown') return null;
  return change.kind === 'resolution'
    ? t(`pages:devices.${wording}.resolution`, { from: change.from, to: change.to })
    : t(`pages:devices.${wording}.${change.kind}`);
}

function transcodedTime(ms: number): string {
  if (ms < HOUR_MS) return formatHoursMinutes(ms);
  return ms < 10 * HOUR_MS ? `${formatDecimal(ms / HOUR_MS)}h` : formatKpiHours(ms);
}

interface DeviceRowProps {
  device: ListedDevice;
  cell: DeviceCell | null;
  /** The most time a listed device has, which fills its bar. */
  longestMs: number;
  /** What tells it apart from the person's others. */
  hint: string | undefined;
}

function DeviceRow({ device, cell, longestMs, hint }: DeviceRowProps) {
  const { t } = useTranslation(['pages', 'common']);
  const { search } = useLocation();
  const { person } = device;
  const personId = useId();
  const playsId = useId();

  // On a phone a change rarely fits beside a full name, so it goes under it, inside the same link
  const stacked = isInCell(device);
  const main = isInCell(device) ? mainChange(device.changes, device.videoTranscoded) : null;
  const { text, value, percent } = isInCell(device)
    ? {
        text: changeText(t, main?.plays === device.videoTranscoded ? 'change' : 'mostly', main),
        value: (
          <>
            <span className="sr-only">
              {t('pages:devices.cellSummary', {
                count: device.plays,
                transcoded: device.videoTranscoded,
              })}
            </span>
            <span aria-hidden>
              {t('pages:devices.share', { count: device.videoTranscoded, plays: device.plays })}
            </span>
          </>
        ),
        percent: (100 * device.videoTranscoded) / device.plays,
      }
    : {
        text: device.product ?? device.deviceName ?? t('pages:userDetail.unknownDevice'),
        value: transcodedTime(device.transcodedMs),
        percent: (100 * device.transcodedMs) / longestMs,
      };

  return (
    <li className="relative space-y-1.5 px-2 py-2">
      <div className={cn('flex items-center gap-3 text-sm', stacked && 'max-md:grid')}>
        {/* Over the link that covers the row, and tall enough to tap on a phone */}
        <div
          id={personId}
          className={cn(
            'z-10 max-w-1/2 min-w-0 shrink-0 max-md:[&>div>a]:relative max-md:[&>div>a]:before:absolute max-md:[&>div>a]:before:inset-x-0 max-md:[&>div>a]:before:-inset-y-2.5',
            stacked && 'max-md:col-start-1 max-md:row-start-1 max-md:max-w-2/3 max-md:self-start'
          )}
        >
          <UserCell
            serverUserId={person.serverUserId}
            username={person.name}
            identityName={person.name}
            thumbUrl={person.thumbUrl}
            serverId={person.serverId}
          />
        </div>
        <Link
          id={playsId}
          aria-labelledby={`${personId} ${playsId}`}
          to={withRangeParams(devicePlaysHref(device, cell), search)}
          className={cn(
            'after:hover:bg-foreground/5 focus-visible:after:ring-ring/(--ring-alpha) flex min-w-0 grow items-center justify-between gap-3 outline-none after:absolute after:inset-0 after:rounded-md focus-visible:after:ring-[3px]',
            stacked && 'max-md:col-start-1 max-md:row-start-1 max-md:items-start'
          )}
        >
          <span
            className={cn('text-muted-foreground min-w-0', stacked && 'max-md:pt-6 max-md:pl-8')}
          >
            {text && <span className="block wrap-break-word">{text}</span>}
            {hint && hint !== text && <span className="block truncate text-xs">{hint}</span>}
          </span>
          <span className="shrink-0 leading-6 font-medium tabular-nums">{value}</span>
        </Link>
      </div>
      <ShareTrack percent={percent} color={PLAYBACK_COLORS.transcode} className="h-1.5" />
    </li>
  );
}

interface DeviceListProps {
  devices: ListedDevice[];
  cell: DeviceCell | null;
  labelledBy: string;
}

function DeviceList({ devices, cell, labelledBy }: DeviceListProps) {
  const { t } = useTranslation(['pages', 'common']);
  const [expanded, setExpanded] = useState(false);
  const hints = useMemo(() => deviceHints(devices, cell !== null), [devices, cell]);

  const collapsedCount = cell ? SHOWN_IN_CELL : SHOWN;
  const shown = expanded ? devices : devices.slice(0, collapsedCount);
  const longestMs = Math.max(
    ...devices.map((device) => (isInCell(device) ? 0 : device.transcodedMs))
  );
  const hintText = (device: ListedDevice) => {
    const hint = hints.get(deviceRowId(device));
    if (!hint) return undefined;
    if ('name' in hint) return hint.name;
    const date = formatDate(new Date(hint.lastTranscodedAt), { dateStyle: 'medium' });
    return t('pages:devices.lastTranscoded', { date });
  };

  return (
    <>
      <ul aria-labelledby={labelledBy} className="-mx-2 -my-2">
        {shown.map((device) => (
          <DeviceRow
            key={deviceRowId(device)}
            device={device}
            cell={cell}
            longestMs={longestMs}
            hint={hintText(device)}
          />
        ))}
      </ul>
      {devices.length > collapsedCount && (
        <Button
          variant="link"
          className="h-auto self-start p-0 max-md:-my-3 max-md:h-11"
          onClick={() => setExpanded((open) => !open)}
        >
          {expanded
            ? t('common:actions.showLess')
            : t('pages:media.genres.share.showAll', { count: devices.length })}
        </Button>
      )}
    </>
  );
}

function CellSummary({
  plays: { plays, videoTranscoded, audioOnly },
  devices = [],
  isLoading,
}: {
  plays: DeviceFormatPlays;
  devices: ListedDevice[] | undefined;
  isLoading: boolean;
}) {
  const { t } = useTranslation(['pages', 'common']);

  if (videoTranscoded === 0 && audioOnly === 0) {
    return (
      <p className="text-muted-foreground text-sm">{t('pages:devices.cellNothingTranscoded')}</p>
    );
  }
  // Judged by the devices' own total: a play that moved to another device counts for both
  const listed = devices.filter(isInCell);
  const listedTranscoded = listed.reduce((sum, device) => sum + device.videoTranscoded, 0);
  const mostly = changeText(t, 'mostly', mainChange(changesOf(listed), listedTranscoded));
  return (
    <div>
      <p className="text-lg font-semibold text-balance">
        {t('pages:devices.cellSummary', { count: plays, transcoded: videoTranscoded })}
      </p>
      {isLoading && videoTranscoded > 0 && <Skeleton className="my-0.5 h-4 w-40" />}
      {mostly && <p className="text-muted-foreground text-sm">{mostly}</p>}
      {audioOnly > 0 && (
        <p className="text-muted-foreground text-sm">
          {t('pages:devices.cellAudioOnly', { count: audioOnly })}
        </p>
      )}
    </div>
  );
}

function DeviceListSkeleton() {
  return (
    <div className="space-y-4">
      {Array.from({ length: 5 }, (_, index) => (
        <div key={index} className="space-y-1.5">
          <Skeleton className="h-6 w-full" />
          <Skeleton className="h-1.5 w-full" />
        </div>
      ))}
    </div>
  );
}

interface TranscodingDevicesProps {
  devices: TranscodingDevice[] | FormatDevice[] | undefined;
  /** The picked cell with its plays. Without one, the list is every device whose video was transcoded. */
  cell: { cell: DeviceCell; plays: DeviceFormatPlays } | null;
  onClear: () => void;
  isLoading: boolean;
  error: Error | null;
  onRetry: () => void;
}

/** Whose devices the video was transcoded for, over the range or in one cell of the matrix. */
export function TranscodingDevices({
  devices,
  cell: picked,
  onClear,
  isLoading,
  error,
  onRetry,
}: TranscodingDevicesProps) {
  const { t } = useTranslation(['pages', 'common']);
  const titleId = useId();
  const cellKey = picked && `${picked.cell.device} ${picked.cell.codec}`;

  const list = () => {
    if (picked?.plays.videoTranscoded === 0) return null;
    if (error) {
      return (
        <InlineErrorState
          message={error.message || t('common:errors.unexpectedError')}
          onRetry={onRetry}
        />
      );
    }
    if (isLoading) return <DeviceListSkeleton />;
    if (!devices?.length) {
      return picked ? null : (
        <p className="text-muted-foreground text-sm">{t('pages:devices.nothingTranscoded')}</p>
      );
    }
    return (
      <DeviceList
        key={cellKey}
        devices={devices}
        cell={picked?.cell ?? null}
        labelledBy={titleId}
      />
    );
  };

  return (
    <Card data-retry-scope>
      <CardHeader>
        <CardTitle id={titleId} tabIndex={-1} data-retry-focus className="outline-none">
          {picked
            ? t('pages:devices.cell', {
                device: picked.cell.device,
                format: formatMediaTech(picked.cell.codec),
              })
            : t('pages:devices.mostTranscoded')}
        </CardTitle>
        {picked && (
          <CardAction className="-my-2 max-md:-my-3.5 max-md:-mr-1.5">
            <Button
              variant="ghost"
              size="icon-sm"
              className="max-md:size-11"
              aria-label={t('common:actions.close')}
              onClick={onClear}
            >
              <X />
            </Button>
          </CardAction>
        )}
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        {picked && <CellSummary plays={picked.plays} devices={devices} isLoading={isLoading} />}
        {list()}
      </CardContent>
    </Card>
  );
}
