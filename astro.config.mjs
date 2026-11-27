import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'astro/config';

const root = (path) => fileURLToPath(new URL(path, import.meta.url));
const publicDir = root('./.site-public/');
process.env.DAYSITE_PUBLIC_DIR = root('./node_modules/daysite/public/');

export default defineConfig({
  site: 'https://appfair.net',
  publicDir,
  devToolbar: { enabled: false },
  integrations: [{
    name: 'catalog-public-files',
    hooks: {
      'astro:config:setup': ({ command }) => {
        if (command !== 'build' && command !== 'dev') return;
        if (!existsSync(root('./.catalog/catalog.json'))) {
          throw new Error('Run npm run aggregate to fetch the App Fair catalog.');
        }
        rmSync(publicDir, { recursive: true, force: true });
        mkdirSync(publicDir, { recursive: true });
        for (const [from, to] of [
          ['.catalog/catalog.json', 'catalog.json'],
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
      },
    },
  }],
});
