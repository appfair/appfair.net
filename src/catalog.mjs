import { appPageHref, galleryHref, localeIndexHref } from 'daysite/routes';
import catalog from '../.site-public/catalog.json';

export const apps = catalog.apps;

export function catalogPath(locale, app) {
  if (app) return appPageHref(locale, app.token);
  return locale === 'en' ? '/' : localeIndexHref(locale);
}

// Resolve a publication's own locale before falling back to its declared default.
export function matchingLocale(available, requested, fallback) {
  for (const code of [requested, fallback]) {
    if (!code) continue;
    const exact = available.find(key => key.toLowerCase() === code.toLowerCase());
    if (exact) return exact;
    const language = code.split('-')[0].toLowerCase();
    const related = available.find(key => key.toLowerCase().split('-')[0] === language);
    if (related) return related;
  }
  return available[0];
}

export function listing(app, locale) {
  function read(field) {
    const map = app[field];
    if (!map) return;
    return map[matchingLocale(Object.keys(map), locale, app.defaultLocale)];
  }
  const siteLocale = matchingLocale(app.siteLocales, locale, app.defaultLocale);
  const appUrl = (path) => new URL(path.replace(/^\//, ''), app.website).href;
  return {
    title: read('title') || app.token,
    subtitle: read('subtitle'),
    description: read('description'),
    notes: read('releaseNotes'),
    shots: read('screenshots') ?? [],
    website: siteLocale ? appUrl(localeIndexHref(siteLocale)) : app.website,
    gallery: siteLocale && app.galleryEnabled !== false ? appUrl(galleryHref(siteLocale)) : undefined,
  };
}

export function accent(app) {
  return /^#[0-9a-f]{6}$/i.test(app.accent ?? '') ? app.accent : '#537396';
}
