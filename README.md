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

- The aggregator reads `apps/*.yaml`, `state/published.json`, and `marketplace.yaml` at one revision of the [submission registry](https://github.com/appfair/appfair-apps). A directory entry needs both a current submission file and a published record. The registry writes the record when it has released a version, which means it has signed the packages and attached them to the app’s own release. No store has a say in that, so an app is listed at its released version whether or not a store has taken it. While a new release is pending, the published tag stays visible. Its Git tag must resolve to the commit that was reviewed.
- Each published tag supplies its Day `storefront.json` and release gallery. The directory uses the publisher’s localized names, descriptions, release notes, and image order. Icons come from the reviewed commit. Thumbnails are generated from the tagged screenshot archives and checked against the gallery digests.
- The reviewed `website/site.toml` supplies the canonical app website, its base path, and any explicit locale selection. The directory uses the same Day route helpers and store badges as the generated app sites. The App Fair mark and project footer come from the pinned App Fair website theme.
- Store links require both a published distribution channel and a matching public listing in the US storefront. The record names the stores that have taken a version, apart from the release itself, so an app can be listed with no store, or for one store while another has yet to take it. The App Index applies the same rule to the store listings an app’s storefront declares. An Apple App Store or Google Play listing establishes availability. Its store rollout may have a different version from the reviewed tag.
- For alternative iOS distribution, the aggregator joins the registry’s marketplace mapping with the [live marketplace catalog](https://api.appfair.cloud/v1/catalog) by repository, Apple item ID, and bundle ID. The detail page shows the notarized package’s version separately.
- The [App Index](https://appfair.net/appindex.v1.json) is generated from each reviewed release’s storefront. The App-Fair iOS client installs entries with `platforms.ios.distribution.adp`. Their iOS version, build, and bundle ID come from the published marketplace package, which may differ from the current release. A marketplace app can appear here even without an App Store listing.
- An Android entry gets `platforms.android.distribution.apk` when the release has a package signed with the App Fair’s Android key (`publisherSigner` in `scripts/aggregate.mjs`): the one the App Fair Publisher built and attached. The registry’s record names the asset it attached, with the SHA-256 and size of the file it signed (`packages` in `state/published.json`), and the aggregator reads that asset’s signing certificate and manifest over range requests (`scripts/apk.mjs`, about 150 KB per package). The certificate is what makes the package trusted, so a maintainer’s own build is never listed whatever it is called; a Publisher-signed file that is not the one on record is listed with a warning, as between a second release of a version and the record of it. A record that names no package lists the app without one and asks the release nothing. A record from before packages were noted has no `packages`, and there the aggregator reads every `.apk` asset of the release to find the one the Publisher signed. The package must state the published version. Its application ID, version code, SDK levels, ABIs and permissions are recorded from the package itself, with the release asset’s size and SHA-256 digest and the date the registry published the version. Each phone target keeps its own screenshots, and `source.license` is the license GitHub recognizes in the repository. This is everything the [F-Droid repository](https://appfair.cloud/fdroid/repo) at appfair.cloud is derived from.

A refresh writes `.catalog/catalog.json` and content-addressed WebP images under `.catalog/media/`. It also writes the client feed to `.catalog/api/v1/apps.json` and its PNG icons to `.catalog/api/v1/icons/`. Astro emits the storefront into `dist/`.

Each app is refreshed on its own, and tried a second time when the first try fails. An app that still cannot be refreshed, because its release is malformed, its tag was moved, or a request for it did not get through, keeps the entries the last refresh gave it, and the other apps are refreshed as usual. The last listing is read from `.catalog/` when it is there and from the deployed site otherwise, which is where a workflow run finds it. An app that was not listed before is left out until its release is right. When the marketplace catalog cannot be read, only the apps the marketplace distributes are kept back. `refresh()` resolves to the problems it met, and `npm run aggregate` prints each as an error annotation and still succeeds; it fails only when the registry cannot be read or no app could be refreshed, and then the last snapshot and the previous deployment stay as they are.

The GitHub Pages workflow runs on pushes to main, manually, and on `catalog-published`, `catalog-stale` or `marketplace-updated` repository dispatches. appfair.cloud queues updates from the registry and marketplace. The Worker checks for a missing deployment after 30 minutes and reconciles hourly against the registry’s `state/published.json`. A catalog over three hours old triggers a rebuild to refresh external listings and the curated mirror. Pages retries a failed deployment once. On success the workflow sends the App Index generation time to `POST https://api.appfair.cloud/v1/deployed` with its GitHub OIDC token. The Worker queues the F-Droid refresh and retries while Pages caches catch up.

The curated F-Droid repository under `/repo/` (`fdroid/README.md`) is built in the same workflow from f-droid.org’s index. When that cannot be fetched, or the index cannot be signed, the workflow deploys the catalog with the repository the site already serves. A run that kept anything as it was, an app or that repository, deploys and then fails in its `check` job, so that someone looks.

## Spotlight

Every Astro build generates `/spotlight-sitemap.xml` for [Applebot’s marketplace crawler](https://developer.apple.com/documentation/appstoreconnectapi/building-a-searchable-catalog-for-your-marketplace-app-for-inclusion-in-spotlight). It lists one English detail page per current iOS marketplace package. Each page includes a static `MobileApplication` JSON-LD block in its head. Applebot can read it without JavaScript. The build checks the sitemap and rendered metadata against the same catalog snapshot.

The two Apple IDs and the date come from the marketplace version. The registry release can be a different version. The Worker currently reports ingestion time in `date`, so `datePublished` can precede availability by the time it took to publish the package. A cached package without a valid date or IDs is omitted with a build warning until the next successful refresh. Apps listed only in stores or on GitHub are ineligible. No region filters, ratings, or popularity scores are supplied.

After deployment, verify that `https://appfair.net/spotlight-sitemap.xml` and its pages return HTTP 200 over HTTPS. [Check the existing configuration](https://developer.apple.com/documentation/appstoreconnectapi/get-v1-apps-_id_-marketplacesearchdetail) with `GET /v1/apps/6480579814/marketplaceSearchDetail`. If none exists, [register the sitemap](https://developer.apple.com/documentation/appstoreconnectapi/post-v1-marketplacesearchdetails) once with `POST https://api.appstoreconnect.apple.com/v1/marketplaceSearchDetails` using an authorized App Store Connect token and the following body. The relationship identifies the App Fair marketplace itself.

```json
{
  "data": {
    "type": "marketplaceSearchDetails",
    "attributes": { "catalogUrl": "https://appfair.net/spotlight-sitemap.xml" },
    "relationships": { "app": { "data": { "type": "apps", "id": "6480579814" } } }
  }
}
```

If a different URL is already registered, update that search detail using its resource ID. Applebot discovers later changes through the same sitemap. The site build needs no App Store Connect credentials.

## Client feed

Apps distributed through the App Fair list the other apps on their App Fair settings page. They download `https://appfair.net/api/v1/apps.json`. Installed apps keep reading this address for years, so the feed has a versioned contract. `/catalog.json` has no schema version and changes with the website, so apps do not read it.

```json
{
  "schema": 1,
  "generated": "2026-11-27T10:00:00Z",
  "apps": [
    {
      "token": "Fleet-Reader",
      "locale": "en",
      "name": { "en": "Fleet Reader" },
      "summary": { "en": "RSS, Atom, and JSON feeds" },
      "icon": "https://appfair.net/api/v1/icons/Fleet-Reader-1785e71e2bc3c812.png",
      "page": "https://appfair.net/en/apps/Fleet-Reader/",
      "ios": { "id": "org.appfair.app.FleetReader", "store": "https://apps.apple.com/app/id6832401867" },
      "android": { "id": "org.appfair.app.FleetReader", "store": "https://play.google.com/store/apps/details?id=org.appfair.app.FleetReader" }
    }
  ],
  "announcements": [
    {
      "id": "example-2027-01",
      "title": { "en": "Example title" },
      "body": { "en": "One or two sentences of plain text." },
      "url": "https://appfair.net/",
      "platforms": ["ios", "android"],
      "from": "2027-01-01",
      "until": "2027-01-31"
    }
  ]
}
```

| Key | Value |
| --- | --- |
| `schema` | The integer `1`. |
| `generated` | The time of the refresh in UTC, as `YYYY-MM-DDThh:mm:ssZ`. |
| `apps` | The apps with at least one live store listing, in catalog order. |
| `apps[].token` | The app’s token in the submission registry. |
| `apps[].locale` | The app’s default locale. |
| `apps[].name` | App names by locale tag. The default locale is always present. |
| `apps[].summary` | One-line subtitles by locale tag. A locale without a subtitle is left out, so the map can be empty. |
| `apps[].icon` | A 128×128 PNG. The file name carries a digest of the image, so a new icon has a new URL. |
| `apps[].page` | The app’s page on appfair.net. |
| `apps[].ios` | Present only when the App Store listing is verified. `store` is the listing URL. `id` is the bundle identifier the App Store reports, and is left out when the store reports none. |
| `apps[].android` | Present only when the Google Play listing is verified. `store` is the listing URL and `id` is the package name. |
| `announcements` | Notices for the same page. The list can be empty. |
| `announcements[].id` | A unique string. |
| `announcements[].title`, `body` | Text by locale tag. `en` is always present. |
| `announcements[].url` | Optional HTTPS link. |
| `announcements[].platforms` | Optional. Limits the notice to the listed platforms among `ios`, `android`, `macos`, `windows`, `linux`, and `web`. Without it the notice applies to every platform. |
| `announcements[].from`, `until` | Optional first and last day of the notice, as `YYYY-MM-DD`. |

Locale tags are the catalog’s, such as `en`, `pt-BR`, and `zh-CN`. Every URL is absolute and uses HTTPS. GitHub Pages serves the feed and its icons with its default CORS and cache headers.

Schema 1 only ever gains optional keys, and clients ignore keys they do not know. Removing or renaming a key requires a new feed under `/api/v2/`. `/api/v1/apps.json` then stays in place for the apps that already read it.

Announcements come from `announcements.yaml`. A missing file or an empty list publishes no announcements. The refresh stops with an error when an entry repeats an `id`, lacks English `title` or `body` text, has a `url` that is not HTTPS, names an unknown platform or key, or has a date that is not a calendar day.

## Repository layout

- `scripts/aggregate.mjs` builds the catalog and the client feed. Its tests use synthetic release and registry fixtures.
- `scripts/apk.mjs` reads an Android package’s manifest and signing certificate through range requests, with no dependencies. `scripts/apk.fixture.mjs` builds the synthetic packages its tests read.
- `announcements.yaml` holds the announcements published in the client feed.
- `src/components/` contains the catalog, app detail, and shared layout. `src/strings.json` holds the UI translations. Run `npm run resources` after changing them.
- `site/public/marketplace/` supplies the marketplace certificates and license resolution page.
- The deployment also builds the independent [curated Android package repository](fdroid/README.md). Its packages do not become App Fair catalog entries.
