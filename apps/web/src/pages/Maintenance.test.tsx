import { beforeAll, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { initI18n } from '@tracearr/translations';
import type { RestoreProgress } from '@tracearr/shared';
import { Maintenance } from './Maintenance';

const maintenance = vi.hoisted(() => ({ restore: null as RestoreProgress | null }));
vi.mock('@/hooks/useMaintenanceMode', () => ({ useMaintenanceMode: () => maintenance }));

beforeAll(async () => {
  await initI18n({ lng: 'en' });
});

const failed: RestoreProgress = {
  phase: 'failed',
  failedAtPhase: 'restoring_database',
  message: 'server text',
  startedAt: '2026-12-26T12:00:00.000Z',
  error: 'restore failed - see server logs',
};

describe('Maintenance during a restore', () => {
  it('says how long it can take and that there is nothing to do', () => {
    maintenance.restore = { phase: 'restarting', message: '', startedAt: failed.startedAt };
    render(<Maintenance />);

    expect(screen.getByRole('heading')).toHaveTextContent('Restoring from backup...');
    expect(screen.getByText(/can take a while, longer for a large database/)).toBeInTheDocument();
  });
  it('says the data was not changed once the server knows', () => {
    maintenance.restore = { ...failed, dataUnchanged: true };
    render(<Maintenance />);

    expect(screen.getByRole('heading')).toHaveTextContent('Restore failed');
    expect(screen.getByText(/Your data was not changed/)).toBeInTheDocument();
    expect(screen.queryByText(/can take a while, longer for a large database/)).toBeNull();
  });

  it('claims nothing about the data when undoing the restore failed too', () => {
    maintenance.restore = failed;
    render(<Maintenance />);

    expect(screen.getByRole('heading')).toHaveTextContent('Restore failed');
    expect(screen.queryByText(/not changed/)).toBeNull();
    expect(screen.getByText(/server logs/)).toBeInTheDocument();
  });
});
