// Whole evenings against the limits from migration 0016: a real party on one Wi-Fi address, and floods.
import { describe, expect, it } from 'vitest';
import { flushHeldRounds, sendRoundAlert } from '../src/alert-limits';
import {
  type Guest, MIN, count, cron, customItem, guest, json, later, login, menuItem, night, order, orderAndCancel, queue, raw,
  serve, setStatus, useNight,
} from './night';

/* eslint-disable @typescript-eslint/no-explicit-any */
const DAY = 24 * 60 * MIN;
useNight();

describe("a New Year's Eve party on one Wi-Fi address", () => {
  // Same numbers every run.
  const rng = (seed: number) => () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };

  // 40 guests, 5 hours, a rush at midnight. `trouble(minute)` is what someone else in the house does each minute.
  // Returns, for each real round, how long until the phone named it (null: the bar got to it first).
  async function party(trouble: (minute: number) => Promise<unknown>) {
    const rand = rng(7);
    const guests: Guest[] = [];
    interface Open { at: number; tab: string; served: boolean; heard: number | null }
    const open = new Map<string, Open>();                       // real rounds the bar has not touched
    const rounds: Open[] = [];
    const served = new Set<string>();
    let seen = 0;
    const listen = () => {
      for (; seen < night.alerts.length; seen++) {
        for (const r of open.values()) {
          if (r.heard === null && night.alerts[seen]!.body.includes(`#${r.tab}`)) r.heard = Date.now() - r.at;
        }
      }
    };

    for (let minute = 0; minute < 300; minute++) {
      // Guests arrive over the first hour and a half, several at once.
      while (guests.length < 40 && guests.length < 4 + minute * 0.4) guests.push(await guest(`Guest ${guests.length + 1}`));

      // About one round every two minutes; 5 a minute in the five minutes around midnight (minute 150).
      const rush = minute >= 148 && minute < 153;
      const orders = rush ? 5 : rand() < 0.5 ? 1 : 0;
      for (let n = 0; n < orders; n++) {
        const g = guests[Math.floor(rand() * guests.length)]!;
        const r = await order(g, rand() < 0.15 ? [customItem] : [menuItem]);
        if (r.body.code === 'custom_limit' || r.body.code === 'too_many_open') continue; // that guest's own limits
        expect(r.status).toBe(201);
        const o = { at: Date.now(), tab: g.code, served: served.has(g.code), heard: null };
        rounds.push(o);
        open.set(r.body.round.id, o);
        listen();
      }
      await trouble(minute);
      listen();

      const now = await queue();
      for (const id of open.keys()) expect(now.some(r => r.id === id)).toBe(true);
      // The bartender gets to a round some minutes after it came in, and takes longer in the rush.
      for (const r of now) {
        const o = open.get(r.id);
        if (!o || Date.now() - o.at < (rush ? 15 : 6) * MIN) continue;
        for (const i of r.items) await setStatus(await setStatus(i, 'making'), 'ready');
        served.add(o.tab);
        open.delete(r.id);
      }
      if (minute % 5 === 4) await cron();
      listen();
      later(MIN);
    }
    expect(guests).toHaveLength(40);
    expect(rounds.length).toBeGreaterThan(140);
    return rounds.filter(r => ![...open.values()].includes(r));   // the last few are still open when the clock stops
  }
  const atOnce = (rounds: { heard: number | null }[]) => rounds.filter(r => r.heard === 0).length / rounds.length;

  it('40 guests and a rush at midnight, next to someone who orders and cancels for an hour: nobody is refused, every order is in the queue, and the phone names each one', async () => {
    const spammer = await guest('Spam');
    const rounds = await party(async minute => {
      if (minute >= 60 && minute < 120) for (let n = 0; n < 6; n++) await orderAndCancel(spammer);
    });
    expect(rounds.filter(r => r.heard === null)).toEqual([]);
    // Most orders buzz the phone at once; the ones held back in the rush follow with the next cron run.
    expect(atOnce(rounds)).toBeGreaterThan(0.8);
    expect(Math.max(...rounds.map(r => r.heard!))).toBeLessThanOrEqual(5 * MIN);
    expect(night.alerts.length).toBeLessThan(215);
  }, 60_000);

  it('the same party with a round from a new tab every minute, all night: the phone still names each real order in time', async () => {
    const rounds = await party(async minute => order(await guest(`Bot ${minute}`)));
    expect(rounds.filter(r => r.heard === null)).toEqual([]);
    expect(Math.max(...rounds.map(r => r.heard!))).toBeLessThanOrEqual(6 * MIN);
    expect(night.alerts.length).toBeLessThan(215);              // the hourly step is never reached
  }, 60_000);

  it('30 guests on one address can still get into their tabs while someone guesses PINs all evening', async () => {
    const guests: Guest[] = [];
    for (let i = 0; i < 30; i++) { guests.push(await guest(`Guest ${i}`, '2468')); later(3000); }
    const bad = await login('cus');
    for (let i = 0; i < 40; i++) {                              // stays under the house's daily cap, as one login does
      await json('POST', '/tabs/recover', { code: guests[i % 8]!.code, pin: '0000' }, { token: bad });
      later(11_000);
    }
    for (const g of guests) {
      const r = await json('POST', '/tabs/recover', { code: g.code, pin: '2468' }, { token: await login('cus') });
      expect(r.status).toBe(200);
      later(5000);
    }
  });
});

describe('a flood that goes on for a day and a half', () => {
  // Straight into the alert code: thousands of rounds, and the order routes are not what is being tested.
  let n = 0;
  async function round(tabId: string) {
    const at = new Date().toISOString();
    const id = `R${++n}`;
    const nightId = (raw().prepare('SELECT id FROM bar_sessions').get() as { id: string }).id;
    raw().prepare(`INSERT INTO rounds (id, night_id, tab_id, created_by_role, created_at) VALUES (?, ?, ?, 'customer', ?)`).run(id, nightId, tabId, at);
    raw().prepare(`INSERT INTO items (id, round_id, night_id, tab_id, position, type, cocktail_name, status, created_at, updated_at, status_at)
      VALUES (?, ?, ?, ?, 0, 'menu', 'Final Ward', 'received', ?, ?, ?)`).run(`I${n}`, id, nightId, tabId, at, at, at);
    await sendRoundAlert(night.env, { id, tab: { id: tabId } }, { title: 'New round', message: 'x', priority: 'default', tags: '' });
  }
  function newTab() {
    const id = `T${++n}`;
    raw().prepare(`INSERT INTO tabs (id, name, code, created_at, last_seen_at) VALUES (?, 'Bot', ?, '', '')`).run(id, id);
    return id;
  }
  async function flood(each: (minute: number) => Promise<void>) {
    const sentAt: number[] = [];
    for (let minute = 0; minute < 36 * 60; minute++) {
      await each(minute);
      if (minute % 5 === 4) await flushHeldRounds(night.env);
      while (sentAt.length < night.alerts.length) sentAt.push(Date.now());
      later(MIN);
    }
    const inAnyDay = Math.max(...sentAt.map(t => sentAt.filter(u => u >= t && u < t + DAY).length));
    const steps = sentAt.map((t, i) => t - (sentAt[i - 1] ?? t));
    return { inAnyDay, firstHourGap: sentAt[steps.findIndex(s => s >= 60 * MIN)]! - sentAt[0]! };
  }

  // ntfy.sh allows 250 a day for the home connection, which the backup alerts share.
  it('a new tab for every round: stays under the ntfy.sh allowance, and the hourly step is hours away', async () => {
    const r = await flood(async () => { await round(newTab()); });
    expect(r.inAnyDay).toBeLessThanOrEqual(230);
    expect(r.firstHourGap).toBeGreaterThan(6 * 60 * MIN);
    expect(night.alerts.at(-1)!.body).toMatch(/\d+ phone alerts in the last day, so now about one every 5 minutes\. Every order is in the queue\./);
    expect(night.alerts.find(a => /an hour/.test(a.body))!.body).toContain('215 phone alerts in the last day, so now about one an hour.');
  }, 30_000);

  it('a group of guests the bar has served: the same', async () => {
    const group: Guest[] = [];
    for (let i = 0; i < 12; i++) { group.push(await guest(`G${i}`)); await serve(group[i]!); later(MIN); }
    night.alerts = [];
    const r = await flood(async minute => { for (let i = 0; i < 2; i++) await round(group[(minute * 2 + i) % group.length]!.id); });
    expect(r.inAnyDay).toBeLessThanOrEqual(230);
    expect(r.firstHourGap).toBeGreaterThan(4 * 60 * MIN);
  }, 30_000);
});
