import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { UserDevice } from '@tracearr/shared';
import { UserDevicesCard } from './UserDevicesCard';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options ? `${key}:${JSON.stringify(options)}` : key,
  }),
}));

const device = (overrides: Partial<UserDevice>): UserDevice => ({
  deviceId: 'dev-1',
  playerName: 'Living room',
  product: 'Plex',
  device: null,
  platform: 'Roku',
  playerVersion: null,
  sessionCount: 4,
  downloadCount: 0,
  lastSeenAt: new Date('2026-10-19T10:00:00.000Z'),
  locations: [],
  ...overrides,
});

describe('UserDevicesCard', () => {
  it('shows a download count beside the stream count only above zero', () => {
    render(
      <UserDevicesCard
        devices={[
          device({ downloadCount: 2 }),
          device({ deviceId: 'dev-2', playerName: 'Phone', downloadCount: 0 }),
        ]}
        totalSessions={8}
      />
    );

    expect(screen.getAllByText(/common:count.download/)).toHaveLength(1);
    expect(screen.getByText(/common:count.download/)).toHaveTextContent('"count":2');
  });

  it('shows the platform once when a device has neither name nor app', () => {
    render(<UserDevicesCard devices={[device({ playerName: null, product: null })]} />);

    expect(screen.getByText('pages:userDetail.unknownDevice')).toBeInTheDocument();
    expect(screen.getAllByText('Roku')).toHaveLength(1);
  });

  it('labels the app version with the app, and says Version when the app is unknown or already the title', () => {
    const { rerender } = render(<UserDevicesCard devices={[device({})]} />);
    expect(screen.queryByText('8.31.2')).not.toBeInTheDocument();

    const labelOf = (overrides: Partial<UserDevice>) => {
      rerender(<UserDevicesCard devices={[device({ playerVersion: '8.31.2', ...overrides })]} />);
      return screen.getByText('8.31.2').previousSibling?.textContent;
    };
    expect(labelOf({ product: 'Plex Web' })).toBe('Plex Web');
    expect(labelOf({ product: null })).toBe('common:labels.version');
    expect(labelOf({ product: 'Infuse', playerName: 'Infuse' })).toBe('common:labels.version');
    expect(labelOf({ product: 'Infuse', playerName: null })).toBe('common:labels.version');
  });
});
