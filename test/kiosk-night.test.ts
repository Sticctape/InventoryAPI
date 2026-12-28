// The kiosk on a bar night with rate limiters that really count: how its orders reach the owner's phone, and that
// nobody on the same address can use up its limits.
import { expect, it } from 'vitest';
import { type Guest, MIN, count, cron, guest, json, later, night, order, orderAndCancel, queue, raw, settle, useNight } from './night';

useNight();

let idem = 0;
const newKiosk = async () => (await json('POST', '/kiosks', undefined, { token: night.staff })).body.kiosk_key as string;
async function kioskOrder(key: string, name: string) {
  const r = await json('POST', '/kiosk/rounds', { name, items: [{ type: 'menu', cocktail: 'final-ward-1' }] },
    { headers: { 'X-Kiosk-Key': key, 'Idempotency-Key': `kiosk-night-${++idem}` } });
  await settle();
  return r;
}
const start = () => raw().exec("UPDATE items SET status = 'making' WHERE status = 'received'");
const from = (name: string) => night.alerts.filter(a => a.body.startsWith(name)).length;

it('rings for kiosk orders when new tabs on phones have used up theirs', async () => {
  const kiosk = await newKiosk();
  for (let i = 0; i < 40; i++) { await orderAndCancel(await guest(`Bot ${i}`)); later(MIN); }
  expect(from('Bot')).toBe(36);
  await kioskOrder(kiosk, 'Ann');
  expect(night.alerts.at(-1)!.body).toMatch(/^Ann #.... \(kiosk\): /);
});

it('and the other way around: a busy kiosk leaves new guests their alerts', async () => {
  const kiosk = await newKiosk();
  for (let i = 0; i < 40; i++) { expect((await kioskOrder(kiosk, `Tablet ${i}`)).status).toBe(201); start(); later(MIN); }
  expect(from('Tablet')).toBe(36);
  await order(await guest('Ann'));
  expect(night.alerts.at(-1)!.body).toMatch(/^Ann #/);
});

it('a kiosk order that is held back is in the queue at once and named soon after, ahead of new tabs', async () => {
  const kiosk = await newKiosk();
  raw().prepare("INSERT INTO owner_alerts (kind, at) SELECT 'round', ? FROM (SELECT 1 FROM sqlite_master LIMIT 12)").run(Date.now());
  await order(await guest('Phone'));
  later(1000);
  expect((await kioskOrder(kiosk, 'Ann')).status).toBe(201);
  expect(night.alerts).toHaveLength(0);
  expect((await queue()).map(r => r.tab.name).sort()).toEqual(['Ann', 'Phone']);
  await cron();
  expect(night.alerts).toHaveLength(1);
  expect(night.alerts[0]!.body.split('\n')[1]).toMatch(/^Ann #...., Phone #....$/);
  expect(count('SELECT COUNT(*) AS n FROM held_rounds')).toBe(0);
});

it('still takes orders while someone on the same address uses up the minute', async () => {
  const kiosk = await newKiosk();
  const bots: Guest[] = [];
  for (let i = 0; i < 11; i++) bots.push(await guest(`Bot ${i}`));
  let refused = 0;
  for (let n = 0; n < 6; n++) for (const b of bots) if ((await orderAndCancel(b)).body.code === 'rate_limited') refused++;
  expect(refused).toBeGreaterThan(0);
  expect((await kioskOrder(kiosk, 'Ann')).status).toBe(201);
  // Its own limit holds all the same.
  for (let i = 0; i < 5; i++) expect((await kioskOrder(kiosk, 'Ann')).status).toBe(201);
  expect((await kioskOrder(kiosk, 'Ann')).body.code).toBe('rate_limited');
});
