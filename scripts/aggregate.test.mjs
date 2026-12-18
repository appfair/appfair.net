// All upstream responses in these tests are synthetic registry, gallery and store fixtures.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { buildApk, manifestXml, rangeServer } from './apk.fixture.mjs';
import { hasPlayListing, marketplaceFor, refresh, selectScreenshots, selectTargetScreenshots, validateAnnouncements } from './aggregate.mjs';
import { spotlightData } from '../src/spotlight.mjs';

test('selects localized phone images in the publisher’s order and resolves an implicit light theme', () => {
  const listing = [{ shot: 'second', theme: 'light' }, { shot: 'first', theme: 'dark' },
    { shot: 'second', theme: 'light' }, { shot: 'third', theme: 'light' }, { shot: 'fourth', theme: 'light' }];
  const en = ['first', 'second', 'third', 'fourth'].map((shot) => ({
    shot, locale: 'en', device: 'iphone', platform: 'ios-uikit', theme: shot === 'first' ? 'dark' : null,
  }));
  const fr = { ...en[1], locale: 'fr', platform: 'android-material', device: 'phone' };
  const picks = selectScreenshots({ screenshots: [...en, fr, { ...en[1], device: 'ipad' }],
    listings: {
      'ios-uikit': { website: { iphone: { en: listing } } },
      'android-material': { stores: { 'google-play-store': { phone: { fr: listing } } } },
    } });
  assert.deepEqual(picks.en.map((s) => s.shot), ['second', 'first', 'third']);
  assert.deepEqual(picks.fr, [fr]);
});

test('the index keeps each phone target’s own images where the directory shows one set per locale', () => {
  const shot = (platform, device, locale) => ({ shot: 'home', locale, device, platform, theme: null });
  const iphone = shot('ios-uikit', 'iphone', 'en'), phone = shot('android-material', 'phone', 'en');
  const german = shot('android-material', 'phone', 'de');
  const gallery = { screenshots: [iphone, phone, german, shot('android-material', 'tablet', 'en')], listings: {
    'ios-uikit': { website: { iphone: { en: [{ shot: 'home' }] } } },
    'android-material': { website: { phone: { en: [{ shot: 'home' }], de: [{ shot: 'home' }], fr: [{ shot: 'home' }] } } },
  } };
  assert.deepEqual(selectTargetScreenshots(gallery),
    { 'ios-uikit': { en: [iphone] }, 'android-material': { en: [phone], de: [german] } });
  assert.deepEqual(selectScreenshots(gallery), { en: [iphone], de: [german] });
});

test('Play verification requires the exact application ID in a structured listing', () => {
  const id = 'example.fixture.app';
  const data = { '@type': 'SoftwareApplication', url: 'https://play.google.com/store/apps/details?id=' + id, name: 'Test' };
  const listing = '<script type="application/ld+json">' + JSON.stringify(data) + '</script>';
  assert.ok(hasPlayListing(listing, id));
  assert.equal(hasPlayListing(listing, id + '.other'), false);
  assert.equal(hasPlayListing('<p>Consent or missing listing</p>', id), false);
});

test('only published marketplace packages matching the registry’s repository and bundle are joined', () => {
  const repo = 'Test-App/Test-App';
  const approved = { apps: { 123: { repository: repo, 'bundle-id': 'app.older.Name' } } };
  const app = { repo, appleItemId: '123', appleVersionId: '456', bundleId: 'app.older.Name',
    shortVersion: '1.0.0', bundleVersion: '11', url: 'https://example.test/123/' };
  assert.equal(marketplaceFor(repo, approved, { apps: [app] }).version, '1.0.0');
  assert.equal(marketplaceFor(repo, approved, { apps: [{ ...app, bundleId: 'app.new.Name' }] }), null);
  assert.equal(marketplaceFor(repo, approved, { apps: [] }), null);
});

test('Spotlight omits incomplete cached packages and malformed marketplace metadata', () => {
  const pkg = { appleItemId: '123', appleVersionId: '456', date: '2026-02-28T00:01:02Z' };
  assert.equal(spotlightData(pkg).datePublished, pkg.date);
  for (const partial of [{ date: undefined }, { date: '2026-02-30T00:01:02Z' }, { date: '2026-01-01' },
    { appleItemId: '' }, { appleVersionId: '1.0.0' }, { appleVersionId: '</script>' }]) {
    assert.equal(spotlightData({ ...pkg, ...partial }), undefined);
  }
});

test('indexes only reviewed, published apps and preserves the snapshot when a tag moves', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'appfair-registry-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const revision = 'a'.repeat(40), reviewed = 'b'.repeat(40), previous = 'c'.repeat(40);
  const api = 'https://api.github.com/repos/';
  const raw = 'https://raw.githubusercontent.com/';
  const registry = 'appfair/appfair-apps';
  const token = 'Test-App', repo = token + '/' + token, tag = 'v1.0.0';
  const source = 'https://github.com/' + repo;
  const registryRaw = raw + registry + '/' + revision + '/';
  const path = 'apps/Test-App.yaml';
  const record = { repo: source, tag, channels: [], published: '2026-01-01T00:00:00Z' };
  const manifest = { token, title: 'Test App', tag, commit: reviewed, distribution: {} };
  const responses = new Map([
    [api + registry + '/git/ref/heads/main', { object: { sha: revision } }],
    [api + registry + '/git/trees/' + revision + '?recursive=1',
      { tree: [path, 'apps/Pending-App.yaml'].map((path) => ({ type: 'blob', path })) }],
    [registryRaw + 'state/published.json', { apps: { [token]: record, 'Removed-App': record } }],
    [registryRaw + 'marketplace.yaml', { apps: { '123': { repository: repo, 'bundle-id': 'example.installed' } } }],
    ['https://api.appfair.cloud/v1/catalog', { apps: [{ repo, bundleId: 'example.installed',
      appleItemId: '123', appleVersionId: '456', url: 'https://packages.example.test/123/',
      shortVersion: '0.9.0', bundleVersion: '7', minimumSystemVersion: '18.0', date: '2025-12-12T10:11:12.987Z',
      size: 1024, requiredDeviceCapabilities: ['arm64'], ageRatingRank: 0 }] }],
    // A newer submission has landed. Its release is still pending publication.
    [registryRaw + path, { ...manifest, tag: 'v1.1.0', commit: 'd'.repeat(40) }],
    [api + registry + '/commits?' + new URLSearchParams({ sha: revision, path, per_page: '100', page: '1' }),
      [{ sha: previous }]],
    [raw + registry + '/' + previous + '/' + path, manifest],
    [api + repo + '/commits/' + tag, { sha: reviewed }],
    [api + repo, { license: { key: 'gpl-2.0', spdx_id: 'GPL-2.0' } }],
    [api + repo + '/releases/tags/' + tag, { assets: [{ name: 'storefront.json' }] }],
    [source + '/releases/download/' + tag + '/storefront.json', { schema: 1,
      project: { version: '1.0.0', build: 11, id: 'example.project', targets: ['ios-uikit', 'android-material'] },
      locales: ['en'], storefront: { metadata: { en: { name: 'Test App' } } } }],
    [source + '/releases/download/' + tag + '/gallery.json', { generator: 'day screenshot index',
      site: 'https://example.test/project', archive: { format: 'tar.xz', parts: [] }, screenshots: [], listings: {} }],
    [raw + repo + '/' + reviewed + '/website/site.toml', 'host="https://example.test/project"\nlocales=["en","fr"]\nshow-gallery=false'],
    [raw + repo + '/' + reviewed + '/resource/icons/icon.svg', '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><circle cx="32" cy="32" r="25"/></svg>'],
  ]);
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.ok(responses.has(url), 'Unexpected request: ' + url);
    const value = responses.get(url);
    if (value instanceof Response) return value.clone();
    return new Response(typeof value === 'string' ? value : JSON.stringify(value));
  });
  await refresh(directory);
  const before = await readFile(join(directory, 'catalog.json'), 'utf8');
  const { apps, registryCommit } = JSON.parse(before);
  assert.equal(registryCommit, revision);
  assert.deepEqual(apps.map((a) => [a.token, a.tag, a.commit]), [[token, tag, reviewed]]);
  assert.equal(apps[0].website, 'https://example.test/project/');
  assert.deepEqual(apps[0].siteLocales, ['en', 'fr']);
  assert.equal(apps[0].galleryEnabled, false);
  // Spotlight identifies the marketplace package, even without an App Store listing.
  assert.deepEqual(spotlightData(apps[0].marketplace), {
    '@context': 'https://schema.org/', '@type': 'MobileApplication', datePublished: '2025-12-12T10:11:12Z',
    supportingData: { '@type': 'DataFeed', dataFeedElement: [
      { '@type': 'PropertyValue', name: 'com.apple.alternativeDistribution.search.appleItemId', value: '123' },
      { '@type': 'PropertyValue', name: 'com.apple.alternativeDistribution.search.appleVersionId', value: '456' },
    ] },
  });
  assert.ok((await readFile(join(directory, apps[0].icon))).length > 0);
  // The app has no store listing, so the client feed is written without it.
  const feed = await readFile(join(directory, 'api/v1/apps.json'), 'utf8');
  assert.deepEqual(JSON.parse(feed).apps, []);
  const indexFile = join(directory, 'appindex.v1.json');
  const previousIndex = await readFile(indexFile, 'utf8');
  const index = JSON.parse(previousIndex);
  assert.equal(index.$schema, 'https://appfair.org/schemas/appindex/v1.json');
  assert.equal(index.specVersion, '1.0');
  assert.deepEqual(index.apps.map((app) => app.name), [token]);
  const [{ platforms: { ios, android }, title, source: origin }] = index.apps;
  assert.equal(title.en, 'Test App');
  assert.equal(origin.license, 'GPL-2.0');
  assert.equal(ios.bundleIdentifier, 'example.installed');
  assert.equal(ios.version, '0.9.0');
  assert.equal(ios.buildNumber, '7');
  assert.equal(ios.minimumSystemVersion, '18.0');
  assert.deepEqual(ios.distribution.adp, { appleItemId: '123', appleVersionId: '456',
    url: 'https://packages.example.test/123/', size: 1024, requiredDeviceCapabilities: ['arm64'], ageRatingRank: 0 });
  assert.equal(ios.assets.icon.location, new URL(apps[0].icon, 'https://appfair.net/').href);
  assert.equal(android.applicationId, 'example.project');
  assert.equal(android.version, '1.0.0');
  // A release without a Publisher-signed package lists the app with nothing to install.
  assert.equal(android.distribution, undefined);
  assert.equal(android.released, undefined);
  assert.deepEqual(index.catalog, { name: { en: 'App Fair' }, description: index.catalog.description, homepage: 'https://appfair.net/' });
  responses.set(api + repo + '/commits/' + tag, { sha: 'e'.repeat(40) });
  await assert.rejects(refresh(directory, undefined, { pause: 0 }), /no longer points at the reviewed commit/);
  assert.equal(await readFile(join(directory, 'catalog.json'), 'utf8'), before);
  assert.equal(await readFile(join(directory, 'api/v1/apps.json'), 'utf8'), feed);
  assert.equal(await readFile(indexFile, 'utf8'), previousIndex);
  assert.deepEqual((await readdir(directory)).sort(), ['api', 'appindex.v1.json', 'catalog.json', 'media']);

  responses.set(api + repo + '/commits/' + tag, { sha: reviewed });
  responses.set(raw + registry + '/' + previous + '/' + path, { ...manifest, screenshots: false, summary: 'Registry summary' });
  // A withdrawn ADP disappears from the next index even while the reviewed release is still listed.
  responses.set('https://api.appfair.cloud/v1/catalog', { apps: [] });
  responses.set(source + '/releases/download/' + tag + '/gallery.json', new Response(null, { status: 404 }));
  await refresh(directory);
  const optOut = await readFile(join(directory, 'catalog.json'), 'utf8');
  const [app] = JSON.parse(optOut).apps;
  assert.equal(spotlightData(app.marketplace), undefined);
  assert.equal(JSON.parse(await readFile(indexFile, 'utf8')).apps[0].platforms.ios.distribution, undefined);
  assert.deepEqual(app.screenshots, {});
  assert.equal(app.galleryEnabled, false);
  assert.equal(app.subtitle.en, 'Registry summary');
  responses.set(source + '/releases/download/' + tag + '/gallery.json', new Response(null, { status: 503 }));
  await assert.rejects(refresh(directory, undefined, { pause: 0 }), /HTTP 503/);
  assert.equal(await readFile(join(directory, 'catalog.json'), 'utf8'), optOut);
  // The marketplace distributes this app, so without it the app cannot be refreshed either.
  responses.set(source + '/releases/download/' + tag + '/gallery.json', new Response(null, { status: 404 }));
  responses.set('https://api.appfair.cloud/v1/catalog', new Response('unavailable', { status: 503 }));
  await assert.rejects(refresh(directory, undefined, { pause: 0 }), /No app could be refreshed.*marketplace that distributes it could not be read/);
  assert.equal(await readFile(join(directory, 'catalog.json'), 'utf8'), optOut);
});

// A registry of published apps that declare both stores. `bundle` is the bundle identifier
// Apple's lookup reports, and `play` says whether Google Play serves the listing.
function publishedRegistry(apps) {
  const revision = 'a'.repeat(40), commit = 'b'.repeat(40), tag = 'v1.0.0';
  const api = 'https://api.github.com/repos/', raw = 'https://raw.githubusercontent.com/';
  const registry = 'appfair/appfair-apps', registryRaw = raw + registry + '/' + revision + '/';
  const published = {};
  const responses = new Map([
    [api + registry + '/git/ref/heads/main', { object: { sha: revision } }],
    [api + registry + '/git/trees/' + revision + '?recursive=1',
      { tree: apps.map(({ token }) => ({ type: 'blob', path: 'apps/' + token + '.yaml' })) }],
    [registryRaw + 'state/published.json', { apps: published }],
    [registryRaw + 'marketplace.yaml', { apps: {} }],
    ['https://api.appfair.cloud/v1/catalog', { apps: [] }],
  ]);
  for (const { token, title, item, bundle, play, storefront } of apps) {
    const repo = token + '/' + token, source = 'https://github.com/' + repo;
    const assets = source + '/releases/download/' + tag + '/';
    const id = 'example.' + token.toLowerCase().replace('-', '_');
    const listing = { '@type': 'SoftwareApplication', name: title, url: 'https://play.google.com/store/apps/details?id=' + id };
    published[token] = { repo: source, tag, channels: ['apple-app-store', 'google-play-store'], published: '2026-01-01T00:00:00Z' };
    responses.set(registryRaw + 'apps/' + token + '.yaml', { token, title, tag, commit, screenshots: false,
      distribution: { 'ios-uikit': ['apple-app-store'], 'android-material': ['google-play-store'] } });
    responses.set(api + repo + '/commits/' + tag, { sha: commit });
    // A license file GitHub cannot match to a known license.
    responses.set(api + repo, { license: { key: 'other', spdx_id: 'NOASSERTION' } });
    responses.set(api + repo + '/releases/tags/' + tag, new Response(null, { status: 404 }));
    responses.set(assets + 'storefront.json', { schema: 1, ...storefront,
      project: { version: '1.0.0', build: 7, targets: ['ios-uikit', 'android-material'],
        store: { 'apple-app-id': item, 'google-play-id': id } } });
    responses.set(assets + 'gallery.json', new Response(null, { status: 404 }));
    responses.set(raw + repo + '/' + commit + '/website/site.toml', 'host="https://example.test/' + token + '"');
    responses.set(raw + repo + '/' + commit + '/resource/icons/icon.svg',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024"><rect width="1024" height="1024" fill="#369"/></svg>');
    responses.set('https://itunes.apple.com/lookup?id=' + item + '&country=us',
      { results: bundle === undefined ? [] : [{ kind: 'software', trackId: Number(item), bundleId: bundle }] });
    responses.set('https://play.google.com/store/apps/details?id=' + id + '&hl=en&gl=US', play
      ? '<script type="application/ld+json">' + JSON.stringify(listing) + '</script>'
      : new Response('<p>Item not found</p>', { status: 404 }));
  }
  return responses;
}

function mockFetch(t, responses) {
  return t.mock.method(globalThis, 'fetch', async (url) => {
    assert.ok(responses.has(url), 'Unexpected request: ' + url);
    const value = responses.get(url);
    if (value instanceof Response) return value.clone();
    return new Response(typeof value === 'string' ? value : JSON.stringify(value));
  });
}

test('the client feed lists each app with a live store listing under its verified stores', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'appfair-feed-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = join(directory, 'output');
  const responses = publishedRegistry([
    { token: 'Both-App', title: 'Both App', item: '101', bundle: 'example.Both-App', play: true,
      storefront: { locales: ['en', 'fr', 'pt-BR'], storefront: { metadata: {
        en: { name: 'Both App', subtitle: 'An English summary' },
        fr: { name: 'Les Deux', subtitle: '  ' },
        'pt-BR': { name: 'Ambos', subtitle: 'Um resumo' },
      } } } },
    // Neither store serves this listing, although both channels are published.
    { token: 'None-App', title: 'None App', item: '102', play: false,
      storefront: { locales: ['en'], storefront: { metadata: { en: { name: 'None App' } } } } },
    // The publisher wrote no French name, so the registry title names the app.
    { token: 'One-App', title: 'One App', item: '103', play: true,
      storefront: { 'default-locale': 'fr', locales: ['fr'], storefront: { metadata: { fr: { subtitle: 'Un résumé' } } } } },
  ]);
  mockFetch(t, responses);
  await refresh(output, join(directory, 'absent.yaml'));

  const catalog = JSON.parse(await readFile(join(output, 'catalog.json'), 'utf8'));
  assert.deepEqual(catalog.apps.map((app) => [app.token, app.stores]), [
    ['Both-App', { apple: 'https://apps.apple.com/app/id101', google: 'https://play.google.com/store/apps/details?id=example.both_app' }],
    ['None-App', {}],
    ['One-App', { google: 'https://play.google.com/store/apps/details?id=example.one_app' }],
  ]);
  const feed = JSON.parse(await readFile(join(output, 'api/v1/apps.json'), 'utf8'));
  assert.deepEqual(Object.keys(feed), ['schema', 'generated', 'apps', 'announcements']);
  assert.equal(feed.schema, 1);
  assert.match(feed.generated, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.equal(feed.generated, catalog.generatedAt.replace(/\.\d+Z$/, 'Z'));
  assert.deepEqual(feed.announcements, []);
  const [both, one] = feed.apps;
  assert.deepEqual(feed.apps, [{
    token: 'Both-App', locale: 'en',
    name: { en: 'Both App', fr: 'Les Deux', 'pt-BR': 'Ambos' },
    summary: { en: 'An English summary', 'pt-BR': 'Um resumo' },
    icon: both.icon, page: 'https://appfair.net/en/apps/Both-App/',
    ios: { id: 'example.Both-App', store: 'https://apps.apple.com/app/id101' },
    android: { id: 'example.both_app', store: 'https://play.google.com/store/apps/details?id=example.both_app' },
  }, {
    token: 'One-App', locale: 'fr', name: { fr: 'One App' }, summary: { fr: 'Un résumé' },
    icon: one.icon, page: 'https://appfair.net/en/apps/One-App/',
    android: { id: 'example.one_app', store: 'https://play.google.com/store/apps/details?id=example.one_app' },
  }]);

  // Icons are 128×128 PNG files named by content. An unlisted app has none.
  const icons = join(output, 'api/v1/icons');
  for (const app of feed.apps) {
    const name = app.icon.match(new RegExp('^https://appfair\\.net/api/v1/icons/(' + app.token + '-[0-9a-f]{16}\\.png)$'))?.[1];
    assert.ok(name, 'Unexpected icon URL: ' + app.icon);
    const { format, width, height } = await sharp(await readFile(join(icons, name))).metadata();
    assert.deepEqual([format, width, height], ['png', 128, 128]);
  }
  assert.equal((await readdir(icons)).length, 2);

  // A listing whose bundle identifier is unknown keeps its store link.
  responses.set('https://itunes.apple.com/lookup?id=101&country=us', { results: [{ kind: 'software', trackId: 101 }] });
  await refresh(output, join(directory, 'absent.yaml'));
  const [unidentified] = JSON.parse(await readFile(join(output, 'api/v1/apps.json'), 'utf8')).apps;
  assert.deepEqual(unidentified.ios, { store: 'https://apps.apple.com/app/id101' });
  assert.equal(unidentified.icon, both.icon);
});

test('a version one store has taken is listed for that store alone', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'appfair-partial-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = join(directory, 'output');
  const responses = publishedRegistry([{ token: 'Part-App', title: 'Part App', item: '104', bundle: 'example.Part-App', play: true,
    storefront: { locales: ['en'], storefront: { metadata: { en: { name: 'Part App' } } } } }]);
  // The registry records a version with the first channel that takes it, and which version each
  // channel has. Here Google Play took v1.0.0 and the App Store has taken nothing yet.
  const state = [...responses].find(([url]) => url.endsWith('/state/published.json'))[1];
  const record = state.apps['Part-App'];
  Object.assign(record, { channels: ['google-play-store'], tags: { 'google-play-store': 'v1.0.0' } });
  mockFetch(t, responses);
  const platforms = async () => {
    await refresh(output, join(directory, 'absent.yaml'));
    const catalog = JSON.parse(await readFile(join(output, 'catalog.json'), 'utf8'));
    const { ios, android } = JSON.parse(await readFile(join(output, 'appindex.v1.json'), 'utf8')).apps[0].platforms;
    return [catalog.apps[0].stores, ios.channels, android.channels];
  };
  const play = 'https://play.google.com/store/apps/details?id=example.part_app';
  // The app's storefront declares an App Store listing, which the index does not repeat.
  assert.deepEqual(await platforms(), [{ google: play }, undefined, { googleplaystore: { id: 'example.part_app', url: play } }]);

  // Once the App Store has taken it too, both are listed.
  Object.assign(record, { channels: ['apple-app-store', 'google-play-store'],
    tags: { 'apple-app-store': 'v1.0.0', 'google-play-store': 'v1.0.0' } });
  const apple = 'https://apps.apple.com/app/id104';
  assert.deepEqual(await platforms(), [{ apple, google: play },
    { appleappstore: { id: '104', url: apple } }, { googleplaystore: { id: 'example.part_app', url: play } }]);
});

// Two apps of a registry, and what a test needs to break one of them and read the result.
function twoApps() {
  const storefront = (name) => ({ locales: ['en'], storefront: { metadata: { en: { name } } } });
  const responses = publishedRegistry([
    { token: 'Fine-App', title: 'Fine App', item: '301', bundle: 'example.Fine-App', play: true, storefront: storefront('Fine App') },
    { token: 'Lost-App', title: 'Lost App', item: '302', bundle: 'example.Lost-App', play: true, storefront: storefront('Lost App') },
  ]);
  const find = (ending) => [...responses.keys()].find((url) => url.endsWith(ending));
  const listing = async (output) => Object.fromEntries(await Promise.all(
    ['catalog.json', 'appindex.v1.json', 'api/v1/apps.json'].map(async (file) => [file, JSON.parse(await readFile(join(output, file), 'utf8'))])));
  const of = (listed, token) => [listed['catalog.json'].apps.find((app) => app.token === token),
    listed['appindex.v1.json'].apps.find((app) => app.name === token), listed['api/v1/apps.json'].apps.find((app) => app.token === token)];
  return { responses, find, listing, of, tag: find('/repos/Lost-App/Lost-App/commits/v1.0.0'),
    storefront: (token) => find('/' + token + '/' + token + '/releases/download/v1.0.0/storefront.json') };
}

test('an app that cannot be refreshed keeps its last listing and holds back no other', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'appfair-isolation-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = join(directory, 'output'), absent = join(directory, 'absent.yaml');
  const { responses, find, listing, of, tag, storefront } = twoApps();
  const fetched = mockFetch(t, responses);
  const warnings = t.mock.method(console, 'warn', () => {});
  assert.deepEqual(await refresh(output, absent, { pause: 0 }), { problems: [] });
  const before = await listing(output);

  // One app's tag is moved off the reviewed commit, and the other app publishes a new name.
  responses.set(tag, { sha: 'e'.repeat(40) });
  const renamed = structuredClone(responses.get(storefront('Fine-App')));
  renamed.storefront.metadata.en.name = 'Finer App';
  responses.set(storefront('Fine-App'), renamed);
  fetched.mock.resetCalls();
  const { problems } = await refresh(output, absent, { pause: 0 });
  assert.deepEqual(problems, ['Lost-App v1.0.0 could not be refreshed: Lost-App: v1.0.0 no longer points at the reviewed commit. '
    + 'The catalog keeps it as it was last listed, at v1.0.0.']);
  // It was tried twice before it was given up.
  assert.equal(fetched.mock.calls.filter((call) => call.arguments[0] === tag).length, 2);
  assert.ok(warnings.mock.calls.some((call) => /Trying once more/.test(call.arguments[0])));
  const after = await listing(output);
  assert.deepEqual(of(after, 'Lost-App'), of(before, 'Lost-App'));
  assert.equal(of(after, 'Fine-App')[0].title.en, 'Finer App');
  assert.equal(of(after, 'Fine-App')[1].title.en, 'Finer App');
  assert.equal(of(after, 'Fine-App')[2].name.en, 'Finer App');
  assert.ok(Date.parse(after['appindex.v1.json'].generated) > Date.parse(before['appindex.v1.json'].generated));
  assert.deepEqual(after['catalog.json'].apps.map((app) => app.token), ['Fine-App', 'Lost-App']);

  // An app that was never listed has nothing to keep, so it is left out until its release is right.
  const state = responses.get(find('/state/published.json'));
  state.apps['New-App'] = { ...state.apps['Fine-App'], repo: 'https://github.com/New-App/New-App' };
  const tree = responses.get(find('?recursive=1'));
  tree.tree.push({ type: 'blob', path: 'apps/New-App.yaml' });
  responses.set(find('/apps/Fine-App.yaml').replace('Fine-App', 'New-App'), new Response('unavailable', { status: 503 }));
  responses.set(tag, { sha: 'b'.repeat(40) });
  const withNew = await refresh(output, absent, { pause: 0 });
  assert.equal(withNew.problems.length, 1);
  assert.match(withNew.problems[0], /^New-App v1\.0\.0 could not be refreshed: HTTP 503 fetching .*apps\/New-App\.yaml It was not listed before, so it is left out\.$/);
  assert.deepEqual((await listing(output))['catalog.json'].apps.map((app) => app.token), ['Fine-App', 'Lost-App']);

  // With no app refreshed there is nothing to deploy, and what is there stays.
  const kept = await readFile(join(output, 'appindex.v1.json'), 'utf8');
  for (const token of ['Fine-App', 'Lost-App']) responses.set(tag.replace('Lost-App/Lost-App', token + '/' + token), { sha: 'e'.repeat(40) });
  await assert.rejects(refresh(output, absent, { pause: 0 }), /No app could be refreshed\. Fine-App v1\.0\.0 could not be refreshed/);
  assert.equal(await readFile(join(output, 'appindex.v1.json'), 'utf8'), kept);
});

test('a build that starts from nothing keeps an app as the site serves it', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'appfair-carried-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const deployed = join(directory, 'deployed'), output = join(directory, 'output'), absent = join(directory, 'absent.yaml');
  const { responses, listing, of, tag } = twoApps();
  mockFetch(t, responses);
  t.mock.method(console, 'warn', () => {});
  await refresh(deployed, absent, { pause: 0 });
  const before = await listing(deployed);

  // The site serves what the last run deployed. This run's directory is new, as a workflow's is.
  const site = 'https://appfair.net/';
  const [app, entry, feed] = of(before, 'Lost-App');
  const named = [app.icon.slice(1), new URL(entry.platforms.android.assets.icon.location).pathname.slice(1), new URL(feed.icon).pathname.slice(1)];
  assert.match(named[0], /^media\/Lost-App-icon-[0-9a-f]{16}\.webp$/);
  assert.match(named[2], /^api\/v1\/icons\/Lost-App-[0-9a-f]{16}\.png$/);
  for (const file of ['catalog.json', 'appindex.v1.json', 'api/v1/apps.json', ...named]) {
    responses.set(site + file, new Response(await readFile(join(deployed, file))));
  }
  responses.set(tag, new Response('unavailable', { status: 503 }));
  const { problems } = await refresh(output, absent, { pause: 0 });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /^Lost-App v1\.0\.0 could not be refreshed: HTTP 503 .* The catalog keeps it as it was last listed, at v1\.0\.0\.$/);
  const after = await listing(output);
  assert.deepEqual(of(after, 'Lost-App'), of(before, 'Lost-App'));
  // The images its entries name come with it, so the site still has them after this deployment.
  for (const file of new Set(named)) assert.deepEqual(await readFile(join(output, file)), await readFile(join(deployed, file)));
  assert.deepEqual(after['catalog.json'].apps.map((app) => app.token), ['Fine-App', 'Lost-App']);

  // If the site cannot be read either, nothing says what the app was, and nothing is deployed.
  const fresh = join(directory, 'fresh');
  responses.set(site + 'catalog.json', new Response('unavailable', { status: 503 }));
  await assert.rejects(refresh(fresh, absent, { pause: 0 }), /HTTP 503 fetching https:\/\/appfair\.net\/catalog\.json/);
  assert.deepEqual((await readdir(fresh)).sort(), []);
});

test('an unreachable marketplace holds back the apps it distributes and no others', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'appfair-marketplace-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = join(directory, 'output'), absent = join(directory, 'absent.yaml');
  const { responses, find, listing, of, storefront } = twoApps();
  const marketplace = 'https://api.appfair.cloud/v1/catalog';
  responses.set(find('/marketplace.yaml'), { apps: { '302': { repository: 'Lost-App/Lost-App', 'bundle-id': 'example.Lost-App' } } });
  responses.set(marketplace, { apps: [{ repo: 'Lost-App/Lost-App', bundleId: 'example.Lost-App', appleItemId: '302',
    appleVersionId: '900', url: 'https://packages.example.test/302/', shortVersion: '1.0.0', bundleVersion: '7' }] });
  const fetched = mockFetch(t, responses);
  const warnings = t.mock.method(console, 'warn', () => {});
  assert.deepEqual(await refresh(output, absent, { pause: 0 }), { problems: [] });
  const before = await listing(output);
  assert.equal(of(before, 'Lost-App')[1].platforms.ios.distribution.adp.appleVersionId, '900');

  for (const answer of [new Response('unavailable', { status: 503 }), { error: 'starting' }]) {
    responses.set(marketplace, answer);
    const renamed = structuredClone(responses.get(storefront('Fine-App')));
    renamed.storefront.metadata.en.name += '!';
    responses.set(storefront('Fine-App'), renamed);
    fetched.mock.resetCalls();
    const { problems } = await refresh(output, absent, { pause: 0 });
    assert.deepEqual(problems, ['Lost-App v1.0.0 could not be refreshed: The marketplace that distributes it could not be read. '
      + 'The catalog keeps it as it was last listed, at v1.0.0.']);
    // Its marketplace package stays on offer, and nothing of the app is asked for meanwhile.
    const after = await listing(output);
    assert.deepEqual(of(after, 'Lost-App'), of(before, 'Lost-App'));
    assert.equal(fetched.mock.calls.filter((call) => String(call.arguments[0]).includes('Lost-App/Lost-App')).length, 0);
    assert.equal(of(after, 'Fine-App')[0].title.en, renamed.storefront.metadata.en.name);
  }
  assert.ok(warnings.mock.calls.some((call) => /The marketplace catalog could not be read: HTTP 503/.test(call.arguments[0])));
  responses.set(marketplace, { apps: [] });
  responses.set(storefront('Lost-App'), new Response('unavailable', { status: 503 }));
  await refresh(output, absent, { pause: 0 });
  const [app, entry] = of(await listing(output), 'Lost-App');
  assert.equal(app.marketplace, null);
  assert.equal(entry.platforms.ios.distribution?.adp, undefined);
});

test('announcements are validated before they reach the client feed', async (t) => {
  const notice = { id: 'notice-1', title: { en: 'Title', fr: 'Titre' }, body: { en: 'Body' } };
  const complete = { ...notice, url: 'https://example.test/news', platforms: ['ios', 'web'], from: '2026-12-01', until: '2026-12-31' };
  assert.deepEqual(validateAnnouncements([notice, { ...complete, id: 'notice-2' }]), [notice, { ...complete, id: 'notice-2' }]);
  assert.deepEqual(validateAnnouncements([]), []);
  for (const [entries, problem] of [
    [[notice, notice], /Invalid announcement "notice-1": the id is already used/],
    [[{ ...notice, id: '' }], /Invalid announcement #1: id must be a non-empty string/],
    [[notice, { ...notice, id: 7 }], /Invalid announcement #2: id must be a non-empty string/],
    [[{ ...notice, title: { fr: 'Titre' } }], /title must map locale tags to text and include en/],
    [[{ ...notice, body: 'Body' }], /body must map locale tags to text and include en/],
    [[{ ...notice, body: { en: 'Body', fr: '' } }], /body must map locale tags to text and include en/],
    [[{ ...notice, url: 'http://example.test/news' }], /url must be an https URL/],
    [[{ ...notice, url: 'example.test/news' }], /url must be an https URL/],
    [[{ ...notice, platforms: ['ios', 'tvos'] }], /platforms must list one or more of ios, android, macos, windows, linux, web/],
    [[{ ...notice, platforms: [] }], /platforms must list one or more of/],
    [[{ ...notice, from: '2026-02-30' }], /from must be a YYYY-MM-DD date/],
    [[{ ...notice, until: '12/31/2026' }], /until must be a YYYY-MM-DD date/],
    [[{ ...notice, from: '2026-12-02', until: '2026-12-01' }], /from is later than until/],
    [[{ ...notice, link: 'https://example.test/' }], /unknown key link/],
    [[null], /Invalid announcement #1: expected a mapping/],
    [{ notice }, /Announcements must be a list/],
  ]) {
    assert.throws(() => validateAnnouncements(entries), problem);
  }

  const directory = await mkdtemp(join(tmpdir(), 'appfair-announcements-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = join(directory, 'output'), file = join(directory, 'announcements.yaml');
  const fetched = mockFetch(t, publishedRegistry([{ token: 'Both-App', title: 'Both App', item: '101', bundle: 'example.Both-App',
    play: true, storefront: { locales: ['en'], storefront: { metadata: { en: { name: 'Both App' } } } } }]));
  await writeFile(file, 'announcements:\n  - id: notice-1\n    body: { en: Body }\n    title: { en: Title, fr: Titre }\n' +
    '  - id: notice-2\n    title: { en: Title }\n    body: { en: Body }\n    from: 2026-12-01\n    until: "2026-12-31"\n');
  await refresh(output, file);
  const feed = await readFile(join(output, 'api/v1/apps.json'), 'utf8');
  assert.deepEqual(JSON.parse(feed).announcements, [notice,
    { id: 'notice-2', title: { en: 'Title' }, body: { en: 'Body' }, from: '2026-12-01', until: '2026-12-31' }]);

  // An invalid file stops the refresh before any request and keeps the published feed.
  const requests = fetched.mock.callCount();
  await writeFile(file, 'announcements:\n  - id: notice-1\n    title: { en: Title }\n    body: { en: Body }\n    url: http://example.test/\n');
  await assert.rejects(refresh(output, file), /Invalid announcement "notice-1": url must be an https URL/);
  await writeFile(file, '- id: notice-1\n');
  await assert.rejects(refresh(output, file), /expected one top-level announcements list/);
  assert.equal(fetched.mock.callCount(), requests);
  assert.equal(await readFile(join(output, 'api/v1/apps.json'), 'utf8'), feed);

  // A file with no entries publishes an empty list.
  await writeFile(file, '# No announcements.\nannouncements:\n');
  await refresh(output, file);
  assert.deepEqual(JSON.parse(await readFile(join(output, 'api/v1/apps.json'), 'utf8')).announcements, []);
});

test('lists a release’s Publisher-signed Android package and no other file', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'appfair-package-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = join(directory, 'output'), absent = join(directory, 'absent.yaml');
  const responses = publishedRegistry([{ token: 'Pack-App', title: 'Pack App', item: '201', bundle: 'example.Pack-App', play: true,
    storefront: { locales: ['en'], storefront: { metadata: { en: { name: 'Pack App' } } } } }]);
  const repo = 'Pack-App/Pack-App', tag = 'v1.0.0', id = 'example.pack_app';
  const release = 'https://api.github.com/repos/' + repo + '/releases/tags/' + tag;
  const downloads = 'https://github.com/' + repo + '/releases/download/' + tag + '/';
  const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
  const publisher = Buffer.from('the Publisher’s certificate'), signer = digest(publisher);
  const v2 = 0x7109871a;
  const packaged = (version, certificate = publisher) => buildApk({ abis: ['arm64-v8a'], signers: [[v2, certificate]],
    manifest: manifestXml({ id, versionCode: 7, versionName: version, minSdk: 24, targetSdk: 36, permissions: ['android.permission.INTERNET'] }) });
  const files = new Map();
  const attach = (...assets) => {
    files.clear();
    responses.set(release, { assets: [{ name: 'storefront.json' }, ...assets.map(([name, bytes]) => {
      files.set(downloads + name, bytes);
      return { name, size: bytes.length, digest: 'sha256:' + digest(bytes), browser_download_url: downloads + name };
    })] });
  };
  let outage = false;
  const serve = rangeServer(files);
  const fetched = t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (files.has(url)) return outage ? new Response('unavailable', { status: 503 }) : serve(url, init);
    assert.ok(responses.has(url), 'Unexpected request: ' + url);
    const value = responses.get(url);
    return value instanceof Response ? value.clone() : new Response(typeof value === 'string' ? value : JSON.stringify(value));
  });
  const android = async () => JSON.parse(await readFile(join(output, 'appindex.v1.json'), 'utf8')).apps[0].platforms.android;
  // What the refresh warns about is checked here instead of printed: in a workflow run, a line
  // that starts `::warning::` would be attached to the job as if the catalog had a problem.
  const warnings = t.mock.method(console, 'warn', () => {});
  const warned = () => warnings.mock.calls.map((call) => call.arguments.join(' '));

  // The maintainer's build has the same name pattern and a development certificate.
  const signed = packaged('1.0.0');
  attach(['pack-app-android-material.apk', packaged('1.0.0', Buffer.from('a development certificate'))],
    ['pack-app-appfair-android-material-unsigned.apk', signed], ['notes.apk', Buffer.from('not a package')]);
  await refresh(output, absent, { signer });
  const listed = await android();
  assert.deepEqual(listed.distribution, { apk: { url: downloads + 'pack-app-appfair-android-material-unsigned.apk',
    size: signed.length, digest: 'sha256:' + digest(signed), signer: 'sha256:' + signer,
    versionCode: 7, minSdk: 24, targetSdk: 36, nativecode: ['arm64-v8a'] } });
  assert.equal(listed.applicationId, id);
  assert.equal(JSON.parse(await readFile(join(output, 'appindex.v1.json'), 'utf8')).apps[0].source.license, undefined);
  assert.equal(listed.released, '2026-01-01T00:00:00Z');
  assert.deepEqual(listed.permissions, [{ key: 'android.permission.INTERNET' }]);
  assert.deepEqual(warned(), ['Pack-App v1.0.0: notes.apk is not a readable APK (Not a ZIP file: no end of central directory record.)']);

  // The registry notes what it attached, and then that asset is the only one read.
  const record = [...responses].find(([url]) => url.endsWith('/state/published.json'))[1].apps['Pack-App'];
  const read = () => [...new Set(fetched.mock.calls.map((call) => String(call.arguments[0])).filter((url) => url.startsWith(downloads) && url.endsWith('.apk')))];
  const noted = { asset: 'pack-app-appfair-android-material-unsigned.apk', sha256: digest(signed), size: signed.length, versionCode: 7 };
  const recorded = async (packages) => {
    if (packages === undefined) delete record.packages; else record.packages = packages;
    fetched.mock.resetCalls();
    warnings.mock.resetCalls();
    await refresh(output, absent, { signer, pause: 0 });
    return (await android()).distribution;
  };
  assert.deepEqual(await recorded({ 'android-material': noted }), listed.distribution);
  assert.deepEqual(read(), [downloads + noted.asset]);
  assert.deepEqual(warned(), []);
  // A version the registry released with nothing attached has nothing to look for.
  assert.equal(await recorded({}), undefined);
  assert.equal(fetched.mock.calls.filter((call) => call.arguments[0] === release).length, 0);
  assert.deepEqual(warned(), []);
  // The file on record is gone from the release, or was never the Publisher's.
  assert.equal(await recorded({ 'android-material': { ...noted, asset: 'pack-app-renamed.apk' } }), undefined);
  assert.deepEqual(warned(), ['::warning::Pack-App v1.0.0: the release does not carry pack-app-renamed.apk, which the registry attached; no Android package is listed.']);
  assert.deepEqual(read(), []);
  assert.equal(await recorded({ 'android-material': { ...noted, asset: 'pack-app-android-material.apk' } }), undefined);
  assert.deepEqual(warned(), ['::warning::Pack-App v1.0.0: pack-app-android-material.apk is not signed by the Publisher; no Android package is listed.']);
  // The Publisher signed the version again and the record has not caught up: the file is the
  // Publisher's, so it stays on offer, and the difference is said.
  assert.deepEqual(await recorded({ 'android-material': { ...noted, sha256: 'ab'.repeat(32) } }), listed.distribution);
  assert.equal(warned().length, 1);
  assert.match(warned()[0], /^::warning::Pack-App v1\.0\.0: pack-app-appfair-android-material-unsigned\.apk is signed by the Publisher and is not the file on record/);
  // A record that cannot be read as one is the app's failure, and its listing stays as it was.
  for (const packages of [null, [], { 'android-material': { ...noted, sha256: 'short' } }, { 'android-material': { ...noted, size: 0 } }]) {
    record.packages = packages;
    await assert.rejects(refresh(output, absent, { signer, pause: 0 }), /Pack-App: invalid package record\./);
  }
  assert.deepEqual((await android()).distribution, listed.distribution);
  assert.deepEqual(await recorded(undefined), listed.distribution);
  assert.equal(read().length, 3);
  warnings.mock.resetCalls();

  // The registry releases a version itself, before and apart from any store. A release that no
  // store has taken is listed with its package, and no store is asked about it: a request to one
  // would fail here.
  const stores = [...responses].filter(([url]) => /^https:\/\/(itunes\.apple\.com|play\.google\.com)\//.test(url));
  for (const [url] of stores) responses.delete(url);
  for (const channels of [[], undefined]) {
    Object.assign(record, { channels, tags: {} });
    await refresh(output, absent, { signer });
    const [released] = JSON.parse(await readFile(join(output, 'appindex.v1.json'), 'utf8')).apps;
    assert.deepEqual(released.platforms.android.distribution, listed.distribution);
    assert.equal(released.platforms.android.channels, undefined);
    assert.equal(released.platforms.ios.channels, undefined);
    assert.deepEqual(JSON.parse(await readFile(join(output, 'catalog.json'), 'utf8')).apps.map((app) => [app.token, app.version, app.stores]),
      [['Pack-App', '1.0.0', {}]]);
    // The client feed sends people to a store, so it leaves out an app no store offers.
    assert.deepEqual(JSON.parse(await readFile(join(output, 'api/v1/apps.json'), 'utf8')).apps, []);
  }
  // Once the stores have taken it, their listings are back beside the same package.
  for (const [url, response] of stores) responses.set(url, response);
  Object.assign(record, { channels: ['apple-app-store', 'google-play-store'], tags: {} });
  await refresh(output, absent, { signer });
  assert.deepEqual(await android(), listed);
  warnings.mock.resetCalls();

  // An outage fails the app's refresh and keeps the published index, package included.
  outage = true;
  await assert.rejects(refresh(output, absent, { signer, pause: 0 }), /expected a partial response/);
  assert.deepEqual(await android(), listed);
  outage = false;

  // A package for another version than the reviewed release is not offered.
  attach(['pack-app-appfair-android-material-unsigned.apk', packaged('1.0.1')]);
  warnings.mock.resetCalls();
  await refresh(output, absent, { signer });
  assert.equal((await android()).distribution, undefined);
  assert.deepEqual(warned(), ['::warning::Pack-App v1.0.0: pack-app-appfair-android-material-unsigned.apk is version 1.0.1 (7), '
    + 'and the release is 1.0.0 (7); no Android package is listed.']);

  // Without the Publisher's certificate nothing in the release is installable.
  attach(['pack-app-appfair-android-material-unsigned.apk', signed]);
  await refresh(output, absent);
  assert.equal((await android()).distribution, undefined);
});
