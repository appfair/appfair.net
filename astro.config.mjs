import { deepStrictEqual } from 'node:assert';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'astro/config';
import { spotlightData } from './src/spotlight.mjs';

const root = (path) => fileURLToPath(new URL(path, import.meta.url));
const publicDir = root('./.site-public/');
const siteURL = 'https://appfair.net';
const feedFile = 'api/v1/apps.json';
const catalogs = ['catalog.json', 'appindex.v1.json', feedFile];
process.env.DAYSITE_PUBLIC_DIR = root('./node_modules/daysite/public/');

export default defineConfig({
  site: siteURL,
  publicDir,
  devToolbar: { enabled: false },
  integrations: [{
    name: 'catalog-public-files',
    hooks: {
      'astro:config:setup': ({ command, config }) => {
        if (command !== 'build' && command !== 'dev') return;
        if (!catalogs.every((file) => existsSync(root('./.catalog/' + file)))) {
          throw new Error('Run npm run aggregate to fetch the App Fair catalog.');
        }
        rmSync(publicDir, { recursive: true, force: true });
        mkdirSync(publicDir, { recursive: true });
        for (const [from, to] of [
          ...catalogs.map((file) => ['.catalog/' + file, file]),
          ['node_modules/daysite/public/badges', 'badges'],
          ['site/public/marketplace', 'marketplace'],
        ]) {
          cpSync(root('./' + from), publicDir + to, { recursive: true });
        }
        // Older snapshots can retain images in the local cache. Ship only the media
        // referenced by the same snapshot Astro will render.
        const { apps } = JSON.parse(readFileSync(publicDir + 'catalog.json', 'utf8'));
        mkdirSync(publicDir + 'media');
        for (const app of apps) {
          const previews = Object.values(app.screenshots).flat().map(shot => shot.url);
          for (const path of new Set([app.icon, ...previews])) {
            if (!/^\/media\/[\w-]+\.webp$/.test(path)) throw new Error('Invalid catalog media path: ' + path);
            cpSync(root('.catalog' + path), publicDir + path.slice(1));
          }
        }
        // The App Index names images of its own, by absolute URL: each platform's screenshots,
        // which no page here shows. Clients and the F-Droid repository derived from the App
        // Index fetch them from this site, so ship every one it names.
        const site = new URL(config.site).origin;
        const locations = (value) => !value || typeof value !== 'object' ? []
          : [...(typeof value.location === 'string' ? [value.location] : []), ...Object.values(value).flatMap(locations)];
        for (const location of new Set(locations(JSON.parse(readFileSync(publicDir + 'appindex.v1.json', 'utf8'))))) {
          const { origin, pathname } = new URL(location);
          if (origin !== site || !pathname.startsWith('/media/')) continue;
          if (!/^\/media\/[\w-]+\.webp$/.test(pathname)) throw new Error('Invalid App Index media path: ' + location);
          cpSync(root('.catalog' + pathname), publicDir + pathname.slice(1));
        }
        // The client feed names its icons by absolute URL. Ship the ones this snapshot lists.
        mkdirSync(publicDir + 'api/v1/icons', { recursive: true });
        for (const { icon } of JSON.parse(readFileSync(publicDir + feedFile, 'utf8')).apps) {
          const { origin, pathname } = new URL(icon);
          if (origin !== new URL(config.site).origin || !/^\/api\/v1\/icons\/[\w-]+\.png$/.test(pathname)) {
            throw new Error('Invalid client feed icon: ' + icon);
          }
          cpSync(root('.catalog' + pathname), publicDir + pathname.slice(1));
        }
      },
      // Installed apps keep opening the feed's page links. Stop the build when one has no page.
      'astro:build:done': ({ dir }) => {
        if (!existsSync(new URL('appindex.v1.json', dir))) {
          throw new Error('The built site is missing the App Index at /appindex.v1.json.');
        }
        for (const { page } of JSON.parse(readFileSync(publicDir + feedFile, 'utf8')).apps) {
          if (!existsSync(new URL('.' + new URL(page).pathname + 'index.html', dir))) {
            throw new Error('The client feed links to a page the site does not render: ' + page);
          }
        }
        // Applebot must find the package metadata in the HTML without running JavaScript.
        const sitemap = readFileSync(new URL('spotlight-sitemap.xml', dir), 'utf8');
        const { apps } = JSON.parse(readFileSync(new URL('catalog.json', dir), 'utf8'));
        const entries = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(match => match[1]);
        const expected = [];
        for (const { token, marketplace } of apps) {
          const data = spotlightData(marketplace);
          if (!data) {
            if (marketplace) console.warn(`Skipping ${token} in Spotlight because its marketplace date or IDs are missing or invalid.`);
            continue;
          }
          const path = `en/apps/${encodeURIComponent(token)}/`;
          expected.push(new URL(path, siteURL).href);
          const html = readFileSync(new URL(path + 'index.html', dir), 'utf8');
          const head = html.split('</head>', 1)[0];
          const scripts = head.matchAll(/<script\b[^>]*\btype="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g);
          const records = Array.from(scripts, match => JSON.parse(match[1])).filter(item => item['@type'] === 'MobileApplication');
          deepStrictEqual(records, [data], 'Unexpected Spotlight metadata for ' + token);
        }
        deepStrictEqual(entries.sort(), expected.sort(), 'Spotlight sitemap does not match the marketplace catalog.');
      },
    },
  }],
});
