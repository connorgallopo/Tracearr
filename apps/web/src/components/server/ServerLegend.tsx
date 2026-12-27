import type { Ref } from 'react';
import { useTranslation } from 'react-i18next';
import type { Server } from '@tracearr/shared';
import { cn } from '@/lib/utils';
import { ServerName } from './ServerName';

type Variant = 'inline' | 'floating';

interface ServerLegendProps {
  servers: Pick<Server, 'id' | 'name' | 'color'>[];
  variant?: Variant;
  className?: string;
  ref?: Ref<HTMLDivElement>;
}

export function ServerLegend({ servers, variant = 'inline', className, ref }: ServerLegendProps) {
  const { t } = useTranslation();
  if (servers.length < 2) return null;

  const layout =
    variant === 'floating'
      ? 'bg-card/90 border-border absolute top-2 left-2 z-10 flex max-w-[calc(100%-1rem)] flex-col items-start gap-0.5 rounded-md border px-1 py-1 shadow-sm backdrop-blur-sm max-md:has-[button]:grid max-md:has-[button]:grid-cols-2 max-md:has-[button]:items-center max-md:has-[button]:gap-y-5 max-md:[&_button]:-my-2.5'
      : 'flex flex-wrap items-center gap-2';

  return (
    <div
      ref={ref}
      role="group"
      aria-label={t('labels.serverLegend')}
      // A long name is a button higher than its row, so rows stand far enough apart to not share one
      className={cn(layout, 'text-xs [&_button]:my-0', className)}
    >
      {servers.map((server) => (
        <ServerName
          key={server.id}
          label
          server={server}
          className={cn(variant === 'floating' && 'bg-transparent')}
        />
      ))}
    </div>
  );
}
