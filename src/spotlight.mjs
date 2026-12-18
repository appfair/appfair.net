// Applebot indexes the current installable iOS version on one page per app.
// A cached listing from an older refresh may lack the marketplace timestamp.
export function spotlightData(marketplace) {
  if (!marketplace) return;
  const { appleItemId, appleVersionId, date } = marketplace;
  if (![appleItemId, appleVersionId].every(id => typeof id === 'string' && /^[1-9]\d*$/.test(id))) return;
  if (typeof date !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(date)) return;
  const datePublished = date.replace(/\.\d+Z$/, 'Z');
  const time = Date.parse(datePublished);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== datePublished.replace('Z', '.000Z')) return;

  return {
    '@context': 'https://schema.org/',
    '@type': 'MobileApplication',
    datePublished,
    supportingData: {
      '@type': 'DataFeed',
      dataFeedElement: Object.entries({ appleItemId, appleVersionId }).map(([key, value]) => ({
        '@type': 'PropertyValue',
        name: 'com.apple.alternativeDistribution.search.' + key,
        value,
      })),
    },
  };
}
