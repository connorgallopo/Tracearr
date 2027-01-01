import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ReleaseNotesFile, WhatsNewState } from '@tracearr/shared';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const { state, mutate } = vi.hoisted(() => ({
  state: { current: undefined as WhatsNewState | undefined },
  mutate: vi.fn(),
}));

vi.mock('@/hooks/queries', () => ({
  useWhatsNew: () => ({ data: state.current }),
  useDismissWhatsNew: () => ({ mutate }),
  useVersion: () => ({ data: undefined }),
}));

const fetched = vi.hoisted(() => ({ notes: false }));
vi.mock('@/lib/releaseNotes', async (importOriginal) => {
  fetched.notes = true;
  const actual = await importOriginal<typeof import('@/lib/releaseNotes')>();
  const notes: ReleaseNotesFile[] = [
    {
      version: '2.3.0',
      date: '2026-09-20',
      headline: 'Requests',
      changes: [{ type: 'new', text: 'requests page' }],
    },
  ];
  return { ...actual, RELEASE_NOTES: notes };
});

import { loadReleaseNotes } from './loadReleaseNotes';
import { WhatsNewAutoOpen } from './WhatsNewAutoOpen';

/** Waits for the notes themselves, which take as long to import as the machine is busy. */
async function renderWithNotes() {
  render(<WhatsNewAutoOpen />);
  await act(async () => {
    await loadReleaseNotes();
  });
}

describe('WhatsNewAutoOpen', { timeout: 30_000 }, () => {
  beforeEach(() => {
    mutate.mockReset();
  });

  it.each([
    ['the running version was already seen', '2.3.0'],
    ['the update was only a patch', '2.3.1'],
  ])('stays closed and fetches no notes when %s', async (_name, runningVersion) => {
    state.current = { runningVersion, lastSeenVersion: '2.3.0' };
    render(<WhatsNewAutoOpen />);
    await act(async () => {});
    expect(screen.queryByText('settings:whatsNew.title')).not.toBeInTheDocument();
    expect(fetched.notes).toBe(false);
  });

  it('opens for an upgraded install and dismisses on Got it', async () => {
    state.current = { runningVersion: '2.3.0', lastSeenVersion: 'legacy' };
    await renderWithNotes();
    expect(screen.getByText('settings:whatsNew.title')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'settings:whatsNew.gotIt' }));
    expect(mutate).toHaveBeenCalledOnce();
    expect(screen.queryByText('settings:whatsNew.title')).not.toBeInTheDocument();
  });

  it('opens on a new beta without a "since" description', async () => {
    state.current = { runningVersion: '2.3.0-beta.7', lastSeenVersion: '2.3.0-beta.6' };
    await renderWithNotes();
    expect(screen.getByText('settings:whatsNew.title')).toBeInTheDocument();
    expect(screen.getByText('settings:whatsNew.installed')).toBeInTheDocument();
    expect(screen.queryByText('settings:whatsNew.installedSince')).not.toBeInTheDocument();
  });
});
