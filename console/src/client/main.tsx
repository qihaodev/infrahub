import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createHashHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Shell } from './layout/shell.tsx';
import { Backups } from './pages/backups.tsx';
import { Dependencies } from './pages/dependencies.tsx';
import { Host } from './pages/host.tsx';
import { Hosts } from './pages/hosts.tsx';
import { InstancesPage } from './pages/instances.tsx';
import { Overview } from './pages/overview.tsx';
import { Services } from './pages/services.tsx';

const root = createRootRoute({ component: Shell });
const getParentRoute = () => root;
const router = createRouter({
  history: createHashHistory(),
  routeTree: root.addChildren([
    createRoute({ getParentRoute, path: '/', component: Overview }),
    createRoute({ getParentRoute, path: '/hosts', component: Hosts }),
    createRoute({ getParentRoute, path: '/hosts/$target', component: Host }),
    createRoute({ getParentRoute, path: '/services', component: Services }),
    createRoute({ getParentRoute, path: '/instances', component: InstancesPage }),
    createRoute({ getParentRoute, path: '/dependencies', component: Dependencies }),
    createRoute({ getParentRoute, path: '/backups', component: Backups }),
  ]),
  scrollRestoration: true,
});

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}

const queryClient = new QueryClient();
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
