// Worker entry point. Keep this module's exports to the default handler and Durable Object classes:
// workerd refuses to start if the entry module exports anything else (constants, helpers).
import { app, handleQueueSocket } from './app';
import { BOTTLE_PHOTO_PREFIX, handleBottlePhoto } from './bottle-photos';
import type { Env } from './env';
import { runScheduled } from './cron';
import { PHOTO_PREFIX, handlePhoto } from './photos';
import { withSecurityHeaders } from './security';
import { SONG_ART_PREFIX, handleSongArt } from './spotify';

export { QueueHub } from './hub';

export default {
  async fetch(req, env, ctx) {
    const { pathname } = new URL(req.url);
    // The WebSocket upgrade is handled outside Hono so the 101 response passes through untouched
    // (withSecurityHeaders skips 101s; its JSON refusals still get the headers).
    if (pathname === '/api/v2/queue/ws') return withSecurityHeaders(await handleQueueSocket(req, env));
    // Photos are cookie-less and cacheable: outside Hono so no CORS/auth/Vary headers apply. Cocktail photos are public,
    // bottle photos and song art need the code in their address.
    // Their own stricter CSP is kept.
    if (pathname.startsWith(PHOTO_PREFIX)) return withSecurityHeaders(await handlePhoto(req, env, ctx));
    if (pathname.startsWith(BOTTLE_PHOTO_PREFIX)) return withSecurityHeaders(await handleBottlePhoto(req, env, ctx));
    if (pathname.startsWith(SONG_ART_PREFIX)) return withSecurityHeaders(await handleSongArt(req, env, ctx));
    return app.fetch(req, env, ctx); // the app adds the headers itself (src/app.ts middleware)
  },
  // Crons (see src/cron.ts): every 5 min the POS jobs (auto-complete Ready, auto-close idle nights);
  // every 6 h the R2 photo copy is completed and pruned to the public bar; every night guests' ratings go to Bar Assistant.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runScheduled(event.cron, env)
      .then(r => console.log('cron', event.cron, JSON.stringify(r)))
      .catch(err => console.error('cron failed', event.cron, err)));
  },
} satisfies ExportedHandler<Env>;
