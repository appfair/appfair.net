# App Fair catalog

appfair.net is the public directory of apps distributed through the App Fair. Visitors can browse in 13 languages, view release screenshots, open an app’s own Day website, and follow verified store listings. The machine-readable directory is available at `/catalog.json`. The English catalog lives at `/`, other languages at `/{locale}/`, and each app at `/{locale}/apps/{token}/`.

## Build locally

Use Node.js 24 or later, npm, and a tar implementation with xz support. Run these commands from this checkout.

```sh
npm ci
npm test
npm run build
npm run preview -- --host localhost --port 4334
```

Open <http://localhost:4334/>. On systems where Sharp detects a separately installed libvips, use `SHARP_IGNORE_GLOBAL_LIBVIPS=1 npm ci` to select the packaged binary.

The build fetches the current registry and release assets over HTTPS. An optional `GITHUB_TOKEN` raises the GitHub API rate limit. After the first successful refresh, `npm run dev` serves the current snapshot with hot reload, and `npm run render` rebuilds the static pages offline. Run `npm run aggregate` to update the snapshot before starting either command.

## Where the data comes from

- The aggregator reads `apps/*.yaml`, `state/published.json`, and `marketplace.yaml` at one revision of the [submission registry](https://github.com/appfair/appfair-apps). A directory entry needs both a current submission file and a published record. While a new release is pending, the published tag stays visible. Its Git tag must resolve to the commit that was reviewed.
- Each published tag supplies its Day `storefront.json` and release gallery. The directory uses the publisher’s localized names, descriptions, release notes, and image order. Icons come from the reviewed commit. Thumbnails are generated from the tagged screenshot archives and checked against the gallery digests.
- The reviewed `website/site.toml` supplies the canonical app website, its base path, and any explicit locale selection. The directory uses the same Day route helpers and store badges as the generated app sites. The App Fair mark and project footer come from the pinned App Fair website theme.
- Store links require both a published distribution channel and a matching public listing in the US storefront. An Apple App Store or Google Play listing establishes availability. Its store rollout may have a different version from the reviewed tag.
- For alternative iOS distribution, the aggregator joins the registry’s marketplace mapping with the [live marketplace catalog](https://api.appfair.cloud/v1/catalog) by repository, Apple item ID, and bundle ID. The detail page shows the notarized package’s version separately.

A complete refresh writes `.catalog/catalog.json` and content-addressed WebP images under `.catalog/media/`. Failed refreshes leave the last complete snapshot available. Astro emits the storefront into `dist/`. The GitHub Pages workflow runs hourly, on pushes to main, manually, and on `catalog-published` or `marketplace-updated` repository dispatches. A failed build leaves the previous deployment in place.

## Repository layout

- `scripts/aggregate.mjs` builds the catalog. Its tests use synthetic release and registry fixtures.
- `src/components/` contains the catalog, app detail, and shared layout. `src/strings.json` holds the UI translations. Run `npm run resources` after changing them.
- `site/public/marketplace/` supplies the marketplace certificates and license resolution page.
- The deployment also builds the independent [curated Android package repository](fdroid/README.md). Its packages do not become App Fair catalog entries.
