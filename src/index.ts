// Worker entry point. Keep this module's exports to the default handler and Durable Object classes:
// workerd refuses to start if the entry module exports anything else (constants, helpers).
import { app, handleQueueSocket } from './app';
import type { Env } from './env';

export { QueueHub } from './hub';

export default {
  fetch(req, env, ctx) {
    // The WebSocket upgrade is handled outside Hono so the 101 response passes through untouched.
    if (new URL(req.url).pathname === '/api/v2/queue/ws') return handleQueueSocket(req, env);
    return app.fetch(req, env, ctx);
  },
} satisfies ExportedHandler<Env>;
