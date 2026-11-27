import { res } from 'appfair-appsite/src/generated/resources.mjs';

export function GET() {
  return new Response(res.vectors.app_fair_logo(), { headers: { 'Content-Type': 'image/svg+xml' } });
}
