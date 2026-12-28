// The bar's own calendar. Workers run on UTC, where a winter evening in Grand Rapids is already tomorrow from 7 pm on.
const BAR_TIME_ZONE = 'America/Detroit';

/** The date at the bar (YYYY-MM-DD) at the given time, by default now. */
export function barToday(now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: BAR_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const get = (type: string) => parts.find(p => p.type === type)!.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}
