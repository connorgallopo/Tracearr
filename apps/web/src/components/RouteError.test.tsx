import { render, screen } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import {
  down,
  health,
  missingFile,
  placeTabAt,
  reload,
  setBuild,
  up,
  useOldTab,
  wait,
} from '@/test/oldTab';
import { claimChunkError } from '@/lib/chunkErrors';
import { RouteError } from './RouteError';

async function renderError(error: Error) {
  const Broken = () => {
    throw error;
  };
  const router = createMemoryRouter([
    { path: '/', element: <Broken />, errorElement: <RouteError /> },
  ]);
  const { unmount } = render(<RouterProvider router={router} />);
  await wait(0);
  return unmount;
}

/** Shows the error page for a page whose code could not be fetched. */
function failToLoad(file = 'History-1.js') {
  const error = missingFile(file);
  claimChunkError(error);
  return renderError(error);
}

describe('RouteError for a page whose code did not load', () => {
  useOldTab();

  it('reloads the address once when the server answers', async () => {
    await failToLoad();

    expect(reload).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('common:errors.somethingWentWrong')).toBeNull();
  });

  it('stays while the server is down, says so, and reloads when it is back', async () => {
    health.mockImplementation(down);
    await failToLoad();
    await wait(60_000);

    expect(reload).not.toHaveBeenCalled();
    expect(screen.getByText('pages:maintenance.unreachable')).toBeInTheDocument();

    health.mockImplementation(up);
    await wait(5000);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('leaves the tab alone once the person has gone to another page', async () => {
    health.mockImplementation(down);
    const leave = await failToLoad();
    leave();
    health.mockImplementation(up);
    await wait(60_000);

    expect(reload).not.toHaveBeenCalled();
  });

  it('leaves the tab alone when the person goes while the server is still answering', async () => {
    let answer!: () => void;
    health.mockImplementation(
      () => new Promise((resolve) => (answer = () => void up().then(resolve)))
    );
    const leave = await failToLoad();
    leave();
    answer();
    await wait(60_000);

    expect(reload).not.toHaveBeenCalled();
  });

  it('reloads once at most for a file that stays missing, at any address', async () => {
    (await failToLoad())();
    await wait(3_600_000);
    placeTabAt('/history/another-session');
    await failToLoad();

    expect(reload).toHaveBeenCalledTimes(1);
    expect(screen.getByText('common:errors.somethingWentWrong')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'common:actions.reload' })).toBeInTheDocument();
  });

  it('does not reload twice within a minute, whatever file fails next', async () => {
    (await failToLoad())();
    setBuild('new');
    await failToLoad('Users-1.js');

    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('reloads again after the next upgrade', async () => {
    (await failToLoad())();
    await wait(3_600_000);
    setBuild('new');
    await failToLoad();

    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('never reloads by itself when the tab cannot remember that it did', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('denied');
    });
    await failToLoad();

    expect(reload).not.toHaveBeenCalled();
    expect(screen.getByText('common:errors.somethingWentWrong')).toBeInTheDocument();
  });

  it('shows any other error at once, without asking the server', async () => {
    await renderError(new Error('a bug'));

    expect(screen.getByText('a bug')).toBeInTheDocument();
    expect(health).not.toHaveBeenCalled();
  });
});
