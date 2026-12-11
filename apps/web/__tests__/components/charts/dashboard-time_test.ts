import { afterEach, expect, test, vi } from 'vitest';

import { dashboardFixedBucketFrames, dashboardFixedRangeQuery, dashboardInterval, dashboardRangeIsCurrent, parseDashboardRange, serializeDashboardRange, type DashboardResetRange } from '../../../src/components/charts/dashboard-time';
import { upstreamMetricsInterval } from '../../../src/components/upstream-metrics/data';
import { calendarDate } from '../../../src/lib/calendar-date';

afterEach(() => vi.unstubAllEnvs());

test('fixed day grids retain the selected local date range across a clock change', () => {
  vi.stubEnv('TZ', 'America/New_York');
  const range = { start: '2026-03-01', end: '2026-03-30' };
  expect(dashboardFixedRangeQuery(range, 0)).toEqual({
    start: '2026-03-01T05',
    end: '2026-03-31T04',
    bucket: 'day',
  });
  const frames = dashboardFixedBucketFrames(range, 0);
  expect(frames).toHaveLength(30);
  expect(frames[8]!.key).toBe('2026-03-09T05');
  expect(calendarDate(frames[8]!.date)).toBe('2026-03-09');
  expect(frames.at(-1)!.end - frames.at(-1)!.start).toBe(23 * 3_600_000);
});

test('custom fixed aggregation adapts to inclusive calendar-day density and stays within 48 buckets', () => {
  vi.stubEnv('TZ', 'UTC');
  const range = (days: number) => ({ start: '2026-01-01', end: calendarDate(new Date(2026, 0, days)) });
  expect(dashboardFixedRangeQuery(range(1), 0).bucket).toBe('hour');
  expect(dashboardFixedRangeQuery(range(3), 0).bucket).toBe('2h');
  expect(dashboardFixedRangeQuery(range(7), 0).bucket).toBe('4h');
  expect(dashboardFixedRangeQuery(range(9), 0).bucket).toBe('6h');
  expect(dashboardFixedRangeQuery(range(14), 0).bucket).toBe('8h');
  expect(dashboardFixedRangeQuery(range(17), 0).bucket).toBe('12h');
  expect(dashboardFixedRangeQuery(range(30), 0).bucket).toBe('day');
  expect(dashboardFixedRangeQuery(range(49), 0).bucket).toBe('2d');
  expect(dashboardFixedRangeQuery(range(96), 0).bucket).toBe('2d');
  expect(dashboardFixedRangeQuery(range(97), 0).bucket).toBe('3d');
  expect(dashboardFixedRangeQuery(range(180), 0).bucket).toBe('4d');
  expect(dashboardFixedRangeQuery(range(365), 0).bucket).toBe('8d');
  for (const days of [1, 2, 3, 4, 5, 8, 9, 12, 13, 16, 17, 24, 25, 48, 49, 96, 97, 180, 365, 20_000]) {
    const r = range(days);
    const interval = dashboardInterval(r, 0);
    const frames = dashboardFixedBucketFrames(r, 0);
    expect(frames.length).toBeLessThanOrEqual(48);
    expect(frames[0]?.start).toBe(interval.start);
    expect(frames.at(-1)?.end).toBe(interval.end);
  }
});

test('closed cycles round-trip and use adjacent hour buckets while quota gauges retain exact timestamps', () => {
  vi.stubEnv('TZ', 'UTC');
  const previous: DashboardResetRange = {
    kind: 'reset-cycle', upstreamId: 'up-1', metric: { name: 'quota.utilization', labels: { quota: 'five_hour' } },
    start: Date.UTC(2026, 9, 10, 8, 15), end: Date.UTC(2026, 9, 10, 13, 15),
  };
  const current = { ...previous, start: previous.end!, end: null };
  const now = Date.UTC(2026, 9, 10, 14, 30);
  for (const range of [previous, current]) {
    const search = new URLSearchParams();
    serializeDashboardRange(search, range);
    expect(parseDashboardRange(search)).toEqual(range);
    expect(upstreamMetricsInterval(range, now)).toEqual({ start: range.start, end: range.end ?? now });
  }
  expect(dashboardFixedBucketFrames(previous, now).map(frame => frame.key)).toEqual(['2026-10-10T08', '2026-10-10T09', '2026-10-10T10', '2026-10-10T11', '2026-10-10T12']);
  expect(dashboardFixedBucketFrames(current, now).map(frame => frame.key)).toEqual(['2026-10-10T13', '2026-10-10T14']);
  expect(dashboardRangeIsCurrent(previous, now)).toBe(false);
  expect(dashboardRangeIsCurrent(current, now)).toBe(true);
});

test('multi-day buckets start at the selected date and clip the last bucket', () => {
  vi.stubEnv('TZ', 'Asia/Singapore');
  for (const start of ['2026-01-04', '2026-01-05']) {
    const last = new Date(`${start}T00:00:00`);
    last.setDate(last.getDate() + 332);
    const range = { start, end: calendarDate(last) };
    const frames = dashboardFixedBucketFrames(range, 0);
    expect(dashboardFixedRangeQuery(range, 0).bucket).toBe('7d');
    expect(frames).toHaveLength(48);
    expect(frames[0]?.date.getTime()).toBe(dashboardInterval(range, 0).start);
    expect(calendarDate(frames[0]!.date)).toBe(start);
    expect(frames.at(-1)?.end).toBe(dashboardInterval(range, 0).end);
    expect(frames.at(-1)!.end - frames.at(-1)!.start).toBe(4 * 24 * 3_600_000);
  }
});

test.each([
  ['America/New_York', '2026-03-07', '2026-03-09'],
  ['America/New_York', '2026-10-31', '2026-11-02'],
  ['Australia/Lord_Howe', '2026-10-03', '2026-10-05'],
  ['America/Santiago', '2026-09-04', '2026-10-23'],
  ['Pacific/Apia', '2011-12-02', '2012-01-20'],
  ['Asia/Kathmandu', '2026-01-01', '2026-03-01'],
])('fixed buckets cover the selected interval across %s calendar transitions', (zone, start, end) => {
  vi.stubEnv('TZ', zone);
  const range = { start, end };
  const interval = dashboardInterval(range, 0);
  const frames = dashboardFixedBucketFrames(range, 0);
  expect(frames.length).toBeLessThanOrEqual(48);
  expect(frames[0]?.start).toBe(interval.start);
  expect(frames.at(-1)?.end).toBe(interval.end);
  for (const [index, frame] of frames.entries()) {
    if (index > 0) expect(frame.start).toBe(frames[index - 1]!.end);
    expect(frame.key).toBe(new Date(frame.start).toISOString().slice(0, 13));
  }
});
