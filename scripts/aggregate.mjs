// Refresh the directory from a single revision of the App Fair submission registry.
// The published ledger chooses the release; the matching submission pins its source commit.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { parse as parseToml } from 'smol-toml';
import { parse as parseYaml } from 'yaml';

// Use the same storefront transforms as the pinned Day website generator.
const generator = new URL('../scripts/generate-appindex.mjs', import.meta.resolve('daysite/config'));
const { localizedText, storeListing } = await import(generator);
const exec = promisify(execFile);
const registry = 'appfair/appfair-apps';
const api = 'https://api.github.com/repos/';
const defaultOutput = fileURLToPath(new URL('../.catalog/', import.meta.url));
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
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
      if (lookup.results.some((app) => app.kind === 'software' && String(app.trackId) === id)) found.apple = url;
    } else if (key === 'google') {
      const res = await request(`${url}&hl=en&gl=US`, { optional: true });
      if (!res) return;
      const html = await res.text();
      if (hasPlayListing(html, id)) found.google = url;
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
    appleItemId: String(app.appleItemId), appleVersionId: String(app.appleVersionId), url: app.url };
}

const phones = [
  ['ios-uikit', 'iphone', 'apple-app-store'],
  ['android-material', 'phone', 'google-play-store'],
];

export function selectScreenshots(gallery) {
  if (!Array.isArray(gallery.screenshots)) throw new Error('Invalid release gallery.');
  const selected = {};
  for (const [platform, device, store] of phones) {
    const layout = gallery.listings?.[platform];
    const website = layout?.website?.[device] ?? {};
    const storefront = layout?.stores?.[store]?.[device] ?? {};
    const photos = gallery.screenshots.filter((p) => p.platform === platform && p.device === device);
    for (const locale of new Set([...Object.keys(website), ...Object.keys(storefront)])) {
      if (selected[locale]) continue;
      const captures = [];
      for (const { shot, theme } of website[locale] ?? storefront[locale]) {
        const photo = photos.find((p) => p.shot === shot && p.locale === locale && (p.theme ?? 'light') === (theme ?? 'light'));
        if (photo && !captures.some((p) => p.shot === shot)) captures.push(photo);
        if (captures.length === 3) break;
      }
      if (captures.length) selected[locale] = captures;
    }
  }
  return selected;
}

async function optimized(bytes, name, width, media) {
  const { data, info } = await sharp(bytes).resize({ width, withoutEnlargement: true })
    .webp({ quality: 84, effort: 4 }).toBuffer({ resolveWithObject: true });
  const filename = `${name}-${sha256(data).slice(0, 16)}.webp`;
  await writeFile(join(media, filename), data);
  return { url: `/media/${filename}`, width: info.width, height: info.height };
}

async function icon(repo, commit, token, media) {
  // The Day CLI's master icon lookup order.
  for (const file of ['icon.svg', 'day-icon.svg', 'icon.png']) {
    const res = await request(raw(repo, commit, `resource/icons/${file}`), { optional: true });
    if (res) return (await optimized(Buffer.from(await res.arrayBuffer()), `${token}-icon`, 256, media)).url;
  }
  throw new Error(`${repo}: missing Day app icon at ${commit}.`);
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
  const byArchive = new Map();
  for (const photo of Object.values(selected).flat()) {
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
      const image = await optimized(bytes, `${token}-screen`, 540, join(stage, 'media'));
      optimizedPhotos.set(photo.path, { ...image, title: photo.title ?? photo.shot });
    }
    await rm(directory, { recursive: true });
  }
  return Object.fromEntries(Object.entries(selected).map(([locale, photos]) =>
    [locale, photos.map((photo) => optimizedPhotos.get(photo.path))]));
}

async function buildApp(submission, record, approved, market, stage) {
  const { token, commit, tag } = submission;
  const repo = `${token}/${token}`;
  const source = `https://github.com/${repo}`;
  if (record.repo !== source) throw new Error(`${token}: publication repository mismatch.`);
  const release = `${source}/releases/tag/${tag}`;
  const assets = `${source}/releases/download/${tag}/`;
  const [ref, storefront, gallery, site] = await Promise.all([
    json(`${api}${repo}/commits/${tag}`), json(assets + 'storefront.json'),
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
  const channels = new Set(Object.values(submission.distribution).flat().filter((id) => record.channels.includes(id)));
  // Wait for every staged write before cleaning the temporary workspace on failure.
  const staged = await Promise.allSettled([
    verifiedStores(storefront.project.store, channels), icon(repo, commit, token, join(stage, 'media')),
    gallery ? screenshots(gallery, website, token, assets, stage) : {},
  ]);
  const failed = staged.find((entry) => entry.status === 'rejected');
  if (failed) throw failed.reason;
  const [stores, appIcon, shots] = staged.map((entry) => entry.value);
  const siteLocales = site.locales ?? [...new Set([defaultLocale, ...storefront.locales, ...Object.keys(shots)])];
  if (!Array.isArray(siteLocales) || !siteLocales.length || !siteLocales.every((code) => typeof code === 'string')) {
    throw new Error(`${token}: invalid website locale list.`);
  }
  console.log(`${token} ${tag}: ${siteLocales.length} locale(s), ${Object.keys(stores).join(', ') || 'no live store listings'}`);
  return {
    token, title, subtitle, description, releaseNotes, defaultLocale, siteLocales, version, tag, commit,
    publishedAt: record.published, source, release, website, galleryEnabled: Boolean(gallery) && site['show-gallery'] !== false,
    icon: appIcon, stores, screenshots: shots,
    ...(site['accent-color'] ? { accent: site['accent-color'] } : {}),
    marketplace: marketplaceFor(repo, approved, market),
  };
}

export async function refresh(output = defaultOutput) {
  const head = await json(`${api}${registry}/git/ref/heads/main`);
  const registryCommit = validatedSHA(head.object.sha);
  const [tree, published, approved, market] = await Promise.all([
    json(`${api}${registry}/git/trees/${registryCommit}?recursive=1`),
    json(raw(registry, registryCommit, 'state/published.json')),
    yaml(raw(registry, registryCommit, 'marketplace.yaml')),
    json('https://api.appfair.cloud/v1/catalog'),
  ]);
  if (tree.truncated || !published.apps || !approved.apps || !Array.isArray(market.apps)) {
    throw new Error('Incomplete release registry or marketplace data.');
  }
  const paths = tree.tree.filter(({ type, path }) => type === 'blob' && /^apps\/[^/]+\.yaml$/.test(path));
  if (!paths.length) throw new Error('No submission manifests found in the registry.');
  await mkdir(output, { recursive: true });
  const stage = await mkdtemp(join(output, '.refresh-'));
  try {
    const media = join(stage, 'media');
    await mkdir(media);
    const apps = [];
    for (const { path } of paths) {
      const token = path.slice('apps/'.length, -'.yaml'.length);
      const record = published.apps[token];
      if (!record) continue;
      const app = await publishedSubmission(path, token, registryCommit, record);
      apps.push(await buildApp(app, record, approved, market, stage));
    }
    if (!apps.length) throw new Error('The registry has no published submissions.');
    apps.sort((a, b) => a.token.localeCompare(b.token, 'en'));
    const data = { registryCommit, generatedAt: new Date().toISOString(), apps };
    await writeFile(join(stage, 'catalog.json'), JSON.stringify(data, null, 2) + '\n');
    await mkdir(join(output, 'media'), { recursive: true });
    // Publish content-addressed media first. Readers can continue using the previous
    // JSON and its images until the one atomic rename switches to the new revision.
    for (const file of await readdir(media)) await rename(join(media, file), join(output, 'media', file));
    await rename(join(stage, 'catalog.json'), join(output, 'catalog.json'));
    console.log(`Refreshed ${apps.length} apps from ${registry}@${registryCommit}.`);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  refresh().catch((error) => { console.error(error); process.exitCode = 1; });
}
