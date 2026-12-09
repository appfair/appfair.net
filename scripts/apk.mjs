// Read what a store needs to know about an APK without downloading it: the manifest's identity
// and SDK range, the native ABIs it carries, and the certificate that signed it. Everything is at
// the end of the file (the ZIP central directory and the APK Signing Block before it) or
// addressed from there, so a few HTTP range requests are enough for a package of any size.

import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

// ZIP
const EOCD = 0x06054b50, CENTRAL = 0x02014b50, LOCAL = 0x04034b50;
// The largest end-of-central-directory record: 22 bytes and a 65535-byte comment.
const TAIL = 22 + 0xffff;

// APK Signature Scheme v2, v3 and v3.1 blocks. A package signed only with the JAR scheme (v1) has
// none of them and is reported as unsigned: Android 7 and later install v2 or newer.
const SIGNING_MAGIC = 'APK Sig Block 42';
const SCHEMES = new Map([[0x7109871a, 2], [0xf05368c0, 3], [0x1b93ad61, 3.1]]);

// android: attributes are identified by resource id. Their names can be removed from a release
// build's string pool, and the ids cannot.
const ATTR = { name: 0x01010003, versionCode: 0x0101021b, versionName: 0x0101021c,
  minSdkVersion: 0x0101020c, targetSdkVersion: 0x01010270, maxSdkVersion: 0x01010271,
  versionCodeMajor: 0x01010576 };

/** The file is not an APK this reader understands, as opposed to a failed request for it. */
export class ApkFormatError extends Error {}

const view = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** A reader over a file held in memory. */
export function bufferReader(bytes) {
  return { size: bytes.length, read: async (offset, length) => bytes.subarray(offset, offset + length) };
}

/**
 * A reader over a URL, by range request. Redirects are followed on every request, since a GitHub
 * release asset redirects to a short-lived address.
 */
export async function httpReader(url, request = fetch) {
  const range = async (first, last) => {
    const res = await request(url, { headers: { Range: `bytes=${first}-${last}` }, redirect: 'follow' });
    const total = Number(/\/(\d+)$/.exec(res.headers.get('content-range') ?? '')?.[1]);
    if (res.status !== 206 || !Number.isSafeInteger(total)) {
      res.body?.cancel().catch(() => {});
      throw new Error(`${url}: expected a partial response, got HTTP ${res.status}.`);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length !== Math.min(last, total - 1) - first + 1) throw new Error(`${url}: short range response.`);
    return { bytes, total };
  };
  const { total: size } = await range(0, 0);
  return { size, read: async (offset, length) => (await range(offset, offset + length - 1)).bytes };
}

function centralDirectory(tail, tailOffset) {
  const data = view(tail);
  for (let at = tail.length - 22; at >= 0; at--) {
    if (data.getUint32(at, true) !== EOCD || at + 22 + data.getUint16(at + 20, true) !== tail.length) continue;
    const size = data.getUint32(at + 12, true), offset = data.getUint32(at + 16, true);
    if (offset === 0xffffffff || size === 0xffffffff) throw new ApkFormatError('ZIP64 packages are not supported.');
    if (offset + size > tailOffset + at) throw new ApkFormatError('Invalid ZIP central directory.');
    return { offset, size, count: data.getUint16(at + 10, true) };
  }
  throw new ApkFormatError('Not a ZIP file: no end of central directory record.');
}

function entries(directory, count) {
  const data = view(directory), decoder = new TextDecoder(), list = [];
  let at = 0;
  for (let n = 0; n < count; n++) {
    if (at + 46 > directory.length || data.getUint32(at, true) !== CENTRAL) throw new ApkFormatError('Invalid ZIP central directory entry.');
    const nameLength = data.getUint16(at + 28, true);
    list.push({ name: decoder.decode(directory.subarray(at + 46, at + 46 + nameLength)),
      method: data.getUint16(at + 10, true), compressedSize: data.getUint32(at + 20, true),
      size: data.getUint32(at + 24, true), offset: data.getUint32(at + 42, true) });
    at += 46 + nameLength + data.getUint16(at + 30, true) + data.getUint16(at + 32, true);
  }
  return list;
}

async function contents(reader, entry) {
  const header = await reader.read(entry.offset, 30);
  const data = view(header);
  if (data.getUint32(0, true) !== LOCAL) throw new ApkFormatError(`Invalid ZIP entry header for ${entry.name}.`);
  const start = entry.offset + 30 + data.getUint16(26, true) + data.getUint16(28, true);
  const stored = await reader.read(start, entry.compressedSize);
  if (entry.method === 0) return stored;
  if (entry.method !== 8) throw new ApkFormatError(`${entry.name}: unsupported compression method ${entry.method}.`);
  return inflateRawSync(stored, { maxOutputLength: 16 << 20 });
}

/** The strings of a binary XML string pool chunk. */
function stringPool(bytes, chunk) {
  const data = view(bytes);
  const count = data.getUint32(chunk + 8, true), utf8 = (data.getUint32(chunk + 16, true) & 0x100) !== 0;
  const base = chunk + data.getUint32(chunk + 20, true);
  const utf16 = new TextDecoder('utf-16le'), text = new TextDecoder();
  // A length takes two units when the first has its high bit set.
  const length8 = (at) => (bytes[at] & 0x80 ? [((bytes[at] & 0x7f) << 8) | bytes[at + 1], at + 2] : [bytes[at], at + 1]);
  return Array.from({ length: count }, (_, n) => {
    let at = base + data.getUint32(chunk + 28 + n * 4, true);
    if (utf8) {
      [, at] = length8(at);
      const [byteLength, start] = length8(at);
      return text.decode(bytes.subarray(start, start + byteLength));
    }
    let units = data.getUint16(at, true);
    at += 2;
    if (units & 0x8000) { units = ((units & 0x7fff) << 16) | data.getUint16(at, true); at += 2; }
    return utf16.decode(bytes.subarray(at, at + units * 2));
  });
}

/** The fields of a compiled AndroidManifest.xml that identify the package. */
export function parseManifest(bytes) {
  const data = view(bytes);
  if (data.getUint16(0, true) !== 0x0003) throw new ApkFormatError('AndroidManifest.xml is not binary XML.');
  let strings = [], resources = [], depth = 0;
  const manifest = { permissions: [], features: [] };
  for (let at = data.getUint16(2, true); at + 8 <= bytes.length;) {
    const type = data.getUint16(at, true), headerSize = data.getUint16(at + 2, true), size = data.getUint32(at + 4, true);
    if (size < 8 || at + size > bytes.length) throw new ApkFormatError('Invalid AndroidManifest.xml chunk.');
    if (type === 0x0001) strings = stringPool(bytes, at);
    else if (type === 0x0180) {
      resources = Array.from({ length: (size - headerSize) / 4 }, (_, n) => data.getUint32(at + headerSize + n * 4, true));
    } else if (type === 0x0103) depth--;
    else if (type === 0x0102) {
      depth++;
      const body = at + headerSize, element = strings[data.getUint32(body + 4, true)];
      const first = body + data.getUint16(body + 8, true), step = data.getUint16(body + 10, true);
      const attributes = {};
      for (let n = 0; n < data.getUint16(body + 12, true); n++) {
        const attribute = first + n * step, nameIndex = data.getUint32(attribute + 4, true);
        const id = resources[nameIndex];
        const key = Object.keys(ATTR).find((name) => ATTR[name] === id) ?? (id ? undefined : strings[nameIndex]);
        if (!key) continue;
        const valueType = bytes[attribute + 15], value = data.getUint32(attribute + 16, true);
        attributes[key] = valueType === 0x03 ? strings[value] : valueType === 0x12 ? value !== 0 : value;
      }
      if (depth === 1 && element === 'manifest') {
        manifest.package = attributes.package;
        manifest.versionName = attributes.versionName === undefined ? undefined : String(attributes.versionName);
        // versionCodeMajor holds the high 32 bits of a long version code.
        manifest.versionCode = (attributes.versionCodeMajor ?? 0) * 2 ** 32 + attributes.versionCode;
      } else if (depth === 2 && element === 'uses-sdk') {
        for (const key of ['minSdkVersion', 'targetSdkVersion', 'maxSdkVersion']) {
          if (Number.isInteger(attributes[key])) manifest[key] = attributes[key];
        }
      } else if (depth === 2 && (element === 'uses-permission' || element === 'uses-permission-sdk-23')) {
        if (typeof attributes.name === 'string' && !manifest.permissions.includes(attributes.name)) {
          manifest.permissions.push(attributes.name);
        }
      } else if (depth === 2 && element === 'uses-feature' && typeof attributes.name === 'string') {
        manifest.features.push(attributes.name);
      }
    }
    at += size;
  }
  if (typeof manifest.package !== 'string' || !Number.isSafeInteger(manifest.versionCode) || manifest.versionCode < 1) {
    throw new ApkFormatError('AndroidManifest.xml has no package name or version code.');
  }
  return manifest;
}

/**
 * The SHA-256 of each scheme's first signing certificate, from the APK Signing Block that ends
 * where the central directory starts. An empty result means no v2 or v3 signature.
 */
async function signers(reader, directoryOffset) {
  if (directoryOffset < 32) return [];
  const footer = await reader.read(directoryOffset - 24, 24);
  if (new TextDecoder('latin1').decode(footer.subarray(8)) !== SIGNING_MAGIC) return [];
  const size = Number(view(footer).getBigUint64(0, true));
  if (size < 24 || size > 64 << 20 || size + 8 > directoryOffset) throw new ApkFormatError('Invalid APK Signing Block.');
  const block = await reader.read(directoryOffset - size - 8, size + 8);
  const data = view(block), found = [];
  // Pairs follow the block's leading size and stop at its trailing size and magic.
  for (let at = 8; at + 12 <= block.length - 24;) {
    const length = Number(data.getBigUint64(at, true)), scheme = SCHEMES.get(data.getUint32(at + 8, true));
    if (length < 4 || at + 8 + length > block.length - 24) throw new ApkFormatError('Invalid APK Signing Block entry.');
    if (scheme) {
      // signers → first signer → signed data → (skip digests) → certificates → first certificate.
      // Each level is a sequence with a four-byte length.
      let cursor = at + 12 + 4 + 4 + 4;
      cursor += 4 + data.getUint32(cursor, true);
      const certificate = cursor + 8, certificateLength = data.getUint32(cursor + 4, true);
      if (certificate + certificateLength > at + 8 + length) throw new ApkFormatError('Invalid APK signer.');
      found.push({ scheme, sha256: sha256(block.subarray(certificate, certificate + certificateLength)) });
    }
    at += 8 + length;
  }
  return found;
}

/**
 * Inspect an APK through `reader` ({ size, read(offset, length) }).
 *
 * `signer` is the SHA-256 of the signing certificate, the value Android reports for the installed
 * package and F-Droid lists as the version's signer. It is undefined for an unsigned package. A
 * package whose signature schemes name different certificates has rotated its key. Which
 * certificate a device reports then depends on its Android version, so that is refused.
 */
export async function inspectApk(reader) {
  const tailLength = Math.min(reader.size, TAIL);
  const tail = await reader.read(reader.size - tailLength, tailLength);
  const directory = centralDirectory(tail, reader.size - tailLength);
  // The directory is usually inside the tail already read.
  const inTail = directory.offset - (reader.size - tailLength);
  const directoryBytes = inTail >= 0 ? tail.subarray(inTail, inTail + directory.size)
    : await reader.read(directory.offset, directory.size);
  const files = entries(directoryBytes, directory.count);
  const manifestEntry = files.find((file) => file.name === 'AndroidManifest.xml');
  if (!manifestEntry) throw new ApkFormatError('Not an APK: no AndroidManifest.xml.');
  const manifest = parseManifest(await contents(reader, manifestEntry));
  const nativecode = [...new Set(files.map((file) => /^lib\/([^/]+)\/[^/]+\.so$/.exec(file.name)?.[1]).filter(Boolean))].sort();
  const signed = await signers(reader, directory.offset);
  if (new Set(signed.map((entry) => entry.sha256)).size > 1) {
    throw new ApkFormatError('The APK signature schemes name different certificates.');
  }
  return { size: reader.size, ...manifest, nativecode, signer: signed[0]?.sha256,
    signatureSchemes: signed.map((entry) => entry.scheme) };
}
