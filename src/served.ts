// "Served": a bartender has marked one of the tab's drinks Ready.
//
// Tabs and logins are free to make, so neither says whether someone is a real guest. This does: only the
// owner and staff can mark a drink Ready, and the audit log keeps it through undo, a merge and the night
// closing (deleting the night takes it away). Drinks the system completes on its own do not count.
import type { Env, Role } from './env';

/** SQL that is true when the tab has been served. `tab` is a column or a numbered parameter, never user text. */
export const servedSql = (tab: string) =>
  `EXISTS (SELECT 1 FROM items si JOIN item_events se ON se.item_id = si.id
     WHERE si.tab_id = ${tab} AND se.to_status = 'ready' AND se.by_role IN ('owner', 'staff'))`;

export async function tabServed(env: Env, tabId: string): Promise<boolean> {
  return !!(await env.DB.prepare(`SELECT ${servedSql('?1')} AS served`).bind(tabId).first<{ served: number }>())?.served;
}

/**
 * Someone the bar knows: a friend, staff, the owner, or a guest it has served. The per-address order limit does
 * not hold them, so nobody else in the house can use it up for them. Trouble reading it counts as not known.
 */
export async function knownGuest(env: Env, role: Role, tabId: string): Promise<boolean> {
  if (role !== 'customer') return true;
  return tabServed(env, tabId).catch(err => {
    console.error('Served check failed', err);
    return false;
  });
}
