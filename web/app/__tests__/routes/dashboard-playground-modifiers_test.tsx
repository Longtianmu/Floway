import { screen } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, expect, test, vi } from 'vitest';

import DashboardPlaygroundModifiers, { clientLoader } from '../../src/routes/dashboard-playground-modifiers';
import { useAuthStore } from '../../src/stores/auth-store';
import { primeDefaultSession, testSessionUser } from '../test-session';
import { renderInApp } from '@floway-dev/web-winui/testing';

afterEach(() => {
  useAuthStore.getState().clear();
  vi.unstubAllGlobals();
});

test.each([
  { isAdmin: false, canManageModifiers: true },
  { isAdmin: true, canManageModifiers: false },
])('prevents a modifier read for $isAdmin / $canManageModifiers', async user => {
  useAuthStore.getState().primeFromLogin({ token: 'session', user: testSessionUser(user) });
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  await expect(clientLoader()).rejects.toMatchObject({ status: 302 });
  expect(fetch).not.toHaveBeenCalled();
});

test('the loader offers only Decision models, including unlisted IDs', async () => {
  primeDefaultSession();
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost');
    requests.push(url.pathname + url.search);
    if (url.pathname === '/api/modifiers') return Response.json({ revision: 1, modifiers: [] });
    if (url.pathname === '/api/models') return Response.json({
      data: [{ id: 'chat', kind: 'generation' }, { id: 'judge', kind: 'decision' }],
    });
    throw new Error(`Unexpected request: ${url}`);
  });
  expect(await clientLoader()).toEqual({
    config: { revision: 1, modifiers: [] }, catalogError: false, decisionModels: ['judge'],
  });
  expect(requests).toContain('/api/models?include_unlisted=true');
});

test('an unsuccessful read never offers to overwrite the stored flow', async () => {
  primeDefaultSession();
  vi.stubGlobal('fetch', async () => Response.json({ error: 'Unavailable' }, { status: 503 }));
  const loaderData = await clientLoader();
  renderInApp(<RouterProvider router={createMemoryRouter([{
    path: '/',
    Component: () => <DashboardPlaygroundModifiers loaderData={loaderData} matches={[] as never} params={{}} />,
  }])} />);
  expect(screen.getByText('Could not load the request flow.')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Save flow' })).toBeNull();
});
