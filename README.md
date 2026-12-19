# streeter-api

The single edge API for [streeter.cc](https://streeter.cc): a Cloudflare Worker (Hono + TypeScript) that
reads cocktails from the self-hosted Bar Assistant v6 and runs the friend order queue.
Served at `https://streeter.cc/api/v2/*`. Replaces the `streeter-pos` and `inventory` Workers once the
new site (Phase 3) cuts over.

```
Bar Assistant (homelab, Cloudflare Tunnel; bar stays private)
        │  read-only personal access token
        ▼
streeter-api Worker ── D1 (orders, bar nights, push subscriptions) ── KV (last-good BA snapshots)
        │        └── QueueHub Durable Object ── WebSocket ──▶ bar queue screen
        │        └── ntfy (new order alert)   └── Web Push ──▶ guest phones (Ready / Declined)
        ▼
streeter.cc site, friends' phones, bar queue screen
```

## Roles

| Role | How | Can |
| --- | --- | --- |
| public | no login | menu, cocktail names, photos, tags, ingredient names |
| `customer` | `CUSTOMER_PASSWORD` (party QR) | the above + order; 8 h sessions |
| `friend` | `FRIEND_PASSWORD` | full specs + order; 7 day sessions |
| `staff` / `owner` | `STAFF_PASSWORD` / `OWNER_PASSWORD` | specs, open/close the bar, run the queue |

Bump `<ROLE>_TOKEN_VERSION` to sign out everyone with that role.

## Endpoints (`/api/v2`)

| Method | Path | Who | Notes |
| --- | --- | --- | --- |
| POST | `/login` | anyone | `{ password }` → `{ role, token }`; 20/min/IP |
| GET | `/me` | anyone | current role |
| GET | `/bar` | public | name, description, image, `open` |
| GET | `/menu` | public | tonight's BA menu, each cocktail filtered by role |
| GET | `/cocktails` | public | `q`, `ingredient`, `tag`/`glass`/`method`/`collection` (numeric ids), `in_stock`, `sort`, `page`; 24 per page |
| GET | `/cocktails/:slug` | public | filtered by role |
| POST | `/bar/open`, `/bar/close` | staff, owner | ordering only works while open |
| POST | `/orders` | customer+ | `{ name, cocktail: slug, qty?, notes? }`; tonight's menu only; 3 open per guest |
| GET | `/orders/mine` | customer+ | this phone's orders |
| GET | `/orders/:id` | public | status polling |
| DELETE | `/orders/:id` | owner of order while Received; staff any open | marks Cancelled |
| POST | `/orders/:id/status` | staff, owner | `{ status: Received\|Making\|Ready\|Picked Up\|Declined, reason? }` |
| GET | `/queue` | staff, owner | open orders oldest first + last 20 finished |
| POST | `/queue/ticket` | staff, owner | `{ ticket, expires_in: 30 }`: one-time ticket for `/queue/ws` |
| GET | `/queue/ws?ticket=` | ticket holder | WebSocket upgrade; see "Realtime queue" |
| GET | `/push/key` | public | `{ key }`: VAPID public key (503 if push is not configured) |
| POST | `/push/subscribe` | any signed-in role | body is `PushSubscription.toJSON()`; up to 5 devices per session; 503 if not configured |
| DELETE | `/push/subscribe` | any signed-in role | `{ endpoint }` removes that device; no body removes all of this session's devices |
| GET | `/photos/:slug/:imageId[/thumb]` | public | cocktail photo (full size or BA's ~400px webp thumb); see "Cocktail photos" |

Responses with specs are `private, no-store`; public ones are cacheable. If Bar Assistant is down,
`/menu`, `/bar` and the first page of `/cocktails` fall back to the last good copy in KV.

## Cocktail photos

Cocktail JSON carries `image` and `thumb` as same-origin paths (`/api/v2/photos/<slug>/<imageId>[/thumb]`)
plus `placeholder` (Bar Assistant's ThumbHash). The Bar Assistant URL never reaches the browser.

- **Allowlist:** a photo is fetched from Bar Assistant only if the image belongs to a cocktail in `BA_BAR`.
  BA's cocktail detail route returns cocktails from every bar the token's user is in, so bar membership is
  confirmed with the bar-scoped list endpoint (`filter[id]`). The same check now guards `/cocktails/:slug`.
- **Caching:** edge cache (1 day) -> R2 bucket `streeter-photos` -> Bar Assistant. Browsers get
  `max-age=1y, immutable` because a new photo gets a new image id, so a new URL.
- **Homelab down:** photos already in R2 keep working. A cron (every 6 h) copies every public photo into R2
  (within a 40-subrequest budget per run; a photo that fails is skipped for 24 h so it can't starve the rest) and deletes copies of cocktails or images that left the bar. It never deletes
  when the cocktail list could not be read in full.
- **Rate limit:** requests that miss the edge cache and R2 (so would reach the homelab) are limited to 120/min per IP (`PHOTO_LIMITER`).
- **Safety:** upstream URLs are only ever on the `BA_URL` host, redirects are not followed, bodies are capped
  at 10 MB, and the type is taken from the file's magic bytes (JPEG, PNG, WebP, GIF, AVIF; never SVG/HTML).
- Without the `PHOTOS` binding the proxy still works, from the edge cache and Bar Assistant only.

## Realtime queue (WebSocket)

The bar queue screen gets live updates over a WebSocket instead of polling `/queue` every 5 s.
Browsers cannot send an `Authorization` header on a WebSocket upgrade, so the flow is:

1. `POST /api/v2/queue/ticket` with the staff/owner token (`Authorization: Bearer ...`).
   Response: `{ "ticket": "<43 chars>", "expires_in": 30 }`. The ticket works **once** and only for **30 seconds**.
2. Open `wss://streeter.cc/api/v2/queue/ws?ticket=<ticket>` from a page on an allowed origin
   (`ALLOWED_ORIGINS`). Do not request a subprotocol.
3. Before upgrading, the Worker rejects with plain HTTP: `426` (not a WebSocket request),
   `403` (missing or disallowed `Origin`), `401` (missing, used or expired ticket), `503` (hub not bound).
   Browsers only see these as a failed connection (`close` with code 1006); get a fresh ticket before each attempt.
4. After connecting, call `GET /api/v2/queue` once to load the current state, then apply events.
   Do this again after every reconnect, since events sent while disconnected are not replayed.

Server to client messages (JSON text frames):

| `type` | Fields | When |
| --- | --- | --- |
| `hello` | `role`, `at` | right after connecting |
| `order.created` | `order`, `at` | a guest placed an order |
| `order.updated` | `order`, `at` | any status change, including `Cancelled` by a guest or staff |
| `bar.opened` | `at` | `POST /bar/open` |
| `bar.closed` | `at` | `POST /bar/close` |
| `pong` | | reply to a ping |

`order` has the same shape as `GET /orders/:id` (`id, guest_name, cocktail_slug, cocktail_name, qty, notes,
status, status_reason, created_at, updated_at`); session hashes are never sent. `at` is an ISO timestamp.
Ignore unknown types so new ones can be added later.

Client to server: only `{"type":"ping"}`, answered with `{"type":"pong"}`. Send it every 30 s; if no pong
arrives within 10 s, close and reconnect. Everything else is ignored: all changes go through the HTTP API.

Close codes: `4001` means the staff session behind the ticket expired: sign in again. Any other close:
reconnect with backoff (1 s, 2 s, 4 s ... up to 30 s) and a new ticket.

**Always keep polling as a fallback.** While the socket is not open, poll `/queue` every 5 s as before;
stop polling once it is open again. Guests' `/orders/mine` page keeps polling (every 10 s) and also gets
Web Push (below).

Example client:

```js
const API = 'https://streeter.cc/api/v2';

function connectQueue(token, onEvent, onState) {
  let ws, pingTimer, pongTimer, pollTimer, retry = 0, stopped = false;

  const poll = async () => onState(await (await fetch(`${API}/queue`, { headers: { Authorization: `Bearer ${token}` } })).json());
  const startPolling = () => { if (!pollTimer) { poll(); pollTimer = setInterval(poll, 5000); } };
  const stopPolling = () => { clearInterval(pollTimer); pollTimer = null; };

  async function open() {
    startPolling();
    try {
      const r = await fetch(`${API}/queue/ticket`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
      if (!r.ok) throw new Error(`ticket ${r.status}`);
      const { ticket } = await r.json();
      ws = new WebSocket(`${API.replace(/^http/, 'ws')}/queue/ws?ticket=${encodeURIComponent(ticket)}`);
    } catch { return reconnect(); }

    ws.onopen = () => {
      retry = 0;
      stopPolling();
      poll(); // full state once, then events
      pingTimer = setInterval(() => {
        ws.send('{"type":"ping"}');
        pongTimer = setTimeout(() => ws.close(), 10000);
      }, 30000);
    };
    ws.onmessage = e => {
      const msg = JSON.parse(e.data);
      if (msg.type === 'pong') return clearTimeout(pongTimer);
      onEvent(msg); // order.created / order.updated / bar.opened / bar.closed / hello
    };
    ws.onclose = e => {
      clearInterval(pingTimer); clearTimeout(pongTimer);
      if (e.code === 4001) { stopped = true; startPolling(); return; } // session expired: sign in again
      reconnect();
    };
  }

  function reconnect() {
    if (stopped) return;
    startPolling();
    setTimeout(open, Math.min(30000, 1000 * 2 ** retry++));
  }

  open();
  return () => { stopped = true; stopPolling(); ws?.close(1000); };
}
```

Internals: one `QueueHub` Durable Object (`idFromName('bar')`) holds the sockets with the WebSocket Hibernation
API, so idle sockets cost nothing. Pings are answered by the runtime's auto-response without waking the object.
The Worker notifies the hub after each order change or bar open/close via `waitUntil`, so the HTTP response
never waits on it. Tickets are stored hashed in D1 (`ws_tickets`) and deleted when used. A socket is closed
(`4001`) once the staff token that bought its ticket expires; bumping `STAFF_TOKEN_VERSION` does not close
sockets that are already open (they end at the token's original expiry, at most 24 h).

## Notifications

**ntfy (new order alert to the owner).** When `NTFY_URL` is set, every new order is POSTed there:
title `New order`, body like `Al: 2x Final Ward - less sweet`, priority `high`, tag `cocktail`.
Failures are logged and never affect the order. Unset `NTFY_URL` turns it off.

**Web Push (guest's phone, order Ready or Declined).** The site's service worker subscribes with the
VAPID key from `/push/key` and sends the subscription to `POST /push/subscribe`. Subscriptions belong to the
signed-in session and expire with its token. When staff set an order to `Ready` or `Declined`, every
subscription of the guest who placed it gets a push; subscriptions the push service reports gone (404/410)
are deleted. Only endpoints on the major push services (Google FCM, Mozilla, Apple, Windows WNS) are accepted.
Payload the service worker receives (`event.data.json()`):

```json
{ "type": "order.status", "title": "Your drink is ready", "body": "2x Final Ward is ready at the bar",
  "order": { "id": "A1B2C3D4E5", "status": "Ready", "status_reason": null, "cocktail_name": "Final Ward", "qty": 2 } }
```

Encryption (RFC 8291, aes128gcm) and VAPID (RFC 8292, ES256) are implemented with Web Crypto in `src/webpush.ts`
and tested against the RFC 8291 test vector. On iPhone, Web Push only works after the site is added to the Home Screen.

## Setup (first time)

1. Install Node.js 22, then `npm install`.
2. `npx wrangler login`
3. `npx wrangler d1 create streeter-api` and `npx wrangler kv namespace create CACHE`; paste both ids into `wrangler.toml`.
4. `npm run db:migrate`
5. In Bar Assistant (Settings > Personal access tokens), create a token with only `cocktails.read`,
   `ingredients.read`, `bars.read` and `menu.read`. Then set secrets:
   ```bash
   npx wrangler secret put JWT_SECRET               # same value as streeter-pos and inventory
   npx wrangler secret put OWNER_PASSWORD
   npx wrangler secret put STAFF_PASSWORD
   npx wrangler secret put FRIEND_PASSWORD
   npx wrangler secret put CUSTOMER_PASSWORD
   npx wrangler secret put BA_TOKEN
   ```
6. In Bar Assistant: keep the bar **private** (public bars expose full specs at `/api/public/...`), build
   tonight's menu, and set `BA_BAR` to the bar's numeric id (`1` = Streeters Distillery).
7. `npx wrangler r2 bucket create streeter-photos` (photo copies; binding `PHOTOS`).
8. `npm run deploy`. The first deploy also creates the `QueueHub` Durable Object (migration tag `v1` in `wrangler.toml`).

### Enable ntfy alerts (optional)

1. Install the ntfy app on your phone and subscribe to a topic with a long random name (for example
   `streeters-7f3k9q`) on your ntfy server, or on `https://ntfy.sh` if you do not run your own.
2. Store the full topic URL as a secret (not in `wrangler.toml`: this repo is public and anyone who knows a
   ntfy.sh topic name can read it): `npx wrangler secret put NTFY_URL`, then paste e.g. `https://ntfy.sh/streeters-7f3k9q`.
3. If your ntfy server requires login, create an access token there (`ntfy token add <user>` or the web UI,
   Account > Access tokens) and run `npx wrangler secret put NTFY_TOKEN`.
4. `npm run deploy`, open the bar, place a test order, and check the alert arrives.

### Enable Web Push (optional)

1. Generate a key pair once: `npm run vapid:keys` (prints `VAPID_PUBLIC_KEY=...` and `VAPID_PRIVATE_KEY=...`).
   `npx web-push generate-vapid-keys` gives keys in the same format if you prefer it.
2. Store them as secrets, plus a contact address push services can reach you at:
   ```bash
   npx wrangler secret put VAPID_PUBLIC_KEY    # paste the public key
   npx wrangler secret put VAPID_PRIVATE_KEY   # paste the private key
   npx wrangler secret put VAPID_SUBJECT       # e.g. mailto:you@example.com
   ```
3. `npm run db:migrate` (applies `0002_realtime.sql` if not yet applied), then `npm run deploy`.
4. Check `curl https://streeter.cc/api/v2/push/key` returns your public key.
   Keep the same keys afterwards: changing them invalidates every existing subscription.

## Smoke test after a deploy

`scripts/smoke.mjs` checks the live API and prints each check as it runs (Node.js 22+, no install needed):

```bash
node scripts/smoke.mjs                                    # public: bar, menu, list, detail, no spec leaks, bad password, CORS
STAFF_PASSWORD=... FRIEND_PASSWORD=... node scripts/smoke.mjs   # + friend sees specs, staff queue, live WebSocket
STAFF_PASSWORD=... CUSTOMER_PASSWORD=... node scripts/smoke.mjs --order   # + one test order, then cancels it (bar must be open)
```

Set `API_BASE` to test somewhere else (for example `API_BASE=http://127.0.0.1:8787/api/v2` against `npm run dev`).
Read-only unless `--order` is passed.

## Develop

```bash
npm run typecheck
npm test          # Vitest; D1 is emulated with node:sqlite, Bar Assistant, ntfy, push services and the
                  # Durable Object are faked (`cloudflare:workers` is aliased to test/stubs in vitest.config.ts)
npm run dev       # wrangler dev (put secrets in .dev.vars)
```
