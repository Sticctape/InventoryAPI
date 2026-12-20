// Scheduled jobs. index.ts dispatches on event.cron.
import type { Env } from './env';
import { autoCompleteReady, barState, closeNight, currentNight, getItem, isIdle, itemView, pruneOld } from './pos';
import { emit, pushBarClosed } from './pos-notify';
import { warmPhotos } from './photos';

export const POS_CRON = '*/5 * * * *';
export const PHOTO_CRON = '17 */6 * * *';

// Every 5 minutes: auto-complete forgotten Ready drinks, auto-close an idle bar night, prune.
export async function runPosCron(env: Env) {
  const completed = await autoCompleteReady(env);
  for (const { id, round_id } of completed.slice(0, 50)) {
    const item = await getItem(env, id);
    if (item) await emit(env, 'item.updated', { item: await itemView(env, item), round_id });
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
  await pruneOld(env);
  return { auto_completed: completed.length, auto_closed: autoClosed, cancelled_at_close: closed };
}

export async function runScheduled(cron: string, env: Env) {
  if (cron === POS_CRON) return { pos: await runPosCron(env) };
  return { photos: await warmPhotos(env) };
}
