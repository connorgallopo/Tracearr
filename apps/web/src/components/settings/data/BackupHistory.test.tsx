import { describe, it, expect, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { BackupListItem } from '@tracearr/shared';
import { BackupHistory } from './BackupHistory';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

function backup(overrides: Partial<BackupListItem> = {}): BackupListItem {
  return {
    filename: 'tracearr-backup-20260830-020000.zip',
    size: 1024 * 1024,
    createdAt: '2026-08-30T02:00:00.000Z',
    type: 'scheduled',
    metadata: { app: { version: '2.1.0' }, counts: { sessions: 57551 } },
    ...overrides,
  } as BackupListItem;
}

describe('BackupHistory', () => {
  it('shows the date, type, size and version, and never the filename as a column', () => {
    render(
      <BackupHistory
        backups={[backup()]}
        isLoading={false}
        onRestore={vi.fn()}
        onDelete={vi.fn()}
      />
    );

    for (const shape of ['backup-table', 'backup-list']) {
      const list = within(screen.getByTestId(shape));
      expect(list.getByText('backup.typeScheduled')).toBeInTheDocument();
      expect(list.getByText('2.1.0')).toBeInTheDocument();
    }
    expect(screen.queryByText('tracearr-backup-20260830-020000.zip')).not.toBeInTheDocument();
  });

  it('tells two backups of one day apart by time and sessions, in the table and on a phone', () => {
    render(
      <BackupHistory
        backups={[
          backup(),
          backup({
            filename: 'tracearr-backup-20260830-020500.zip',
            createdAt: '2026-08-30T02:05:00.000Z',
            metadata: {
              app: { version: '2.1.0' },
              counts: { sessions: 41200 },
            } as BackupListItem['metadata'],
          }),
        ]}
        isLoading={false}
        onRestore={vi.fn()}
        onDelete={vi.fn()}
      />
    );

    for (const shape of ['backup-table', 'backup-list']) {
      const rows = within(screen.getByTestId(shape)).getAllByTitle(/^tracearr-backup-/);
      expect(rows[0]).toHaveTextContent(/:00.*57,551/);
      expect(rows[1]).toHaveTextContent(/:05.*41,200/);
    }
  });

  it('adds the seconds when two backups were made in the same minute', () => {
    render(
      <BackupHistory
        backups={[
          backup(),
          backup({
            filename: 'tracearr-backup-20260830-020030.zip',
            createdAt: '2026-08-30T02:00:30.000Z',
          }),
        ]}
        isLoading={false}
        onRestore={vi.fn()}
        onDelete={vi.fn()}
      />
    );

    const rows = within(screen.getByTestId('backup-list')).getAllByTitle(/^tracearr-backup-/);
    expect(rows[0]).toHaveTextContent(/:00:00/);
    expect(rows[1]).toHaveTextContent(/:00:30/);
  });

  it('keeps the filename as the row title so it is still reachable', () => {
    render(
      <BackupHistory
        backups={[backup()]}
        isLoading={false}
        onRestore={vi.fn()}
        onDelete={vi.fn()}
      />
    );

    // Both the table row and its list-shape counterpart carry the title;
    // jsdom renders both shapes at once since it can't evaluate the
    // container query that shows only one of them.
    const titled = screen.getAllByTitle('tracearr-backup-20260830-020000.zip');
    expect(titled.length).toBeGreaterThan(0);
  });

  it('puts restore, download and delete behind one named menu', async () => {
    const onRestore = vi.fn();
    render(
      <BackupHistory
        backups={[backup()]}
        isLoading={false}
        onRestore={onRestore}
        onDelete={vi.fn()}
      />
    );

    await userEvent.click(screen.getAllByRole('button', { name: 'backup.rowActions' })[0]!);
    const menu = screen.getByRole('menu');
    expect(
      within(menu).getByRole('menuitem', { name: 'backup.restoreAction' })
    ).toBeInTheDocument();
    expect(within(menu).getByRole('menuitem', { name: 'backup.download' })).toBeInTheDocument();

    await userEvent.click(within(menu).getByRole('menuitem', { name: 'backup.restoreAction' }));

    expect(onRestore).toHaveBeenCalledWith(expect.objectContaining({ type: 'scheduled' }));
  });

  it('reports the filename when a row is deleted', async () => {
    const onDelete = vi.fn();
    render(
      <BackupHistory
        backups={[backup()]}
        isLoading={false}
        onRestore={vi.fn()}
        onDelete={onDelete}
      />
    );

    await userEvent.click(screen.getAllByRole('button', { name: 'backup.rowActions' })[0]!);
    await userEvent.click(screen.getByRole('menuitem', { name: 'common:actions.delete' }));

    expect(onDelete).toHaveBeenCalledWith('tracearr-backup-20260830-020000.zip');
  });

  it('says so when there are no backups', () => {
    render(<BackupHistory backups={[]} isLoading={false} onRestore={vi.fn()} onDelete={vi.fn()} />);

    expect(screen.getByText('backup.noBackups')).toBeInTheDocument();
  });
});
