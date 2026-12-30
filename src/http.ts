// Small request helpers shared by the route modules.
import type { Context } from 'hono';
import { QUEUE_ROLES } from './auth';
import type { AppEnv, Role } from './env';

export const role = (c: Context<AppEnv>): Role | null => c.get('session')?.role ?? null;
export const ip = (c: Context<AppEnv>) => c.req.header('CF-Connecting-IP') || 'unknown';

export async function limited(limiter: RateLimit | undefined, key: string) {
  if (!limiter) return false;
  return !(await limiter.limit({ key })).success;
}

// Runs a side effect after the response (waitUntil). Failures are logged, never thrown.
export function defer(c: Context<AppEnv>, task: Promise<unknown>) {
  const guarded = task.catch(err => console.error('Background task failed', err));
  try {
    c.executionCtx.waitUntil(guarded);
  } catch {
    // No execution context (unit tests without one): the promise still runs.
  }
}

/** Waits for it, and has it finish when the phone is gone before that: a request without a client is stopped halfway. */
export function seeThrough<T>(c: Context<AppEnv>, task: Promise<T>): Promise<T> {
  defer(c, task.then(() => {}, () => {}));
  return task;
}

export function requireQueueRole(c: Context<AppEnv>) {
  const r = role(c);
  return r && QUEUE_ROLES.includes(r) ? r : null;
}

// JSON body or null (never throws).
export async function jsonBody<T = Record<string, unknown>>(c: Context<AppEnv>): Promise<T | null> {
  const body = await c.req.json().catch(() => null) as unknown;
  return body && typeof body === 'object' && !Array.isArray(body) ? body as T : null;
}
