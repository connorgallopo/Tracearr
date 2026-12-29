import { useTranslation } from 'react-i18next';
import { Monitor } from 'lucide-react';
import { formatMediaTech } from '@tracearr/shared';
import { InlineErrorState } from '@/components/library/ErrorState';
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
import type { DeviceCell, DeviceMatrixData } from '@/lib/deviceStats';
import { formatNumber } from '@/lib/formatters';
import { cn } from '@/lib/utils';

const DIRECT_PLAY_TONES = {
  high: { text: 'text-success', tint: 'bg-success/10' },
  mid: { text: 'text-warning', tint: 'bg-warning/10' },
  low: { text: 'text-destructive', tint: 'bg-destructive/10' },
} as const;

function directPlayTone(pct: number) {
  return DIRECT_PLAY_TONES[pct >= 80 ? 'high' : pct >= 50 ? 'mid' : 'low'];
}

type DeviceEntry = DeviceMatrixData['devices'][number];

const playsOf = ({ codecs }: DeviceEntry) =>
  Object.values(codecs).reduce((sum, cell) => sum + cell.plays, 0);

function DirectPlayLegend() {
  const { t } = useTranslation('pages');
  return (
    <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm max-md:gap-x-2">
      <span className="text-muted-foreground">{t('devices.legend')}</span>
      <Badge variant="success">{t('devices.directPlayHigh')}</Badge>
      <Badge variant="warning">{t('devices.directPlayMid')}</Badge>
      <Badge variant="danger">{t('devices.directPlayLow')}</Badge>
    </div>
  );
}

/** Brings a cell out from under the device column. The table scrolls, the page stays. */
function scrollTableToCell(button: HTMLElement) {
  const table = button.closest('[data-slot="table-container"]');
  const deviceColumn = button.closest('tr')?.cells[0];
  if (!table || !deviceColumn) return;
  const cell = button.getBoundingClientRect();
  const hiddenLeft = deviceColumn.getBoundingClientRect().right - cell.left;
  const hiddenRight = cell.right - table.getBoundingClientRect().right;
  if (hiddenLeft > 0) table.scrollLeft -= hiddenLeft;
  else if (hiddenRight > 0) table.scrollLeft += hiddenRight;
}

interface CellButtonProps {
  cell: DeviceCell;
  plays: number;
  directPct: number;
  isPicked: boolean;
  onPick: (cell: DeviceCell | null) => void;
}

function CellButton({ cell, plays, directPct, isPicked, onPick }: CellButtonProps) {
  const { t } = useTranslation('pages');
  return (
    <button
      type="button"
      aria-pressed={isPicked}
      onClick={() => onPick(isPicked ? null : cell)}
      // The browser takes a cell under the device column for visible, so it would not scroll to it.
      // Only for the keyboard: a cell that moves under the pointer loses its click.
      onFocus={({ currentTarget }) => {
        if (currentTarget.matches(':focus-visible')) scrollTableToCell(currentTarget);
      }}
      className={cn(
        'hover:bg-foreground/5 focus-visible:ring-ring/(--ring-alpha) block w-full cursor-pointer rounded-md p-2 outline-none focus-visible:ring-[3px] focus-visible:ring-inset',
        isPicked && 'ring-foreground ring-2 ring-inset'
      )}
    >
      <span className="sr-only">
        {t('devices.cellDirectPlay', {
          device: cell.device,
          format: formatMediaTech(cell.codec),
          percent: directPct,
          count: plays,
        })}
      </span>
      <span aria-hidden className={cn('block font-medium', directPlayTone(directPct).text)}>
        {directPct}%
      </span>
      <span aria-hidden className="text-muted-foreground block text-xs">
        {formatNumber(plays)}
      </span>
    </button>
  );
}

interface DeviceMatrixProps {
  data: DeviceMatrixData | undefined;
  isLoading: boolean;
  error: Error | null;
  onRetry: () => void;
  /** The background it stands on, which its first column needs to cover the columns under it. */
  surface: string;
  picked: DeviceCell | null;
  /** Null when the picked cell is pressed again. */
  onPick: (cell: DeviceCell | null) => void;
}

/** Shares of plays whose video was not transcoded, by device type and video format. */
export function DeviceMatrix({
  data,
  isLoading,
  error,
  onRetry,
  surface,
  picked,
  onPick,
}: DeviceMatrixProps) {
  const { t } = useTranslation(['pages', 'common']);

  if (error) {
    return (
      <InlineErrorState
        message={error.message || t('common:errors.unexpectedError')}
        onRetry={onRetry}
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

  if (!data?.devices.length) {
    return (
      <EmptyState icon={Monitor} title={t('pages:devices.noDeviceDataPeriod')} className="py-8" />
    );
  }

  const nameColumn = cn(surface, 'sticky left-0 z-10');

  return (
    <>
      <Table>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead className={nameColumn}>{t('common:labels.device')}</TableHead>
            {data.codecs.map((codec) => (
              <TableHead key={codec} className="min-w-[80px] text-center">
                {formatMediaTech(codec)}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {data.devices.map((entry) => (
            <TableRow key={entry.device} className="hover:bg-transparent">
              <TableCell className={cn(nameColumn, 'font-medium')}>
                <div className="w-max max-w-36 wrap-break-word whitespace-normal">
                  {entry.device}
                </div>
                <div className="text-muted-foreground text-xs">
                  {t('common:count.play', { count: playsOf(entry) })}
                </div>
              </TableCell>
              {data.codecs.map((codec) => {
                const cell = entry.codecs[codec];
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
                    className={cn('p-0 text-center', directPlayTone(cell.directPct).tint)}
                  >
                    <CellButton
                      cell={{ device: entry.device, codec }}
                      plays={cell.plays}
                      directPct={cell.directPct}
                      isPicked={picked?.device === entry.device && picked.codec === codec}
                      onPick={onPick}
                    />
                  </TableCell>
                );
              })}
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <DirectPlayLegend />
    </>
  );
}
