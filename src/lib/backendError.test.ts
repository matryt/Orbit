import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  describeError,
  errorCode,
  isBackendError,
  isCancelledError,
  isPermissionDeniedError,
  rawErrorMessage,
} from './backendError.ts';

const translate = (code: string, params: Record<string, string>) =>
  code === 'auth.password_rejected' ? `bad password on ${params.target}` : null;

describe('backendError', () => {
  describe('isBackendError / errorCode', () => {
    it('recognizes serialized AppError values', () => {
      assert.equal(isBackendError({ type: 'Io', message: 'x' }), true);
      assert.equal(isBackendError(new Error('x')), false);
      assert.equal(isBackendError('x'), false);
      assert.equal(errorCode({ type: 'Auth', message: 'x', code: 'auth.failed' }), 'auth.failed');
      assert.equal(errorCode({ type: 'Auth', message: 'x' }), undefined);
      assert.equal(errorCode(null), undefined);
    });
  });

  describe('rawErrorMessage', () => {
    it('extracts text from strings, Errors and objects', () => {
      assert.equal(rawErrorMessage('boom'), 'boom');
      assert.equal(rawErrorMessage(new Error('boom')), 'boom');
      assert.equal(rawErrorMessage({ type: 'Io', message: 'boom' }), 'boom');
      assert.equal(rawErrorMessage({ foo: 1 }), '{"foo":1}');
      assert.equal(rawErrorMessage(null), '');
      assert.equal(rawErrorMessage(undefined), '');
    });
  });

  describe('describeError', () => {
    it('translates a known code with its params', () => {
      const err = { type: 'Auth', message: 'raw', code: 'auth.password_rejected', params: { target: 'srv' } };
      assert.equal(describeError(err, translate), 'bad password on srv');
    });

    it('falls back to the raw message for unknown codes, uncoded errors or no translator', () => {
      assert.equal(describeError({ type: 'Auth', message: 'raw', code: 'auth.unknown' }, translate), 'raw');
      assert.equal(describeError({ type: 'Io', message: 'raw' }, translate), 'raw');
      assert.equal(
        describeError({ type: 'Auth', message: 'raw', code: 'auth.password_rejected' }),
        'raw'
      );
    });

    it('replaces the detail param by the translated cause', () => {
      const translateCause = (code: string, params: Record<string, string>) =>
        code === 'ssh_config.user_skipped'
          ? `Hôte ${params.name} ignoré. ${params.detail}`
          : code === 'config.username_too_long'
            ? 'Nom trop long.'
            : null;
      const cause = { message: 'username too long', code: 'config.username_too_long' };
      const warning = {
        message: 'raw',
        code: 'ssh_config.user_skipped',
        params: { name: 'web', detail: 'username too long' },
      };
      assert.equal(describeError({ ...warning, cause }, translateCause), 'Hôte web ignoré. Nom trop long.');
      assert.equal(describeError(warning, translateCause), 'Hôte web ignoré. username too long');
    });

    it('uses the fallback when there is no text at all', () => {
      assert.equal(describeError(undefined, translate, 'Erreur'), 'Erreur');
      assert.equal(describeError({ type: 'Io', message: '' }, translate, 'Erreur'), 'Erreur');
    });
  });

  describe('isCancelledError', () => {
    it('detects the Cancelled type and cancel codes only', () => {
      assert.equal(isCancelledError({ type: 'Cancelled', message: 'x' }), true);
      assert.equal(isCancelledError({ type: 'Ssh', message: 'x', code: 'ssh.host_key_rejected' }), true);
      assert.equal(isCancelledError({ type: 'Ssh', message: 'Connexion annulée' }), false);
      assert.equal(isCancelledError(new Error('Cancelled')), false);
      assert.equal(isCancelledError(null), false);
    });
  });

  describe('isPermissionDeniedError', () => {
    it('detects structured PermissionDenied errors', () => {
      assert.equal(isPermissionDeniedError({ type: 'PermissionDenied', message: 'Access denied' }), true);
    });

    it('detects raw OS / server permission texts, case-insensitively', () => {
      assert.equal(isPermissionDeniedError({ message: 'Failed to open directory: Permission Denied' }), true);
      assert.equal(isPermissionDeniedError(new Error('permission denied')), true);
      assert.equal(isPermissionDeniedError('Permission denied: cannot access /root'), true);
      assert.equal(isPermissionDeniedError({ message: 'EACCES: permission denied, scandir /root' }), true);
      assert.equal(isPermissionDeniedError('Error: EACCES'), true);
    });

    it('returns false for unrelated errors', () => {
      assert.equal(isPermissionDeniedError(new Error('Connection reset by peer')), false);
      assert.equal(isPermissionDeniedError({ type: 'NotFound', message: 'No such file or directory' }), false);
      assert.equal(isPermissionDeniedError(null), false);
      assert.equal(isPermissionDeniedError(undefined), false);
    });
  });
});
