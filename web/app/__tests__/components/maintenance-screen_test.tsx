import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { MaintenanceScreen } from '../../src/components/maintenance-screen';
import { i18n } from '../../src/i18n';
import { renderInApp } from '@floway-dev/web-winui/testing';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('shows maintenance guidance and reloads only after the actual gateway recovers', async () => {
  vi.useFakeTimers();
  const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {});
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response('maintenance', { status: 503 }))
    .mockResolvedValueOnce(new Response('<html>Gateway</html>'))
    .mockResolvedValueOnce(Response.json({ status: 'ok', service: 'another' }))
    .mockResolvedValueOnce(Response.json({ status: 'ok', service: 'floway' }));
  vi.stubGlobal('fetch', fetch);
  renderInApp(<MaintenanceScreen retryAfterMs={4000} />);
  expect(screen.getByRole('heading', { name: i18n.t('common.errors.maintenanceTitle') })).toBeTruthy();
  expect(screen.getByText(i18n.t('common.errors.maintenanceDescription'))).toBeTruthy();
  await act(async () => { await vi.advanceTimersByTimeAsync(3999); });
  expect(fetch).not.toHaveBeenCalled();
  await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(reload).not.toHaveBeenCalled();
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(fetch).toHaveBeenCalledWith('/api/health', expect.objectContaining({ cache: 'no-store' }));
  expect(reload).toHaveBeenCalledOnce();
  await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
  expect(fetch).toHaveBeenCalledTimes(4);
});

it('allows a manual refresh and stops checking when the page is left', async () => {
  vi.useFakeTimers();
  const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {});
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const { unmount } = renderInApp(<MaintenanceScreen retryAfterMs={null} />);
  fireEvent.click(screen.getByRole('button', { name: i18n.t('common.errors.refresh') }));
  expect(reload).toHaveBeenCalledOnce();
  unmount();
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(fetch).not.toHaveBeenCalled();
});
