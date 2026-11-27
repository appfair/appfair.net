// All upstream responses in these tests are synthetic registry, gallery and store fixtures.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { hasPlayListing, marketplaceFor, refresh, selectScreenshots } from './aggregate.mjs';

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
    [registryRaw + 'marketplace.yaml', { apps: {} }],
    ['https://api.appfair.cloud/v1/catalog', { apps: [] }],
    // A newer submission has landed. Its release is still pending publication.
    [registryRaw + path, { ...manifest, tag: 'v1.1.0', commit: 'd'.repeat(40) }],
    [api + registry + '/commits?' + new URLSearchParams({ sha: revision, path, per_page: '100', page: '1' }),
      [{ sha: previous }]],
    [raw + registry + '/' + previous + '/' + path, manifest],
    [api + repo + '/commits/' + tag, { sha: reviewed }],
    [source + '/releases/download/' + tag + '/storefront.json', { schema: 1, project: { version: '1.0.0' },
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
  responses.set(api + repo + '/commits/' + tag, { sha: 'e'.repeat(40) });
  await assert.rejects(refresh(directory), /no longer points at the reviewed commit/);
  assert.equal(await readFile(join(directory, 'catalog.json'), 'utf8'), before);
  assert.deepEqual((await readdir(directory)).sort(), ['catalog.json', 'media']);

  responses.set(api + repo + '/commits/' + tag, { sha: reviewed });
  responses.set(raw + registry + '/' + previous + '/' + path, { ...manifest, screenshots: false, summary: 'Registry summary' });
  responses.set(source + '/releases/download/' + tag + '/gallery.json', new Response(null, { status: 404 }));
  await refresh(directory);
  const optOut = await readFile(join(directory, 'catalog.json'), 'utf8');
  const [app] = JSON.parse(optOut).apps;
  assert.deepEqual(app.screenshots, {});
  assert.equal(app.galleryEnabled, false);
  assert.equal(app.subtitle.en, 'Registry summary');
  responses.set(source + '/releases/download/' + tag + '/gallery.json', new Response(null, { status: 503 }));
  await assert.rejects(refresh(directory), /HTTP 503/);
  assert.equal(await readFile(join(directory, 'catalog.json'), 'utf8'), optOut);
});
