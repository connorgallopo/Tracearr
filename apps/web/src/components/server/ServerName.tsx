import type { Server } from '@tracearr/shared';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { serverColor } from '@/lib/serverColors';
import { cn } from '@/lib/utils';

/** Longest name a small label shows whole. */
const LABEL_LENGTH = 24;
/** The same for bare text, which shares its line with other text. */
const PLAIN_LENGTH = 16;
/** Most characters kept from the end of a shortened name, where numbered servers differ. */
const TAIL_LENGTH = 10;

type NamedServer = Pick<Server, 'name' | 'color'>;

/** The server's color, ringed so a faint one still shows against a card in either theme. */
export function ServerDot({ color }: { color: NamedServer['color'] }) {
  return (
    <span
      aria-hidden="true"
      className="bg-muted-foreground ring-control inline-block size-2 shrink-0 rounded-full ring-1"
      style={{ backgroundColor: serverColor(color) }}
    />
  );
}

/** A name on one line that loses its middle, not its last words, when it does not fit. */
export function ShortName({ name }: { name: string }) {
  const from = Math.max(name.length - TAIL_LENGTH, 0);
  const word = name.indexOf(' ', Math.max(from - 1, 0));
  const tail = word === -1 ? from : word;
  return (
    <span className="flex min-w-0">
      {/* `pre` on both: a space at the seam would be lost at the end of the first part */}
      <span className="overflow-hidden text-ellipsis whitespace-pre">{name.slice(0, tail)}</span>
      <span className="shrink-0 whitespace-pre">{name.slice(tail)}</span>
    </span>
  );
}

interface ServerNameProps {
  server: NamedServer;
  /** A pill for tight places: a long name is cut in the middle and opens in full. */
  label?: boolean;
  /** The label as bare text, where the server's color shows already. */
  plain?: boolean;
  className?: string;
}

/** A server's dot and name. The name wraps, unless it is a `label`. */
export function ServerName({ server, label = false, plain = false, className }: ServerNameProps) {
  if (!label) {
    return (
      <span className={cn('inline-flex max-w-full items-start gap-2', className)}>
        <span className="flex h-lh shrink-0 items-center">
          <ServerDot color={server.color} />
        </span>
        <span className="min-w-0 wrap-anywhere">{server.name}</span>
      </span>
    );
  }

  const pill = cn(
    'inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-full text-xs',
    !plain && 'bg-muted px-2 py-0.5',
    className
  );

  if (server.name.length <= (plain ? PLAIN_LENGTH : LABEL_LENGTH)) {
    return (
      <span className={pill}>
        {!plain && <ServerDot color={server.color} />}
        <span className="truncate">{server.name}</span>
      </span>
    );
  }

  return (
    <Popover>
      <PopoverTrigger
        aria-label={server.name}
        title={server.name}
        onClick={(event) => event.stopPropagation()}
        className="group/name -my-0.5 inline-flex min-h-6 max-w-full items-center outline-none max-md:-my-3 max-md:min-h-11"
      >
        <span
          className={cn(
            pill,
            'group-focus-visible/name:ring-ring/(--ring-alpha) group-focus-visible/name:ring-[3px]'
          )}
        >
          {!plain && <ServerDot color={server.color} />}
          <ShortName name={server.name} />
        </span>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        onClick={(event) => event.stopPropagation()}
        className="w-auto max-w-72 px-3 py-2 text-sm wrap-anywhere"
      >
        {server.name}
      </PopoverContent>
    </Popover>
  );
}
