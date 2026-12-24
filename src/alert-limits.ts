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
//   - tabs the bar has not served yet had 36 alerts between them in the last hour. Tabs are free to make, so
//     this is what stops a new tab for every round; guests the bar has served are not held to it
//   - 12 round alerts went out in the last 5 minutes
//   - the day's budget: after 165 alerts in 24 hours one per 4.5 minutes, after 205 one per hour. That is at
//     most about 225 a day whatever happens, and a party that reaches the first step does not reach the second
// A round that is held back is remembered (held_rounds) and named in the next alert that does go out ("Also
// waiting: ...") or in a digest from the 5-minute cron, as long as nobody at the bar has touched it yet. So
// the phone still hears about every round that needs someone, in fewer messages.
//
// Each decision is one INSERT ... SELECT ... WHERE, so rounds arriving together cannot slip past a limit. If
// the bookkeeping fails (migration 0016 missing, D1 trouble) the alert goes out as before.
import { type OwnerAlert, sendOwnerAlert } from './alerts';
import type { Env } from './env';
import { servedSql } from './served';

const MIN = 60_000;
export const ALERT_LIMITS = {
  tabMax: 3, tabWindowMs: 10 * MIN,
  tabHourMax: 8, newcomerHourMax: 36, hourMs: 60 * MIN,
  burstMax: 12, burstWindowMs: 5 * MIN,
  dayMs: 24 * 60 * MIN,
  daySoft: 165, softGapMs: 4.5 * MIN,       // a little under the cron's 5 minutes, so no run is missed
  dayHard: 205, hardGapMs: 60 * MIN,
  heldMaxAgeMs: 6 * 60 * MIN,               // an older held round is forgotten: the night has moved on
  namesInAlert: 8,
};

export const alertLimitsOn = (env: Env) => (env.ALERT_LIMITS ?? '').trim().toLowerCase() !== 'off';

// Takes an alert slot if the limits allow one right now. Returns its owner_alerts id, or null.
// tabId null = a digest: it answers only to the day's budget, because it is what reports the rounds the other
// limits held back, and the cron sends at most one per run.
async function takeSlot(env: Env, tabId: string | null, now: number): Promise<number | null> {
  const L = ALERT_LIMITS;
  const { results } = await env.DB.prepare(
    `INSERT INTO owner_alerts (kind, tab_id, newcomer, at)
     SELECT CASE WHEN ?1 IS NULL THEN 'digest' ELSE 'round' END, ?1, t.newcomer, ?2
     FROM (SELECT ?1 IS NOT NULL AND NOT ${servedSql('?1')} AS newcomer) t
     WHERE (?1 IS NULL OR (
             (SELECT COUNT(*) FROM owner_alerts WHERE tab_id = ?1 AND at > ?3) < ?4
         AND (SELECT COUNT(*) FROM owner_alerts WHERE tab_id = ?1 AND at > ?5) < ?6
         AND (t.newcomer = 0 OR (SELECT COUNT(*) FROM owner_alerts WHERE newcomer = 1 AND at > ?5) < ?7)
         AND (SELECT COUNT(*) FROM owner_alerts WHERE kind = 'round' AND at > ?8) < ?9))
       AND ((SELECT COUNT(*) FROM owner_alerts WHERE at > ?10) < ?11
         OR ((SELECT COUNT(*) FROM owner_alerts WHERE at > ?10) < ?12
             AND NOT EXISTS (SELECT 1 FROM owner_alerts WHERE at > ?13))
         OR NOT EXISTS (SELECT 1 FROM owner_alerts WHERE at > ?14))
     RETURNING id`,
  ).bind(tabId, now, now - L.tabWindowMs, L.tabMax, now - L.hourMs, L.tabHourMax, L.newcomerHourMax,
    now - L.burstWindowMs, L.burstMax, now - L.dayMs, L.daySoft, L.dayHard, now - L.softGapMs, now - L.hardGapMs,
  ).all<{ id: number }>();
  return results[0]?.id ?? null;
}

interface Waiting { name: string; code: string; rounds: number; custom: number }

// Takes every held round off the list and returns the ones that still need someone, by tab: guests the bar has
// served first (in a flood of new tabs those are the names worth reading), then oldest first. A round counts
// only while one of its drinks is still "received" (nobody at the bar touched it and the guest did not cancel
// it) and its tab is not banned. Also returns how many alerts went out in the last day.
// One transaction, so two callers never report the same round, and nothing that can fail is left between
// taking the rounds off the list and sending the alert that names them.
async function claimHeld(env: Env, now: number): Promise<{ waiting: Waiting[]; today: number }> {
  const untouched = `SELECT 1 FROM items i WHERE i.round_id = h.round_id AND i.status = 'received'`;
  const [waiting, , today] = await env.DB.batch([
    env.DB.prepare(
      `SELECT t.name AS name, t.code AS code, COUNT(*) AS rounds, MAX(EXISTS (${untouched} AND i.type = 'custom')) AS custom
       FROM held_rounds h JOIN rounds r ON r.id = h.round_id JOIN tabs t ON t.id = r.tab_id
       WHERE h.at <= ?1 AND t.banned = 0 AND EXISTS (${untouched})
       GROUP BY t.id ORDER BY ${servedSql('t.id')} DESC, MIN(h.at)`,
    ).bind(now),
    env.DB.prepare('DELETE FROM held_rounds WHERE at <= ?').bind(now),
    env.DB.prepare('SELECT COUNT(*) AS n FROM owner_alerts WHERE at > ?').bind(now - ALERT_LIMITS.dayMs),
  ]);
  return {
    waiting: (waiting?.results ?? []) as Waiting[],
    today: (today?.results as { n: number }[] | undefined)?.[0]?.n ?? 0,
  };
}

// "Ann #2B4X (2 rounds), Bob #9KQ2 and 3 more tabs"
export function waitingText(w: Waiting[]): string {
  const shown = w.slice(0, ALERT_LIMITS.namesInAlert)
    .map(x => `${x.name} #${x.code}${x.rounds > 1 ? ` (${x.rounds} rounds)` : ''}`);
  const more = w.length - shown.length;
  return `${shown.join(', ')}${more > 0 ? ` and ${more} more tab${more === 1 ? '' : 's'}` : ''}`;
}

// Once the day's budget slows alerts down, every alert says so: a quiet phone no longer means a quiet bar.
const slowNote = (today: number) => (today > ALERT_LIMITS.daySoft
  ? [`Phone alerts are slowed down (${today} in the last day). Every order is in the queue.`] : []);

/** The phone alert for one new round: sent now, or held back and named in a later alert. */
export async function sendRoundAlert(env: Env, round: { id: string; tab: { id: string } }, alert: OwnerAlert): Promise<void> {
  if (!env.NTFY_URL) return;
  if (!alertLimitsOn(env)) return sendOwnerAlert(env, alert);
  const lines = [alert.message];
  let priority = alert.priority;
  try {
    const now = Date.now();
    if (await takeSlot(env, round.tab.id, now) === null) {
      await env.DB.prepare('INSERT OR IGNORE INTO held_rounds (round_id, at) VALUES (?, ?)').bind(round.id, now).run();
      return;
    }
    const { waiting, today } = await claimHeld(env, now);
    if (waiting.length) lines.push(`Also waiting: ${waitingText(waiting)}`);
    if (waiting.some(w => w.custom)) priority = 'high';
    lines.push(...slowNote(today));
  } catch (err) {
    console.error('Alert limits failed, sending the alert anyway', err);
  }
  await sendOwnerAlert(env, { ...alert, message: lines.join('\n'), priority });
}

/**
 * Cron: one alert for the rounds that were held back and still need someone. Returns how many it named. With no
 * slot free they stay on the list for the next round's alert or the next run.
 */
export async function flushHeldRounds(env: Env): Promise<number> {
  if (!env.NTFY_URL) return 0;
  const now = Date.now();
  if (!await env.DB.prepare('SELECT 1 AS x FROM held_rounds LIMIT 1').first()) return 0;
  // Limits switched off while rounds were still held: name them once, count nothing.
  const slot = alertLimitsOn(env) ? await takeSlot(env, null, now) : null;
  if (slot === null && alertLimitsOn(env)) return 0;
  const release = async () => {
    if (slot !== null) await env.DB.prepare('DELETE FROM owner_alerts WHERE id = ?').bind(slot).run();
  };
  let held: Awaited<ReturnType<typeof claimHeld>>;
  try {
    held = await claimHeld(env, now);
  } catch (err) {
    await release();                        // still on the list: the next run tries again
    throw err;
  }
  const { waiting, today } = held;
  if (!waiting.length) {
    await release();
    return 0;
  }
  const rounds = waiting.reduce((n, w) => n + w.rounds, 0);
  const custom = waiting.some(w => w.custom);
  await sendOwnerAlert(env, {
    title: custom ? 'More rounds waiting - custom request' : 'More rounds waiting',
    message: [
      `${rounds} round${rounds === 1 ? '' : 's'} came in while phone alerts were held back:`,
      waitingText(waiting),
      ...slowNote(today),
    ].join('\n'),
    priority: custom ? 'high' : 'default',
    tags: custom ? 'cocktail,sparkles' : 'cocktail',
  });
  return rounds;
}

/** Cron: forget alerts older than the day window, and held rounds nobody will be told about anymore. */
export async function pruneAlertLimits(env: Env): Promise<void> {
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM owner_alerts WHERE at < ?').bind(now - ALERT_LIMITS.dayMs),
    env.DB.prepare('DELETE FROM held_rounds WHERE at < ?').bind(now - ALERT_LIMITS.heldMaxAgeMs),
  ]);
}
