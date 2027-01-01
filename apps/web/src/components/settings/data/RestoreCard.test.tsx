import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { initI18n } from '@tracearr/translations';
import type { BackupListItem } from '@tracearr/shared';
import { Backup, RestoreCard } from './Backup';
import { PUBLISHED_DATABASE_IMAGE } from './databaseImage';

const api = vi.hoisted(() => ({
  getInfo: vi.fn(),
  restore: vi.fn(),
  list: vi.fn(),
  upload: vi.fn(),
  getSchedule: vi.fn(),
}));
vi.mock('@/lib/api', () => ({ api: { backup: api } }));
vi.mock('@/hooks/useMaintenanceMode', () => ({
  useMaintenanceMode: () => ({ restore: null }),
  MAINTENANCE_EVENT: 'maintenance',
}));

beforeAll(async () => {
  await initI18n({ lng: 'en' });
});

beforeEach(() => {
  vi.clearAllMocks();
});

const IMAGE_LINE = `image: ${PUBLISHED_DATABASE_IMAGE.name}`;
const COMPOSE_PG18 = '18.1 (Ubuntu 18.1-1.pgdg22.04+2)';

function renderCard(
  backup: { timescale: string; postgres?: string },
  server: { pgVersion: string; timescaleVersions: string[] }
) {
  api.getInfo.mockResolvedValue({
    canRestore: true,
    timescaleVersion: server.timescaleVersions[0],
    ...server,
  });
  const item = {
    filename: 'tracearr-backup-20261226-120000.zip',
    createdAt: '2026-12-26T12:00:00.000Z',
    metadata: {
      app: { version: '3.4.0' },
      database: {
        pgVersion: backup.postgres ?? '15.20',
        timescaleVersion: backup.timescale,
        databaseSize: 1,
        tableCount: 1,
      },
      counts: { sessions: 1, users: 1, servers: 1, libraryItems: 1 },
    },
  } as BackupListItem;
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <RestoreCard backup={item} onClose={vi.fn()} />
    </QueryClientProvider>
  );
  return waitFor(() => expect(client.getQueryState(['backup-info'])?.status).toBe('success'));
}

async function clickStart() {
  await userEvent.click(screen.getByRole('checkbox'));
  await userEvent.click(screen.getByRole('button', { name: 'Start Restore' }));
}

function expectNoWayToStart() {
  expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Start Restore' })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
}

describe('RestoreCard', () => {
  it('says the current data stays until the restore has finished', async () => {
    await renderCard(
      { timescale: '2.28.5' },
      { pgVersion: COMPOSE_PG18, timescaleVersions: ['2.29.1', '2.28.3'] }
    );

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Your current data stays in place until the restore has finished'
    );
    expect(screen.getByRole('alert')).toHaveTextContent('only restore backups you trust');
  });

  it('starts a backup whose version the server lacks but can load at a neighbor', async () => {
    await renderCard(
      { timescale: '2.28.5' },
      { pgVersion: '15.17', timescaleVersions: ['2.28.3', '2.28.2'] }
    );

    await clickStart();

    expect(api.restore).toHaveBeenCalledWith('tracearr-backup-20261226-120000.zip');
  });

  it('gives the image to change to on an older -ha image, for compose and for Helm', async () => {
    await renderCard(
      { timescale: '2.28.5' },
      { pgVersion: COMPOSE_PG18, timescaleVersions: ['2.25.0', '2.24.0'] }
    );

    const alert = await screen.findByText(/only supports up to TimescaleDB 2.25.0/);
    expect(alert.closest('[role=alert]')).toHaveTextContent(IMAGE_LINE);
    expect(alert.closest('[role=alert]')).toHaveTextContent(/With Helm, upgrade the chart\./);
    expect(alert.closest('[role=alert]')).toHaveTextContent(
      `timescale.image.tag=${PUBLISHED_DATABASE_IMAGE.name.split(':')[1]}`
    );
    expect(alert.closest('[role=alert]')).toHaveTextContent(
      'On a PostgreSQL server you manage yourself, install TimescaleDB 2.28.5'
    );
    expectNoWayToStart();
  });

  it('gives the older image for a backup that ours no longer loads, and the way back', async () => {
    await renderCard(
      { timescale: '2.25.0', postgres: '18.1' },
      { pgVersion: '18.7 (Ubuntu 18.7-1.pgdg22.04+5)', timescaleVersions: ['2.32.3', '2.27.0'] }
    );

    const alert = (await screen.findByText(/made with TimescaleDB 2.25.0/)).closest('[role=alert]');
    expect(alert).toHaveTextContent('set up a new, empty install with the database image below');
    expect(alert).toHaveTextContent('change the image back');
    expect(alert).toHaveTextContent('image: timescale/timescaledb-ha:pg18.6-ts2.32.0');
    expect(alert).toHaveTextContent('timescale.image.tag=pg18.6-ts2.32.0');
    expect(alert).not.toHaveTextContent('Your current data is kept');
    expectNoWayToStart();
  });

  it('gives an image to update to where the current one is older than such a backup', async () => {
    await renderCard(
      { timescale: '2.26.4', postgres: '18.1' },
      { pgVersion: COMPOSE_PG18, timescaleVersions: ['2.25.0'] }
    );

    const alert = (await screen.findByText(/created with TimescaleDB 2.26.4/)).closest(
      '[role=alert]'
    );
    expect(alert).toHaveTextContent('image: timescale/timescaledb-ha:pg18.');
    expect(alert).toHaveTextContent('Your current data is kept');
    expect(alert).not.toHaveTextContent('change the image back');
  });

  it('starts such a backup where the current image still has its version', async () => {
    await renderCard(
      { timescale: '2.25.0', postgres: '18.1' },
      { pgVersion: COMPOSE_PG18, timescaleVersions: ['2.32.0', '2.25.0'] }
    );

    await clickStart();

    expect(api.restore).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/pg18\.6-ts2\.32\.0/)).toBeNull();
  });

  it.each([
    [
      'another kind of database image, whose data would not carry over',
      { timescale: '2.28.5' },
      { pgVersion: '18.4', timescaleVersions: ['2.25.0'] },
      'Change to a version of your database image that has TimescaleDB 2.28.5',
    ],
    [
      'a version the current image does not have either',
      { timescale: '2.34.0' },
      { pgVersion: COMPOSE_PG18, timescaleVersions: ['2.29.1'] },
      'Change to a version of your database image that has TimescaleDB 2.34.0',
    ],
    [
      'a server that is already newer than the published image',
      { timescale: '2.28.5' },
      { pgVersion: COMPOSE_PG18, timescaleVersions: ['2.33.0', '2.32.3'] },
      'Change to a version of your database image that has TimescaleDB 2.28.5',
    ],
    [
      'a version older than any the server can load',
      { timescale: '2.20.3' },
      { pgVersion: COMPOSE_PG18, timescaleVersions: ['2.29.1'] },
      'made with TimescaleDB 2.20.3, which this server does not have',
    ],
    [
      'a backup from a newer PostgreSQL',
      { timescale: '2.29.1', postgres: '18.4' },
      { pgVersion: '15.20', timescaleVersions: ['2.28.5'] },
      'Restore it on an install that runs PostgreSQL 18 or newer',
    ],
    [
      'a backup without a readable version',
      { timescale: 'unknown' },
      { pgVersion: COMPOSE_PG18, timescaleVersions: ['2.29.1'] },
      'does not say which TimescaleDB version it was made with',
    ],
  ])('says what to do about %s, without the image line', async (_, backup, server, text) => {
    await renderCard(backup, server);

    expect(await screen.findByText(new RegExp(text))).toBeInTheDocument();
    expect(screen.queryByText(IMAGE_LINE)).toBeNull();
    expectNoWayToStart();
  });

  it('keeps the reason on the card when the server refuses', async () => {
    api.restore.mockRejectedValue(new Error('Free up space, then restore again.'));
    await renderCard(
      { timescale: '2.29.1' },
      { pgVersion: COMPOSE_PG18, timescaleVersions: ['2.29.1'] }
    );

    await clickStart();

    expect(await screen.findByText('Free up space, then restore again.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start Restore' })).toBeEnabled();
  });
});

describe('uploading a backup', () => {
  it('keeps the reason on the page when the server refuses it, until the next try', async () => {
    api.getInfo.mockResolvedValue({
      canRestore: true,
      timescaleVersions: [],
      leftoverRestorePoints: [],
    });
    api.list.mockResolvedValue([]);
    api.getSchedule.mockReturnValue(new Promise(() => undefined));
    api.upload.mockRejectedValueOnce(new Error('Restore it on PostgreSQL 18 or newer.'));
    const { container } = render(
      <QueryClientProvider client={new QueryClient()}>
        <Backup />
      </QueryClientProvider>
    );
    const input = container.querySelector<HTMLInputElement>('input[type=file]')!;
    const file = new File(['zip'], 'backup.zip');

    await userEvent.upload(input, file);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Restore it on PostgreSQL 18 or newer.'
    );

    api.upload.mockReturnValue(new Promise(() => undefined));
    await userEvent.upload(input, file);
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });
});
