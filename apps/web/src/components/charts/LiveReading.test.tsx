import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import type { LiveStatsState, ServerType } from '@tracearr/shared';
import { isMissingReading, MissingReading } from './LiveReading';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const health = vi.hoisted(() => ({
  unhealthyServers: [] as { serverId: string; reason?: string }[],
  serverConnectionStatuses: new Map<string, { mode: string; pluginIssue: string | null }>(),
}));
vi.mock('@/hooks/useSocket', () => ({ useSocket: () => health }));

function text(type: ServerType, state: LiveStatsState = 'noData', answers = false) {
  const { container } = render(
    <MemoryRouter>
      <MissingReading server={{ id: 'srv', type }} state={state} answers={answers} />
    </MemoryRouter>
  );
  return container.textContent;
}

describe('MissingReading', () => {
  beforeEach(() => {
    health.unhealthyServers = [];
    health.serverConnectionStatuses = new Map();
  });

  it('says that a server is down, whatever else is missing', () => {
    health.unhealthyServers = [{ serverId: 'srv' }];
    health.serverConnectionStatuses.set('srv', { mode: 'polling', pluginIssue: 'missing' });
    expect(text('plex', 'noData', true)).toBe('common:states.unreachable');
    expect(text('jellyfin')).toBe('common:states.unreachable');

    health.unhealthyServers = [{ serverId: 'srv', reason: 'unauthorized' }];
    expect(text('plex')).toBe('dashboard.resources.tokenRejected');
  });

  it('says that nothing moves on a server whose other numbers arrive', () => {
    expect(text('plex', 'noData', true)).toBe('dashboard.resources.noTraffic');
    expect(text('plex')).toBe('common:empty.noData');
  });

  it('leads from a Jellyfin or Emby server without the plugin to where it is set up', () => {
    health.serverConnectionStatuses.set('srv', { mode: 'polling', pluginIssue: 'missing' });
    expect(text('emby')).toBe('dashboard.resources.needsPlugin');
    expect(screen.getByRole('link')).toHaveAttribute('href', '/settings/servers/connections');
  });

  it('does not ask for a plugin that is installed', () => {
    health.serverConnectionStatuses.set('srv', { mode: 'polling', pluginIssue: 'blocked' });
    expect(text('jellyfin')).toBe('dashboard.resources.pluginProblem');
    health.serverConnectionStatuses.set('srv', { mode: 'realtime', pluginIssue: null });
    expect(text('jellyfin')).toBe('common:empty.noData');
  });

  it('gives a member, who has no connection details, no reason to guess', () => {
    expect(text('jellyfin')).toBe('common:empty.noData');
  });

  it('says so when a server never reports the number', () => {
    expect(text('jellyfin', 'notSupported')).toBe('dashboard.resources.notReported');
  });
});

describe('isMissingReading', () => {
  it('waits for a first answer, and misses a value that a live server leaves out', () => {
    expect(isMissingReading('pending', null)).toBe(false);
    expect(isMissingReading('live', null)).toBe(true);
    expect(isMissingReading('stale', '5%')).toBe(false);
    expect(isMissingReading('noData', '5%')).toBe(true);
  });
});
