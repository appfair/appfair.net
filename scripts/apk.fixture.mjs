// Builds a small APK for the tests: a compiled manifest, native library entries, and an APK
// Signing Block that names a certificate. Nothing in it is a real signature. The reader under
// test identifies a signer and leaves verifying the signature to Android.

import { deflateRawSync } from 'node:zlib';

const u16 = (...values) => { const b = Buffer.alloc(values.length * 2); values.forEach((v, n) => b.writeUInt16LE(v, n * 2)); return b; };
const u32 = (...values) => { const b = Buffer.alloc(values.length * 4); values.forEach((v, n) => b.writeUInt32LE(v >>> 0, n * 4)); return b; };
const u64 = (value) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(value)); return b; };
const chunk = (type, header, body) => Buffer.concat([u16(type, 8 + header.length), u32(8 + header.length + body.length), header, body]);
const prefixed = (...parts) => { const body = Buffer.concat(parts); return Buffer.concat([u32(body.length), body]); };

const RESOURCE = { versionCode: 0x0101021b, versionName: 0x0101021c, minSdkVersion: 0x0101020c,
  targetSdkVersion: 0x01010270, maxSdkVersion: 0x01010271, name: 0x01010003 };

/**
 * A compiled AndroidManifest.xml. `utf8` chooses the string pool's encoding, and `stripped`
 * removes the names of the android: attributes, as a shrunk release build can.
 */
export function manifestXml({ id, versionCode, versionName, minSdk, targetSdk, maxSdk, permissions = [],
  utf8 = true, stripped = false }) {
  const attributeNames = Object.keys(RESOURCE);
  const strings = attributeNames.map((name) => (stripped ? '' : name));
  // The resource map covers the first strings, so each one keeps its own slot even when empty.
  const index = (text) => { strings.push(text); return strings.length - 1; };
  const attribute = (name, type, data) => Buffer.concat([u32(0xffffffff, name, type === 3 ? data : 0xffffffff),
    u16(8), Buffer.from([0, type]), u32(data)]);
  const android = (name, type, data) => attribute(attributeNames.indexOf(name), type, data);
  const element = (name, attributes) => {
    const tag = index(name);
    return [chunk(0x0102, u32(1, 0xffffffff), Buffer.concat([u32(0xffffffff, tag), u16(20, 20, attributes.length, 0, 0, 0), ...attributes])),
      chunk(0x0103, u32(1, 0xffffffff), u32(0xffffffff, tag))];
  };
  const sdk = [android('minSdkVersion', 0x10, minSdk), android('targetSdkVersion', 0x10, targetSdk)];
  if (maxSdk) sdk.push(android('maxSdkVersion', 0x10, maxSdk));
  const [open, close] = element('manifest', [android('versionCode', 0x10, versionCode),
    android('versionName', 3, index(versionName)), attribute(index('package'), 3, index(id))]);
  const children = [...element('uses-sdk', sdk),
    ...permissions.flatMap((name) => element('uses-permission', [android('name', 3, index(name))])),
    // Declared inside <application>, so it is not something the package asks for.
    ...(() => { const [start, end] = element('application', []); return [start, ...element('uses-permission', [android('name', 3, index('nested.IGNORED'))]), end]; })()];

  const encoded = strings.map((text) => {
    if (!utf8) return Buffer.concat([u16(text.length), Buffer.from(text, 'utf16le'), u16(0)]);
    const bytes = Buffer.from(text, 'utf8');
    return Buffer.concat([Buffer.from([text.length, bytes.length]), bytes, Buffer.from([0])]);
  });
  const offsets = []; let at = 0;
  for (const entry of encoded) { offsets.push(at); at += entry.length; }
  const table = u32(...offsets);
  const pool = chunk(0x0001, u32(strings.length, 0, utf8 ? 0x100 : 0, 28 + table.length, 0), Buffer.concat([table, ...encoded]));
  const map = chunk(0x0180, Buffer.alloc(0), u32(...Object.values(RESOURCE)));
  const body = Buffer.concat([pool, map, open, ...children, close]);
  return Buffer.concat([u16(0x0003, 8), u32(8 + body.length), body]);
}

/**
 * An APK holding `manifest` and one library per ABI. Each entry of `signers` maps a signature
 * scheme block id to the certificate it names. An empty list builds an unsigned package.
 */
export function buildApk({ manifest, abis = [], signers = [], comment = '' }) {
  const files = [['AndroidManifest.xml', manifest, true], ...abis.map((abi) => [`lib/${abi}/libapp.so`, Buffer.from(abi), false])];
  const locals = [], central = [];
  let offset = 0;
  for (const [name, data, deflate] of files) {
    const stored = deflate ? deflateRawSync(data) : data;
    const fields = Buffer.concat([u16(20, 0, deflate ? 8 : 0, 0, 0), u32(0, stored.length, data.length), u16(name.length, 0)]);
    locals.push(Buffer.concat([u32(0x04034b50), fields, Buffer.from(name), stored]));
    central.push(Buffer.concat([u32(0x02014b50), u16(20), fields, u16(0, 0, 0), u32(0, offset), Buffer.from(name)]));
    offset += locals.at(-1).length;
  }
  const pairs = Buffer.concat(signers.map(([id, certificate]) => {
    const signedData = prefixed(prefixed(Buffer.from('digests')), prefixed(prefixed(certificate)), prefixed());
    const value = prefixed(prefixed(signedData, prefixed(Buffer.from('signatures')), prefixed(Buffer.from('key'))));
    return Buffer.concat([u64(4 + value.length), u32(id), value]);
  }));
  const size = pairs.length + 24;
  const block = signers.length ? Buffer.concat([u64(size), pairs, u64(size), Buffer.from('APK Sig Block 42')]) : Buffer.alloc(0);
  const directory = Buffer.concat(central);
  const end = Buffer.concat([u32(0x06054b50), u16(0, 0, files.length, files.length),
    u32(directory.length, offset + block.length), u16(comment.length), Buffer.from(comment)]);
  return Buffer.concat([...locals, block, directory, end]);
}

/** A fetch stand-in that serves `files` (URL to bytes) by range, as a release download does. */
export function rangeServer(files) {
  return async (url, init = {}) => {
    const bytes = files.get(String(url));
    if (!bytes) return null;
    const range = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init.headers).get('range') ?? '');
    if (!range) return new Response(bytes);
    const first = Number(range[1]), last = Math.min(Number(range[2]), bytes.length - 1);
    return new Response(bytes.subarray(first, last + 1), { status: 206,
      headers: { 'content-range': `bytes ${first}-${last}/${bytes.length}` } });
  };
}
