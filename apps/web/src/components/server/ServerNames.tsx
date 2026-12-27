import { useTranslation } from 'react-i18next';
import type { Server } from '@tracearr/shared';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { useIsMobile } from '@/hooks/use-mobile';
import { ServerName } from './ServerName';

const MOST_NAMED = 3;
const NAMED_BEFORE_COUNT = 2;

/** The servers a title is on, by name while they fit, with a button for all of them otherwise. */
export function ServerNames({ servers }: { servers: Pick<Server, 'id' | 'name' | 'color'>[] }) {
  const { t } = useTranslation(['pages', 'common']);
  const mobile = useIsMobile();
  const named =
    servers.length <= (mobile ? 1 : MOST_NAMED)
      ? servers
      : servers.slice(0, mobile ? 0 : NAMED_BEFORE_COUNT);
  const rest = servers.length - named.length;

  return (
    // A name that opens in full can be cut short, so two of them share a line
    <div className="flex flex-wrap items-center gap-1 whitespace-normal [&>button]:max-w-40">
      {named.map((server) => (
        <ServerName key={server.id} label server={server} />
      ))}
      {rest > 0 && (
        <Popover>
          <PopoverTrigger className="group/more -my-0.5 inline-flex min-h-6 items-center outline-none max-md:-my-3 max-md:min-h-11">
            <span className="border-control group-hover/more:bg-muted group-focus-visible/more:ring-ring/(--ring-alpha) rounded-full border px-2 py-0.5 text-xs font-medium group-focus-visible/more:ring-[3px]">
              {named.length > 0
                ? t('media.posterCard.moreServers', { count: rest })
                : t('common:count.server', { count: rest })}
            </span>
          </PopoverTrigger>
          <PopoverContent
            align="start"
            className="max-h-72 w-auto max-w-72 overflow-y-auto px-3 py-2 text-sm"
          >
            <ul className="space-y-1">
              {servers.map((server) => (
                <li key={server.id}>
                  <ServerName server={server} />
                </li>
              ))}
            </ul>
          </PopoverContent>
        </Popover>
      )}
    </div>
  );
}
