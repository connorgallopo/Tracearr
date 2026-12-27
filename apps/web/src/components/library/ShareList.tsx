import type { ReactNode } from 'react';
import { Link } from 'react-router';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { formatNumber, formatPercent } from '@/lib/formatters';
import { cn } from '@/lib/utils';

/** What a row or cell opens: a page, or a menu of pages to choose from. */
export type ShareTarget = { href: string } | { menu: ReactNode };

const TARGET_CLASSES =
  'hover:bg-muted/50 focus-visible:ring-ring/(--ring-alpha) data-[state=open]:bg-muted/50 cursor-pointer rounded-md text-left outline-none focus-visible:ring-[3px]';

function ShareTargetBox({
  target,
  className,
  children,
}: {
  target: ShareTarget | undefined;
  className: string;
  children: ReactNode;
}) {
  if (!target) return <div className={className}>{children}</div>;
  if ('href' in target) {
    return (
      <Link to={target.href} className={cn(TARGET_CLASSES, className)}>
        {children}
      </Link>
    );
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger className={cn(TARGET_CLASSES, className)}>
        {children}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">{target.menu}</DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A bar filled to `percent` of its track. */
export function ShareTrack({
  percent,
  color,
  className,
  fillClassName,
}: {
  percent: number;
  /** A chart color; the fill is the accent without one. */
  color?: string;
  className?: string;
  fillClassName?: string;
}) {
  return (
    <div aria-hidden="true" className={cn('bg-muted h-2 overflow-hidden rounded-full', className)}>
      <div
        data-slot="share-fill"
        className={cn('bg-primary h-full rounded-full', percent > 0 && 'min-w-0.5', fillClassName)}
        style={{ width: `${Math.min(percent, 100)}%`, backgroundColor: color }}
      />
    </div>
  );
}

export interface ShareRow {
  id: string;
  name: string;
  /** A second line under the name, e.g. what an "Other" row holds. */
  detail?: string;
  count: number;
  /** Share of the total, 0 to 100. */
  percent: number;
  color?: string;
  target?: ShareTarget;
}

/** Name, bar, count and share, one row each and in shared columns, so no number sits on a bar. */
export function ShareList({ label, rows }: { label: string; rows: ShareRow[] }) {
  return (
    <ul
      aria-label={label}
      className="grid grid-cols-[fit-content(45%)_minmax(2rem,1fr)_auto_auto] gap-x-3 text-xs"
    >
      {rows.map((row) => (
        <li key={row.id} className="col-span-full grid grid-cols-subgrid">
          <ShareTargetBox
            target={row.target}
            className="col-span-full -mx-2 grid min-h-7 grid-cols-subgrid items-center px-2 py-1 max-md:min-h-11"
          >
            <span className="min-w-0 wrap-anywhere">
              {row.name}
              {row.detail && (
                <span className="text-muted-foreground block wrap-anywhere">{row.detail}</span>
              )}
            </span>
            <ShareTrack percent={row.percent} color={row.color} />
            <span className="text-right font-medium tabular-nums">{formatNumber(row.count)}</span>
            <span className="text-muted-foreground text-right tabular-nums">
              {formatPercent(row.percent)}
            </span>
          </ShareTargetBox>
        </li>
      ))}
    </ul>
  );
}

/** A table cell's count and share above their bar. `name` says what is counted to screen readers. */
export function ShareCell({
  name,
  count,
  percent,
  color,
  target,
}: Omit<ShareRow, 'id' | 'detail'>) {
  return (
    <ShareTargetBox
      target={target}
      className="-mx-1 flex min-h-8 w-[calc(100%+0.5rem)] flex-col justify-center gap-1 px-1 text-xs tabular-nums max-md:min-h-11"
    >
      <span className="flex flex-wrap justify-between gap-x-1 max-md:flex-col">
        <span className="sr-only">{name}</span>
        <span className="font-medium">{formatNumber(count)}</span>
        <span className="text-muted-foreground">{formatPercent(percent)}</span>
      </span>
      <ShareTrack percent={percent} color={color} />
    </ShareTargetBox>
  );
}

/** A cell with nothing to count, quiet enough that the filled ones stand out. */
export function ZeroShareCell() {
  return <span className="text-muted-foreground text-xs tabular-nums">0</span>;
}
