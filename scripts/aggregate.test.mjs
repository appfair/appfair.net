// All upstream responses in these tests are synthetic registry, gallery and store fixtures.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { hasPlayListing, marketplaceFor, refresh, selectScreenshots, validateAnnouncements } from './aggregate.mjs';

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
      shortVersion: '0.9.0', bundleVersion: '7', minimumSystemVersion: '18.0',
      size: 1024, requiredDeviceCapabilities: ['arm64'], ageRatingRank: 0 }] }],
    // A newer submission has landed. Its release is still pending publication.
    [registryRaw + path, { ...manifest, tag: 'v1.1.0', commit: 'd'.repeat(40) }],
    [api + registry + '/commits?' + new URLSearchParams({ sha: revision, path, per_page: '100', page: '1' }),
      [{ sha: previous }]],
    [raw + registry + '/' + previous + '/' + path, manifest],
    [api + repo + '/commits/' + tag, { sha: reviewed }],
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
  const [{ platforms: { ios, android }, title }] = index.apps;
  assert.equal(title.en, 'Test App');
  assert.equal(ios.bundleIdentifier, 'example.installed');
  assert.equal(ios.version, '0.9.0');
  assert.equal(ios.buildNumber, '7');
  assert.equal(ios.minimumSystemVersion, '18.0');
  assert.deepEqual(ios.distribution.adp, { appleItemId: '123', appleVersionId: '456',
    url: 'https://packages.example.test/123/', size: 1024, requiredDeviceCapabilities: ['arm64'], ageRatingRank: 0 });
  assert.equal(ios.assets.icon.location, new URL(apps[0].icon, 'https://appfair.net/').href);
  assert.equal(android.applicationId, 'example.project');
  assert.equal(android.version, '1.0.0');
  responses.set(api + repo + '/commits/' + tag, { sha: 'e'.repeat(40) });
  await assert.rejects(refresh(directory), /no longer points at the reviewed commit/);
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
  assert.equal(JSON.parse(await readFile(indexFile, 'utf8')).apps[0].platforms.ios.distribution, undefined);
  assert.deepEqual(app.screenshots, {});
  assert.equal(app.galleryEnabled, false);
  assert.equal(app.subtitle.en, 'Registry summary');
  responses.set(source + '/releases/download/' + tag + '/gallery.json', new Response(null, { status: 503 }));
  await assert.rejects(refresh(directory), /HTTP 503/);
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
    responses.set(assets + 'storefront.json', { schema: 1, ...storefront,
      project: { version: '1.0.0', store: { 'apple-app-id': item, 'google-play-id': id } } });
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
