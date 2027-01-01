import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { formatDate, formatDateTimeFull } from './dateFormat.ts';

const timeOf = (d: Date) => d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const dateOf = (d: Date) => d.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });

describe('formatDate', () => {
  const now = new Date(2026, 11, 1, 9, 30); // 1 Dec 2026, 09:30 local

  it('shows only the time for earlier today', () => {
    const d = new Date(2026, 11, 1, 0, 5);
    assert.equal(formatDate(d.toISOString(), now), timeOf(d));
  });

  it('shows the date for yesterday even when less than 24 hours ago', () => {
    const d = new Date(2026, 10, 30, 23, 0); // 10h30 before `now`
    assert.equal(formatDate(d.toISOString(), now), dateOf(d));
  });

  it('shows the date for future timestamps on another day', () => {
    const d = new Date(2026, 11, 2, 8, 0);
    assert.equal(formatDate(d.toISOString(), now), dateOf(d));
  });

  it('shows the date for a future time later today (clock skew)', () => {
    const d = new Date(2026, 11, 1, 18, 0);
    assert.equal(formatDate(d.toISOString(), now), dateOf(d));
  });

  it('matches the native formatting in each language, in winter and in summer', () => {
    for (const locale of ['fr', 'en', undefined]) {
      for (const d of [new Date(2026, 0, 5, 7, 3, 9), new Date(2026, 6, 14, 23, 59, 1)]) {
        const options = { month: 'short', day: 'numeric', year: 'numeric' } as const;
        assert.equal(formatDate(d.toISOString(), now, locale), d.toLocaleDateString(locale, options));
        assert.equal(formatDateTimeFull(d.toISOString(), locale), d.toLocaleString(locale));
      }
    }
  });

  it('follows a change of time zone, even between zones that share an offset in winter', () => {
    const initial = process.env.TZ;
    try {
      process.env.TZ = 'America/New_York';
      formatDateTimeFull('2026-01-05T05:30:00Z', 'en');
      process.env.TZ = 'America/Lima';
      const summer = new Date('2026-07-14T04:30:00Z');
      assert.equal(summer.getDate(), 13, 'the time zone did not change');
      assert.equal(formatDateTimeFull(summer.toISOString(), 'en'), summer.toLocaleString('en'));
      assert.equal(formatDate(summer.toISOString(), now, 'en'), 'Jul 13, 2026');
    } finally {
      if (initial === undefined) delete process.env.TZ;
      else process.env.TZ = initial;
    }
  });

  it('renders a placeholder for missing or invalid values', () => {
    assert.equal(formatDate('', now), '--');
    assert.equal(formatDate(undefined, now), '--');
    assert.equal(formatDate('not a date', now), '--');
    assert.equal(formatDateTimeFull(''), undefined);
  });
});
