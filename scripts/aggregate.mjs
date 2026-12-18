// Refresh the directory from a single revision of the App Fair submission registry.
// The published ledger chooses the release; the matching submission pins its source commit.
//
// The registry records a version when it has released it: signed its packages and attached them
// to the app's own release. No store has a say in that, so an app is listed at its released
// version whether or not a store has taken it, with the Android package the release carries. The
// record also names the stores that have taken a version, and a store's listing is shown only
// for those.
//
// Each app is refreshed on its own. One that cannot be, because its release is malformed or a
// request for it failed, keeps the entries the last refresh gave it, and the others are refreshed
// as usual. The refresh then reports what it kept, so the catalog is deployed and the run that
// built it still fails.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { parse as parseToml } from 'smol-toml';
import { parse as parseYaml } from 'yaml';
import astro from '../astro.config.mjs';
import { ApkFormatError, httpReader, inspectApk } from './apk.mjs';

// Use the same storefront transforms as the pinned Day website generator.
const generator = new URL('../scripts/generate-appindex.mjs', import.meta.resolve('daysite/config'));
const { generateAppIndex, localizedText, storeListing } = await import(generator);
const exec = promisify(execFile);
const registry = 'appfair/appfair-apps';
const api = 'https://api.github.com/repos/';
const defaultOutput = fileURLToPath(new URL('../.catalog/', import.meta.url));
const defaultAnnouncements = fileURLToPath(new URL('../announcements.yaml', import.meta.url));
// The client feed is read by installed apps, so its URLs carry the origin Astro publishes to.
const origin = new URL(astro.site).origin;
const feedDirectory = 'api/v1';
// What a store built on the App Index calls this catalog.
const catalog = { name: { en: 'App Fair' },
  description: { en: 'Apps distributed through the App Fair, each built from its reviewed source by the App Fair Publisher.' },
  homepage: `${origin}/` };
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
// The certificate the App Fair Publisher signs Android packages with (SHA-256). A release also
// carries the maintainer's own build, signed with Day's shared development certificate, and
// anyone with write access to the app's repository can attach a file. Only a package signed by
// this certificate is offered for installation.
export const publisherSigner = '082e7b25ea1120bfb1b5e72a15dd359a5300b7b7d44297271ee0c870285bff38';
const raw = (repo, sha, path) => `https://raw.githubusercontent.com/${repo}/${sha}/${path}`;

async function request(url, { optional = false } = {}) {
  const headers = { 'user-agent': 'App-Fair-directory' };
  if (new URL(url).origin === 'https://api.github.com' && process.env.GITHUB_TOKEN) {
    headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(90_000) });
  if (optional && [404, 410].includes(res.status)) return null;
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  return res;
}
async function json(url) { return (await request(url)).json(); }
async function yaml(url) { return parseYaml(await (await request(url)).text()); }

function validatedSHA(value) {
  if (!/^[a-f0-9]{40}$/.test(value)) throw new Error('Expected a full Git commit SHA.');
  return value;
}
function validateSubmission(app, token) {
  if (app?.token !== token || !/^[A-Za-z][A-Za-z0-9-]{1,38}$/.test(token) ||
      !/^v\d+\.\d+\.\d+([.-][0-9A-Za-z.-]+)?$/.test(app.tag)) {
    throw new Error(`Invalid submission for ${token}.`);
  }
  validatedSHA(app.commit);
  return app;
}

// During a release handoff the approved file may be ahead of the publication ledger.
// Follow this file's history at the same registry revision to recover the published pin.
async function publishedSubmission(path, token, revision, record) {
  const at = async (sha) => validateSubmission(await yaml(raw(registry, sha, path)), token);
  const current = await at(revision);
  if (current.tag === record.tag) return current;
  for (let page = 1; ; page++) {
    const query = new URLSearchParams({ sha: revision, path, per_page: '100', page: String(page) });
    const history = await json(`${api}${registry}/commits?${query}`);
    for (const { sha } of history) {
      const res = await request(raw(registry, validatedSHA(sha), path), { optional: true });
      if (!res) continue;
      const app = validateSubmission(parseYaml(await res.text()), token);
      if (app.tag === record.tag) return app;
    }
    if (history.length < 100) throw new Error(`${token}: missing reviewed submission for ${record.tag}.`);
  }
}

const storeChannels = { apple: 'apple-app-store', google: 'google-play-store' };

export function hasPlayListing(html, id) {
  for (const match of html.matchAll(/<script\b[^>]*\btype=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    const data = JSON.parse(match[1]);
    if (data['@type'] === 'SoftwareApplication' && data.name && data.url) {
      const url = new URL(data.url);
      if (url.origin === 'https://play.google.com' && url.searchParams.get('id') === id) return true;
    }
  }
  return false;
}

async function verifiedStores(store, channels) {
  const found = {};
  await Promise.all(Object.entries(storeListing(store)).map(async ([key, { id, url }]) => {
    if (!channels.has(storeChannels[key])) return;
    if (key === 'apple') {
      if (!/^\d+$/.test(id)) throw new Error(`Invalid Apple item ID ${id}`);
      const lookup = await json(`https://itunes.apple.com/lookup?id=${id}&country=us`);
      if (!Array.isArray(lookup.results)) throw new Error('Unrecognized Apple lookup response.');
      const listing = lookup.results.find((app) => app.kind === 'software' && String(app.trackId) === id);
      // The store's own record names the bundle identifier of the app it distributes.
      if (listing) found.apple = { url, id: typeof listing.bundleId === 'string' ? listing.bundleId : '' };
    } else if (key === 'google') {
      const res = await request(`${url}&hl=en&gl=US`, { optional: true });
      if (!res) return;
      const html = await res.text();
      if (hasPlayListing(html, id)) found.google = { url, id };
      else if (!/requested URL was not found|[Ii]tem not found/i.test(html)) {
        // Consent, CAPTCHA and maintenance responses must not erase a working listing.
        throw new Error(`Google Play returned an unrecognized page for ${id}.`);
      }
    }
  }));
  return found;
}

export function marketplaceFor(repo, approved, catalog) {
  const app = catalog.apps.find((item) => {
    const config = approved.apps[String(item.appleItemId)];
    return config?.repository === repo && config['bundle-id'] === item.bundleId && item.repo === repo;
  });
  if (!app) return null;
  if (!app.shortVersion || !app.appleVersionId || !app.url || new URL(app.url).protocol !== 'https:') {
    throw new Error(`Invalid marketplace record for ${repo}.`);
  }
  return { version: app.shortVersion, build: app.bundleVersion, bundleId: app.bundleId,
    appleItemId: String(app.appleItemId), appleVersionId: String(app.appleVersionId), url: app.url,
    // This version can differ from the registry release. The Worker currently dates it at ingestion.
    date: app.date,
    minimumSystemVersion: app.minimumSystemVersion, requiredDeviceCapabilities: app.requiredDeviceCapabilities,
    size: app.size, ageRatingRank: app.ageRatingRank };
}

const phones = [
  ['ios-uikit', 'iphone', 'apple-app-store'],
  ['android-material', 'phone', 'google-play-store'],
];

// Each phone target's listing images by locale, in the publisher's order.
export function selectTargetScreenshots(gallery) {
  if (!Array.isArray(gallery.screenshots)) throw new Error('Invalid release gallery.');
  const targets = {};
  for (const [platform, device, store] of phones) {
    const layout = gallery.listings?.[platform];
    const website = layout?.website?.[device] ?? {};
    const storefront = layout?.stores?.[store]?.[device] ?? {};
    const photos = gallery.screenshots.filter((p) => p.platform === platform && p.device === device);
    const selected = targets[platform] = {};
    for (const locale of new Set([...Object.keys(website), ...Object.keys(storefront)])) {
      const captures = [];
      for (const { shot, theme } of website[locale] ?? storefront[locale]) {
        const photo = photos.find((p) => p.shot === shot && p.locale === locale && (p.theme ?? 'light') === (theme ?? 'light'));
        if (photo && !captures.some((p) => p.shot === shot)) captures.push(photo);
        if (captures.length === 3) break;
      }
      if (captures.length) selected[locale] = captures;
    }
  }
  return targets;
}

// The directory shows one set per locale: the first phone target that has one.
export function selectScreenshots(gallery) {
  const targets = selectTargetScreenshots(gallery), selected = {};
  for (const [platform] of phones) {
    for (const [locale, captures] of Object.entries(targets[platform])) selected[locale] ??= captures;
  }
  return selected;
}

async function optimized(bytes, name, width, media) {
  const { data, info } = await sharp(bytes).resize({ width, withoutEnlargement: true })
    .webp({ quality: 84, effort: 4 }).toBuffer({ resolveWithObject: true });
  const hash = sha256(data);
  const filename = `${name}-${hash.slice(0, 16)}.webp`;
  await writeFile(join(media, filename), data);
  const preview = { url: `/media/${filename}`, width: info.width, height: info.height };
  const resource = { location: new URL(preview.url, origin).href, width: info.width, height: info.height,
    size: data.length, digest: `sha256:${hash}`, mimeType: 'image/webp' };
  return { preview, resource };
}

async function icon(repo, commit, token, media) {
  // The Day CLI's master icon lookup order.
  for (const file of ['icon.svg', 'day-icon.svg', 'icon.png']) {
    const res = await request(raw(repo, commit, `resource/icons/${file}`), { optional: true });
    if (!res) continue;
    const bytes = Buffer.from(await res.arrayBuffer());
    return { ...await optimized(bytes, `${token}-icon`, 256, media), bytes };
  }
  throw new Error(`${repo}: missing Day app icon at ${commit}.`);
}

// One app of the client feed that installed apps download (README, "Client feed"). Schema 1
// only gains optional keys. Removing or renaming a key requires a new api/v2 directory.
async function feedApp(app, listings, art, icons) {
  const png = await sharp(art).resize(128, 128, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png({ compressionLevel: 9 }).toBuffer();
  const file = `${app.token}-${sha256(png).slice(0, 16)}.png`;
  await writeFile(join(icons, file), png);
  const text = (map) => Object.fromEntries(Object.entries(map)
    .filter(([, value]) => typeof value === 'string' && value.trim()));
  const listing = ({ id, url }) => ({ ...(id ? { id } : {}), store: url });
  const name = text(app.title);
  name[app.defaultLocale] ??= app.token;
  return {
    token: app.token, locale: app.defaultLocale, name, summary: text(app.subtitle),
    icon: `${origin}/${feedDirectory}/icons/${file}`,
    // The English app page is the x-default route (appPageHref in daysite/routes).
    page: `${origin}/en/apps/${encodeURIComponent(app.token)}/`,
    ...(listings.apple ? { ios: listing(listings.apple) } : {}),
    ...(listings.google ? { android: listing(listings.google) } : {}),
  };
}

const announcementKeys = ['id', 'title', 'body', 'url', 'platforms', 'from', 'until'];
const announcementPlatforms = ['ios', 'android', 'macos', 'windows', 'linux', 'web'];

function isDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + 'T00:00:00Z');
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

export function validateAnnouncements(entries) {
  if (!Array.isArray(entries)) throw new Error('Announcements must be a list.');
  const seen = new Set();
  return entries.map((entry, index) => {
    const label = typeof entry?.id === 'string' && entry.id ? `"${entry.id}"` : `#${index + 1}`;
    const fail = (problem) => { throw new Error(`Invalid announcement ${label}: ${problem}.`); };
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail('expected a mapping');
    const unknown = Object.keys(entry).filter((key) => !announcementKeys.includes(key));
    if (unknown.length) fail(`unknown key ${unknown.join(', ')}`);
    if (typeof entry.id !== 'string' || !entry.id) fail('id must be a non-empty string');
    if (seen.has(entry.id)) fail('the id is already used by another announcement');
    seen.add(entry.id);
    for (const field of ['title', 'body']) {
      const text = entry[field];
      if (!text || typeof text !== 'object' || Array.isArray(text) || typeof text.en !== 'string' ||
          !Object.values(text).every((value) => typeof value === 'string' && value.trim())) {
        fail(`${field} must map locale tags to text and include en`);
      }
    }
    if (entry.url !== undefined && !(typeof entry.url === 'string' && URL.parse(entry.url)?.protocol === 'https:')) {
      fail('url must be an https URL');
    }
    if (entry.platforms !== undefined && !(Array.isArray(entry.platforms) && entry.platforms.length &&
        entry.platforms.every((name) => announcementPlatforms.includes(name)))) {
      fail(`platforms must list one or more of ${announcementPlatforms.join(', ')}`);
    }
    for (const field of ['from', 'until']) {
      if (entry[field] !== undefined && !isDay(entry[field])) fail(`${field} must be a YYYY-MM-DD date`);
    }
    if (entry.from > entry.until) fail('from is later than until');
    return Object.fromEntries(announcementKeys.filter((key) => entry[key] !== undefined).map((key) => [key, entry[key]]));
  });
}

// The announcements file is optional. A missing or empty file publishes an empty list.
async function announcements(file) {
  const text = await readFile(file, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  const data = parseYaml(text) ?? {};
  if (typeof data !== 'object' || Array.isArray(data) || Object.keys(data).some((key) => key !== 'announcements')) {
    throw new Error(`${file}: expected one top-level announcements list.`);
  }
  return validateAnnouncements(data.announcements ?? []);
}

function archivePath(photo, website) {
  const parts = photo.path.split('/');
  if (parts.shift() !== 'gallery' || parts.length !== 4 ||
      parts.some((p) => !/^[\w.-]+$/.test(p) || p === '.' || p === '..') ||
      parts[0] !== photo.platform || parts[1] !== photo.device || !parts[3].endsWith('.png') ||
      new URL(photo.path, website).href !== photo.url) {
    throw new Error(`Invalid capture path or website: ${photo.path}`);
  }
  return parts.join('/');
}

async function screenshots(gallery, website, token, assets, stage) {
  if (gallery.generator !== 'day screenshot index' || new URL(gallery.site).href.replace(/\/?$/, '/') !== website ||
      !gallery.listings || gallery.archive?.format !== 'tar.xz' || !Array.isArray(gallery.archive.parts)) {
    throw new Error(`${token}: unexpected release gallery or canonical website.`);
  }
  const selected = selectScreenshots(gallery);
  const targets = selectTargetScreenshots(gallery);
  const byArchive = new Map();
  // The App Index gives each phone target its own images, so an Android store shows Android.
  const wanted = new Set([selected, ...Object.values(targets)].flatMap((sets) => Object.values(sets).flat()));
  for (const photo of wanted) {
    const prefix = `screenshots-${photo.platform}`;
    const archive = gallery.archive.parts.find((part) => part.file === `${prefix}-${photo.device}.tar.xz`)
      ?? gallery.archive.parts.find((part) => part.file === `${prefix}.tar.xz`);
    if (!archive) throw new Error(`${token}: missing phone archive for ${photo.platform}.`);
    if (!byArchive.has(archive)) byArchive.set(archive, new Map());
    byArchive.get(archive).set(archivePath(photo, website), photo);
  }

  // Expand only the selected phone images in a private staging directory, once per
  // release archive. A deployed app website can already serve different pixels.
  const optimizedPhotos = new Map();
  for (const [archive, photos] of byArchive) {
    const compressed = Buffer.from(await (await request(assets + archive.file)).arrayBuffer());
    if (compressed.length !== archive.bytes || sha256(compressed) !== archive.sha256) {
      throw new Error(`${token}: incorrect ${archive.file} digest or size.`);
    }
    const file = join(stage, `${token}-${archive.file}`);
    const directory = await mkdtemp(join(stage, 'captures-'));
    await writeFile(file, compressed);
    await exec('tar', ['-xf', file, '-C', directory, '--no-same-owner', '--no-same-permissions',
      '--no-recursion', '--', ...photos.keys()]);
    for (const [path, photo] of photos) {
      const imagePath = join(directory, path);
      const info = await lstat(imagePath);
      if (!info.isFile() || info.nlink !== 1 || info.size !== photo.archived.bytes) {
        throw new Error(`${token}: invalid archived image ${path}.`);
      }
      const bytes = await readFile(imagePath);
      if (sha256(bytes) !== photo.archived.sha256) throw new Error(`${token}: incorrect digest for ${path}.`);
      optimizedPhotos.set(photo.path, await optimized(bytes, `${token}-screen`, 540, join(stage, 'media')));
    }
    await rm(directory, { recursive: true });
  }
  const previews = {}, byTarget = {};
  for (const [locale, photos] of Object.entries(selected)) {
    previews[locale] = photos.map((p) => ({ ...optimizedPhotos.get(p.path).preview, title: p.title ?? p.shot }));
  }
  for (const [platform, sets] of Object.entries(targets)) {
    for (const [locale, photos] of Object.entries(sets)) {
      (byTarget[platform] ??= {})[locale] = photos.map((p) => optimizedPhotos.get(p.path).resource);
    }
  }
  return { previews, byTarget };
}

// The Android package a record says the registry attached. Undefined both for a record that
// notes no packages at all and for one whose `packages` names no Android package.
function recordedPackage(token, packages) {
  if (packages === undefined) return undefined;
  const named = packages?.['android-material'];
  if (!packages || typeof packages !== 'object' || Array.isArray(packages) || (named !== undefined &&
      (typeof named?.asset !== 'string' || !named.asset.endsWith('.apk') || !/^[0-9a-f]{64}$/.test(named.sha256) ||
       !Number.isSafeInteger(named.size) || named.size <= 0))) {
    throw new Error(`${token}: invalid package record.`);
  }
  return named;
}

async function ranged(url, init) {
  return fetch(url, { ...init, headers: { ...init.headers, 'user-agent': 'App-Fair-directory' },
    signal: AbortSignal.timeout(90_000) });
}

// The Android package the App Fair Publisher built from the reviewed commit, signed and attached
// to the release. It is recognized by its signing certificate. A release file's name proves
// nothing, since the app's maintainers can attach any file. Read with range requests, so no
// package is downloaded.
//
// A release without one lists the app without an installable package: the app has not let the
// Publisher write to its releases. A package that disagrees with the reviewed release is left
// out with a warning. A failed request fails the app's refresh instead, and the app keeps the
// entry it had, so an outage cannot withdraw a package that is already offered.
//
// The registry notes what it attached in the record's `packages` (`recorded`). The asset it
// names is then the only one read, and a record that names none says there is nothing to look
// for. The certificate is still what makes a package trusted: a file under that name which the
// Publisher did not sign is not listed, and one it did sign is listed even when it is not the
// file on record, as between a second release of a version and the record of it. A record from
// before packages were noted has no `packages`, and every .apk of the release is read.
async function androidPackage(token, repo, tag, android, listings, signer, recorded) {
  const skip = (reason) => { console.warn(`::warning::${token} ${tag}: ${reason}; no Android package is listed.`); };
  const named = recordedPackage(token, recorded);
  if (recorded && !named) return null;
  const release = await request(`${api}${repo}/releases/tags/${encodeURIComponent(tag)}`, { optional: true });
  const assets = ((await release?.json())?.assets ?? [])
    .filter((asset) => named ? asset.name === named.asset : asset.name.endsWith('.apk'));
  if (named && !assets.length) return skip(`the release does not carry ${named.asset}, which the registry attached`);
  const signed = [];
  for (const asset of assets) {
    try {
      const info = await inspectApk(await httpReader(asset.browser_download_url, ranged));
      if (info.signer === signer) signed.push({ asset, info });
    } catch (error) {
      if (!(error instanceof ApkFormatError)) throw error;
      console.warn(`${token} ${tag}: ${asset.name} is not a readable APK (${error.message})`);
    }
  }
  if (!signed.length) return named ? skip(`${named.asset} is not signed by the Publisher`) : null;
  if (signed.length > 1) return skip(`${signed.map(({ asset }) => asset.name).join(' and ')} are both signed by the Publisher`);
  const [{ asset, info }] = signed;
  if (asset.size !== info.size) throw new Error(`${token}: ${asset.name} changed while it was being read.`);
  if (!/^sha256:[0-9a-f]{64}$/.test(asset.digest ?? '')) return skip(`GitHub reports no SHA-256 digest for ${asset.name}`);
  if (named && (asset.digest !== `sha256:${named.sha256}` || asset.size !== named.size)) {
    console.warn(`::warning::${token} ${tag}: ${asset.name} is signed by the Publisher and is not the file on record ` +
      `(${asset.digest}, ${asset.size} bytes); it is listed, and releasing the version again brings the record up to date.`);
  }
  if (listings.google?.id && listings.google.id !== info.package) {
    return skip(`${asset.name} is ${info.package}, and Google Play lists ${listings.google.id}`);
  }
  if (info.versionName !== android.version || String(info.versionCode) !== android.buildNumber) {
    return skip(`${asset.name} is version ${info.versionName} (${info.versionCode}), and the release is ` +
      `${android.version} (${android.buildNumber})`);
  }
  return { ...info, url: asset.browser_download_url, digest: asset.digest };
}

// Generate the same platform identities, permissions and localized metadata as the app's Day
// website, from the reviewed tag's storefront. The package actually offered by the marketplace
// can be older than that tag and can have a different bundle identifier from the Day project.
async function appIndexEntry(app, storefront, listings, icon, screenshotsByTarget, stage, signer, recorded) {
  const dir = await mkdtemp(join(stage, 'appindex-'));
  const file = join(dir, 'storefront.json');
  await writeFile(file, JSON.stringify(storefront));
  const { apps: [entry] } = await generateAppIndex(dir, dir, {
    storefront: file, publicDir: dir, repo: `${app.token}/${app.token}`, tag: app.tag, quiet: true,
  });
  entry.title = app.title;
  entry.subtitle = app.subtitle;
  entry.source.release = app.release;
  if (app.license) entry.source.license = app.license;
  entry.links = { ...entry.links, website: { [app.defaultLocale]: app.website } };
  if (entry.platforms.android && listings.google?.id) entry.platforms.android.applicationId = listings.google.id;
  if (entry.platforms.ios && listings.apple?.id) entry.platforms.ios.bundleIdentifier = listings.apple.id;
  // The storefront names the store listings the app's maintainer declares. The index keeps one
  // only where the registry records a publication to that store and the store serves the listing,
  // as the directory does: a version is released before any store has it, and can be out in one
  // store while another has yet to take it.
  for (const [platform, channel, store] of [['ios', 'appleappstore', 'apple'], ['android', 'googleplaystore', 'google']]) {
    const declared = entry.platforms[platform]?.channels;
    if (!declared?.[channel] || listings[store]) continue;
    delete declared[channel];
    if (!Object.keys(declared).length) delete entry.platforms[platform].channels;
  }
  if (app.marketplace) {
    const ios = entry.platforms.ios ??= { platform: 'ios-uikit' };
    const { version, build, bundleId, minimumSystemVersion, appleItemId, appleVersionId,
      url, size, requiredDeviceCapabilities, ageRatingRank } = app.marketplace;
    ios.version = version;
    ios.buildNumber = build == null ? undefined : String(build);
    ios.bundleIdentifier = bundleId;
    if (minimumSystemVersion) ios.minimumSystemVersion = minimumSystemVersion;
    ios.distribution = { adp: { appleItemId, appleVersionId, url, size: size > 0 ? size : undefined,
      requiredDeviceCapabilities: requiredDeviceCapabilities ?? undefined, ageRatingRank: ageRatingRank ?? undefined } };
  }
  const android = entry.platforms.android;
  const apk = android && await androidPackage(app.token, `${app.token}/${app.token}`, app.tag, android, listings, signer, recorded);
  if (apk) {
    // The package states what the installed app is. The storefront states what its source asks for.
    android.applicationId = apk.package;
    android.released = app.publishedAt;
    android.permissions = apk.permissions.map((key) => android.permissions?.find((p) => p.key === key) ?? { key });
    android.distribution = { apk: { url: apk.url, size: apk.size, digest: apk.digest, signer: `sha256:${apk.signer}`,
      versionCode: apk.versionCode, minSdk: apk.minSdkVersion, targetSdk: apk.targetSdkVersion,
      maxSdk: apk.maxSdkVersion, nativecode: apk.nativecode } };
  }
  for (const platform of Object.values(entry.platforms)) {
    platform.assets = { icon, screenshots: screenshotsByTarget[platform.platform] };
  }
  return entry;
}

// The license GitHub recognizes in the repository, as an SPDX identifier. It answers NOASSERTION
// for a license file it cannot match to one, which says nothing an index should repeat.
function detectedLicense(repository) {
  const id = repository?.license?.spdx_id;
  return typeof id === 'string' && id && id !== 'NOASSERTION' ? id : undefined;
}

async function buildApp(submission, record, approved, market, stage, signer) {
  const { token, commit, tag } = submission;
  const repo = `${token}/${token}`;
  const source = `https://github.com/${repo}`;
  if (record.repo !== source) throw new Error(`${token}: publication repository mismatch.`);
  const release = `${source}/releases/tag/${tag}`;
  const assets = `${source}/releases/download/${tag}/`;
  const [ref, hosted, storefront, gallery, site] = await Promise.all([
    json(`${api}${repo}/commits/${tag}`), json(`${api}${repo}`), json(assets + 'storefront.json'),
    request(assets + 'gallery.json', { optional: submission.screenshots === false }).then((res) => res?.json()),
    request(raw(repo, commit, 'website/site.toml')).then(async (r) => parseToml(await r.text())),
  ]);
  if (ref.sha !== commit) throw new Error(`${token}: ${tag} no longer points at the reviewed commit.`);
  const version = tag.slice(1);
  if (storefront.schema !== 1 || storefront.project?.version !== version || !storefront.locales?.length) {
    throw new Error(`${token}: invalid storefront for ${tag}.`);
  }
  const defaultLocale = storefront['default-locale'] ?? (storefront.locales.includes('en') ? 'en' : storefront.locales[0]);
  const { title, subtitle, description, releaseNotes } = localizedText(storefront);
  title[defaultLocale] ??= submission.title;
  if (submission.summary) subtitle[defaultLocale] ??= submission.summary;
  const base = new URL(site.host);
  if (base.protocol !== 'https:') throw new Error(`${token}: website host must be HTTPS.`);
  const website = base.href.replace(/\/?$/, '/');
  // The stores the registry has published this app to. None, for a release no store has taken.
  const taken = record.channels ?? [];
  const channels = new Set(Object.values(submission.distribution).flat().filter((id) => taken.includes(id)));
  // Wait for every staged write before cleaning the temporary workspace on failure.
  const staged = await Promise.allSettled([
    verifiedStores(storefront.project.store, channels), icon(repo, commit, token, join(stage, 'media')),
    gallery ? screenshots(gallery, website, token, assets, stage) : { previews: {}, byTarget: {} },
  ]);
  const failed = staged.find((entry) => entry.status === 'rejected');
  if (failed) throw failed.reason;
  const [listings, art, shots] = staged.map((entry) => entry.value);
  const stores = Object.fromEntries(Object.entries(listings).map(([key, { url }]) => [key, url]));
  const siteLocales = site.locales ?? [...new Set([defaultLocale, ...storefront.locales, ...Object.keys(shots.previews)])];
  if (!Array.isArray(siteLocales) || !siteLocales.length || !siteLocales.every((code) => typeof code === 'string')) {
    throw new Error(`${token}: invalid website locale list.`);
  }
  console.log(`${token} ${tag}: ${siteLocales.length} locale(s), ${Object.keys(stores).join(', ') || 'no live store listings'}`);
  const app = {
    token, title, subtitle, description, releaseNotes, defaultLocale, siteLocales, version, tag, commit,
    publishedAt: record.published, source, release, license: detectedLicense(hosted), website, galleryEnabled: Boolean(gallery) && site['show-gallery'] !== false,
    icon: art.preview.url, stores, screenshots: shots.previews,
    ...(site['accent-color'] ? { accent: site['accent-color'] } : {}),
    marketplace: marketplaceFor(repo, approved, market),
  };
  // The client feed lists an app only while a store offers it.
  const live = Object.keys(stores).length > 0;
  return { app, indexEntry: await appIndexEntry(app, storefront, listings, art.resource, shots.byTarget, stage, signer, record.packages),
    feed: live ? await feedApp(app, listings, art.bytes, join(stage, 'icons')) : null };
}

const listingFiles = ['catalog.json', 'appindex.v1.json', `${feedDirectory}/apps.json`];
const exists = (path) => lstat(path).then(() => true, () => false);
const strings = (value) => typeof value === 'string' ? [value]
  : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : [];

// What the last refresh listed: this directory's own files when it has them, as a working copy
// does, and otherwise what the site serves, as in the workflow, which starts from nothing.
async function lastListing(output) {
  const local = await Promise.all(listingFiles.map((file) => readFile(join(output, file), 'utf8').catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  })));
  const [catalog, index, feed] = local.every((text) => text !== null) ? local.map((text) => JSON.parse(text))
    : await Promise.all(listingFiles.map((file) => json(`${origin}/${file}`)));
  return { catalog, index, feed };
}

// An app as the last refresh listed it, for one that could not be refreshed, or null for an app
// that was not listed. The images its entries name are fetched from the site when this directory
// does not have them.
async function carriedOver(token, last, output, stage) {
  const app = last.catalog.apps?.find((item) => item.token === token);
  const indexEntry = last.index.apps?.find((item) => item.name === token);
  if (!app || !indexEntry) return null;
  const feed = last.feed.apps?.find((item) => item.token === token) ?? null;
  const kinds = [['media/', /^[\w-]+\.webp$/, 'media'], [`${feedDirectory}/icons/`, /^[\w-]+\.png$/, 'icons']];
  for (const text of new Set(strings([app, indexEntry, feed]))) {
    const path = text.startsWith('/') ? text.slice(1) : text.startsWith(origin + '/') ? text.slice(origin.length + 1) : '';
    const [prefix, name, directory] = kinds.find(([prefix]) => path.startsWith(prefix)) ?? [];
    const file = prefix && path.slice(prefix.length);
    if (!file || !name.test(file) || await exists(join(output, prefix, file))) continue;
    const res = await request(`${origin}/${prefix}${file}`);
    await writeFile(join(stage, directory, file), Buffer.from(await res.arrayBuffer()));
  }
  return { app, indexEntry, feed };
}

// Resolves to what could not be refreshed, one sentence each: `problems` is empty when every
// app was. `pause` is how long an app's refresh waits before its second and last try.
export async function refresh(output = defaultOutput, announcementsFile = defaultAnnouncements,
  { signer = publisherSigner, pause = 20_000 } = {}) {
  // Reject an invalid announcement before any request is made.
  const notices = await announcements(announcementsFile);
  const head = await json(`${api}${registry}/git/ref/heads/main`);
  const registryCommit = validatedSHA(head.object.sha);
  const [tree, published, approved, market] = await Promise.all([
    json(`${api}${registry}/git/trees/${registryCommit}?recursive=1`),
    json(raw(registry, registryCommit, 'state/published.json')),
    yaml(raw(registry, registryCommit, 'marketplace.yaml')),
    // The marketplace is a service of its own, and itself reads this site. When it cannot be
    // read, the apps it distributes are held back and no others.
    json('https://api.appfair.cloud/v1/catalog').then((data) => {
      if (!Array.isArray(data?.apps)) throw new Error('unrecognized marketplace catalog');
      return data;
    }).catch((error) => {
      console.warn(`The marketplace catalog could not be read: ${error.message}`);
      return null;
    }),
  ]);
  if (tree.truncated || !published.apps || !approved.apps) {
    throw new Error('Incomplete release registry data.');
  }
  const paths = tree.tree.filter(({ type, path }) => type === 'blob' && /^apps\/[^/]+\.yaml$/.test(path));
  if (!paths.length) throw new Error('No submission manifests found in the registry.');
  await mkdir(output, { recursive: true });
  const stage = await mkdtemp(join(output, '.refresh-'));
  try {
    const media = join(stage, 'media'), icons = join(stage, 'icons');
    await mkdir(media);
    await mkdir(icons);
    const publishedApps = [], problems = [];
    let last, refreshed = 0, recorded = 0;
    for (const { path } of paths) {
      const token = path.slice('apps/'.length, -'.yaml'.length);
      const record = published.apps[token];
      if (!record) continue;
      recorded++;
      const build = async () => buildApp(await publishedSubmission(path, token, registryCommit, record),
        record, approved, market ?? { apps: [] }, stage, signer);
      try {
        if (!market && Object.values(approved.apps).some((config) => config?.repository === `${token}/${token}`)) {
          throw new Error('The marketplace that distributes it could not be read.');
        }
        // Most failures are a request that did not get through, so an app is tried a second time.
        publishedApps.push(await build().catch(async (error) => {
          console.warn(`${token} ${record.tag}: ${error.message} Trying once more.`);
          await new Promise((resolve) => setTimeout(resolve, pause));
          return build();
        }));
        refreshed++;
      } catch (error) {
        // An app's own release must not hold back the others, and must not take the app out of
        // the catalog either: it stays as it was last listed.
        last ??= await lastListing(output);
        const kept = await carriedOver(token, last, output, stage);
        // A working marketplace feed is authoritative even when another upstream failed.
        // Never revive a withdrawn or superseded package from the previous static build.
        if (kept && market && kept.indexEntry.platforms.ios?.distribution?.adp) {
          const old = kept.indexEntry.platforms.ios.distribution.adp;
          const current = marketplaceFor(`${token}/${token}`, approved, market);
          if (!current || old.appleItemId !== current.appleItemId || old.appleVersionId !== current.appleVersionId) {
            kept.app.marketplace = null;
            delete kept.indexEntry.platforms.ios.distribution.adp;
            if (!Object.keys(kept.indexEntry.platforms.ios.distribution).length) delete kept.indexEntry.platforms.ios.distribution;
          }
        }
        if (kept) publishedApps.push(kept);
        problems.push(`${token} ${record.tag} could not be refreshed: ${error.message} ` + (kept
          ? `The catalog keeps it as it was last listed, at ${kept.app.tag}.`
          : 'It was not listed before, so it is left out.'));
        console.warn(problems.at(-1));
      }
    }
    if (!recorded) throw new Error('The registry has no published submissions.');
    // With nothing refreshed there is nothing to deploy, and what is deployed stays.
    if (!refreshed) throw new Error(`No app could be refreshed. ${problems.join(' ')}`);
    publishedApps.sort((a, b) => a.app.token.localeCompare(b.app.token, 'en'));
    const apps = publishedApps.map(({ app }) => app);
    const generatedAt = new Date().toISOString();
    const index = { $schema: 'https://appfair.org/schemas/appindex/v1.json', specVersion: '1.0',
      generated: generatedAt, generator: 'appfair.net', catalog,
      apps: publishedApps.map(({ indexEntry }) => indexEntry) };
    await writeFile(join(stage, 'appindex.v1.json'), JSON.stringify(index, null, 2) + '\n');
    const data = { registryCommit, generatedAt, apps };
    await writeFile(join(stage, 'catalog.json'), JSON.stringify(data, null, 2) + '\n');
    const feed = { schema: 1, generated: generatedAt.replace(/\.\d+Z$/, 'Z'),
      apps: publishedApps.flatMap(({ feed }) => feed ?? []), announcements: notices };
    await writeFile(join(stage, 'apps.json'), JSON.stringify(feed, null, 2) + '\n');
    await mkdir(join(output, 'media'), { recursive: true });
    await mkdir(join(output, feedDirectory, 'icons'), { recursive: true });
    // Publish content-addressed images first. Readers can continue using each previous
    // JSON document and its images until its atomic rename switches it to the new revision.
    for (const file of await readdir(media)) await rename(join(media, file), join(output, 'media', file));
    for (const file of await readdir(icons)) await rename(join(icons, file), join(output, feedDirectory, 'icons', file));
    await rename(join(stage, 'apps.json'), join(output, feedDirectory, 'apps.json'));
    await rename(join(stage, 'appindex.v1.json'), join(output, 'appindex.v1.json'));
    await rename(join(stage, 'catalog.json'), join(output, 'catalog.json'));
    console.log(`Refreshed ${refreshed} app(s)${apps.length > refreshed ? `, and kept ${apps.length - refreshed} as last listed,` : ''} from ${registry}@${registryCommit}.`);
    console.log(`The client feed lists ${feed.apps.length} app(s) and ${notices.length} announcement(s).`);
    return { problems };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

// For the workflow. What was refreshed is deployed whatever else happened, so the command
// succeeds; the step's `problems` output is what a later job fails the run on.
async function report({ problems }) {
  for (const problem of problems) console.log(`::error::${problem}`);
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `problems=${problems.length}\n`);
  if (process.env.GITHUB_STEP_SUMMARY && problems.length) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, ['### The catalog was deployed with apps that could not be refreshed', '',
      ...problems.map((problem) => `- ${problem}`), ''].join('\n'));
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  refresh().then(report).catch((error) => { console.error(error); process.exitCode = 1; });
}
