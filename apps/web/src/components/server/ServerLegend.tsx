import { useTranslation } from 'react-i18next';
import type { Server } from '@tracearr/shared';
import { cn } from '@/lib/utils';
import { ServerName } from './ServerName';

type Variant = 'inline' | 'floating';

interface ServerLegendProps {
  servers: Pick<Server, 'id' | 'name' | 'color'>[];
  variant?: Variant;
  className?: string;
}

export function ServerLegend({ servers, variant = 'inline', className }: ServerLegendProps) {
  const { t } = useTranslation();
  if (servers.length < 2) return null;

  const layout =
    variant === 'floating'
      ? 'bg-card/90 border-border absolute right-2 bottom-2 z-10 rounded-md border px-2.5 py-1.5 shadow-sm backdrop-blur-sm'
      : 'flex flex-wrap items-center gap-2';

  return (
    <div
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
