import type { APIRoute } from 'astro';
import { apps, catalogPath } from '../catalog.mjs';
import { spotlightData } from '../spotlight.mjs';

export const GET: APIRoute = ({ site }) => {
  const entries = apps.filter(app => spotlightData(app.marketplace)).map(app => {
    const url = new URL(catalogPath('en', app), site);
    return `  <url><loc>${url.href.replaceAll('&', '&amp;')}</loc></url>`;
  });
  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!-- Copyright The App Fair Project. SPDX-License-Identifier: CC-BY-SA-4.0 -->',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...entries,
    '</urlset>',
    '',
  ].join('\n');
  return new Response(xml, { headers: { 'Content-Type': 'application/xml; charset=utf-8' } });
};
