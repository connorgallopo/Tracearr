import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocationDraft } from './serverLocationDrafts';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: { item: string }) => (values ? `${key}:${values.item}` : key),
  }),
}));
vi.mock('@/components/settings/shared/CountrySelect', () => ({ CountrySelect: () => null }));

const DRAFT: LocationDraft = {
  key: 'home',
  date: null,
  lat: '',
  lon: '',
  city: '',
  region: '',
  country: '',
};

async function renderEditor(loadPicker: () => Promise<object>) {
  vi.resetModules();
  vi.doMock('@/components/map/LocationPicker', loadPicker);
  const { ServerLocationEditor } = await import('./ServerLocationEditor');
  const saved = vi.fn();
  function Dialog() {
    const [drafts, setDrafts] = useState([DRAFT]);
    return (
      <>
        <ServerLocationEditor
          drafts={drafts}
          onChange={setDrafts}
          syncPending={false}
          error={null}
        />
        <button onClick={() => saved(drafts)}>save</button>
      </>
    );
  }
  render(<Dialog />);
  return saved;
}

async function typeAndSave(saved: ReturnType<typeof vi.fn>) {
  await userEvent.type(screen.getByLabelText('servers.location.city'), 'Trenton');
  await userEvent.click(screen.getByRole('button', { name: 'save' }));
  expect(saved).toHaveBeenCalledWith([expect.objectContaining({ city: 'Trenton' })]);
}

describe('ServerLocationEditor', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  it('takes typing and saving before the map is there, and keeps the focus when it arrives', async () => {
    let arrive!: () => void;
    const saved = await renderEditor(
      () =>
        new Promise((resolve) => {
          arrive = () => resolve({ LocationPicker: () => <p>the map</p> });
        })
    );
    expect(screen.queryByText('the map')).toBeNull();
    await typeAndSave(saved);

    const city = screen.getByLabelText('servers.location.city');
    city.focus();
    arrive();
    expect(await screen.findByText('the map')).toBeInTheDocument();
    expect(city).toHaveFocus();
    expect(city).toHaveValue('Trenton');
  });

  it('keeps the fields when the map cannot be loaded, and says that the map is missing', async () => {
    const saved = await renderEditor(() => Promise.reject(new TypeError('Failed to fetch')));

    expect(await screen.findByText('common:errors.failedToLoad:nav:map')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'common:actions.tryAgain' })).toBeInTheDocument();
    await typeAndSave(saved);
  });
});
