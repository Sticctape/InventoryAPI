// Side effects of queue changes: realtime broadcast, ntfy alert, Web Push.
// Everything here is fire-and-forget: callers hand the promise to waitUntil and a failure
// is logged, never surfaced to the guest or bartender.
import type { Env } from './env';
import { type OrderRow, publicOrder } from './orders';
import { type PushTarget, type VapidKeys, sendPush } from './webpush';

export type QueueEventType = 'order.created' | 'order.updated' | 'bar.opened' | 'bar.closed';

export interface QueueEvent {
  type: QueueEventType;
  order?: ReturnType<typeof publicOrder>;
  at: string;
}

export function queueEvent(type: QueueEventType, order?: OrderRow | null): QueueEvent {
  return { type, ...(order ? { order: publicOrder(order) } : {}), at: new Date().toISOString() };
}

export const HUB_NAME = 'bar';

export function hubStub(env: Env) {
  if (!env.QUEUE_HUB) return null;
  return env.QUEUE_HUB.get(env.QUEUE_HUB.idFromName(HUB_NAME));
}

export async function broadcast(env: Env, event: QueueEvent | { type: string; at: string }): Promise<void> {
  const hub = hubStub(env);
  if (!hub) return;
  try {
    const r = await hub.fetch('https://queue-hub/broadcast', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(event),
    });
    if (!r.ok) console.error('Queue broadcast failed', r.status);
  } catch (err) {
    console.error('Queue broadcast failed', err);
  }
}

export function ntfyMessage(order: OrderRow): string {
  return `${order.guest_name}: ${order.qty}x ${order.cocktail_name}${order.notes ? ` - ${order.notes}` : ''}`;
}

export async function ntfyNewOrder(env: Env, order: OrderRow): Promise<void> {
  if (!env.NTFY_URL) return;
  const headers: Record<string, string> = {
    Title: 'New order',
    Priority: 'high',
    Tags: 'cocktail',
    'Content-Type': 'text/plain; charset=utf-8',
  };
  if (env.NTFY_TOKEN) headers.Authorization = `Bearer ${env.NTFY_TOKEN}`;
  try {
    const r = await fetch(env.NTFY_URL, { method: 'POST', headers, body: ntfyMessage(order) });
    if (!r.ok) console.error('ntfy failed', r.status);
  } catch (err) {
    console.error('ntfy failed', err);
  }
}

export function vapidKeys(env: Env): VapidKeys | null {
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY || !env.VAPID_SUBJECT) return null;
  return { publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY, subject: env.VAPID_SUBJECT };
}

export const PUSH_STATUSES = ['Ready', 'Declined'];

// The JSON a guest's service worker receives (see README, "Web Push payload").
export function pushPayload(order: OrderRow) {
  const ready = order.status === 'Ready';
  return {
    type: 'order.status',
    title: ready ? 'Your drink is ready' : 'Order declined',
    body: ready
      ? `${order.qty}x ${order.cocktail_name} is ready at the bar`
      : `${order.qty}x ${order.cocktail_name}${order.status_reason ? `: ${order.status_reason}` : ' could not be made'}`,
    order: {
      id: order.id,
      status: order.status,
      status_reason: order.status_reason,
      cocktail_name: order.cocktail_name,
      qty: order.qty,
    },
  };
}

// Push the order's new status to every live subscription of the guest who placed it.
// Subscriptions the push service reports gone (404/410) are deleted.
export async function pushOrderStatus(env: Env, order: OrderRow): Promise<void> {
  const keys = vapidKeys(env);
  if (!keys || !PUSH_STATUSES.includes(order.status)) return;
  const now = Math.floor(Date.now() / 1000);
  const subs = (await env.DB.prepare(
    'SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE session_hash = ? AND expires_at > ?',
  ).bind(order.session_hash, now).all<PushTarget>()).results;
  const payload = pushPayload(order);
  await Promise.all(subs.map(async sub => {
    try {
      const r = await sendPush(sub, payload, keys, { ttl: 1800, urgency: 'high', topic: order.id });
      if (r.status === 404 || r.status === 410) {
        await env.DB.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').bind(sub.endpoint).run();
      } else if (!r.ok) {
        console.error('Push failed', r.status, new URL(sub.endpoint).host);
      }
    } catch (err) {
      console.error('Push failed', err);
    }
  }));
}
