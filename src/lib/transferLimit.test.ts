import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_TRANSFER_LIMIT, loadTransferLimit, parseTransferLimit, saveTransferLimit } from './transferLimit.ts';

describe('transfer limit', () => {
  it('is 8 by default', () => {
    assert.equal(DEFAULT_TRANSFER_LIMIT, 8);
    assert.equal(loadTransferLimit(null), 8);
  });

  it('keeps the saved choice', () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
    };
    saveTransferLimit(2, storage);
    assert.equal(loadTransferLimit(storage), 2);
  });

  it('ignores values that would block the transfers or start too many', () => {
    for (const raw of ['0', '-1', '11', '2.5', 'abc', '', ' ', 'Infinity', null, undefined]) {
      assert.equal(parseTransferLimit(raw), DEFAULT_TRANSFER_LIMIT, String(raw));
    }
  });

  it('falls back to the default when the storage is unavailable', () => {
    const broken = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
    };
    assert.equal(loadTransferLimit(broken), DEFAULT_TRANSFER_LIMIT);
    assert.doesNotThrow(() => saveTransferLimit(3, broken));
  });
});
