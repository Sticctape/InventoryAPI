# streeter-api

The single edge API for [streeter.cc](https://streeter.cc): a Cloudflare Worker (Hono + TypeScript) that
reads cocktails from the self-hosted Bar Assistant v6 and runs the friend order queue.
Served at `https://streeter.cc/api/v2/*`. Replaces the `streeter-pos` and `inventory` Workers once the
new site (Phase 3) cuts over.

```
Bar Assistant (homelab, Cloudflare Tunnel; bar stays private)
        │  read-only personal access token
        ▼
streeter-api Worker ── D1 (orders, bar nights) ── KV (last-good BA snapshots)
        │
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

Responses with specs are `private, no-store`; public ones are cacheable. If Bar Assistant is down,
`/menu`, `/bar` and the first page of `/cocktails` fall back to the last good copy in KV.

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
7. `npm run deploy`

## Develop

```bash
npm run typecheck
npm test          # Vitest; D1 is emulated with node:sqlite, Bar Assistant is mocked
npm run dev       # wrangler dev (put secrets in .dev.vars)
```
