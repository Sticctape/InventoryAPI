// Limits on the owner's phone alerts for new rounds.
//
// A round is in the queue the moment it is created, and nothing here touches that. This file only decides
// whether the phone buzzes for it right now. Without limits, one guest who keeps ordering (cancel and order
// again, or a new tab every time) can buzz the phone hundreds of times an hour and use up ntfy.sh's daily
// allowance: 250 messages for the home connection, which the backup alerts share. After that, real alerts
// are lost.
//
// A round's alert goes out at once unless one of these says no (numbers in ALERT_LIMITS):
//   - its tab had 3 alerts in the last 10 minutes, or 8 in the last hour
//   - tabs the bar has not served yet had 36 alerts between them in the last hour, or 90 in the last day. Tabs
//     are free to make, so this is what stops a new tab for every round; guests the bar has served are not held
//     to it
//   - the kiosks had that many between them. Every order there is a new tab, so they get an allowance of their own:
//     neither a busy tablet nor new tabs on phones can use up the other's
//   - 12 round alerts went out in the last 5 minutes
//   - the day's budget: after 165 alerts in 24 hours one per 4.5 minutes, after 215 one per hour. That is at
//     most about 230 a day whatever happens
// A round that is held back is remembered (held_rounds) and named in the next alert that does go out ("Also
// waiting: ...") or in a digest from the 5-minute cron, as long as nobody at the bar has touched it yet. One
// alert names as many tabs as fit, guests the bar has served first; the rest stay on the list for the next one.
// So the phone hears about every round that needs someone, in fewer messages.
//
// A round whose alert does go out is on that list too, claimed by its alert, until the alert was handed over. So
// it is named later if ntfy is down, however long that takes, or if the Worker is cut off.
//
// Each decision is one INSERT ... SELECT ... WHERE, so rounds arriving together cannot slip past a limit. If
// the bookkeeping fails or hangs (migration 0016 missing, D1 trouble) the alert goes out as before.
import { type Handover, type OwnerAlert, sendOwnerAlert, tryOwnerAlert } from './alerts';
import type { Env } from './env';
import { servedSql } from './served';

const MIN = 60_000;
export const ALERT_LIMITS = {
  tabMax: 3, tabWindowMs: 10 * MIN,
  tabHourMax: 8, newcomerHourMax: 36, hourMs: 60 * MIN,
  burstMax: 12, burstWindowMs: 5 * MIN,
  dayMs: 24 * 60 * MIN,
  newcomerDayMax: 90,
  daySoft: 165, softGapMs: 4.5 * MIN,       // a little under the cron's 5 minutes, so no run is missed
  dayHard: 215, hardGapMs: 60 * MIN,
  heldMaxAgeMs: 6 * 60 * MIN,               // an older held round is forgotten: the night has moved on
  claimMs: 90_000,                          // longer than sending an alert can take (alerts.ts: about 22 s)
  unsureMs: 10 * MIN,                       // no answer from ntfy: it may have rung, so wait before naming the rounds again
  claimMax: 500,                            // held rounds looked at for one alert, so a flood stays cheap to read
  messageBytes: 3800,                       // ntfy turns more than 4096 into an attachment; the homelab refuses 4000
  planMs: 3000,                             // how long an alert waits for this bookkeeping
};

export const alertLimitsOn = (env: Env) => (env.ALERT_LIMITS ?? '').trim().toLowerCase() !== 'off';

// owner_alerts.newcomer says whose allowance an alert counts toward: 0 = a guest the bar has served, held to none;
// 1 = tabs it has not served yet; 2 = the kiosks. `tab` is a numbered parameter.
const isKiosk = (tab: string) => `EXISTS (SELECT 1 FROM tabs k WHERE k.id = ${tab} AND k.kiosk = 1)`;

// Takes an alert slot if the limits allow one right now. Returns its owner_alerts id, or null.
// tabId null = a digest: it answers only to the day's budget, because it is what reports the rounds the other
// limits held back, and the cron sends at most one per run.
async function takeSlot(env: Env, tabId: string | null, now: number): Promise<number | null> {
  const L = ALERT_LIMITS;
  const { results } = await env.DB.prepare(
    `INSERT INTO owner_alerts (kind, tab_id, newcomer, at)
     SELECT CASE WHEN ?1 IS NULL THEN 'digest' ELSE 'round' END, ?1, t.newcomer, ?2
     FROM (SELECT CASE WHEN ?1 IS NULL THEN 0 WHEN ${isKiosk('?1')} THEN 2 ELSE NOT ${servedSql('?1')} END AS newcomer) t
     WHERE (?1 IS NULL OR (
             (SELECT COUNT(*) FROM owner_alerts WHERE tab_id = ?1 AND at > ?3) < ?4
         AND (SELECT COUNT(*) FROM owner_alerts WHERE tab_id = ?1 AND at > ?5) < ?6
         AND (t.newcomer = 0 OR (
               (SELECT COUNT(*) FROM owner_alerts WHERE newcomer = t.newcomer AND at > ?5) < ?7
           AND (SELECT COUNT(*) FROM owner_alerts WHERE newcomer = t.newcomer AND at > ?10) < ?15))
         AND (SELECT COUNT(*) FROM owner_alerts WHERE kind = 'round' AND at > ?8) < ?9))
       AND ((SELECT COUNT(*) FROM owner_alerts WHERE at > ?10) < ?11
         OR ((SELECT COUNT(*) FROM owner_alerts WHERE at > ?10) < ?12
             AND NOT EXISTS (SELECT 1 FROM owner_alerts WHERE at > ?13))
         OR NOT EXISTS (SELECT 1 FROM owner_alerts WHERE at > ?14))
     RETURNING id`,
  ).bind(tabId, now, now - L.tabWindowMs, L.tabMax, now - L.hourMs, L.tabHourMax, L.newcomerHourMax,
    now - L.burstWindowMs, L.burstMax, now - L.dayMs, L.daySoft, L.dayHard, now - L.softGapMs, now - L.hardGapMs,
    L.newcomerDayMax,
  ).all<{ id: number }>();
  return results[0]?.id ?? null;
}

export interface Waiting { name: string; code: string; custom: boolean; rounds: string[] }

// Rounds on the list that one alert is about to name. They stay there, claimed, until settle() says the alert was
// handed over: if the Worker is cut off before that, the claim runs out and the next alert or cron run names them.
interface Claim {
  text: string; rounds: number; waiting: number; custom: boolean; today: number;
  settle: (result: Handover) => Promise<void>;
}

// Puts a round on the list, already claimed when it has an alert of its own on the way. Kiosk rounds are named with
// those of guests the bar has served, ahead of new tabs.
const remember = (env: Env, round: { id: string; tab: { id: string } }, now: number, claim: string | null) => env.DB.prepare(
  `INSERT OR IGNORE INTO held_rounds (round_id, newcomer, at, claim, claimed_at)
   SELECT ?1, NOT (${isKiosk('?2')} OR ${servedSql('?2')}), ?3, ?4, CASE WHEN ?4 IS NULL THEN NULL ELSE ?3 END`,
).bind(round.id, round.tab.id, now, claim);

// Claims held rounds and words as many of them as fit in `room` bytes. A round needs naming only while one of its
// drinks is still "received" (nobody at the bar touched it and the guest did not cancel it) and its tab is not
// banned; the others go off the list unnamed. The claim is one transaction, so two callers never get the same
// round. `own` is the round the alert is about: on the list with the others, but not in their text. `today` is
// how many alerts went out in the last day. `slot` is the alert's owner_alerts id.
async function claimHeld(env: Env, now: number, room: number, slot: number | null, own?: { id: string; tab: { id: string } }): Promise<Claim> {
  const L = ALERT_LIMITS;
  const token = crypto.randomUUID();
  // The + keeps SQLite on the index by round: by status it would read every open drink for every held round.
  const untouched = `SELECT 1 FROM items i WHERE i.round_id = h.round_id AND +i.status = 'received'`;
  const [held, sent] = (await env.DB.batch([
    ...(own ? [remember(env, own, now, token)] : []),
    env.DB.prepare(
      `UPDATE held_rounds SET claim = ?1, claimed_at = ?2 WHERE round_id IN (
         SELECT round_id FROM held_rounds WHERE claimed_at IS NULL OR claimed_at <= ?3 ORDER BY newcomer, at LIMIT ?4)`,
    ).bind(token, now, now - L.claimMs, L.claimMax),
    env.DB.prepare(
      `SELECT h.round_id AS round, t.id AS tab, t.name AS name, t.code AS code, EXISTS (${untouched} AND i.type = 'custom') AS custom
       FROM held_rounds h JOIN rounds r ON r.id = h.round_id JOIN tabs t ON t.id = r.tab_id
       WHERE h.claim = ?1 AND h.round_id IS NOT ?2 AND t.banned = 0 AND EXISTS (${untouched})
       ORDER BY h.newcomer, h.at`,
    ).bind(token, own?.id ?? null),
    env.DB.prepare('SELECT COUNT(*) AS n FROM owner_alerts WHERE at > ?').bind(now - L.dayMs),
  ])).slice(-2);
  const tabs = new Map<string, Waiting>();
  for (const r of (held?.results ?? []) as { round: string; tab: string; name: string; code: string; custom: number }[]) {
    const w = tabs.get(r.tab) ?? { name: r.name, code: r.code, custom: false, rounds: [] };
    w.rounds.push(r.round);
    w.custom ||= !!r.custom;
    tabs.set(r.tab, w);
  }
  const { text, named, left } = waitingText([...tabs.values()], room);
  if (left.length) {
    await env.DB.prepare('UPDATE held_rounds SET claim = NULL, claimed_at = NULL WHERE claim = ?1 AND round_id IN (SELECT value FROM json_each(?2))')
      .bind(token, JSON.stringify(left.flatMap(w => w.rounds))).run();
  }
  return {
    text,
    rounds: countRounds(named),
    waiting: countRounds(named) + countRounds(left),
    custom: named.some(w => w.custom),
    today: (sent?.results as { n: number }[] | undefined)?.[0]?.n ?? 0,
    settle: async result => {
      if (result === 'sent') {
        await env.DB.prepare('DELETE FROM held_rounds WHERE claim = ?').bind(token).run();
        return;
      }
      // Refused: the phone did not ring, so this was no alert, and the next cron run may try again.
      const again = Date.now() + (result === 'unsure' ? L.unsureMs : 0);
      await env.DB.batch([
        env.DB.prepare('UPDATE held_rounds SET claimed_at = ? WHERE claim = ?').bind(again - L.claimMs, token),
        ...(result === 'refused' ? [env.DB.prepare('DELETE FROM owner_alerts WHERE id = ?').bind(slot)] : []),
      ]);
    },
  };
}

const countRounds = (tabs: Waiting[]) => tabs.reduce((n, w) => n + w.rounds.length, 0);
const bytes = (s: string) => new TextEncoder().encode(s).length;

/** "Ann #2B4X (2 rounds), Bob #9KQ2 and 3 more tabs": as many tabs as fit in `room` bytes, and which were left out. */
export function waitingText(tabs: Waiting[], room: number): { text: string; named: Waiting[]; left: Waiting[] } {
  const tail = (n: number) => (n > 0 ? ` and ${n} more tab${n === 1 ? '' : 's'}` : '');
  const parts: string[] = [];
  let used = 0;
  for (const w of tabs) {
    const part = `${w.name} #${w.code}${w.rounds.length > 1 ? ` (${w.rounds.length} rounds)` : ''}`;
    const size = bytes(part) + (parts.length ? 2 : 0);
    if (used + size + bytes(tail(tabs.length - parts.length - 1)) > room) break;
    parts.push(part);
    used += size;
  }
  const n = parts.length;
  return { text: n ? parts.join(', ') + tail(tabs.length - n) : '', named: tabs.slice(0, n), left: tabs.slice(n) };
}

// Once the day's budget slows alerts down, every alert says so: a quiet phone no longer means a quiet bar.
const slowNote = (today: number) => (today > ALERT_LIMITS.daySoft
  ? [`${today} phone alerts in the last day, so now about one ${today >= ALERT_LIMITS.dayHard ? 'an hour' : 'every 5 minutes'}. Every order is in the queue.`] : []);
const SLOW_NOTE_BYTES = 120;

function withLines(alert: OwnerAlert, lines: string[], custom: boolean): OwnerAlert {
  return { ...alert, message: lines.join('\n'), priority: custom ? 'high' : alert.priority };
}

type Plan = { alert: OwnerAlert; claim: Claim } | 'held';

async function planRoundAlert(env: Env, round: { id: string; tab: { id: string } }, alert: OwnerAlert): Promise<Plan> {
  const now = Date.now();
  const slot = await takeSlot(env, round.tab.id, now);
  if (slot === null) {
    await remember(env, round, now, null).run();
    return 'held';
  }
  const label = 'Also waiting: ';
  const room = ALERT_LIMITS.messageBytes - bytes(alert.message) - label.length - SLOW_NOTE_BYTES;
  const claim = await claimHeld(env, now, room, slot, round);
  const lines = [alert.message, ...(claim.text ? [label + claim.text] : []), ...slowNote(claim.today)];
  return { alert: withLines(alert, lines, claim.custom), claim };
}

const inTime = <T>(work: Promise<T>, ms: number) => new Promise<T>((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`No answer in ${ms} ms`)), ms);
  work.then(resolve, reject).finally(() => clearTimeout(timer));
});

/** The phone alert for one new round: sent now, or held back and named in a later alert. */
export async function sendRoundAlert(env: Env, round: { id: string; tab: { id: string } }, alert: OwnerAlert): Promise<void> {
  if (!env.NTFY_URL) return;
  if (!alertLimitsOn(env)) return void await sendOwnerAlert(env, alert);
  let plan: Plan | null = null;
  try {
    plan = await inTime(planRoundAlert(env, round, alert), ALERT_LIMITS.planMs);
  } catch (err) {
    console.error('Alert limits failed, sending the alert anyway', err);
  }
  if (plan === 'held') return;
  if (plan) await plan.claim.settle(await sendOwnerAlert(env, plan.alert, false));
  else await sendOwnerAlert(env, alert);
}

/**
 * Cron: one alert for the rounds that were held back and still need someone. Returns how many it named. With no
 * slot free they stay on the list for the next round's alert or the next run.
 */
export async function flushHeldRounds(env: Env): Promise<number> {
  if (!env.NTFY_URL) return 0;
  const now = Date.now();
  const due = await env.DB.prepare('SELECT 1 AS x FROM held_rounds WHERE claimed_at IS NULL OR claimed_at <= ? LIMIT 1')
    .bind(now - ALERT_LIMITS.claimMs).first();
  if (!due) return 0;
  // Limits switched off while rounds were still held: name them once, count nothing.
  const slot = alertLimitsOn(env) ? await takeSlot(env, null, now) : null;
  if (slot === null && alertLimitsOn(env)) return 0;
  const release = async () => {
    if (slot !== null) await env.DB.prepare('DELETE FROM owner_alerts WHERE id = ?').bind(slot).run();
  };
  const title = 'More rounds waiting';
  const intro = (n: number) => `${n} round${n === 1 ? '' : 's'} came in while phone alerts were held back:`;
  let claim: Claim;
  try {
    claim = await claimHeld(env, now, ALERT_LIMITS.messageBytes - bytes(intro(9999)) - SLOW_NOTE_BYTES, slot);
  } catch (err) {
    await release();                        // still on the list: a later run tries again
    throw err;
  }
  if (!claim.waiting) {
    await claim.settle('sent');             // all of them were taken care of in the meantime
    await release();
    return 0;
  }
  const result = await tryOwnerAlert(env, withLines({
    title: claim.custom ? `${title} - custom request` : title,
    message: '',
    priority: 'default',
    tags: claim.custom ? 'cocktail,sparkles' : 'cocktail',
  }, [intro(claim.waiting), claim.text, ...slowNote(claim.today)], claim.custom));
  await claim.settle(result);
  return result === 'sent' ? claim.rounds : 0;
}

/** Cron: forget alerts older than the day window, and held rounds nobody will be told about anymore. */
export async function pruneAlertLimits(env: Env): Promise<void> {
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM owner_alerts WHERE at < ?').bind(now - ALERT_LIMITS.dayMs),
    env.DB.prepare('DELETE FROM held_rounds WHERE at < ?').bind(now - ALERT_LIMITS.heldMaxAgeMs),
  ]);
}
