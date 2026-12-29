// Scheduled jobs. index.ts dispatches on event.cron.
import { flushHeldRounds, pruneAlertLimits } from './alert-limits';
import { resendHeldAlerts } from './alerts';
import { pruneCreatorPool } from './creator-pool';
import type { Env } from './env';
import { endPastParty, noteOldSwitches } from './parties';
import { autoCompleteReady, barState, closeNight, currentNight, getItem, isIdle, itemView, pruneOld } from './pos';
import { emit, pushBarClosed } from './pos-notify';
import { warmPhotos } from './photos';
import { syncRatings } from './ratings';
import { catchUpStock } from './stock';

export const POS_CRON = '*/5 * * * *';
export const PHOTO_CRON = '17 */6 * * *';
export const RATINGS_CRON = '43 10 * * *'; // 5:43 in Grand Rapids in winter, 6:43 in summer

export const AUTO_COMPLETE_EVENTS_MAX = 50;

// Every 5 minutes: auto-complete forgotten Ready drinks, auto-close an idle bar night, end a party the morning after,
// prune, count missed pours.
// Up to AUTO_COMPLETE_EVENTS_MAX auto-completed items are sent one by one; past that, one
// queue.refresh tells every client to refetch instead of leaving the rest stale.
export async function runPosCron(env: Env) {
  const completed = await autoCompleteReady(env);
  for (const { id, round_id } of completed.slice(0, AUTO_COMPLETE_EVENTS_MAX)) {
    const item = await getItem(env, id);
    if (item) await emit(env, 'item.updated', { item: await itemView(env, item), round_id });
  }
  if (completed.length > AUTO_COMPLETE_EVENTS_MAX) {
    await emit(env, 'queue.refresh', { reason: 'auto_completed', count: completed.length });
  }
  const night = await currentNight(env);
  let closed = 0;
  let autoClosed = false;
  if (night && await isIdle(env, night)) {
    const res = await closeNight(env, 'cancel', 'system', 'auto');
    closed = res.affected;
    autoClosed = true;
    await emit(env, 'bar.updated', { bar: await barState(env, null) });
    await pushBarClosed(env, res.items).catch(err => console.error('Push failed', err));
  }
  await noteOldSwitches(env).catch(err => console.error('Noting when a party was switched on failed', err));
  // Never in the middle of a night: a party that runs past 6 am keeps its menu until the bar closes.
  const ended = (!night || autoClosed) && await endPastParty(env).catch(err => { console.error('Ending a party failed', err); return false; });
  if (ended) await emit(env, 'bar.updated', { bar: await barState(env) });
  await pruneOld(env);
  await catchUpStock(env).catch(err => console.error('Stock catch-up failed', err));
  return { auto_completed: completed.length, auto_closed: autoClosed, cancelled_at_close: closed, party_ended: ended };
}

export async function runScheduled(cron: string, env: Env) {
  if (cron === POS_CRON) {
    const alerts = await resendHeldAlerts(env).catch(err => { console.error('Held alerts failed', err); return 0; });
    // Before the POS jobs, so trouble there cannot keep the phone from hearing about waiting rounds.
    await flushHeldRounds(env).catch(err => console.error('Held rounds alert failed', err));
    const pos = await runPosCron(env);
    for (const prune of [pruneAlertLimits, pruneCreatorPool]) {
      await prune(env).catch(err => console.error('Pruning abuse limits failed', err));
    }
    return { pos, alerts_resent: alerts };
  }
  if (cron === RATINGS_CRON) return { ratings: await syncRatings(env) };
  return { photos: await warmPhotos(env) };
}
