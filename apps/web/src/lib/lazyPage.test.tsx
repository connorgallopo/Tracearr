import { useState, type ComponentType } from 'react';
import { act, render, screen } from '@testing-library/react';
import {
  createBrowserRouter,
  createRoutesFromElements,
  Link,
  MemoryRouter,
  Route,
  RouterProvider,
} from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import { NavigationBar, PageBoundary, WaitStatus } from '@/components/PageLoading';
import { isChunkError } from './chunkErrors';
import { lazyPage, pagesOnTheirWay, retryFailedPages } from './lazyPage';

/** A page whose code arrives when the test says so. */
function slowPage(text: string) {
  let arrive!: () => void;
  let fail!: (error: Error) => void;
  const load = vi.fn(
    () =>
      new Promise<ComponentType>((resolve, reject) => {
        arrive = () => resolve(() => <h1>{text}</h1>);
        fail = reject;
      })
  );
  return { Page: lazyPage(load), load, arrive: () => arrive(), fail: (e: Error) => fail(e) };
}

function Home() {
  const [note, setNote] = useState('');
  return (
    <>
      <input aria-label="note" value={note} onChange={(e) => setNote(e.target.value)} />
      <Link to="/history">history</Link>
    </>
  );
}

function renderApp(Page: ComponentType) {
  const router = createBrowserRouter(
    createRoutesFromElements(
      <Route
        element={
          <WaitStatus>
            <PageBoundary />
            <NavigationBar />
          </WaitStatus>
        }
        errorElement={<p>failed</p>}
      >
        <Route path="/" element={<Home />} />
        <Route path="/history" element={<Page />} />
      </Route>
    )
  );
  render(<RouterProvider router={router} />);
  return router;
}

const bar = () => document.querySelector('[data-slot="navigation-bar"]');

const openHistory = () => act(async () => screen.getByRole('link', { name: 'history' }).click());

describe('lazyPage', () => {
  beforeEach(() => window.history.replaceState(null, '', '/'));
  afterEach(() => vi.waitFor(() => expect(pagesOnTheirWay()).toBe(0)));

  it('fetches a page only when somebody opens it, and once', async () => {
    const history = slowPage('history page');
    const router = renderApp(history.Page);
    expect(history.load).not.toHaveBeenCalled();

    await openHistory();
    await act(async () => history.arrive());
    expect(screen.getByRole('heading', { name: 'history page' })).toBeInTheDocument();

    await act(async () => router.navigate('/'));
    await openHistory();
    expect(screen.getByRole('heading', { name: 'history page' })).toBeInTheDocument();
    expect(history.load).toHaveBeenCalledTimes(1);
  });

  it('keeps the page in place and shows the bar until the next one is there', async () => {
    const history = slowPage('history page');
    renderApp(history.Page);
    expect(bar()).toBeNull();

    await openHistory();
    expect(screen.getByLabelText('note')).toBeVisible();
    expect(bar()).toBeInTheDocument();
    expect(await screen.findByText('common:states.loading')).toHaveAttribute('role', 'status');
    expect(window.location.pathname).toBe('/history');

    await act(async () => history.arrive());
    expect(bar()).toBeNull();
  });

  it('shows the bar for a click right after another page has arrived', async () => {
    const history = slowPage('history page');
    const router = renderApp(history.Page);
    await openHistory();
    await act(async () => history.arrive());
    await act(async () => router.navigate('/'));
    const users = slowPage('users page');
    await act(async () => {
      router.patchRoutes(null, [{ path: '/users', element: <users.Page /> }]);
      await router.navigate('/users');
    });

    expect(bar()).toBeInTheDocument();
    await act(async () => users.arrive());
  });

  it('drops the bar when the person goes back to a page that is there', async () => {
    const history = slowPage('history page');
    const router = renderApp(history.Page);
    await openHistory();
    await act(async () => router.navigate('/'));

    expect(screen.getByLabelText('note')).toBeVisible();
    expect(bar()).toBeNull();
    await act(async () => history.arrive());
  });

  // As behind the question whether to leave a form, after the browser's Back button
  it('shows no bar while the address is ahead of the page and nothing is fetched', () => {
    window.history.replaceState(null, '', '/elsewhere');
    render(
      <MemoryRouter>
        <NavigationBar />
      </MemoryRouter>
    );

    expect(bar()).toBeNull();
  });

  it('opens with the code that was fetched ahead of it', async () => {
    const history = slowPage('history page');
    renderApp(history.Page);
    history.Page.preload();
    history.Page.preload();
    await openHistory();
    await act(async () => history.arrive());

    expect(screen.getByRole('heading', { name: 'history page' })).toBeInTheDocument();
    expect(history.load).toHaveBeenCalledTimes(1);
  });

  it('forgets a fetch ahead that failed, and keeps its failure to itself', async () => {
    const history = slowPage('history page');
    renderApp(history.Page);
    const gone = new Error('gone');
    history.Page.preload();
    await act(async () => history.fail(gone));
    expect(isChunkError(gone)).toBe(true);

    await openHistory();
    await act(async () => history.arrive());
    expect(screen.getByRole('heading', { name: 'history page' })).toBeInTheDocument();
  });

  it('offers another try when a fetch ahead fails under the page that waits for it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const history = slowPage('history page');
    const router = renderApp(history.Page);
    history.Page.preload();
    await openHistory();
    await act(async () => history.fail(new Error('gone')));
    expect(screen.getByText('failed')).toBeInTheDocument();

    retryFailedPages();
    await act(async () => router.navigate('/'));
    await openHistory();
    await act(async () => history.arrive());
    expect(screen.getByRole('heading', { name: 'history page' })).toBeInTheDocument();
    expect(history.load).toHaveBeenCalledTimes(2);
  });

  it('fetches a page that failed again, once the failure has been shown', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const history = slowPage('history page');
    const router = renderApp(history.Page);
    await openHistory();
    await act(async () => history.fail(new Error('gone')));
    expect(screen.getByText('failed')).toBeInTheDocument();
    expect(history.load).toHaveBeenCalledTimes(1);

    retryFailedPages();
    await act(async () => router.navigate('/'));
    await openHistory();
    await act(async () => history.arrive());
    expect(screen.getByRole('heading', { name: 'history page' })).toBeInTheDocument();
  });
});
