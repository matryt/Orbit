import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_PRESIGN_SECONDS, formatDuration, parseDuration } from './presignDuration.ts';

describe('parseDuration', () => {
  it('converts each unit to seconds', () => {
    assert.deepEqual(parseDuration('30', 'minutes'), { seconds: 1800 });
    assert.deepEqual(parseDuration(' 2 ', 'hours'), { seconds: 7200 });
    assert.deepEqual(parseDuration('7', 'days'), { seconds: MAX_PRESIGN_SECONDS });
  });

  it('rejects non-integer, empty and zero values', () => {
    for (const amount of ['', 'abc', '1.5', '-3', '0']) {
      assert.ok('error' in parseDuration(amount, 'hours'), amount);
    }
  });

  it('rejects durations longer than 7 days', () => {
    assert.ok('error' in parseDuration('8', 'days'));
    assert.ok('error' in parseDuration('169', 'hours'));
    assert.ok('seconds' in parseDuration('168', 'hours'));
  });
});

describe('formatDuration', () => {
  it('formats mixed durations', () => {
    assert.equal(formatDuration(15 * 60), '15 min');
    assert.equal(formatDuration(3600), '1 h');
    assert.equal(formatDuration(2 * 86400 + 3 * 3600), '2 jours 3 h');
    assert.equal(formatDuration(86400), '1 jour');
    assert.equal(formatDuration(30), '30 s');
  });
});
