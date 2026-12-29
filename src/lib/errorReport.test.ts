import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_RECENT_ERRORS,
  clearRecentErrors,
  describeThrown,
  formatErrorReport,
  getRecentErrors,
  installGlobalErrorHandlers,
  recordError,
  setErrorListener,
  setReportVersion,
} from './errorReport.ts';

beforeEach(() => clearRecentErrors());

describe('describeThrown', () => {
  it('describes any thrown value', () => {
    assert.match(describeThrown(new TypeError('boom')), /^TypeError: boom/);
    assert.equal(describeThrown('text'), 'text');
    assert.equal(describeThrown(undefined), 'undefined');
    assert.equal(describeThrown({ type: 'Io', message: 'x' }), '{"type":"Io","message":"x"}');
  });

  it('adds the message to stacks that lack it (WebKit)', () => {
    const err = new Error('boom');
    err.stack = 'render@app.js:1:2';
    assert.equal(describeThrown(err), 'Error: boom\nrender@app.js:1:2');
  });

  it('never throws', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    assert.equal(describeThrown(cyclic), 'Unknown error');
  });
});

describe('recordError', () => {
  it('keeps only the most recent errors', () => {
    for (let i = 0; i < MAX_RECENT_ERRORS + 5; i++) recordError('test', `e${i}`);
    assert.equal(getRecentErrors().length, MAX_RECENT_ERRORS);
    assert.equal(getRecentErrors()[0].message, 'e5');
  });

  it('truncates very long messages', () => {
    recordError('test', 'x'.repeat(10_000));
    assert.ok(getRecentErrors()[0].message.length < 2100);
  });
});

describe('formatErrorReport', () => {
  it('contains the version, area, error, stack and recent errors', () => {
    setReportVersion('1.2.3');
    recordError('promise', 'earlier', new Date('2026-01-02T03:04:05Z'));
    const report = formatErrorReport(
      { area: 'sidebar', error: 'boom', componentStack: '\n    at Sidebar' },
      'TestAgent'
    );
    assert.equal(
      report,
      [
        'Orbit 1.2.3',
        'System: TestAgent',
        'Area: sidebar',
        '',
        'boom',
        '',
        'Component stack:',
        'at Sidebar',
        '',
        'Recent errors:',
        '[2026-01-02T03:04:05.000Z] promise: earlier',
      ].join('\n')
    );
  });
});

describe('installGlobalErrorHandlers', () => {
  it('records uncaught errors and rejected promises', () => {
    const target = new EventTarget();
    installGlobalErrorHandlers(target as unknown as Window);
    target.dispatchEvent(Object.assign(new Event('error'), { error: 'thrown' }));
    target.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason: 'rejected' }));
    assert.deepEqual(
      getRecentErrors().map((e) => [e.source, e.message]),
      [['window', 'thrown'], ['promise', 'rejected']]
    );
  });
});

describe('setErrorListener', () => {
  it('receives every recorded error', () => {
    const received: unknown[] = [];
    setErrorListener((source, value) => received.push([source, value]));
    try {
      recordError('promise', 'boom');
    } finally {
      setErrorListener(undefined);
    }
    recordError('promise', 'ignored');
    assert.deepEqual(received, [['promise', 'boom']]);
  });
});
