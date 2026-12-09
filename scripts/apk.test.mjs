import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { buildApk, manifestXml, rangeServer } from './apk.fixture.mjs';
import { ApkFormatError, bufferReader, httpReader, inspectApk, parseManifest } from './apk.mjs';

const V2 = 0x7109871a, V3 = 0xf05368c0;
const certificate = Buffer.from('a stand-in for a DER certificate');
const fingerprint = createHash('sha256').update(certificate).digest('hex');
const app = { id: 'example.fixture.app', versionCode: 42, versionName: '1.2.3', minSdk: 24, targetSdk: 36,
  permissions: ['android.permission.INTERNET', 'android.permission.VIBRATE'] };

test('reads the package identity, SDK range, permissions, ABIs and signer of an APK', async () => {
  const apk = buildApk({ manifest: manifestXml({ ...app, maxSdk: 40 }), abis: ['x86_64', 'arm64-v8a'],
    signers: [[V2, certificate], [V3, certificate]] });
  assert.deepEqual(await inspectApk(bufferReader(apk)), {
    size: apk.length, package: app.id, versionName: '1.2.3', versionCode: 42,
    minSdkVersion: 24, targetSdkVersion: 36, maxSdkVersion: 40,
    // A permission declared inside <application> is not one the package asks for.
    permissions: app.permissions, features: [],
    nativecode: ['arm64-v8a', 'x86_64'], signer: fingerprint, signatureSchemes: [2, 3],
  });
});

test('reads UTF-16 string pools and manifests whose attribute names were removed', () => {
  for (const options of [{ utf8: false }, { stripped: true }, { utf8: false, stripped: true }]) {
    const manifest = parseManifest(manifestXml({ ...app, ...options }));
    assert.deepEqual([manifest.package, manifest.versionCode, manifest.versionName, manifest.minSdkVersion, manifest.permissions],
      [app.id, 42, '1.2.3', 24, app.permissions], JSON.stringify(options));
  }
});

test('reports a package without a v2 or v3 signature as unsigned', async () => {
  const info = await inspectApk(bufferReader(buildApk({ manifest: manifestXml(app) })));
  assert.equal(info.signer, undefined);
  assert.deepEqual(info.signatureSchemes, []);
  assert.deepEqual(info.nativecode, []);
});

test('refuses a package whose signature schemes name different certificates', async () => {
  const apk = buildApk({ manifest: manifestXml(app), signers: [[V2, certificate], [V3, Buffer.from('a rotated key')]] });
  await assert.rejects(inspectApk(bufferReader(apk)), ApkFormatError);
});

test('refuses files that are not APKs with a format error', async () => {
  await assert.rejects(inspectApk(bufferReader(Buffer.from('not a zip file at all'))), ApkFormatError);
  const zipOnly = buildApk({ manifest: Buffer.from('plain text') });
  await assert.rejects(inspectApk(bufferReader(zipOnly)), ApkFormatError);
});

test('reads a large package over range requests without downloading it', async () => {
  // The longest archive comment fills the tail that is read first, so the directory has to be
  // requested separately, as it is for a package with thousands of files.
  const apk = buildApk({ manifest: manifestXml(app), abis: ['arm64-v8a'], signers: [[V2, certificate]], comment: 'x'.repeat(0xffff) });
  const url = 'https://example.test/app.apk';
  const serve = rangeServer(new Map([[url, apk]]));
  const ranges = [];
  const reader = await httpReader(url, async (...args) => {
    const res = await serve(...args);
    ranges.push(res.headers.get('content-range'));
    return res;
  });
  const info = await inspectApk(reader);
  assert.equal(info.signer, fingerprint);
  assert.equal(info.size, apk.length);
  assert.deepEqual(info.nativecode, ['arm64-v8a']);
  // The size probe, the tail, the directory, the manifest's header and data, the block's footer
  // and the block.
  assert.equal(ranges.length, 7);
});

test('a failed request is a transport error, so a refresh stops instead of dropping the package', async () => {
  const failing = async () => new Response('unavailable', { status: 503 });
  await assert.rejects(httpReader('https://example.test/app.apk', failing), (error) => !(error instanceof ApkFormatError));
  // A server that ignores the range sends the whole file with 200.
  const whole = async () => new Response('whole file');
  await assert.rejects(httpReader('https://example.test/app.apk', whole), /expected a partial response/);
});
