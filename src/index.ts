// Worker entry point. Keep this module's exports to the default handler and Durable Object classes:
// workerd refuses to start if the entry module exports anything else (constants, helpers).
import { app, handleQueueSocket } from './app';
import type { Env } from './env';
import { PHOTO_PREFIX, handlePhoto, warmPhotos } from './photos';

export { QueueHub } from './hub';

export default {
  fetch(req, env, ctx) {
    const { pathname } = new URL(req.url);
    // The WebSocket upgrade is handled outside Hono so the 101 response passes through untouched.
    if (pathname === '/api/v2/queue/ws') return handleQueueSocket(req, env);
    // Photos are public, cookie-less and cacheable: outside Hono so no CORS/auth/Vary headers apply.
    if (pathname.startsWith(PHOTO_PREFIX)) return handlePhoto(req, env, ctx);
    return app.fetch(req, env, ctx);
  },
  // Cron: keep the R2 photo copy complete and pruned to the public bar.
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(warmPhotos(env)
      .then(r => console.log('warmPhotos', JSON.stringify(r)))
      .catch(err => console.error('warmPhotos failed', err)));
  },
} satisfies ExportedHandler<Env>;
