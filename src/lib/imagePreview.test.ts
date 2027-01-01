import { test } from 'node:test';
import assert from 'node:assert/strict';
import { imageMimeType } from './imagePreview.ts';

test('imageMimeType', () => {
  assert.equal(imageMimeType('IMG_0001.JPG'), 'image/jpeg');
  assert.equal(imageMimeType('logo.v2.svg'), 'image/svg+xml');
  assert.equal(imageMimeType('IMG_0002.HEIC'), 'image/heic');
  for (const name of ['png', 'notes.txt', 'photo.jpg.txt', 'photo.', 'x.constructor', '']) {
    assert.equal(imageMimeType(name), null, name);
  }
});
