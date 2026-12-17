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
    assert.deepEqual(parseDuration('abc', 'hours'), { error: { key: 'shareLink.errors.notInteger' } });
    assert.deepEqual(parseDuration('0', 'hours'), { error: { key: 'shareLink.errors.notPositive' } });
  });

  it('rejects durations longer than 7 days', () => {
    assert.deepEqual(parseDuration('8', 'days'), { error: { key: 'shareLink.errors.tooLong' } });
    assert.ok('error' in parseDuration('169', 'hours'));
    assert.ok('seconds' in parseDuration('168', 'hours'));
  });
});

describe('formatDuration', () => {
  const keys = (seconds: number) => formatDuration(seconds).map((p) => [p.key.split('.').pop(), p.params.count]);

  it('formats mixed durations', () => {
    assert.deepEqual(keys(15 * 60), [['minutes', 15]]);
    assert.deepEqual(keys(3600), [['hours', 1]]);
    assert.deepEqual(keys(2 * 86400 + 3 * 3600), [['days', 2], ['hours', 3]]);
    assert.deepEqual(keys(86400), [['days', 1]]);
    assert.deepEqual(keys(30), [['seconds', 30]]);
  });
});
