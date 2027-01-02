// The code in the QR codes: it signs a guest in and nothing more, and the owner can take it back.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { json, later, login, MIN, night, raw, useNight } from './night';

/* eslint-disable @typescript-eslint/no-explicit-any */
useNight();
const scan = (code: unknown, ip?: string) => json('POST', '/login/link', { code }, { ip });
const link = async (token = night.owner) => (await json('GET', '/guest-link', undefined, { token })).body as { on: boolean; code: string | null };
const change = (body: unknown, token = night.owner) => json('POST', '/guest-link', body, { token });
const refused = { status: 403, body: { code: 'link_off' } };

describe('scanning a card', () => {
  it('signs the guest in, as a guest', async () => {
    const { on, code } = await link();
    expect(on).toBe(true); // from the start, nothing to set up
    expect(code).toMatch(/^[0-9a-f]{24}$/);
    const r = await scan(code);
    expect(r).toMatchObject({ status: 200, body: { role: 'customer' } });
    expect((await json('GET', '/me', undefined, { token: r.body.token })).body).toEqual({ role: 'customer' });
    expect((await json('GET', '/queue', undefined, { token: r.body.token })).status).toBe(403);
    const drink = await json('GET', '/cocktails/final-ward-1', undefined, { token: r.body.token });
    expect(JSON.stringify(drink.body)).not.toContain('amount');
    expect((await json('POST', '/tabs', { name: 'Mike' }, { token: r.body.token })).status).toBe(201);
  });

  it('lasts as long as a typed guest password', async () => {
    const expiry = (t: string) => JSON.parse(Buffer.from(t.split('.')[1]!, 'base64url').toString()).exp;
    expect(expiry((await scan((await link()).code)).body.token)).toBe(expiry(await login('cus')));
  });

  it('turns away anything that is not the code', async () => {
    const code = (await link()).code!;
    for (const wrong of ['', undefined, null, 1, {}, [code], 'cus', 'own', code.slice(0, -1), `${code}0`, code.toUpperCase(), 'f'.repeat(24)]) {
      if (wrong !== code) expect(await scan(wrong), String(wrong)).toMatchObject(refused);
    }
    expect((await json('POST', '/login/link')).status).toBe(403);
    expect((await json('POST', '/login', { password: code })).status).toBe(401); // it is no password either
  });

  it('works for a whole party on one Wi-Fi address, all at once', async () => {
    const { code } = await link();
    const all = await Promise.all(Array.from({ length: 40 }, () => scan(code)));
    expect(all.map(r => r.status)).toEqual(Array(40).fill(200));
    expect(new Set(all.map(r => r.body.token)).size).toBe(40);
  });

  it('wrong passwords from the same address do not block it, and the other way around', async () => {
    const { code } = await link();
    for (let n = 0; n < 70; n++) await json('POST', '/login', { password: 'nope' });
    expect((await json('POST', '/login', { password: 'cus' })).status).toBe(429);
    expect((await scan(code)).status).toBe(200);
    later(2 * MIN);
    for (let n = 0; n < 70; n++) await scan('nope');
    expect(await scan(code)).toMatchObject({ status: 429, body: { code: 'rate_limited' } });
    expect((await json('POST', '/login', { password: 'cus' })).status).toBe(200);
  });
});

describe('who gets the code', () => {
  it('staff and the owner read it, only the owner changes it', async () => {
    const [guest, friend] = [await login('cus'), await login('frd')];
    expect(await link(night.staff)).toEqual(await link());
    expect((await json('GET', '/guest-link')).status).toBe(401);
    expect((await json('POST', '/guest-link', { on: false })).status).toBe(401);
    for (const token of [guest, friend]) expect((await json('GET', '/guest-link', undefined, { token })).status).toBe(403);
    for (const token of [guest, friend, night.staff]) {
      expect((await change({ on: false }, token)).status).toBe(403);
      expect((await change({ renew: true }, token)).status).toBe(403);
    }
    expect((await link()).on).toBe(true);
  });

  it('is nowhere in the database', async () => {
    const before = (await link()).code!;
    const after = (await change({ renew: true })).body.code as string;
    const settings = JSON.stringify(raw().prepare('SELECT * FROM settings').all());
    for (const secret of [before, after, 'cus']) expect(settings).not.toContain(secret);
  });
});

describe('taking it back', () => {
  it('off stops every card, on brings the same cards back', async () => {
    const { code } = await link();
    expect((await change({ on: false })).body).toEqual({ on: false, code: null });
    expect(await link(night.staff)).toEqual({ on: false, code: null });
    expect(await scan(code)).toMatchObject(refused);
    expect((await json('POST', '/login', { password: 'cus' })).status).toBe(200); // the password still works
    expect((await change({ on: true })).body).toEqual({ on: true, code });
    expect((await scan(code)).status).toBe(200);
  });

  it('a new code ends the old cards for good', async () => {
    const old = (await link()).code;
    const fresh = (await change({ renew: true })).body.code;
    expect(fresh).toMatch(/^[0-9a-f]{24}$/);
    expect(fresh).not.toBe(old);
    expect(await scan(old)).toMatchObject(refused);
    expect((await scan(fresh)).status).toBe(200);
    await change({ on: false });
    expect((await change({ on: true })).body.code).toBe(fresh);
  });

  it('a new code while it is off leaves it off, unless asked', async () => {
    await change({ on: false });
    expect((await change({ renew: true })).body).toEqual({ on: false, code: null });
    expect((await change({ renew: true, on: true })).body).toMatchObject({ on: true, code: expect.any(String) });
  });

  it('a new guest password ends the old cards too', async () => {
    const { code } = await link();
    night.env.CUSTOMER_PASSWORD = 'new';
    expect(await scan(code)).toMatchObject(refused);
    expect((await scan((await link()).code)).status).toBe(200);
  });

  // Also what keeps the code from giving the password away: without the secret nobody can check a guess against a card.
  it('and so does a new JWT_SECRET', async () => {
    const { code } = await link();
    night.env.JWT_SECRET = 'another-secret-another-secret-another';
    expect(await scan(code)).toMatchObject(refused);
  });

  it('without a guest password there is no code', async () => {
    const { code } = await link();
    delete night.env.CUSTOMER_PASSWORD;
    expect(await scan(code)).toMatchObject(refused);
    for (const r of [await json('GET', '/guest-link', undefined, { token: night.owner }), await change({ on: true })]) {
      expect(r).toMatchObject({ status: 503, body: { code: 'not_configured' } });
    }
  });

  it('refuses a change it does not understand', async () => {
    for (const body of [undefined, {}, { on: 'yes' }, { renew: 1 }]) expect((await change(body)).status).toBe(400);
    expect((await link()).on).toBe(true);
  });
});

// One code is cut into a wooden menu, which can't be printed again.
describe('the code that is kept', () => {
  /** What the README says to do: keep today's code, and give the cards from now on another one. */
  async function keep() {
    const wooden = (await link()).code!;
    raw().prepare("INSERT INTO settings (key, value, updated_at) VALUES ('guest_link_keepsake', ?, '2027-01-02')").run(createHash('sha256').update(wooden).digest('hex'));
    const cards = (await change({ renew: true })).body.code as string;
    expect(cards).not.toBe(wooden);
    return { wooden, cards };
  }

  it('survives a new code, a new guest password and a new JWT_SECRET, and makes guests like any other', async () => {
    const { wooden, cards } = await keep();
    expect(await scan(wooden)).toMatchObject({ status: 200, body: { role: 'customer' } });
    expect((await scan(cards)).status).toBe(200);
    await change({ renew: true });
    night.env.CUSTOMER_PASSWORD = 'new';
    expect(await scan(cards)).toMatchObject(refused);
    expect((await scan(wooden)).status).toBe(200);
    night.env.JWT_SECRET = 'another-secret-another-secret-another';
    const r = await scan(wooden);
    expect((await json('GET', '/me', undefined, { token: r.body.token })).body).toEqual({ role: 'customer' });
  });

  it('has a switch of its own, which leaves the cards alone', async () => {
    const { wooden, cards } = await keep();
    expect(await link()).toEqual({ on: true, code: cards, keepsake: true });
    expect((await change({ keepsake: false })).body).toEqual({ on: true, code: cards, keepsake: false });
    expect(await scan(wooden)).toMatchObject(refused);
    expect((await scan(cards)).status).toBe(200);
    await change({ renew: true });
    expect(await scan(wooden), 'a new code does not bring it back').toMatchObject(refused);
    expect((await change({ keepsake: true })).body).toMatchObject({ on: true, keepsake: true });
    expect((await scan(wooden)).status).toBe(200);
  });

  it('is off while scanning is off for everybody, and then goes back to what it was', async () => {
    const { wooden, cards } = await keep();
    expect((await change({ on: false })).body).toEqual({ on: false, code: null, keepsake: true });
    for (const code of [wooden, cards]) expect(await scan(code)).toMatchObject(refused);
    await change({ on: true });
    expect((await scan(wooden)).status).toBe(200);
    await change({ keepsake: false, on: false });
    await change({ on: true });
    expect(await scan(wooden)).toMatchObject(refused);
  });

  it('can be switched off even while the cards still have the same code', async () => {
    const { wooden } = await keep();
    raw().prepare("DELETE FROM settings WHERE key = 'guest_link_batch'").run();
    expect((await link()).code).toBe(wooden);
    await change({ keepsake: false });
    expect(await scan(wooden)).toMatchObject(refused);
  });

  it('what is stored signs nobody in, and only the owner has the switch', async () => {
    const { wooden } = await keep();
    const rows = raw().prepare("SELECT value FROM settings WHERE key LIKE 'guest_link%'").all() as { value: string }[];
    expect(rows.length).toBe(2);
    for (const { value } of rows) expect(await scan(value)).toMatchObject(refused);
    for (const wrong of [wooden.slice(0, -1), `${wooden}0`, wooden.toUpperCase(), [wooden], '']) expect(await scan(wrong), String(wrong)).toMatchObject(refused);
    for (const token of [await login('cus'), night.staff]) expect((await change({ keepsake: false }, token)).status).toBe(403);
    expect((await change({ keepsake: 'no' })).status).toBe(400);
    expect((await scan(wooden)).status).toBe(200);
  });

  it('needs a guest password to exist, like every code', async () => {
    const { wooden } = await keep();
    delete night.env.CUSTOMER_PASSWORD;
    expect(await scan(wooden)).toMatchObject(refused);
  });
});
