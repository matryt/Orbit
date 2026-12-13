import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ConnectionLogLine, LogTranslator } from './connectionLog.ts';
import {
  formatLogLine,
  localLogLine,
  logLineMessage,
  logTime,
} from './connectionLog.ts';

const translator: LogTranslator = {
  log: (code, params) => (code === 'tcp.connected' ? `connected to ${params.addr}` : null),
  role: (role) => (role === 'target' ? 'target server' : 'bastion'),
  error: (err) => `error ${err.code ?? err.message}`,
};

describe('connectionLog', () => {
  it('translates coded lines with their params', () => {
    const line: ConnectionLogLine = {
      time: '12:00:00.000',
      level: 'ok',
      code: 'tcp.connected',
      params: { addr: 'h:22' },
    };
    assert.equal(logLineMessage(line, translator), 'connected to h:22');
    assert.equal(formatLogLine(line, translator), '[12:00:00.000] connected to h:22');
  });

  it('prefixes the capitalized role', () => {
    const line: ConnectionLogLine = { time: 't', level: 'info', role: 'target', code: 'tcp.connected', params: { addr: 'a' } };
    assert.equal(formatLogLine(line, translator), '[t] [Target server] connected to a');
  });

  it('renders failure lines through the error translator', () => {
    const line: ConnectionLogLine = {
      time: 't',
      level: 'error',
      role: 'bastion',
      error: { type: 'Auth', message: 'raw', code: 'auth.password_rejected' },
    };
    assert.equal(formatLogLine(line, translator), '[t] [Bastion] error auth.password_rejected');
  });

  it('falls back to the code and params when the code is unknown', () => {
    const line: ConnectionLogLine = { time: 't', level: 'info', code: 'new.code', params: { a: '1' } };
    assert.equal(logLineMessage(line, translator), 'new.code 1');
  });

  it('builds local lines with a UTC backend-style time', () => {
    const date = new Date(Date.UTC(2026, 0, 1, 9, 5, 7, 42));
    assert.equal(logTime(date), '09:05:07.042');
    assert.deepEqual(localLogLine('error', 'validation.host_required', undefined, date), {
      time: '09:05:07.042',
      level: 'error',
      code: 'validation.host_required',
    });
  });
});
