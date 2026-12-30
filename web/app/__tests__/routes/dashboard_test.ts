import { afterEach, expect, test, vi } from 'vitest';

import { FlowayMaintenanceError } from '../../src/api/client';
import { getSessionToken, setSessionToken } from '../../src/auth/session';
import { resetWebPluginsForTesting } from '../../src/plugins/loader';
import { clientLoader, resolveDashboardTransition, shouldRevalidate } from '../../src/routes/dashboard';
import { handle as upstreamsListHandle } from '../../src/routes/dashboard-providers-upstreams';
import { handle as upstreamsCopyHandle } from '../../src/routes/dashboard-providers-upstreams-copy';
import { handle as upstreamsEditHandle } from '../../src/routes/dashboard-providers-upstreams-edit';
import { handle as upstreamsNewHandle } from '../../src/routes/dashboard-providers-upstreams-new';
import { isDashboardWorkspaceHandle, readDashboardSubpageRoot } from '../../src/routes/dashboard-route-handle';
import { requireDashboardAdmin, requireDashboardPermissions, requireDashboardUser } from '../../src/routes/guards';
import { useAuthStore } from '../../src/stores/auth-store';
import { testSessionUser } from '../test-session';
import { stubLocalStorage } from '@floway-dev/web-lib/testing';

stubLocalStorage();

afterEach(() => {
  useAuthStore.getState().clear();
  resetWebPluginsForTesting();
  vi.unstubAllGlobals();
});

test('dashboard navigation refreshes capability fields from auth/me without eagerly syncing web plugins', async () => {
  useAuthStore.getState().primeFromLogin({
    token: 'session',
    user: testSessionUser({ id: 2, username: 'alice', isAdmin: false, canViewPermissions: false, canViewUpstreams: false }),
  });
  const requestedPaths: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const pathname = new URL(String(input), 'http://localhost').pathname;
    requestedPaths.push(pathname);
    if (pathname === '/auth/me') {
      return Response.json({
        user: testSessionUser({ id: 2, username: 'alice', isAdmin: false }),
        viaApiKey: false,
        apiKey: null,
      });
    }
    throw new Error(`Unexpected dashboard layout fetch: ${pathname}`);
  }));

  await clientLoader({ request: new Request('http://localhost/dashboard/providers/upstreams') } as never);
  expect(useAuthStore.getState().session?.user.canViewUpstreams).toBe(true);
  expect(requestedPaths).toEqual(['/auth/me']);
});

test('parallel dashboard guards surface the same maintenance failure and retain the session token for retry', async () => {
  setSessionToken('still-valid');
  const fetch = vi.fn(async () => new Response('Maintenance', {
    status: 503, headers: { 'x-floway-maintenance': '1', 'retry-after': '30' },
  }));
  vi.stubGlobal('fetch', (input: RequestInfo | URL) => {
    if (new URL(String(input), 'http://localhost').pathname === '/api/plugins/web-runtime') {
      return Promise.resolve(Response.json({ plugins: [] }));
    }
    return fetch();
  });
  const request = new Request('http://localhost/dashboard/admin/quotas');
  const pending = [clientLoader({ request } as never), requireDashboardUser(request), requireDashboardAdmin(request), requireDashboardPermissions(request)];
  const results = await Promise.allSettled(pending);
  const error = useAuthStore.getState().error;
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(error).toBeInstanceOf(FlowayMaintenanceError);
  for (const result of results) {
    expect(result.status).toBe('rejected');
    if (result.status === 'rejected') expect(result.reason).toBe(error);
  }
  expect(getSessionToken()).toBe('still-valid');
  fetch.mockResolvedValueOnce(Response.json({
    user: testSessionUser({ id: 2, username: 'alice', isAdmin: false, canViewPermissions: false }),
  }));
  expect(await clientLoader({ request } as never)).toBeNull();
  expect(useAuthStore.getState().session?.user.username).toBe('alice');
  await expect(requireDashboardAdmin(request)).rejects.toMatchObject({ status: 302 });
});

test('an invalidated dashboard session retains its login redirect', async () => {
  setSessionToken('expired');
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 401 })));
  const request = new Request('http://localhost/dashboard/admin/quotas');
  const result = await clientLoader({ request } as never).catch((error: unknown) => error);
  expect(result).toBeInstanceOf(Response);
  expect((result as Response).status).toBe(302);
  expect((result as Response).headers.get('location')).toBe('/?return_to=%2Fdashboard%2Fadmin%2Fquotas');
  expect(getSessionToken()).toBeNull();
  expect(useAuthStore.getState().error).toBeNull();
});

test('the dashboard propagates an unmarked server error with its cause', async () => {
  setSessionToken('still-valid');
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'Upstream unavailable' }, { status: 503 })));
  const request = new Request('http://localhost/dashboard/admin/quotas');
  await expect(clientLoader({ request } as never)).rejects.toMatchObject({ message: 'Upstream unavailable', cause: { status: 503 } });
  expect(getSessionToken()).toBe('still-valid');
});

test('dashboard auth refreshes on pathname navigation but not query-only navigation', () => {
  const check = (current: string, next: string) => shouldRevalidate({
    currentUrl: new URL(current),
    nextUrl: new URL(next),
    defaultShouldRevalidate: true,
  } as never);
  expect(check('http://localhost/dashboard?tab=a', 'http://localhost/dashboard?tab=b')).toBe(false);
  expect(check('http://localhost/dashboard', 'http://localhost/dashboard/services/api-keys')).toBe(true);
});

test('dashboard transitions slide only across depth changes and use entrance for same-depth switches', () => {
  const root = '/dashboard/services/api-keys';
  expect(resolveDashboardTransition({
    fromPathname: root,
    fromSubpageRoot: root,
    toPathname: `${root}/key-1`,
    toSubpageRoot: root,
  })).toBe('slide-forward');
  expect(resolveDashboardTransition({
    fromPathname: `${root}/key-1`,
    fromSubpageRoot: root,
    toPathname: root,
    toSubpageRoot: root,
  })).toBe('slide-back');
  expect(resolveDashboardTransition({
    fromPathname: `${root}/key-1`,
    fromSubpageRoot: root,
    toPathname: `${root}/key-2`,
    toSubpageRoot: root,
  })).toBe('entrance');
  expect(resolveDashboardTransition({
    fromPathname: `${root}/key-1`,
    fromSubpageRoot: root,
    toPathname: '/dashboard/providers/upstreams',
    toSubpageRoot: null,
  })).toBe('entrance');
});

test('upstreams routes share one subpage root for hierarchical slide transitions while keeping workspace layout on editors', () => {
  const root = '/dashboard/providers/upstreams';
  expect(readDashboardSubpageRoot(upstreamsListHandle)).toBe(root);
  expect(isDashboardWorkspaceHandle(upstreamsListHandle)).toBe(false);

  for (const editorHandle of [upstreamsEditHandle, upstreamsNewHandle, upstreamsCopyHandle]) {
    expect(readDashboardSubpageRoot(editorHandle)).toBe(root);
    expect(isDashboardWorkspaceHandle(editorHandle)).toBe(true);
  }

  for (const childPath of [`${root}/up_1`, `${root}/new/custom`, `${root}/up_1/copy`]) {
    expect(resolveDashboardTransition({
      fromPathname: root,
      fromSubpageRoot: root,
      toPathname: childPath,
      toSubpageRoot: root,
    })).toBe('slide-forward');
    expect(resolveDashboardTransition({
      fromPathname: childPath,
      fromSubpageRoot: root,
      toPathname: root,
      toSubpageRoot: root,
    })).toBe('slide-back');
  }
});
