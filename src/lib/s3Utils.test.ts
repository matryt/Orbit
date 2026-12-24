import test, { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeS3Endpoint,
  isValidBucketName,
  formatS3Uri,
  isInsecureRemoteEndpoint,
  isAllBucketsRoot,
  storageNamespaceKey,
} from './s3Utils.ts';

describe('normalizeS3Endpoint', () => {
  it('returns undefined for empty or undefined input', () => {
    assert.equal(normalizeS3Endpoint(undefined), undefined);
    assert.equal(normalizeS3Endpoint(''), undefined);
    assert.equal(normalizeS3Endpoint('   '), undefined);
  });

  it('prepends https:// when scheme is missing', () => {
    assert.equal(
      normalizeS3Endpoint('abc12345.r2.cloudflarestorage.com'),
      'https://abc12345.r2.cloudflarestorage.com'
    );
    assert.equal(normalizeS3Endpoint('s3.fr-par.scw.cloud'), 'https://s3.fr-par.scw.cloud');
  });

  it('preserves existing http:// and https:// schemes', () => {
    assert.equal(normalizeS3Endpoint('http://localhost:9000'), 'http://localhost:9000');
    assert.equal(normalizeS3Endpoint('https://s3.eu-west-1.amazonaws.com'), 'https://s3.eu-west-1.amazonaws.com');
  });

  it('removes trailing slashes', () => {
    assert.equal(normalizeS3Endpoint('http://localhost:9000/'), 'http://localhost:9000');
    assert.equal(normalizeS3Endpoint('https://r2.cloudflare.com///'), 'https://r2.cloudflare.com');
  });
});

describe('isValidBucketName', () => {
  it('accepts valid S3 bucket names', () => {
    assert.equal(isValidBucketName('my-bucket'), true);
    assert.equal(isValidBucketName('production-assets-2026'), true);
    assert.equal(isValidBucketName('orbit.backup.bucket'), true);
    assert.equal(isValidBucketName('minio123'), true);
  });

  it('rejects bucket names that are too short or too long', () => {
    assert.equal(isValidBucketName('ab'), false);
    assert.equal(isValidBucketName('a'.repeat(64)), false);
  });

  it('rejects uppercase letters and invalid symbols', () => {
    assert.equal(isValidBucketName('MyBucket'), false);
    assert.equal(isValidBucketName('bucket_with_underscore'), false);
    assert.equal(isValidBucketName('bucket!special'), false);
  });

  it('rejects starting or ending with hyphen or dot', () => {
    assert.equal(isValidBucketName('-mybucket'), false);
    assert.equal(isValidBucketName('mybucket-'), false);
    assert.equal(isValidBucketName('.mybucket'), false);
    assert.equal(isValidBucketName('mybucket.'), false);
  });

  it('rejects adjacent periods or IP addresses', () => {
    assert.equal(isValidBucketName('my..bucket'), false);
    assert.equal(isValidBucketName('192.168.1.1'), false);
  });
});

describe('formatS3Uri', () => {
  it('formats root bucket URI', () => {
    assert.equal(formatS3Uri('my-bucket'), 's3://my-bucket');
    assert.equal(formatS3Uri('my-bucket', ''), 's3://my-bucket');
    assert.equal(formatS3Uri('my-bucket', '/'), 's3://my-bucket');
  });

  it('formats bucket with key path', () => {
    assert.equal(formatS3Uri('my-bucket', 'photos/cat.jpg'), 's3://my-bucket/photos/cat.jpg');
    assert.equal(formatS3Uri('my-bucket', '/photos/cat.jpg'), 's3://my-bucket/photos/cat.jpg');
    assert.equal(formatS3Uri('my-bucket', '///documents/report.pdf'), 's3://my-bucket/documents/report.pdf');
  });
});

describe('isInsecureRemoteEndpoint', () => {
  it('flags plain HTTP to remote hosts', () => {
    assert.equal(isInsecureRemoteEndpoint('http://minio.lan:9000'), true);
    assert.equal(isInsecureRemoteEndpoint('http://192.168.1.10:9000/'), true);
  });

  it('accepts HTTPS, loopback and the default AWS endpoint', () => {
    assert.equal(isInsecureRemoteEndpoint(undefined), false);
    assert.equal(isInsecureRemoteEndpoint(''), false);
    assert.equal(isInsecureRemoteEndpoint('minio.example.com'), false);
    assert.equal(isInsecureRemoteEndpoint('https://s3.example.com'), false);
    assert.equal(isInsecureRemoteEndpoint('http://localhost:9000'), false);
    assert.equal(isInsecureRemoteEndpoint('http://127.0.0.1:9000'), false);
    assert.equal(isInsecureRemoteEndpoint('http://[::1]:9000'), false);
  });
});

describe('isAllBucketsRoot', () => {
  it('is true only at the root of an all-buckets S3 profile', () => {
    assert.equal(isAllBucketsRoot({ type: 's3', allBuckets: true }, '/'), true);
    assert.equal(isAllBucketsRoot({ type: 's3', allBuckets: true }, ''), true);
    assert.equal(isAllBucketsRoot({ type: 's3', allBuckets: true }, '/bucket-a'), false);
    assert.equal(isAllBucketsRoot({ type: 's3', allBuckets: false }, '/'), false);
    assert.equal(isAllBucketsRoot({ type: 'sftp', allBuckets: true }, '/'), false);
    assert.equal(isAllBucketsRoot(undefined, '/'), false);
  });
});

describe('storageNamespaceKey', () => {
  it('distinguishes pinned-bucket, other-bucket, and all-buckets S3 modes', () => {
    const pinnedA = { type: 's3' as const, endpoint: 'http://localhost:3900/', bucket: 'archive', allBuckets: false };
    const pinnedB = { type: 's3' as const, endpoint: 'http://localhost:3900', bucket: 'media', allBuckets: false };
    const allBuckets = { type: 's3' as const, endpoint: 'http://localhost:3900', bucket: '', allBuckets: true };

    assert.equal(
      storageNamespaceKey(pinnedA),
      storageNamespaceKey({ ...pinnedA, endpoint: 'http://localhost:3900' })
    );
    assert.notEqual(storageNamespaceKey(pinnedA), storageNamespaceKey(pinnedB));
    assert.notEqual(storageNamespaceKey(pinnedA), storageNamespaceKey(allBuckets));
  });

  it('keeps the Kubernetes fields apart whatever they contain', () => {
    const a = { type: 'k8s' as const, kubeconfigPath: '/tmp/a:b', kubeContext: 'c', namespace: 'shop' };
    const b = { type: 'k8s' as const, kubeconfigPath: '/tmp/a', kubeContext: 'b:c', namespace: 'shop' };
    assert.notEqual(storageNamespaceKey(a), storageNamespaceKey(b));
    assert.equal(storageNamespaceKey(a), storageNamespaceKey({ ...a, kubeContext: ' c ' }));
  });
});
