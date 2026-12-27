import type { Server } from '@tracearr/shared';

/** `count` servers in display order, named "Server 1" and up. */
export function makeServers(count: number): Server[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `srv-${index + 1}`,
    name: `Server ${index + 1}`,
    type: 'plex',
    url: '',
    color: '#9D60C4',
    createdAt: new Date(),
    updatedAt: new Date(),
  }));
}
