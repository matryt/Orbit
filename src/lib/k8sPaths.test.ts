import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isK8sPod,
  isK8sPodOrBelow,
  isK8sVirtualListing,
  isReadOnlyListing,
  k8sLevel,
  k8sPodPath,
} from './k8sPaths.ts';

const cluster = { type: 'k8s' as const };
const scoped = { type: 'k8s' as const, namespace: 'prod' };

test('k8sLevel without a namespace in the profile', () => {
  assert.equal(k8sLevel(cluster, '/'), 'cluster');
  assert.equal(k8sLevel(cluster, ''), 'cluster');
  assert.equal(k8sLevel(cluster, '/prod'), 'namespace');
  assert.equal(k8sLevel(cluster, '/prod/api-1'), 'pod');
  assert.equal(k8sLevel(cluster, '/prod/api-1/app'), 'file');
  assert.equal(k8sLevel(cluster, '/prod/api-1/app/etc/'), 'file');
});

test('k8sLevel with a namespace in the profile', () => {
  assert.equal(k8sLevel(scoped, '/'), 'namespace');
  assert.equal(k8sLevel(scoped, '/api-1'), 'pod');
  assert.equal(k8sLevel(scoped, '/api-1/app'), 'file');
  // A blank namespace counts as none.
  assert.equal(k8sLevel({ type: 'k8s', namespace: '  ' }, '/'), 'cluster');
});

test('virtual listings and pod-level checks', () => {
  assert.equal(isK8sVirtualListing(cluster, '/prod/api-1'), true);
  assert.equal(isK8sVirtualListing(cluster, '/prod/api-1/app'), false);
  assert.equal(isK8sVirtualListing({ type: 'sftp' }, '/'), false);
  assert.equal(isK8sVirtualListing(undefined, '/'), false);

  assert.equal(isK8sPodOrBelow(cluster, '/prod'), false);
  assert.equal(isK8sPodOrBelow(cluster, '/prod/api-1'), true);
  assert.equal(isK8sPodOrBelow(scoped, '/api-1/app/tmp'), true);
  assert.equal(isK8sPodOrBelow({ type: 'sftp' }, '/a/b/c'), false);

  assert.equal(isK8sPod(scoped, '/api-1'), true);
  assert.equal(isK8sPod(scoped, '/api-1/app'), false);
});

test('isReadOnlyListing covers S3 bucket lists and Kubernetes levels', () => {
  assert.equal(isReadOnlyListing({ type: 's3', allBuckets: true }, '/'), true);
  assert.equal(isReadOnlyListing({ type: 's3', allBuckets: true }, '/bucket'), false);
  assert.equal(isReadOnlyListing(scoped, '/'), true);
  assert.equal(isReadOnlyListing(scoped, '/api-1/app'), false);
  assert.equal(isReadOnlyListing({ type: 'sftp' }, '/'), false);
  assert.equal(isReadOnlyListing({ type: 's3' }, '/a'), false);
  assert.equal(isReadOnlyListing({ type: 's3', rcloneCrypt: true }, '/a'), true);
  assert.equal(isReadOnlyListing(null, '/'), false);
});

test('k8sPodPath', () => {
  assert.equal(k8sPodPath(cluster, '/prod/api-1/app/etc'), '/prod/api-1');
  assert.equal(k8sPodPath(cluster, '/prod'), null);
  assert.equal(k8sPodPath(scoped, '/api-1/app'), '/api-1');
  assert.equal(k8sPodPath(scoped, '/'), null);
});
