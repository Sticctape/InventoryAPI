// The limits from migration 0016: PIN guesses per guesser, phone alerts for new rounds, and the creator's shared
// pool for guests the bar has not served yet. Whole evenings are in party.test.ts.
import { describe, expect, it, vi } from 'vitest';
import { ALERT_LIMITS, waitingText } from '../src/alert-limits';
import { ALERT_TIMING } from '../src/alerts';
import { GUEST_POOL } from '../src/creator-pool';
import { POS_CRON, runScheduled } from '../src/cron';
import { PIN_CODE_LOCK_FAILURES, PIN_LOCK_FAILURES, codeLockFailures } from '../src/tabs';
import {
  type Guest, HOUSE, MIN, count, cron, customItem, guest, json, later, login, night, order, orderAndCancel, queue, raw,
  serve, setStatus, useNight,
} from './night';

/* eslint-disable @typescript-eslint/no-explicit-any */
useNight();

// ---------------------------------------------------------------------------

describe('PIN recovery limits', () => {
  const recover = (token: string, code: string, pin: string, ip = HOUSE) => json('POST', '/tabs/recover', { code, pin }, { token, ip });

  it('wrong PINs from one login lock that login only, not the tab for its owner', async () => {
    const mike = await guest('Mike', '2468');
    const other = await login('cus');
    for (let i = 0; i < PIN_LOCK_FAILURES; i++) expect((await recover(other, mike.code, '0000')).body.code).toBe('bad_pin');
    const locked = await recover(other, mike.code, '2468');     // even the right PIN, from the login that kept guessing
    expect(locked.status).toBe(429);
    expect(locked.body.code).toBe('locked');

    const newPhone = await login('cus');                        // Mike, on the same Wi-Fi
    expect((await recover(newPhone, mike.code, '1111')).body.code).toBe('bad_pin'); // his own typo first
    const back = await recover(newPhone, mike.code, '2468');
    expect(back.status).toBe(200);
    expect(back.body.tab.id).toBe(mike.id);
    expect((await recover(other, mike.code, '2468')).status).toBe(429); // his success does not unlock the guesser

    later(60 * MIN + 1);
    expect((await recover(other, mike.code, '0000')).body.code).toBe('bad_pin');
  });

  it('a 4-digit PIN cannot be walked through with fresh logins', async () => {
    const mike = await guest('Mike', '2468');
    let wrong = 0;
    for (let n = 0; n < 12; n++) {
      const token = await login('cus');
      for (let i = 0; i < PIN_LOCK_FAILURES; i++) {
        const r = await recover(token, mike.code, '0000', `198.51.100.${n}`);
        if (r.body.code === 'bad_pin') wrong++;
        else expect(r.body.code).toBe('locked');
      }
    }
    expect(wrong).toBe(PIN_CODE_LOCK_FAILURES);
    // Refused tries are not kept, so the lock lifts an hour after the real ones.
    expect(count('SELECT COUNT(*) AS n FROM pin_failures')).toBe(PIN_CODE_LOCK_FAILURES);
    expect((await recover(await login('cus'), mike.code, '2468', '198.51.100.99')).body.code).toBe('locked');
    later(60 * MIN + 1);
    expect((await recover(await login('cus'), mike.code, '2468', '198.51.100.99')).status).toBe(200);
  });

  it('parallel guesses cannot get past either limit', async () => {
    const mike = await guest('Mike', '2468');
    const tokens = await Promise.all(Array.from({ length: 8 }, () => login('cus')));
    const tries = await Promise.all(tokens.flatMap((t, n) => Array.from({ length: 10 }, () => recover(t, mike.code, '0000', `198.51.100.${n}`))));
    const checked = tries.filter(r => r.body.code === 'bad_pin').length;
    expect(checked).toBeLessThanOrEqual(PIN_CODE_LOCK_FAILURES);
    expect(checked).toBeGreaterThanOrEqual(PIN_LOCK_FAILURES);
  });

  it('a locked guesser who keeps trying does not use up the tab-wide limit', async () => {
    const mike = await guest('Mike', '2468');
    const other = await login('cus');
    for (let i = 0; i < 60; i++) await recover(other, mike.code, '0000', `198.51.100.${i % 20}`);
    expect(count('SELECT COUNT(*) AS n FROM pin_failures')).toBe(PIN_LOCK_FAILURES);
    expect((await recover(await login('cus'), mike.code, '2468')).status).toBe(200);
  });

  it('failures from before the migration count toward the tab-wide limit only', async () => {
    const mike = await guest('Mike', '2468');
    const add = raw().prepare('INSERT INTO pin_failures (code, at) VALUES (?, ?)'); // what an older Worker writes
    for (let i = 0; i < PIN_LOCK_FAILURES + 1; i++) add.run(mike.code, Date.now() - 1000);
    const token = await login('cus');
    expect((await recover(token, mike.code, '0000')).body.code).toBe('bad_pin');
    expect((await recover(token, mike.code, '2468')).status).toBe(200);
    expect(count('SELECT COUNT(*) AS n FROM pin_failures')).toBe(PIN_LOCK_FAILURES + 1); // a success clears only that guest's own tries
  });

  it('PIN_CODE_LOCK_FAILURES=off brings back the earlier rule; nonsense is ignored', async () => {
    night.env.PIN_CODE_LOCK_FAILURES = 'off';
    const mike = await guest('Mike', '2468');
    const other = await login('cus');
    for (let i = 0; i < 5; i++) await recover(other, mike.code, '0000');
    expect((await recover(await login('cus'), mike.code, '2468')).body.code).toBe('locked');
    for (const v of [undefined, '', '0', '4', '-1', 'lots', '7.5', '100000']) {
      expect(codeLockFailures({ ...night.env, PIN_CODE_LOCK_FAILURES: v })).toBe(PIN_CODE_LOCK_FAILURES);
    }
    for (const [v, n] of [['off', 5], [' OFF ', 5], ['5', 5], ['25', 25]] as const) {
      expect(codeLockFailures({ ...night.env, PIN_CODE_LOCK_FAILURES: v })).toBe(n);
    }
  });
});

// ---------------------------------------------------------------------------

describe('phone alert limits', () => {
  it('a tab that keeps ordering stops buzzing the phone, but every round is in the queue', async () => {
    const spam = await guest('Spam');
    const rounds: string[] = [];
    for (let i = 0; i < 6; i++) {
      const r = await order(spam);
      expect(r.status).toBe(201);
      rounds.push(r.body.round.id);
    }
    expect(night.alerts).toHaveLength(ALERT_LIMITS.tabMax);
    expect((await queue()).map(r => r.id).sort()).toEqual([...rounds].sort());

    // Someone else's order right after still goes out at once, and names what was held back.
    const ann = await guest('Ann');
    await order(ann);
    expect(night.alerts).toHaveLength(ALERT_LIMITS.tabMax + 1);
    expect(night.alerts.at(-1)!.title).toBe('New round');
    expect(night.alerts.at(-1)!.body).toBe(`Ann #${ann.code}: Final Ward\nAlso waiting: Spam #${spam.code} (3 rounds)`);
    expect(count('SELECT COUNT(*) AS n FROM held_rounds')).toBe(0);
  });

  it('cancel and order again, over and over, is held back and then forgotten', async () => {
    const spam = await guest('Spam');
    for (let i = 0; i < 30; i++) {
      expect((await orderAndCancel(spam)).status).toBe(201);
      later(11_000);
    }
    expect(night.alerts).toHaveLength(ALERT_LIMITS.tabMax);
    await cron();                                              // nothing is waiting: no digest
    expect(night.alerts).toHaveLength(ALERT_LIMITS.tabMax);
    expect(count('SELECT COUNT(*) AS n FROM held_rounds')).toBe(0);
    expect(count(`SELECT COUNT(*) AS n FROM owner_alerts WHERE kind = 'digest'`)).toBe(0);
  });

  it('the cron reports held rounds that are still untouched, once', async () => {
    const g = await guest('Zoë');
    for (let i = 0; i < 3; i++) await order(g);
    const touched = (await order(g)).body.round;
    const waiting = (await order(g, [customItem])).body.round;
    expect(night.alerts).toHaveLength(3);
    await setStatus(touched.items[0], 'making');
    await cron();
    expect(night.alerts).toHaveLength(4);
    expect(night.alerts[3]).toMatchObject({ title: 'More rounds waiting - custom request', priority: 'high' });
    expect(night.alerts[3]!.body).toBe(`1 round came in while phone alerts were held back:\nZoë #${g.code}`);
    await cron();
    expect(night.alerts).toHaveLength(4);
    expect((await queue()).map(r => r.id)).toContain(waiting.id);
  });

  it('one tab gets at most 8 round alerts an hour, however long it goes on', async () => {
    const g = await guest('Spam');
    await serve(g);                                            // served, so only the per-tab limits apply
    night.alerts = [];
    for (let i = 0; i < 60; i++) {
      await orderAndCancel(g);
      later(MIN);
    }
    expect(night.alerts.length).toBeLessThanOrEqual(ALERT_LIMITS.tabHourMax);
  });

  it('a new tab for every round does not crowd out the guests the bar has served', async () => {
    const ann = await guest('Ann');
    await serve(ann);
    later(11 * MIN);
    for (let i = 0; i < 90; i++) {
      expect((await order(await guest(`Bot ${i}`))).status).toBe(201);
      later(20_000);
    }
    // The flood has used up what new tabs may have this hour. Ann's order still buzzes the phone at once.
    expect(night.alerts.filter(a => a.body.startsWith('Bot')).length).toBeLessThanOrEqual(ALERT_LIMITS.newcomerHourMax);
    night.alerts = [];
    await order(ann);
    expect(night.alerts[0]!.body).toMatch(/^Ann #/);

    // And if hers is held too (the burst limit), she is named before the flood.
    raw().prepare(`INSERT INTO owner_alerts (kind, at) SELECT 'round', ? FROM (SELECT 1 FROM tabs LIMIT ?)`).run(Date.now(), ALERT_LIMITS.burstMax);
    for (let i = 0; i < 20; i++) { await order(await guest(`Late ${i}`)); later(1000); }
    night.alerts = [];
    await order(ann);
    expect(night.alerts).toHaveLength(0);
    await cron();
    expect(night.alerts).toHaveLength(1);
    expect(night.alerts[0]!.body.split('\n')[1]).toMatch(new RegExp(`^Ann #${ann.code}, Late 0 .* more tabs$`));
  });

  it('a failure while claiming held rounds loses neither the rounds nor the alert slot', async () => {
    const g = await guest('Mike');
    for (let i = 0; i < 5; i++) await order(g);
    expect(count('SELECT COUNT(*) AS n FROM held_rounds')).toBe(2);
    const batch = night.env.DB.batch.bind(night.env.DB);
    vi.spyOn(night.env.DB, 'batch').mockRejectedValueOnce(new Error('D1 hiccup'));
    await cron();
    expect(night.alerts).toHaveLength(3);
    expect(count('SELECT COUNT(*) AS n FROM held_rounds')).toBe(2);
    expect(count(`SELECT COUNT(*) AS n FROM owner_alerts WHERE kind = 'digest'`)).toBe(0);
    night.env.DB.batch = batch;
    await cron();
    expect(night.alerts.at(-1)!.body).toContain(`Mike #${g.code} (2 rounds)`);
  });

  it('trouble in the POS jobs does not keep the phone from hearing about waiting rounds', async () => {
    const g = await guest('Mike');
    for (let i = 0; i < 4; i++) await order(g);
    raw().exec('ALTER TABLE eighty_six RENAME TO gone; ALTER TABLE bar_sessions RENAME TO also_gone;');
    await runScheduled(POS_CRON, night.env).catch(() => {});
    expect(night.alerts).toHaveLength(4);
  });

  it('a merged tab keeps its waiting round', async () => {
    const g = await guest('Mike');
    for (let i = 0; i < 4; i++) await order(g);
    const other = await guest('Mike B');
    await json('POST', `/tabs/${g.id}/merge`, { into: other.id }, { token: night.owner });
    await cron();
    expect(night.alerts.at(-1)!.body).toContain(`Mike B #${other.code}`);
  });

  it('a banned tab is not reported', async () => {
    const g = await guest('Rude');
    for (let i = 0; i < 5; i++) await order(g);
    await json('PATCH', `/tabs/${g.id}`, { banned: true }, { token: night.owner });
    await cron();
    expect(night.alerts).toHaveLength(3);
  });

  it('ALERT_LIMITS=off sends one alert per round, as before', async () => {
    night.env.ALERT_LIMITS = 'off';
    const g = await guest('Mike');
    for (let i = 0; i < 6; i++) await order(g);
    expect(night.alerts).toHaveLength(6);
    expect(count('SELECT COUNT(*) AS n FROM owner_alerts')).toBe(0);
  });

  it('without migration 0016 the alert still goes out and the cron still runs', async () => {
    raw().exec('DROP TABLE owner_alerts; DROP TABLE held_rounds; DROP TABLE creator_uses;');
    const g = await guest('Mike');
    for (let i = 0; i < 5; i++) expect((await order(g)).status).toBe(201);
    expect(night.alerts).toHaveLength(5);
    expect(await runScheduled(POS_CRON, night.env)).toMatchObject({ pos: { auto_closed: false } });
  });

  it('an alert that ntfy refuses is held for the cron, as before', async () => {
    night.ntfyUp = false;
    ALERT_TIMING.retryMs = 1;
    const g = await guest('Mike');
    await order(g);
    expect(night.alerts).toHaveLength(0);
    night.ntfyUp = true;
    later(5 * MIN);
    await cron();
    ALERT_TIMING.retryMs = 2000;
    expect(night.alerts.map(a => a.title)).toEqual(['New round (5 min ago)']);
  });

  it('waitingText names a few tabs and counts the rest', () => {
    const w = Array.from({ length: 10 }, (_, i) => ({ name: `G${i}`, code: 'AAAA', rounds: i ? 1 : 2, custom: 0 }));
    expect(waitingText(w)).toBe('G0 #AAAA (2 rounds), G1 #AAAA, G2 #AAAA, G3 #AAAA, G4 #AAAA, G5 #AAAA, G6 #AAAA, G7 #AAAA and 2 more tabs');
  });
});

// ---------------------------------------------------------------------------

describe('creator pool for new guests', () => {
  const create = (g: Guest, kind: 'create' | 'find' = 'create') =>
    json('POST', '/creator/creations', { brief: 'something smoky and bright', mode: 'dream', kind }, { token: g.token, tab: g.key });
  const PER_WINDOW = GUEST_POOL.budget / GUEST_POOL.cost.create;
  const taken = () => count('SELECT COUNT(*) AS n FROM creator_uses');

  it('a new tab is not a new allowance', async () => {
    let made = 0;
    let last: any;
    for (let i = 0; i < 25; i++) {                              // one person, a fresh tab every 20 seconds
      last = await create(await guest(`Try ${i}`));
      if (last.status === 202) made++;
      later(20_000);
    }
    expect(made).toBe(PER_WINDOW);
    expect(last.status).toBe(429);
    expect(last.body.code).toBe('new_guest_limit');
    expect(last.body.error).toMatch(/Once the bar has made you a drink/);
    expect(night.creations).toHaveLength(made);
  });

  it('holds 40 creations a day from tabs that are never served; serving a guest frees the places they used', async () => {
    const made: Guest[] = [];
    let last: any;
    for (let i = 0; i < 60; i++) {
      const g = await guest(`Try ${i}`);
      last = await create(g);
      if (last.status === 202) made.push(g);
      later(2 * MIN);
    }
    expect(made).toHaveLength(GUEST_POOL.dayMax.create);
    expect(last.body.error).toMatch(/today's creator tries/);
    later(30 * MIN);
    const ann = await guest('Ann');
    expect((await create(ann)).status).toBe(429);
    expect((await create(ann, 'find')).status).toBe(202);       // finds have their own day count

    await serve(made[0]!);
    expect((await create(ann)).status).toBe(202);
    expect((await create(ann)).status).toBe(429);
  });

  it('a guest the bar has served is untouched by someone using up the pool on the same Wi-Fi', async () => {
    const ann = await guest('Ann');
    await serve(ann);
    const bots: Guest[] = [];
    for (let i = 0; i < 25; i++) bots.push(await guest(`Bot ${i}`));
    for (const b of bots) for (let n = 0; n < 4; n++) await create(b);    // also past the per-IP creator limit
    expect((await create(bots[0]!)).status).toBe(429);
    for (let i = 0; i < 3; i++) expect((await create(ann)).status).toBe(202);
    expect(taken()).toBe(PER_WINDOW);
    expect(night.creations.filter(c => c.requester.id === `tab:${ann.id}`)).toHaveLength(3);
  });

  it('only a bartender can make a tab count as served', async () => {
    const g = await guest('Mike');
    const item = (await order(g)).body.round.items[0];
    // The guest cannot do it, and drinks completed by closing the bar do not count.
    expect((await json('POST', `/items/${item.id}/status`, { status: 'ready', version: 1 }, { token: g.token })).status).toBe(403);
    await json('POST', '/bar/close', { open_items: 'complete' }, { token: night.owner });
    await create(g);
    expect(taken()).toBe(1);
  });

  it('served survives an undo and a merge', async () => {
    const g = await guest('Mike');
    const ready = await setStatus((await order(g)).body.round.items[0], 'ready');
    await setStatus(ready, 'making');
    await create(g);
    const other = await guest('Mike again');
    expect((await json('POST', `/tabs/${g.id}/merge`, { into: other.id }, { token: night.owner })).status).toBe(200);
    expect((await create(other)).status).toBe(202);
    expect(taken()).toBe(0);
  });

  it('a request the creator does not accept gives its place back', async () => {
    const g = await guest('Mike');
    for (const [status, code] of [[429, 'daily_limit'], [503, 'creator_busy'], [500, 'creator_error'], [302, 'creator_error']] as const) {
      night.creatorReply = { status, body: { detail: 'no' } };
      expect((await create(g)).body.code).toBe(code);
      expect(taken()).toBe(0);
      later(MIN);
    }
  });

  it('a find takes half as much of the window as a creation', async () => {
    for (let i = 0; i < 5; i++) expect((await create(await guest(`C${i}`))).status).toBe(202);
    later(MIN);
    let found = 0;
    for (let i = 0; i < 10; i++) if ((await create(await guest(`F${i}`), 'find')).status === 202) found++;
    expect(found).toBe(GUEST_POOL.budget - 5 * GUEST_POOL.cost.create);
  });

  it('requests arriving together cannot take more than the pool holds', async () => {
    const guests: Guest[] = [];
    for (let i = 0; i < 20; i++) guests.push(await guest(`G${i}`));
    const r = await Promise.all(guests.map(g => create(g)));
    expect(r.filter(x => x.status === 202)).toHaveLength(PER_WINDOW);
  });

  it('friends, staff and the owner are never pooled', async () => {
    for (const pw of ['frd', 'stf', 'own']) {
      const token = await login(pw);
      const t = await json('POST', '/tabs', { name: pw }, { token });
      expect((await create({ token, key: t.body.tab_key, id: '', code: '', name: '' })).status).toBe(202);
      expect((await json('POST', '/creator/creations', { brief: 'something smoky and bright', mode: 'dream' }, { token })).status).toBe(202);
    }
    expect(taken()).toBe(0);
  });

  it('CREATOR_GUEST_POOL=off, or a missing table, falls back to the limits from before', async () => {
    night.env.CREATOR_GUEST_POOL = 'off';
    for (let i = 0; i < 15; i++) expect((await create(await guest(`T${i}`))).status).toBe(202);
    expect(taken()).toBe(0);
    night.env.CREATOR_GUEST_POOL = undefined;
    raw().exec('DROP TABLE creator_uses');
    later(MIN);
    expect((await create(await guest('Mike'))).status).toBe(202);
  });
});
