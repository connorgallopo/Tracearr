import type { ReactNode } from 'react';
import type { Server } from '@tracearr/shared';
import { cn } from '@/lib/utils';
import { ServerName } from './ServerName';

interface PerServerCardGridProps {
  servers: Server[];
  renderServer: (server: Server) => ReactNode;
  className?: string;
}

export function PerServerCardGrid({ servers, renderServer, className }: PerServerCardGridProps) {
  if (servers.length === 0) return null;

  return (
    <div
      className={cn(
        'grid gap-4',
        servers.length === 1 && 'grid-cols-1',
        servers.length === 2 && 'grid-cols-1 lg:grid-cols-2',
        servers.length >= 3 && 'grid-cols-1 xl:grid-cols-3',
        className
      )}
    >
      {servers.map((server) => (
        <div
          key={server.id}
          role="group"
          aria-label={server.name}
          data-retry-scope
          tabIndex={-1}
          className="bg-card focus-visible:ring-ring min-w-0 rounded-xl border p-4 outline-none focus-visible:ring-2"
        >
          <div className="mb-3">
            <ServerName label server={server} />
          </div>
          {renderServer(server)}
        </div>
      ))}
    </div>
  );
}
