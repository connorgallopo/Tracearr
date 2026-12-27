import { useTranslation } from 'react-i18next';
import type { LiveStatsState, Server } from '@tracearr/shared';
import { isMissingReading, LiveValue, MissingReading } from './LiveReading';
import { LineKey } from './serverLines';

export interface LiveListEntry {
  server: Server;
  color: string;
  state: LiveStatsState;
  /** The server sends its other numbers. */
  answers?: boolean;
  value: string | null;
  average: string | null;
}

/** Names the lines of a live chart and prints each server's current value and average. */
export function LiveServerList({ label, entries }: { label: string; entries: LiveListEntry[] }) {
  const { t } = useTranslation(['pages', 'common']);
  return (
    <table aria-label={label} className="mt-2 w-full text-xs">
      <thead className="text-muted-foreground">
        <tr className="[&>th]:pb-1 [&>th]:font-normal">
          <th scope="col" className="text-left">
            {t('common:labels.server')}
          </th>
          <th scope="col" className="pr-4 text-right">
            {t('library.charts.storage.now')}
          </th>
          <th scope="col" className="pl-2 text-right">
            {t('dashboard.resources.windowAverage')}
          </th>
        </tr>
      </thead>
      <tbody>
        {entries.map((entry, index) => (
          <LiveServerListRow key={entry.server.id} entry={entry} index={index} />
        ))}
      </tbody>
    </table>
  );
}

function LiveServerListRow({
  entry: { server, color, state, answers, value, average },
  index,
}: {
  entry: LiveListEntry;
  index: number;
}) {
  return (
    <tr className="align-top [&>*]:py-1">
      <th scope="row" className="relative pr-2 pl-6.5! text-left font-normal wrap-anywhere">
        <span className="absolute top-1 left-0 flex h-lh items-center">
          <LineKey color={color} index={index} />
        </span>
        {server.name}
      </th>
      {isMissingReading(state, value) ? (
        <td colSpan={2} className="text-muted-foreground text-right max-md:[&_a]:-my-3.5">
          <MissingReading server={server} state={state} answers={answers} />
        </td>
      ) : (
        <>
          <td className="text-right">
            <LiveValue state={state} value={value} />
          </td>
          <td className="text-muted-foreground pl-2 text-right whitespace-nowrap tabular-nums">
            {average}
          </td>
        </>
      )}
    </tr>
  );
}
