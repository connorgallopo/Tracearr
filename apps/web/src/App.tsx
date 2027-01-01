import { isValidElement, Suspense, useEffect, type ReactNode } from 'react';
import {
  createBrowserRouter,
  createRoutesFromElements,
  matchRoutes,
  Navigate,
  Outlet,
  Route,
  RouterProvider,
} from 'react-router';
import { Toaster } from '@/components/ui/sonner';
import { ProtectedRoute } from '@/components/auth/ProtectedRoute';
import { RoleRoute } from '@/components/auth/RoleRoute';
import { FullPageSpinner, NavigationBar, PageBoundary, WaitStatus } from '@/components/PageLoading';
import { RedirectWithSearch } from '@/components/RedirectWithSearch';
import { RouteError } from '@/components/RouteError';
import { useAuth } from '@/hooks/useAuth';
import { useDocumentTitle } from '@/hooks/useDocumentTitle';
import { useMaintenanceMode } from '@/hooks/useMaintenanceMode';
import { BASE_URL } from '@/lib/basePath';
import { dismissMissingFileNotice } from '@/lib/chunkErrors';
import { lazyPage, type LazyPage } from '@/lib/lazyPage';
import { readServerChoice } from '@/lib/serverChoice';
import { STAFF_ROLES, type UserRole } from '@tracearr/shared';
import { Maintenance } from '@/pages/Maintenance';
import { NotFound } from '@/pages/NotFound';

const Login = lazyPage(() => import('@/pages/Login').then((m) => m.Login));
const PlexCallback = lazyPage(() => import('@/pages/PlexCallback').then((m) => m.PlexCallback));
const Setup = lazyPage(() => import('@/pages/Setup').then((m) => m.Setup));
const ApiDocs = lazyPage(() => import('@/pages/ApiDocs').then((m) => m.ApiDocs));

const Layout = lazyPage(() => import('@/components/layout/Layout').then((m) => m.Layout));
const Dashboard = lazyPage(() => import('@/pages/Dashboard').then((m) => m.Dashboard));
const Map = lazyPage(() => import('@/pages/Map').then((m) => m.Map));
const StatsLayout = lazyPage(() => import('@/pages/stats/StatsLayout').then((m) => m.StatsLayout));
const StatsActivity = lazyPage(() => import('@/pages/stats/Activity').then((m) => m.StatsActivity));
const StatsPeople = lazyPage(() => import('@/pages/stats/People').then((m) => m.StatsPeople));
const StatsDevices = lazyPage(() => import('@/pages/stats/Devices').then((m) => m.StatsDevices));
const StatsBandwidth = lazyPage(() =>
  import('@/pages/stats/Bandwidth').then((m) => m.StatsBandwidth)
);
const StatsDownloads = lazyPage(() =>
  import('@/pages/stats/Downloads').then((m) => m.StatsDownloads)
);
const LibraryLayout = lazyPage(() =>
  import('@/pages/library/LibraryLayout').then((m) => m.LibraryLayout)
);
const LibraryGenres = lazyPage(() => import('@/pages/library/Genres').then((m) => m.LibraryGenres));
const LibraryQuality = lazyPage(() =>
  import('@/pages/library/Quality').then((m) => m.LibraryQuality)
);
const LibraryStorage = lazyPage(() =>
  import('@/pages/library/Storage').then((m) => m.LibraryStorage)
);
const LibraryWatch = lazyPage(() => import('@/pages/library/Watch').then((m) => m.LibraryWatch));
const MediaOverview = lazyPage(() => import('@/pages/media/Overview').then((m) => m.MediaOverview));
const MediaGrid = lazyPage(() => import('@/pages/media/Grid').then((m) => m.MediaGrid));
const MediaDetail = lazyPage(() => import('@/pages/media/Detail').then((m) => m.MediaDetail));
const History = lazyPage(() => import('@/pages/History').then((m) => m.History));
const Requests = lazyPage(() => import('@/pages/Requests').then((m) => m.Requests));
const AutomationsLayout = lazyPage(() =>
  import('@/pages/AutomationsLayout').then((m) => m.AutomationsLayout)
);
const Automations = lazyPage(() => import('@/pages/Automations').then((m) => m.Automations));
const AutomationBuilderPage = lazyPage(() =>
  import('@/pages/AutomationBuilderPage').then((m) => m.AutomationBuilderPage)
);
const AutomationDetail = lazyPage(() =>
  import('@/pages/AutomationDetail').then((m) => m.AutomationDetail)
);
const Violations = lazyPage(() => import('@/pages/Violations').then((m) => m.Violations));
const ViolationDetail = lazyPage(() =>
  import('@/pages/ViolationDetail').then((m) => m.ViolationDetail)
);
const Users = lazyPage(() => import('@/pages/Users').then((m) => m.Users));
const UserDetail = lazyPage(() => import('@/pages/UserDetail').then((m) => m.UserDetail));
const Settings = lazyPage(() => import('@/pages/Settings').then((m) => m.Settings));
const Debug = lazyPage(() => import('@/pages/Debug').then((m) => m.Debug));

// useDocumentTitle reads the location, so the shell that calls it has to sit inside
// the router rather than above RouterProvider.
function RootLayout() {
  useDocumentTitle();
  // The maintenance page replaces all of this, and toasts come back with the toaster
  useEffect(() => dismissMissingFileNotice, []);

  return (
    <WaitStatus>
      <Suspense fallback={<FullPageSpinner />}>
        <Outlet />
      </Suspense>
      <NavigationBar />
      <Toaster />
    </WaitStatus>
  );
}

export const appRoutes = (
  <Route element={<RootLayout />} errorElement={<RouteError />}>
    {/* Public routes */}
    <Route path="/login" element={<Login />} />
    <Route path="/auth/plex-callback" element={<PlexCallback />} />

    {/* First run, after the owner account exists */}
    <Route
      path="/setup"
      element={
        <ProtectedRoute>
          <Setup />
        </ProtectedRoute>
      }
    />

    {/* Scalar lays itself out against the viewport, so the docs skip the app shell */}
    <Route
      path="/api-docs"
      errorElement={<RouteError />}
      element={
        <ProtectedRoute>
          <RoleRoute roles={STAFF_ROLES}>
            <ApiDocs />
          </RoleRoute>
        </ProtectedRoute>
      }
    />

    {/* Protected routes */}
    <Route
      path="/"
      element={
        <ProtectedRoute>
          <Layout />
        </ProtectedRoute>
      }
    >
      <Route element={<PageBoundary />} errorElement={<RouteError />}>
        <Route index element={<Dashboard />} />
        <Route path="map" element={<Map />} />

        <Route path="stats" element={<StatsLayout />}>
          <Route index element={<RedirectWithSearch to="/stats/activity" />} />
          <Route path="activity" element={<StatsActivity />} />
          <Route element={<RoleRoute roles={STAFF_ROLES} />}>
            <Route path="people" element={<StatsPeople />} />
            <Route path="devices" element={<StatsDevices />} />
            <Route path="bandwidth" element={<StatsBandwidth />} />
            <Route path="downloads" element={<StatsDownloads />} />
          </Route>
          <Route path="*" element={<NotFound />} />
        </Route>
        <Route path="stats/me" element={<Navigate to="/?view=me" replace />} />
        <Route path="stats/library" element={<RedirectWithSearch to="/library" />} />
        <Route path="stats/users" element={<RedirectWithSearch to="/stats/people" />} />

        <Route path="library" element={<LibraryLayout />}>
          <Route index element={<MediaOverview />} />
          <Route path="genres" element={<LibraryGenres />} />
          <Route element={<RoleRoute roles={STAFF_ROLES} />}>
            <Route path="quality" element={<LibraryQuality />} />
            <Route path="storage" element={<LibraryStorage />} />
            <Route path="watch" element={<LibraryWatch />} />
          </Route>
          <Route path="*" element={<NotFound />} />
        </Route>

        <Route path="media" element={<RedirectWithSearch to="/library" />} />
        <Route path="media/genres" element={<RedirectWithSearch to="/library/genres" />} />
        <Route path="media/browse" element={<MediaGrid />} />
        <Route path="media/movies" element={<Navigate to="/media/browse" replace />} />
        <Route path="media/shows" element={<Navigate to="/media/browse?type=show" replace />} />
        <Route path="media/:id" element={<MediaDetail />} />

        {/* Other routes */}
        <Route path="history/:sessionId?" element={<History />} />
        <Route path="requests" element={<Requests />} />

        {/* Members get the same 404 a mistyped URL gets */}
        <Route element={<RoleRoute roles={STAFF_ROLES} />}>
          <Route element={<AutomationsLayout />}>
            <Route path="automations" element={<Automations />} />
            <Route path="violations" element={<Violations />} />
          </Route>
          <Route path="automations/new" element={<AutomationBuilderPage />} />
          <Route path="automations/:id" element={<AutomationDetail />} />
          <Route path="automations/:id/edit" element={<AutomationBuilderPage />} />
          <Route path="violations/:id" element={<ViolationDetail />} />
          <Route path="users" element={<Users />} />
          <Route path="users/:id" element={<UserDetail />} />
          <Route path="settings/*" element={<Settings />} />
        </Route>

        {/* Hidden debug page (owner only) */}
        <Route element={<RoleRoute roles={['owner']} />}>
          <Route path="debug" element={<Debug />} />
        </Route>

        {/* Legacy redirects */}
        <Route path="analytics" element={<Navigate to="/stats/activity" replace />} />
        <Route path="activity" element={<Navigate to="/stats/activity" replace />} />

        <Route path="*" element={<NotFound />} />
      </Route>
    </Route>
  </Route>
);

const routes = createRoutesFromElements(appRoutes);
const router = createBrowserRouter(routes, { basename: BASE_URL });

/** False at a role guard that `role` does not pass, or may not. */
function preloadElement(element: ReactNode, role: UserRole | undefined): boolean {
  if (!isValidElement<{ children?: ReactNode; roles?: UserRole[] }>(element)) return true;
  const { type, props } = element;
  if (type === RoleRoute && !(role && props.roles?.includes(role))) return false;
  if (typeof type === 'function' && 'preload' in type) (type as LazyPage).preload();
  return preloadElement(props.children, role);
}

/**
 * Fetches the code of every page an address needs at once, where rendering would only find
 * out about the next one when the one around it is there.
 */
export function preloadPages(pathname: string, role?: UserRole): void {
  matchRoutes(routes, pathname, BASE_URL)?.every(({ route }) =>
    preloadElement(route.element, role)
  );
}

export function App() {
  const { isInMaintenance } = useMaintenanceMode();
  const role = useAuth().user?.role;

  // The session request goes out in an effect of its provider, which runs after this one. It
  // has to be on its way first: every page waits for it, and a browser opens few connections.
  // A browser without stored servers is most likely signed out, and gets the sign-in page alone.
  useEffect(() => {
    if (!role && readServerChoice().lastIds.length === 0) return;
    const timer = setTimeout(() => preloadPages(window.location.pathname, role), 0);
    return () => clearTimeout(timer);
  }, [role]);

  if (isInMaintenance) {
    return <Maintenance />;
  }

  return <RouterProvider router={router} />;
}
