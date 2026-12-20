// POS v2 side effects: realtime events on the QueueHub, ntfy per round, Web Push to the tab's devices.
// Fire-and-forget like notify.ts: callers hand the promise to waitUntil; failures are only logged.
import type { Env } from './env';
import { broadcast, vapidKeys } from './notify';
import type { BarState, CustomSpec, Item, ItemRow, Round } from './pos';
import { parseCustom } from './pos';
import { type PushTarget, sendPush } from './webpush';

// queue.refresh carries no data: clients refetch (they treat any unknown event that way too).
export type PosEventType = 'round.created' | 'item.updated' | 'round.updated' | 'bar.updated' | 'tab.updated' | 'queue.refresh';

export function posEvent(type: PosEventType, data: Record<string, unknown>) {
  return { type, ...data, at: new Date().toISOString() };
}

export const emit = (env: Env, type: PosEventType, data: Record<string, unknown>) => broadcast(env, posEvent(type, data));

// "Custom (gin, smoky, strong)"
export function customSummary(c: CustomSpec | null): string {
  if (!c) return 'Custom';
  const parts = [
    c.no_alcohol ? 'no alcohol' : null,
    c.bartenders_choice ? "bartender's choice" : null,
    c.base && c.base !== 'none' ? c.base : null,
    ...c.vibes,
    c.strength && c.strength !== 'normal' ? c.strength : null,
  ].filter(Boolean);
  return parts.length ? `Custom (${parts.join(', ')})` : 'Custom';
}

// "Mike #K7QD: 2x Paloma, Custom (smoky, strong)"
export function ntfyRoundMessage(round: Round): string {
  const counts = new Map<string, number>();
  const order: string[] = [];
  for (const i of round.items) {
    const label = i.type === 'custom' ? customSummary(i.custom) : i.cocktail_name;
    if (!counts.has(label)) order.push(label);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const drinks = order.map(l => (counts.get(l)! > 1 ? `${counts.get(l)}x ${l}` : l)).join(', ');
  const extras = round.items
    .flatMap(i => [i.custom?.avoid ? `avoid: ${i.custom.avoid}` : '', i.notes ? `note: ${i.notes}` : ''])
    .filter(Boolean);
  return `${round.tab.name} #${round.tab.code}: ${drinks}${extras.length ? `\n${extras.join('\n')}` : ''}`;
}

export async function ntfyRound(env: Env, round: Round): Promise<void> {
  if (!env.NTFY_URL) return;
  const custom = round.items.some(i => i.type === 'custom');
  // Header values must be ASCII; guest text only goes in the body.
  const headers: Record<string, string> = {
    Title: custom ? 'New round - custom request' : 'New round',
    Priority: custom ? 'high' : 'default',
    Tags: custom ? 'cocktail,sparkles' : 'cocktail',
    'Content-Type': 'text/plain; charset=utf-8',
  };
  if (env.NTFY_TOKEN) headers.Authorization = `Bearer ${env.NTFY_TOKEN}`;
  try {
    const r = await fetch(env.NTFY_URL, { method: 'POST', headers, body: ntfyRoundMessage(round) });
    if (!r.ok) console.error('ntfy failed', r.status);
  } catch (err) {
    console.error('ntfy failed', err);
  }
}

export const ITEM_PUSH_STATUSES = ['ready', 'declined', 'needs_reply', 'cancelled'];
export const BAR_CLOSED_PUSH = "Bar closed - sorry, that one didn't get made";

export function drinkName(i: Pick<ItemRow | Item, 'made_name' | 'cocktail_name' | 'type'>): string {
  return i.made_name || (i.type === 'custom' ? 'Your custom drink' : i.cocktail_name);
}

// The JSON a guest's service worker receives for a POS v2 item.
export function itemPushPayload(item: ItemRow, question: string | null) {
  const name = drinkName(item);
  const byStatus: Record<string, { title: string; body: string }> = {
    ready: { title: 'Your drink is ready', body: `${name} is ready at the bar` },
    declined: { title: 'Drink declined', body: `${name}${item.status_reason ? `: ${item.status_reason}` : ' could not be made'}` },
    needs_reply: { title: 'The bartender has a question', body: question ?? `About your ${name}` },
    cancelled: item.status_reason === 'Bar closed'
      ? { title: `${name} was cancelled`, body: BAR_CLOSED_PUSH }
      : { title: 'Drink cancelled', body: `${name}${item.status_reason ? `: ${item.status_reason}` : ' was cancelled by the bar'}` },
  };
  const text = byStatus[item.status] ?? { title: 'Drink update', body: name };
  return {
    type: 'item.status',
    ...text,
    url: '/orders',
    item: {
      id: item.id,
      round_id: item.round_id,
      status: item.status,
      status_reason: item.status_reason,
      cocktail_name: item.cocktail_name,
      made_name: item.made_name,
      custom: item.type === 'custom' ? parseCustom(item.custom) : null,
    },
  };
}

// Live subscriptions bound to a tab. Banned tabs get no pushes.
async function tabSubscriptions(env: Env, tabId: string) {
  return (await env.DB.prepare(
    `SELECT s.endpoint, s.p256dh, s.auth FROM push_subscriptions s JOIN tabs t ON t.id = s.tab_id
     WHERE s.tab_id = ? AND s.expires_at > ? AND t.banned = 0`,
  ).bind(tabId, Math.floor(Date.now() / 1000)).all<PushTarget>()).results;
}

// Pushes an item's new status to every live subscription bound to its tab.
export async function pushItemStatus(env: Env, item: ItemRow, question: string | null = null): Promise<void> {
  const keys = vapidKeys(env);
  if (!keys || !ITEM_PUSH_STATUSES.includes(item.status)) return;
  await sendToTab(env, keys, item.tab_id, itemPushPayload(item, question), item.id);
}

// Closing the bar cancelled these items: one push per tab (the newest item), not one per drink.
export async function pushBarClosed(env: Env, items: { id: string; tab_id: string }[]): Promise<void> {
  const keys = vapidKeys(env);
  if (!keys || !items.length) return;
  const byTab = new Map<string, string[]>();
  for (const i of items) byTab.set(i.tab_id, [...(byTab.get(i.tab_id) ?? []), i.id]);
  await Promise.all([...byTab].slice(0, 200).map(async ([tabId, ids]) => {
    const item = await env.DB.prepare('SELECT * FROM items WHERE id = ?').bind(ids[ids.length - 1]).first<ItemRow>();
    if (!item || item.status !== 'cancelled') return;
    const payload = itemPushPayload(item, null);
    if (ids.length > 1) {
      payload.title = `${ids.length} drinks were cancelled`;
      payload.body = "Bar closed - sorry, those didn't get made";
    }
    await sendToTab(env, keys, tabId, payload, `closed-${tabId}`);
  }));
}

async function sendToTab(env: Env, keys: NonNullable<ReturnType<typeof vapidKeys>>, tabId: string, payload: object, topic: string) {
  const subs = await tabSubscriptions(env, tabId);
  await Promise.all(subs.map(async sub => {
    try {
      const r = await sendPush(sub, payload, keys, { ttl: 1800, urgency: 'high', topic });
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

export const barEvent = (env: Env, bar: BarState) => emit(env, 'bar.updated', { bar });
