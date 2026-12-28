// The limits from migration 0016: PIN guesses per guesser, phone alerts for new rounds, and the creator's shared
// pool for guests the bar has not served yet. Whole evenings are in party.test.ts.
import { describe, expect, it, vi } from 'vitest';
import { ALERT_LIMITS, type Waiting, sendRoundAlert, waitingText } from '../src/alert-limits';
import { POS_CRON, runScheduled } from '../src/cron';
import { codeLockFailures } from '../src/tabs';
import {
  CREATOR, type Guest, HOUSE, MIN, count, cron, customItem, guest, json, later, login, night, order, orderAndCancel, queue, raw,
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
    for (let i = 0; i < 5; i++) expect((await recover(other, mike.code, '0000')).body.code).toBe('bad_pin');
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
      for (let i = 0; i < 5; i++) {
        const r = await recover(token, mike.code, '0000', `198.51.100.${n}`);
        if (r.body.code === 'bad_pin') wrong++;
        else expect(r.body.code).toBe('locked');
      }
    }
    expect(wrong).toBe(10);
    // Refused tries are not kept, so the lock lifts an hour after the real ones.
    expect(count('SELECT COUNT(*) AS n FROM pin_failures')).toBe(10);
    expect((await recover(await login('cus'), mike.code, '2468', '198.51.100.99')).body.code).toBe('locked');
    later(60 * MIN + 1);
    expect((await recover(await login('cus'), mike.code, '2468', '198.51.100.99')).status).toBe(200);
  });

  it('parallel guesses cannot get past either limit', async () => {
    const mike = await guest('Mike', '2468');
    const tokens = await Promise.all(Array.from({ length: 8 }, () => login('cus')));
    const tries = await Promise.all(tokens.flatMap((t, n) => Array.from({ length: 10 }, () => recover(t, mike.code, '0000', `198.51.100.${n}`))));
    const checked = tries.filter(r => r.body.code === 'bad_pin').length;
    expect(checked).toBeLessThanOrEqual(10);
    expect(checked).toBeGreaterThanOrEqual(5);
  });

  it('a locked guesser who keeps trying does not use up the tab-wide limit', async () => {
    const mike = await guest('Mike', '2468');
    const other = await login('cus');
    for (let i = 0; i < 60; i++) { await recover(other, mike.code, '0000', `198.51.100.${i % 20}`); later(11_000); }
    expect(count('SELECT COUNT(*) AS n FROM pin_failures')).toBe(5);
    expect((await recover(await login('cus'), mike.code, '2468')).status).toBe(200);
  });

  it('one login that keeps trying cannot use up the minute limit the whole house shares', async () => {
    const mike = await guest('Mike', '2468');
    const bad = await login('cus');
    for (let minute = 0; minute < 5; minute++) {
      for (let i = 0; i < 30; i++) await recover(bad, i % 2 ? mike.code : 'ZZZZ', '0000');
      expect((await recover(await login('cus'), mike.code, '2468')).status).toBe(200);
      later(MIN);
    }
  });

  it('100 wrong PINs a day from one address, across all codes', async () => {
    let wrong = 0;
    for (let i = 0; i < 130; i++) {
      const code = `${'ABCDEFGHJK'[i % 10]}${'ABCDEFGHJKMNP'[Math.floor(i / 10)]}ZZ`;
      if ((await recover(await login('cus'), code, '0000')).body.code === 'bad_pin') wrong++;
      later(20_000);
    }
    expect(wrong).toBe(100);
  });

  it('failures from before the migration count toward the tab-wide limit only', async () => {
    const mike = await guest('Mike', '2468');
    const add = raw().prepare('INSERT INTO pin_failures (code, at) VALUES (?, ?)'); // what an older Worker writes
    for (let i = 0; i < 6; i++) add.run(mike.code, Date.now() - 1000);
    const token = await login('cus');
    expect((await recover(token, mike.code, '0000')).body.code).toBe('bad_pin');
    expect((await recover(token, mike.code, '2468')).status).toBe(200);
    expect(count('SELECT COUNT(*) AS n FROM pin_failures')).toBe(6); // a success clears only that guest's own tries
  });

  it('PIN_CODE_LOCK_FAILURES=off brings back the earlier rule; nonsense is ignored', async () => {
    night.env.PIN_CODE_LOCK_FAILURES = 'off';
    const mike = await guest('Mike', '2468');
    const other = await login('cus');
    for (let i = 0; i < 5; i++) await recover(other, mike.code, '0000');
    expect((await recover(await login('cus'), mike.code, '2468')).body.code).toBe('locked');
    for (const v of [undefined, '', '0', '4', '-1', 'lots', '7.5', '100000']) {
      expect(codeLockFailures({ ...night.env, PIN_CODE_LOCK_FAILURES: v })).toBe(10);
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
    expect(night.alerts).toHaveLength(3);
    expect((await queue()).map(r => r.id).sort()).toEqual([...rounds].sort());

    // Someone else's order right after still goes out at once, and names what was held back.
    const ann = await guest('Ann');
    await order(ann);
    expect(night.alerts).toHaveLength(4);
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
    expect(night.alerts).toHaveLength(3);
    await cron();                                              // nothing is waiting: no digest
    expect(night.alerts).toHaveLength(3);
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
    expect(night.alerts).toHaveLength(7);                      // plus the one for the drink it was served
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
    expect(night.alerts.filter(a => a.body.startsWith('Bot')).length).toBeLessThanOrEqual(36);
    night.alerts = [];
    await order(ann);
    expect(night.alerts[0]!.body).toMatch(/^Ann #/);

    // And if hers is held too (the burst limit), she is named before the flood.
    raw().prepare(`INSERT INTO owner_alerts (kind, at) SELECT 'round', ? FROM (SELECT 1 FROM tabs LIMIT ?)`).run(Date.now(), 12);
    for (let i = 0; i < 20; i++) { await order(await guest(`Late ${i}`)); later(1000); }
    night.alerts = [];
    await order(ann);
    expect(night.alerts).toHaveLength(0);
    await cron();
    expect(night.alerts).toHaveLength(1);
expect(night.alerts[0]!.body.split('\n')[1]).toMatch(new RegExp(`^Ann #${ann.code}, Late 0 #.*, Late 19 #....$`));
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

  it('an order whose own alert fails is named as soon as ntfy is back, even after 40 minutes', async () => {
    const g = await guest('Mike');
    night.ntfyUp = false;
    await order(g);
    expect(count('SELECT COUNT(*) AS n FROM owner_alerts')).toBe(0);                // the phone did not ring
    for (let i = 0; i < 8; i++) { later(5 * MIN); await cron(); }
    expect(night.alerts).toHaveLength(0);
    night.ntfyUp = true;
    await cron();
    expect(night.alerts.map(x => x.body)).toEqual([`1 round came in while phone alerts were held back:\nMike #${g.code}`]);
    later(5 * MIN);
    await cron();
    expect(night.alerts).toHaveLength(1);
  });

  it('with the bookkeeping and ntfy both down, the alert waits in KV', async () => {
    vi.spyOn(night.env.DB, 'batch').mockImplementation(async () => { throw new Error('D1 hiccup'); });
    night.ntfyUp = false;
    const g = await guest('Mike');
    const alert = { title: 'New round', message: `Mike #${g.code}: Final Ward`, priority: 'default' as const, tags: 'cocktail' };
    await sendRoundAlert(night.env, { id: 'R1', tab: { id: g.id } }, alert);
    vi.mocked(night.env.DB.batch).mockRestore();
    night.ntfyUp = true;
    later(5 * MIN);
    await cron();
    expect(night.alerts.map(a => a.title)).toEqual(['New round (5 min ago)']);
  });

  it('an order whose alert was cut off mid-send is named by the cron', async () => {
    const g = await guest('Mike');
    const send = globalThis.fetch;
    let sending!: () => void;
    const started = new Promise<void>(r => { sending = r; });
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).startsWith(`${CREATOR}/v1/alerts`)) return send(input, init);
      sending();
      return new Promise(() => {});
    });
    void order(g);
    await started;
    vi.stubGlobal('fetch', send);
    expect((await queue()).map((r: any) => r.tab.code)).toEqual([g.code]);
    await cron();                                              // it may still be on its way
    expect(night.alerts).toHaveLength(0);
    later(5 * MIN);
    await cron();
    expect(night.alerts.at(-1)!.body).toContain(`Mike #${g.code}`);
  });

  it('a failed alert does not use up the hourly slot of a day that is already full', async () => {
    raw().prepare(`INSERT INTO owner_alerts (kind, at) SELECT 'round', ? FROM (SELECT 1 FROM sqlite_master a, sqlite_master b LIMIT 220)`)
      .run(Date.now() - 2 * 60 * MIN);
    night.ntfyUp = false;
    const g = await guest('Mike');
    await order(g);
    await order(g);
    night.ntfyUp = true;
    later(5 * MIN);
    await cron();
    expect(night.alerts.map(x => x.body.split('\n')[1])).toEqual([`Mike #${g.code} (2 rounds)`]);
  });

  it('an alert that arrives but is never confirmed is repeated every 10 minutes at most, and counts', async () => {
    const g = await guest('Mike');
    let rang = 0;
    const send = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).startsWith(`${CREATOR}/v1/alerts`)) return send(input, init);
      rang++;
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    });
    night.ntfyUp = false;                                      // and ntfy refuses the direct way
    await order(g);
    expect(rang).toBe(2);
    for (let i = 0; i < 12; i++) { later(5 * MIN); await cron(); }
    expect(rang).toBe(2 + 6);
    expect(count('SELECT COUNT(*) AS n FROM owner_alerts')).toBe(1 + 6);
    await setStatus((await queue())[0].items[0], 'making');    // the bar saw it: that is the end of it
    for (let i = 0; i < 4; i++) { later(5 * MIN); await cron(); }
    expect(rang).toBe(2 + 6);
  });

  it('24 guests ordering at midnight: every one of them is named', async () => {
    const crowd: Guest[] = [];
    for (let i = 0; i < 24; i++) { crowd.push(await guest(`Guest ${i}`)); await serve(crowd[i]!); later(3 * MIN); }
    later(15 * MIN);
    night.alerts = [];
    for (const g of crowd) { await order(g); later(4000); }
    expect(night.alerts).toHaveLength(12);
    await cron();
    expect(night.alerts).toHaveLength(13);
    const text = night.alerts.map(a => a.body).join('\n');
    expect(crowd.filter(g => !text.includes(`#${g.code}`))).toEqual([]);
  });

  it('names that do not fit in one message stay on the list for the next', async () => {
    const long = 'Zoë and everyone she brought tonight, yay';     // 40 characters are kept
    const many: Guest[] = [];
    for (let i = 0; i < 100; i++) { many.push(await guest(long)); later(2000); }
    raw().prepare(`INSERT INTO owner_alerts (kind, at) SELECT 'round', ? FROM (SELECT 1 FROM tabs LIMIT 12)`).run(Date.now() + 5 * MIN);
    for (const g of many) { await order(g); later(1500); }
    expect(night.alerts).toHaveLength(0);
    await cron();
    expect(night.alerts).toHaveLength(1);
    expect(night.alerts[0]!.body).toMatch(/^100 rounds came in[^]* and \d+ more tabs$/);
    expect(new TextEncoder().encode(night.alerts[0]!.body).length).toBeLessThanOrEqual(3800);
    expect(count('SELECT COUNT(*) AS n FROM held_rounds')).toBeGreaterThan(0);
    later(5 * MIN);
    await cron();
    expect(night.alerts).toHaveLength(2);
    expect(count('SELECT COUNT(*) AS n FROM held_rounds')).toBe(0);
    const text = night.alerts.map(a => a.body).join('\n');
    expect(many.filter(g => !text.includes(`#${g.code}`))).toEqual([]);
  });

  it('an alert that is cut off before it was sent does not lose the rounds it was about to name', async () => {
    const g = await guest('Mike');
    for (let i = 0; i < 5; i++) await order(g);
    const send = globalThis.fetch;
    let sending!: () => void;
    const started = new Promise<void>(r => { sending = r; });
    vi.stubGlobal('fetch', () => { sending(); return new Promise(() => {}); });   // the Worker dies while this hangs
    void runScheduled(POS_CRON, night.env);
    await started;
    vi.stubGlobal('fetch', send);

    await cron();                                              // while that alert may still be on its way: not named twice
    expect(night.alerts).toHaveLength(3);
    later(5 * MIN);
    await cron();
    expect(night.alerts).toHaveLength(4);
    expect(night.alerts[3]!.body).toContain(`Mike #${g.code} (2 rounds)`);
  });

  it('a held round outlives a long ntfy outage', async () => {
    const mike = await guest('Mike');
    for (let i = 0; i < 4; i++) await order(mike);             // the fourth is held
    night.ntfyUp = false;
    const kv = async () => (await night.env.CACHE.list({ prefix: 'alert:held:' })).keys.map(k => k.name);
    for (let i = 0; i < 8; i++) { await cron(); later(5 * MIN); }
    expect(await kv()).toEqual([]);                            // it waits on the list, not in KV where it would expire
    expect(count(`SELECT COUNT(*) AS n FROM owner_alerts WHERE kind = 'digest'`)).toBe(0);

    const ann = await guest('Ann');                            // her alert tries to name him too, and fails
    await order(ann);
    expect(await kv()).toEqual([]);
    night.ntfyUp = true;
    later(5 * MIN);
    await cron();
    expect(night.alerts.slice(3).map(a => a.body)).toEqual([
      `2 rounds came in while phone alerts were held back:\nMike #${mike.code}, Ann #${ann.code}`,
    ]);
    await cron();
    expect(night.alerts).toHaveLength(4);
  });

  it('a round held for five hours is still named, one held for longer than six is not', async () => {
    const g = await guest('Mike');
    const runs = async (n: number) => {
      for (let i = 0; i < n; i++) {
        later(5 * MIN);
        await cron();
        raw().prepare('UPDATE bar_sessions SET opened_at = ?').run(new Date().toISOString());      // the bar stays open
      }
    };
    const held = () => count('SELECT COUNT(*) AS n FROM held_rounds');
    // The day is used up and the last alert is always too recent, so nothing goes out until the rows are gone.
    const block = () => raw().prepare(`INSERT INTO owner_alerts (kind, at)
      SELECT 'round', ? FROM (SELECT 1 FROM sqlite_master a, sqlite_master b LIMIT 215)`).run(Date.now() + 8 * 60 * MIN);
    const unblock = () => raw().exec('DELETE FROM owner_alerts');

    for (let i = 0; i < 4; i++) await order(g);
    block();
    await runs(60);
    expect(night.alerts).toHaveLength(3);
    expect(held()).toBe(1);
    unblock();
    await runs(1);
    expect(night.alerts).toHaveLength(4);
    expect(night.alerts[3]!.body).toContain(`Mike #${g.code}`);

    for (let i = 0; i < 4; i++) await order(g);
    expect(night.alerts).toHaveLength(7);
    block();
    await runs(71);
    expect(held()).toBe(1);
    await runs(2);
    expect(held()).toBe(0);
    unblock();
    await runs(1);
    expect(night.alerts).toHaveLength(7);
  });

  it('two cron runs at once name a held round once', async () => {
    const g = await guest('Mike');
    for (let i = 0; i < 4; i++) await order(g);
    await Promise.all([cron(), cron()]);
    expect(night.alerts).toHaveLength(4);
  });

  it('the alert does not wait for a database that never answers', async () => {
    const g = await guest('Mike');
    const prepare = night.env.DB.prepare.bind(night.env.DB);
    vi.spyOn(night.env.DB, 'prepare').mockImplementation(sql => {
      const st = prepare(sql);
      if (sql.includes('owner_alerts')) st.bind = () => ({ all: () => new Promise(() => {}) }) as unknown as D1PreparedStatement;
      return st;
    });
    const planMs = ALERT_LIMITS.planMs;
    ALERT_LIMITS.planMs = 20;
    await order(g);
    ALERT_LIMITS.planMs = planMs;
    expect(night.alerts.map(a => a.body)).toEqual([`Mike #${g.code}: Final Ward`]);
  });

  it('a held custom request makes the alert that names it a loud one', async () => {
    const g = await guest('Mike');
    for (let i = 0; i < 3; i++) await order(g);
    await order(g, [customItem]);
    await order(await guest('Ann'));
    expect(night.alerts.map(a => a.priority)).toEqual(['default', 'default', 'default', 'high']);
  });

  it('new tabs together get 90 alerts a day, so a flood leaves room for the guests the bar has served', async () => {
    for (let i = 0; i < 200; i++) { await orderAndCancel(await guest(`Bot ${i}`)); later(2 * MIN); }
    expect(night.alerts).toHaveLength(90);
    const ann = await guest('Ann');
    await serve(ann);
    later(MIN);
    await order(ann);
    expect(night.alerts.at(-1)!.body).toMatch(/^Ann #/);
  });

  it('looks held rounds up by round, not by reading every open drink', async () => {
    const seen: string[] = [];
    const prepare = night.env.DB.prepare.bind(night.env.DB);
    vi.spyOn(night.env.DB, 'prepare').mockImplementation(sql => { seen.push(sql); return prepare(sql); });
    const g = await guest('Mike');
    for (let i = 0; i < 4; i++) await order(g);
    await cron();
    const sql = seen.find(q => q.includes('FROM held_rounds h JOIN'))!;
    const plan = (raw().prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map(r => r.detail);
    expect(plan.filter(d => /\bi\b/.test(d)).length).toBeGreaterThan(0);
    for (const d of plan.filter(x => /\bi\b/.test(x))) expect(d).toMatch(/idx_items_round/);
  });

  it('waitingText names as many tabs as fit and counts the rest', () => {
    const w: Waiting[] = Array.from({ length: 10 }, (_, i) => ({ name: `G${i}`, code: 'AAAA', custom: false, rounds: i ? ['a'] : ['a', 'b'] }));
    expect(waitingText(w, 1000)).toEqual({
      text: 'G0 #AAAA (2 rounds), G1 #AAAA, G2 #AAAA, G3 #AAAA, G4 #AAAA, G5 #AAAA, G6 #AAAA, G7 #AAAA, G8 #AAAA, G9 #AAAA', named: w, left: [],
    });
    const some = waitingText(w, 60);
    expect(some.text).toBe('G0 #AAAA (2 rounds), G1 #AAAA, G2 #AAAA and 7 more tabs');
    expect([some.named.length, some.left.length]).toEqual([3, 7]);
    expect(waitingText(w, 5)).toEqual({ text: '', named: [], left: w });
  });
});

// ---------------------------------------------------------------------------

describe('ordering while someone in the house floods the bar', () => {
  // 10 tabs that each send as fast as a tab may use up the 60 rounds a minute that one address gets.
  async function flood() {
    const bots: Guest[] = [];
    for (let i = 0; i < 10; i++) bots.push(await guest(`Bot ${i}`));
    let refused = 0;
    for (let n = 0; n < 7; n++) for (const b of bots) if ((await orderAndCancel(b)).body.code === 'rate_limited') refused++;
    expect(refused).toBe(10);
  }

  it('a guest the bar has served can still order; so can a friend', async () => {
    const ann = await guest('Ann');
    await serve(ann);
    const token = await login('frd');
    const t = (await json('POST', '/tabs', { name: 'Fred' }, { token })).body;
    later(MIN);
    await flood();
    expect((await order(ann)).status).toBe(201);
    expect((await order({ token, key: t.tab_key, id: t.tab.id, code: t.tab.code, name: 'Fred' })).status).toBe(201);
    expect((await order(await guest('New here'))).body.code).toBe('rate_limited');      // known gap, see the README
  });

  it('their own limit still holds, and trouble reading who was served means the limit from before', async () => {
    const ann = await guest('Ann');
    await serve(ann);
    later(MIN);
    await flood();
    for (let i = 0; i < 6; i++) expect((await orderAndCancel(ann)).status).toBe(201);
    expect((await order(ann)).body.code).toBe('rate_limited');

    later(MIN);
    await flood();
    const prepare = night.env.DB.prepare.bind(night.env.DB);
    vi.spyOn(night.env.DB, 'prepare').mockImplementation(sql => {
      if (sql.includes('AS served')) throw new Error('D1 hiccup');
      return prepare(sql);
    });
    expect((await order(ann)).body.code).toBe('rate_limited');
  });
});

// ---------------------------------------------------------------------------

describe('creator pool for new guests', () => {
  const create = (g: Guest, kind: 'create' | 'find' = 'create') =>
    json('POST', '/creator/creations', { brief: 'something smoky and bright', mode: 'dream', kind }, { token: g.token, tab: g.key });
  const PER_WINDOW = 8;                                         // creations in 10 minutes; a find is half of one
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
    expect(made).toHaveLength(40);
    expect(last.body.error).toMatch(/today's tries/);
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

  it('120 finds a day from tabs that are never served', async () => {
    let made = 0;
    for (let i = 0; i < 150; i++) {
      if ((await create(await guest(`F${i}`), 'find')).status === 202) made++;
      later(MIN);
    }
    expect(made).toBe(120);
  });

  it('the cron keeps what still counts, and forgets it after a day', async () => {
    for (let i = 0; i < 8; i++) await create(await guest(`T${i}`));
    await cron();
    expect(taken()).toBe(8);
    expect((await create(await guest('Next'))).body.code).toBe('new_guest_limit');
    later(24 * 60 * MIN + 1);
    await cron();
    expect(taken()).toBe(0);
  });

  it('banning the tabs that used up the day lets new guests in again', async () => {
    const bots: Guest[] = [];
    for (let i = 0; i < 40; i++) { bots.push(await guest(`Bot ${i}`)); expect((await create(bots[i]!)).status).toBe(202); later(2 * MIN); }
    later(12 * MIN);
    expect((await create(await guest('Ann'))).body.code).toBe('new_guest_limit');
    for (const b of bots.slice(0, 5)) await json('PATCH', `/tabs/${b.id}`, { banned: true }, { token: night.owner });
    expect((await create(await guest('Ann'))).status).toBe(202);
  });

  it('a drink marked Ready by anyone but the bar does not count as served', async () => {
    const g = await guest('Mike');
    const item = (await order(g)).body.round.items[0];
    raw().prepare(`INSERT INTO item_events (item_id, from_status, to_status, by_role, at) VALUES (?, 'received', 'ready', 'system', '')`).run(item.id);
    await create(g);
    expect(taken()).toBe(1);
  });

  it('a request that times out keeps its place: the creator may have accepted it', async () => {
    const g = await guest('Mike');
    const send = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/v1/creations')) throw new DOMException('timed out', 'TimeoutError');
      return send(url, init);
    });
    expect((await create(g)).body.code).toBe('creator_busy');
    expect(taken()).toBe(1);
    for (let i = 0; i < 7; i++) await create(await guest(`T${i}`));
    expect((await create(await guest('Ann'))).body.code).toBe('new_guest_limit');      // for the 10 minutes

    // An hour of this does not use up the day for everyone.
    for (let i = 0; i < 60; i++) { later(MIN); await create(await guest(`U${i}`)); }
    expect(taken()).toBeGreaterThan(45);
    vi.stubGlobal('fetch', send);
    later(11 * MIN);
    expect((await create(await guest('Ann'))).status).toBe(202);
  });

  it('friends are not held up by new tabs on the same address', async () => {
    const token = await login('frd');
    for (let i = 0; i < 5; i++) { const b = await guest(`Bot ${i}`); for (let n = 0; n < 4; n++) await create(b); }
    expect((await json('POST', '/creator/creations', { brief: 'something smoky and bright', mode: 'dream' }, { token })).status).toBe(202);
  });

  it('a request the creator refuses gives its place back', async () => {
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
    expect(found).toBe(6);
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
