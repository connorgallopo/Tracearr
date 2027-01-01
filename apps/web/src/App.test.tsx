import { describe, it, expect, vi, beforeEach } from 'vitest';
import { configure, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, createRoutesFromElements, RouterProvider } from 'react-router';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

// Highcharts touches CSS.supports at import time, which jsdom does not implement.
vi.mock('highcharts', () => ({ default: {} }));
vi.mock('highcharts/highcharts-more', () => ({ default: () => undefined }));
vi.mock('highcharts-react-official', () => ({ HighchartsReact: () => null }));

const auth = vi.hoisted(() => ({
  isAuthenticated: true,
  isSignedOut: false,
  isLoading: false,
  user: { role: 'owner' },
}));
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => auth }));

vi.mock('@/hooks/queries/useAutomations', () => ({
  useAutomation: () => ({ data: undefined, isLoading: false }),
}));

vi.mock('@/components/automations/builder', () => ({
  AutomationBuilder: () => <h1>automation builder</h1>,
}));

vi.mock('@/hooks/queries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/queries')>()),
  usePendingViolationsCount: () => 0,
}));

vi.mock('@/pages/Dashboard', () => ({
  Dashboard: () => <h1>dashboard</h1>,
}));

vi.mock('@/pages/stats/Activity', () => ({ StatsActivity: () => <p>stats activity</p> }));
vi.mock('@/pages/stats/People', () => ({ StatsPeople: () => <p>stats people</p> }));
vi.mock('@/pages/media/Overview', () => ({ MediaOverview: () => <p>library overview</p> }));
vi.mock('@/pages/library/Genres', () => ({ LibraryGenres: () => <p>library genres</p> }));

const fetched = vi.hoisted(() => new Set<string>());
vi.mock('@/pages/Violations', () => {
  fetched.add('violations');
  return { Violations: () => <p>violations page</p> };
});
vi.mock('@/pages/Users', () => {
  fetched.add('users');
  return { Users: () => <p>users page</p> };
});
vi.mock('@/pages/History', () => {
  fetched.add('history');
  return { History: () => <p>history page</p> };
});
vi.mock('@/pages/Login', () => ({ Login: () => <h1>sign in</h1> }));

vi.mock('@/components/layout/Layout', async () => {
  fetched.add('app shell');
  const { Outlet } = await import('react-router');
  return { Layout: () => <Outlet /> };
});

import { appRoutes, preloadPages } from './App';

// The first test to open a page also imports it
configure({ asyncUtilTimeout: 10_000 });

function routerAt(url: string) {
  return createMemoryRouter(createRoutesFromElements(appRoutes), { initialEntries: [url] });
}

function renderAt(url: string) {
  const router = routerAt(url);
  render(<RouterProvider router={router} />);
  return router;
}

describe('App routes', { timeout: 20_000 }, () => {
  beforeEach(() => {
    auth.user.role = 'owner';
    Object.assign(auth, { isAuthenticated: true, isSignedOut: false });
  });

  // First in the file: a module that was fetched once stays fetched
  it('fetches neither the app nor a page for somebody who is signed out', async () => {
    Object.assign(auth, { isAuthenticated: false, isSignedOut: true });
    renderAt('/history');

    expect(await screen.findByRole('heading', { name: 'sign in' })).toBeInTheDocument();
    expect(fetched).toEqual(new Set());
  });

  it.each(['/users', '/violations'])('does not fetch %s for a member', async (url) => {
    auth.user.role = 'member';
    renderAt(url);

    expect(await screen.findByText('404')).toBeInTheDocument();
    expect(fetched).toEqual(new Set(['app shell']));
  });

  it('fetches ahead what an address needs, and staff pages only for a role that may open them', async () => {
    preloadPages('/users');
    preloadPages('/users', 'member');
    await waitFor(() => expect(fetched).toEqual(new Set(['app shell'])));
    preloadPages('/users', 'admin');
    await waitFor(() => expect(fetched).toEqual(new Set(['app shell', 'users'])));
    preloadPages('/history');
    await waitFor(() => expect(fetched).toEqual(new Set(['app shell', 'users', 'history'])));
  });

  it('renders the builder page for a new automation', async () => {
    renderAt('/automations/new');

    expect(await screen.findByRole('heading', { name: 'automation builder' })).toBeInTheDocument();
  });

  it('still resolves the routes that were there before', async () => {
    renderAt('/');

    expect(await screen.findByRole('heading', { name: 'dashboard' })).toBeInTheDocument();
  });

  it('sends the old Your Stats address to the personal dashboard view', async () => {
    const router = renderAt('/stats/me');

    await waitFor(() => expect(router.state.location.pathname).toBe('/'));
    expect(router.state.location.search).toBe('?view=me');
  });

  it('lands /stats on the activity tab keeping the range', async () => {
    const router = renderAt('/stats?period=week');

    await waitFor(() => expect(router.state.location.pathname).toBe('/stats/activity'));
    expect(router.state.location.search).toBe('?period=week');
    expect(await screen.findByText('stats activity')).toBeInTheDocument();
  });

  it('redirects /stats/users to /stats/people keeping the range', async () => {
    const router = renderAt('/stats/users?period=week');

    await waitFor(() => expect(router.state.location.pathname).toBe('/stats/people'));
    expect(router.state.location.search).toBe('?period=week');
    expect(await screen.findByText('stats people')).toBeInTheDocument();
  });

  it.each([
    ['/media?period=year', '/library', 'library overview'],
    ['/media/genres?period=year', '/library/genres', 'library genres'],
  ])('redirects %s into the library section', async (url, pathname, page) => {
    const router = renderAt(url);

    await waitFor(() => expect(router.state.location.pathname).toBe(pathname));
    expect(router.state.location.search).toBe('?period=year');
    expect(await screen.findByRole('heading', { name: 'pages:library.title' })).toBeInTheDocument();
    expect(await screen.findByText(page)).toBeInTheDocument();
  });

  it('redirects /stats/library to the library section keeping the range', async () => {
    const router = renderAt('/stats/library?period=week');

    await waitFor(() => expect(router.state.location.pathname).toBe('/library'));
    expect(router.state.location.search).toBe('?period=week');
  });

  it.each([
    ['/library/quality', 'pages:library.title'],
    ['/stats/bogus', 'nav:stats'],
    ['/stats/devices', 'nav:stats'],
  ])('gives a member the 404 under the section header at %s', async (url, heading) => {
    auth.user.role = 'member';
    renderAt(url);

    expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument();
    expect(await screen.findByText('404')).toBeInTheDocument();
  });

  it('renders a staff-only stats tab for a member the same as a mistyped one', async () => {
    auth.user.role = 'member';
    const settledHtml = async (url: string) => {
      const { container, unmount } = render(<RouterProvider router={routerAt(url)} />);
      await screen.findByText('404');
      await waitFor(() =>
        expect(container.querySelector('[data-slot="navigation-bar"]')).not.toBeInTheDocument()
      );
      const html = container.innerHTML;
      unmount();
      return html;
    };

    expect(await settledHtml('/stats/devices')).toBe(await settledHtml('/stats/bogus'));
  });

  it('renders /violations inside the Automations layout', async () => {
    renderAt('/violations');

    expect(
      await screen.findByRole('heading', { name: 'pages:automations.title' })
    ).toBeInTheDocument();
    expect(await screen.findByText('violations page')).toBeInTheDocument();
  });

  it('renders the builder page for an existing automation', async () => {
    renderAt('/automations/7fd0f2e1/edit');

    expect(await screen.findByRole('heading', { name: 'automation builder' })).toBeInTheDocument();
  });

  it.each([
    '/settings/general/appearance',
    '/users',
    '/automations/new',
    '/stats/users',
    '/violations',
    '/debug',
  ])('gives a member the same 404 as a mistyped URL at %s', async (url) => {
    auth.user.role = 'member';
    renderAt(url);

    expect(await screen.findByText('404')).toBeInTheDocument();
  });

  it('lets an admin into the management pages but not the owner debug page', async () => {
    auth.user.role = 'admin';
    renderAt('/automations/new');
    expect(await screen.findByRole('heading', { name: 'automation builder' })).toBeInTheDocument();
  });

  it('keeps the debug page to the owner', async () => {
    auth.user.role = 'admin';
    renderAt('/debug');

    expect(await screen.findByText('404')).toBeInTheDocument();
  });
});
