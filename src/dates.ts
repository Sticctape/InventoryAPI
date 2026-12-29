// The bar's own calendar. Workers run on UTC, where a winter evening in Grand Rapids is already tomorrow from 7 pm on.
const BAR_TIME_ZONE = 'America/Detroit';

/** The date at the bar (YYYY-MM-DD) at the given time, by default now. */
export function barToday(now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: BAR_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const get = (type: string) => parts.find(p => p.type === type)!.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

const NIGHT_ENDS_HOUR = 6;

/** The date of the evening a moment belongs to: until the bar's clock says 6 am it still is the night before. */
export function barNight(at = new Date()): string {
  const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: BAR_TIME_ZONE, hour: '2-digit', hourCycle: 'h23' }).format(at));
  const today = barToday(at);
  // The day before is counted on the calendar, because a night in which the clocks change is an hour longer or shorter.
  return hour >= NIGHT_ENDS_HOUR ? today : new Date(Date.parse(`${today}T00:00:00Z`) - 24 * 3600_000).toISOString().slice(0, 10);
}
