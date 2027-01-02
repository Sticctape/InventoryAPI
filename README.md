# streeter-api

The single edge API for [streeter.cc](https://streeter.cc): a Cloudflare Worker (Hono + TypeScript) that
reads cocktails from the self-hosted Bar Assistant v6 and runs the friend order queue.
Served at `https://streeter.cc/api/v2/*`. It replaced the old `streeter-pos` and `inventory` Workers.

```
Bar Assistant (homelab, Cloudflare Tunnel; bar stays private)
        │  read-only personal access token
        ▼
streeter-api Worker ── D1 (tabs, rounds, items, bar nights, push subscriptions) ── KV (last-good BA snapshots)
        │        └── QueueHub Durable Object ── WebSocket ──▶ bar queue screen
        │        └── ntfy (new order alert)   └── Web Push ──▶ guest phones (Ready / Declined / question / cancelled)
        ▼
streeter.cc site, friends' phones, bar queue screen
```

## Documentation

- [CHANGELOG.md](CHANGELOG.md): what changed in this API and when it went live, newest first.
- [Release notes, December 2026](docs/release-notes/december-2026.md): the whole release in plain words.
- [Host guide](https://github.com/Sticctape/sticctape.github.io/blob/main/docs/host-guide/README.md) (in the site's repo):
  how to run a party with the site, step by step.

## Roles

| Role | How | Can |
| --- | --- | --- |
| public | no login | menu, cocktail names, photos, tags, ingredient names |
| `customer` | `CUSTOMER_PASSWORD`, or scanning a QR code (see "Guest sign-in code") | the above + order; 8 h sessions |
| `friend` | `FRIEND_PASSWORD` | full specs + order; 7 day sessions |
| `staff` / `owner` | `STAFF_PASSWORD` / `OWNER_PASSWORD` | specs, open/close the bar, run the queue; 24 h sessions |
| kiosk | a key that staff make on a tablet | the public view + send rounds, nothing else. With the tablet's PIN: a `staff` session for that tablet; see "Kiosk" |

Bump `<ROLE>_TOKEN_VERSION` to sign out everyone with that role.

## Endpoints (`/api/v2`)

| Method | Path | Who | Notes |
| --- | --- | --- | --- |
| POST | `/login` | anyone | `{ password }` → `{ role, token }`; 60/min/IP |
| POST | `/login/link` | anyone | `{ code }` from a scanned QR code → `{ role: "customer", token }`; 403 `link_off`; 60/min/IP, counted apart from `/login` |
| GET | `/guest-link` | staff, owner | `{ on, code, keepsake? }`, `code` is null while it is off; see "Guest sign-in code" |
| POST | `/guest-link` | owner | `{ on }`, `{ renew: true }` and/or `{ keepsake }` → same as GET |
| GET | `/me` | anyone | current role |
| GET | `/bar` | public | `name`, `subtitle`, `description`, `open` |
| GET | `/menu` | public | tonight's menu: the party or season that is on (see "Seasonal and party menus"), else BA's; each cocktail filtered by role |
| GET | `/cocktails` | any signed-in role; anyone else gets four drinks, see "The library without a sign-in" | `q`, `ingredient`, `tag`/`glass`/`method`/`collection` (numeric ids), `in_stock=true` (only what we can make right now, see "Off-menu drinks"), `sort`, `page`; 24 per page. `sort=random`: see "The library at random" |
| GET | `/cocktails/:slug` | public, by slug only (Bar Assistant's number for a drink works with a login) | filtered by role; spec roles also get `dilution_percentage` from the BA method (batch calculator), as on every route that returns cocktails |
| GET | `/featured` | public | the drink of the week, or null; see "Drink of the week" |
| GET | `/song-art/:code` | whoever has the code (signed-in people get it) | cover of the song playing now; see "Now playing" |
| POST | `/bar/open`, `/bar/close` | staff, owner | ordering only works while open |
| POST | `/queue/ticket` | staff, owner | `{ ticket, expires_in: 30 }`: one-time ticket for `/queue/ws` |
| GET | `/queue/ws?ticket=` | ticket holder | WebSocket upgrade; see "Realtime queue" |
| GET | `/push/key` | public | `{ key }`: VAPID public key (503 if push is not configured) |
| POST | `/push/subscribe` | any signed-in role | body is `PushSubscription.toJSON()`; up to 5 devices per session and 10 per tab; 503 if not configured |
| DELETE | `/push/subscribe` | any signed-in role | `{ endpoint }` removes that device; no body removes all of this session's devices |
| GET | `/photos/:slug/:imageId-:version[/thumb]` | public | cocktail photo (full size or BA's ~400px webp thumb); see "Cocktail photos" |

`GET /bar` also returns the POS v2 bar-night state (`night_id`, `opened_at`, `paused`, `pause_message`, `eighty_six`)
the live `party` (or null) and `off_menu` (see "Off-menu drinks"), and
every cocktail in `GET /menu` carries `eighty_six: boolean`. `POST /push/subscribe` with an `X-Tab-Key` header
binds the subscription to that tab (it then outlives the login, 30 days). The staff-only endpoints above
(`/bar/open`, `/bar/close`, `/queue`, `/queue/ticket`) answer 401 when not signed in and 403 when signed in without a
staff role (so the site does not treat a guest's login as dead).

Rate limits are sized for a house party where every guest shares one home IP: per IP `LOGIN_LIMITER` 60/min (typed
passwords and scanned codes each have their own 60),
`TAB_LIMITER` 30/min, `ORDER_IP_LIMITER` 60/min (it only holds back guests the bar has not served yet, see "Abuse
limits"), `PIN_LIMITER` 20/min (also per tab for PIN changes); per tab `ORDER_LIMITER` 6/min (also per login for PIN
recovery). The creator has its own, see "Cocktail creator". PINs are PBKDF2-SHA256, 20k iterations, stored as
`pbkdf2$<iterations>$<hex>` (a bare hex hash is read as the earlier 100k format); the wrong-PIN locks (see "Abuse
limits") are what protects a 4-digit PIN.

## Guest sign-in code

Guests don't have to type the guest password: the QR codes the site makes carry a code of their own, and scanning one signs
the phone in as a guest (`src/guest-link.ts`). It can only ever make somebody a `customer`, and the password still works.

- **The link** is `https://streeter.cc/menu/?signin#g=<code>`. What comes after the `#` stays in the browser, so the code is not
  in a request address, a log or a referrer. The site takes it out of the address bar and sends it to `POST /login/link`.
- **The code** is worked out from `CUSTOMER_PASSWORD`, `JWT_SECRET` and a batch number (24 hex characters, 96 bits). The
  password can't be read back out of it, and it is not stored anywhere, so there is nothing to find in a database backup.
- **The owner** can switch it off and on again on the site's print page, and the same cards work again afterwards. **Make a new
  code** changes the batch number, and cards printed before that never sign anybody in again.
- **A new `CUSTOMER_PASSWORD` or `JWT_SECRET` also ends every code** that was printed. Print new cards then. The code under
  "One code is kept" below is the exception.
- Someone who is signed in stays signed in when the code changes. Only a new `JWT_SECRET` signs everyone out, the bar too. Bump
  `CUSTOMER_TOKEN_VERSION` to sign guests out.
  That alone does not stop the code: whoever still has a card scans it and is back in.
- Anyone with a photo of a card can sign in as a guest from anywhere. They can read the menu, open a tab and order while the
  bar is open. Ban the tab first. A new code only stops new scans: it signs nobody out, and a password that is printed on the
  card still works. To shut somebody out for good, switch off the code that is kept, set a new `CUSTOMER_PASSWORD` and bump
  `CUSTOMER_TOKEN_VERSION`.
- It is on unless it was switched off. The two settings are the rows `guest_link` and `guest_link_batch` in the table `settings`
  (migration 0018).

**One code is kept.** A handmade wooden menu has a code on it and can't be printed again. That one keeps signing guests in after
**Make a new code**, a new guest password and a new `JWT_SECRET`. So does every card and link with the same code.

- **Its own switch** is `{ keepsake: false }`, on the print page too. It leaves the other cards alone. `{ on: false }` switches
  everything off, this code included.
- **Stored** is only its SHA-256, in the row `guest_link_keepsake`, and the switch in `guest_link_keepsake_switch`. A hash of 96
  random bits can't be turned back into the code. Without the first row there is no such code, and `keepsake` is not in the answer.
- **To keep a code**, write the SHA-256 (lowercase hex) of the 24 characters after `#g=` to `guest_link_keepsake`, then make a new
  code, so that the cards from then on have another one. There is room for one. Never put the code itself in this repo.
- **A Worker from before 2027-01-02** doesn't know about it and refuses this code, until the newer one is back.

## POS v2 (tabs, rounds, custom requests)

The exact shapes, codes and status names are in `src/pos.ts`, `src/pos-routes.ts` and `src/tabs.ts`, and in
`src/lib/pos-types.ts` in the site's repo. This section is the map.
All POS responses are `Cache-Control: no-store`; errors are `{ error, code, ... }`.
**[tab]** = signed in + `X-Tab-Key` (missing/unknown: 401 `tab_required`, banned: 403 `tab_banned`).

| Method | Path | Who | Notes |
| --- | --- | --- | --- |
| POST | `/tabs` | signed in | `{ name, pin? }` -> 201 `{ tab, tab_key }`; `TAB_LIMITER` per IP |
| GET / PATCH | `/tabs/me` | [tab] | PATCH `{ name?, pin?: "1234" \| null }`; setting a PIN is limited per tab (`PIN_LIMITER`) |
| POST | `/tabs/recover` | signed in | `{ code, pin }` -> new key; 401 `bad_pin`; too many wrong PINs -> 429 `locked` (the message says for how long; see "Abuse limits"); `ORDER_LIMITER` per login and `PIN_LIMITER` per IP |
| POST | `/tabs/me/forget` | [tab] | optional `{ endpoint }`; drops this device's key, that push subscription, and the tab's subscriptions made by this login |
| GET | `/tabs/me/receipt?night=<id>\|all` | [tab] | joke receipt, always $0.00 due; see [Receipts](#receipts) |
| GET | `/tabs?q=` | owner | last 200 tabs by activity |
| PATCH / DELETE | `/tabs/:id` | owner | `{ name?, banned? }`; DELETE removes the tab and all its history |
| POST | `/tabs/:id/merge` | owner | `{ into }` moves rounds, keys and push subscriptions, deletes the source |
| POST | `/rounds` | [tab] | `Idempotency-Key` header required; 1-6 items (menu or custom); see checks below |
| GET | `/rounds/mine` | [tab] | `{ tab, open, history }`: `open` = rounds of the current open night with an open item; everything else is history (up to 30 nights) |
| DELETE | `/items/:id` | [tab] | cancel own item while `received`/`needs_reply`, else 409 `in_progress` |
| POST | `/items/:id/reply` | [tab] | answer the bartender's question (`needs_reply` -> `received`) |
| POST | `/items/:id/rating` | [tab] | `{ rating: -1\|0\|1 }` on a completed item |
| GET | `/queue` | staff | `{ bar, open, done, low }`; `low` is under "Stock countdown" (the site still adds `?v=2`, which is ignored) |
| GET, POST | `/options` | owner | switch drink options on and off; see "Drink options" |
| POST | `/items/:id/status` | staff | `{ status, version, reason? }`; enforced transitions, 409 `stale` / `bad_transition` |
| POST | `/items/:id/ask` | staff | `{ message, version }` question on a custom item |
| POST | `/items/:id/made` | staff | `{ slug?, name?, version? }` what was actually made; one of slug/name required (400); 409 `bad_transition` on cancelled/declined, 409 `stale` on a version mismatch |
| POST | `/rounds/:id/priority` | staff | `{ priority }` |
| POST | `/items/:id/save-to-ba` | owner | completed custom -> draft cocktail in `BA_DRAFT_BAR` (needs `BA_WRITE_TOKEN`, else 503) |
| POST | `/bar/pause` | staff | `{ paused, message? }` |
| POST | `/bar/off-menu` | staff | `{ on }`: whether guests may order what isn't on tonight's menu; see "Off-menu drinks" |
| POST | `/menu/86` | staff | `{ slug, out }` per night |
| POST | `/bar/close` | staff | `{ open_items?: 'cancel'\|'complete' }`; open items and no choice -> 409 `open_items`. No body at all closes and cancels leftovers |
| GET | `/stats/nights`, `/stats/nights/:id`, `/stats/export.csv?night=<id>` or `?from=&to=` | owner | per-night summary and CSV (formula-injection safe). `night` wins over from/to. `from`/`to` are full ISO instants or `YYYY-MM-DD` (UTC; a bare `to` date includes that whole day); bounds compare against the item's `created_at` |
| GET | `/stats/nights/:id/receipt` | owner | the whole party on one [receipt](#receipts), with what it cost to pour |
| POST | `/stats/nights/delete` | owner | `{ ids }` (1 to 200) -> `{ deleted }`. The nights go with their rounds, drinks, messages, thumbs and 86 list, for good. 409 `night_open` when one of them is still open, and then none is deleted; an id that is gone already is skipped. Tabs stay, and so does what was already taken off the bottles (a drink the stock countdown had not got to yet is never counted). A tab whose only drinks were on those nights counts as not [served](#abuse-limits) again. A guest's history loses the night, and the next rating sync counts without its thumbs |

**Round checks, in order:** same `Idempotency-Key` from the tab within 24 h returns the original round (200), and
every refusal below re-checks the key first, so a parallel retry gets the round rather than an error (replays never
count against the rate limits);
bar open (409 `closed`); not paused (409 `paused`); `ORDER_LIMITER` per tab and, for guests the bar has not served yet, `ORDER_IP_LIMITER` per IP (429
`rate_limited`); every drink on tonight's menu, or one we can make while off-menu orders are on, and not 86'd (409 `unavailable` with `items`/`names`, whole round
rejected); every drink option still offered (409 `option_unavailable`, same extras); at most 1 open custom per tab (409 `custom_limit`); at most 8 open items per tab, staff/owner exempt (429
`too_many_open`). The insert itself re-checks open/paused/86/limits in SQL, so a race between the checks and the write
cannot slip through. Customs never need Bar Assistant, so they work while the homelab is down. If the owner merges the
tab into another one while a round is on its way, the round lands on that tab. If the tab was deleted, the answer is 401 `tab_required`.

**Status changes are race-safe.** Each write is `UPDATE ... WHERE id = ? AND status = ? AND version = ?` in one D1
batch with its `item_events` audit row (inserted under the same condition), so two bartenders tapping at once, or a
guest cancelling while the bartender starts making it, can never both win. Undo windows: completed -> ready and
declined/cancelled -> received only within 10 minutes, and only while that night is open (else `detail: "night_closed"`).

**Cron** (`*/5 * * * *`, dispatched in `src/cron.ts`; the photo job keeps `17 */6 * * *`): Ready items older than
30 min become completed (`status_reason: "auto"`); a night opened 4+ h ago with no round, item change,
open/pause/86 action in the last 4 h is closed and its leftovers cancelled
("Bar closed"). Thresholds are constants in `src/pos.ts`.

**Realtime events** on the QueueHub socket (in addition to `bar.opened`, `bar.closed`):
`round.created {round}`, `item.updated {item, round_id}`, `round.updated {round}`, `bar.updated {bar}`,
`tab.updated {tab_id}` (rename/ban/merge/delete), `stock.updated {low}`, `queue.refresh {reason, count}` (more than 50
Ready items auto-completed at once). Unknown types and `queue.refresh` mean "refetch".

**ntfy:** one message per round, e.g. `Mike #K7QD: 2x Paloma, Custom (smoky, strong)` plus `avoid:` and `note:`
lines. Rounds with a custom request get `Priority: high` and the `sparkles` tag; others `default`. When rounds come in
faster than the phone should buzz, some are named together in one message: see "Abuse limits".

**Web Push** to every subscription bound to the tab (none for banned tabs) when an item becomes `ready`, `declined`,
`needs_reply` (with the question) or is `cancelled` by staff (a guest's own cancel is not pushed). Closing the bar
with leftovers cancelled (by staff or the idle auto-close) sends one push per tab: "Bar closed - sorry, that one
didn't get made" ("those didn't get made", with the number of drinks in the title, when there were several). Payload:
`{ type: "item.status", title, body, url: "/orders", item: { id, round_id, status, status_reason, cocktail_name, made_name,
custom } }`, `Topic` = item id. In the bar-closed push `item` is one of the cancelled drinks and `Topic` is `closed-<tab id>`.

Responses with specs are `private, no-store`; public ones are cacheable. Whatever a route does not mark as cacheable, such
as the login or an error, goes out as `no-store`.

If Bar Assistant is down, `/menu`, `/bar` and `/cocktails` without parameters fall back to the last good copy in KV (kept for
7 days). `/bar` only takes the bar's name and blurb from there, so without a copy it still answers, with `name: null`.
The site's library page always sends `sort`, so there is no such copy for it once somebody is signed in. The four drinks for
everybody else do have one, and so does `sort=random` without a search or a filter.
Reads give up after 6 seconds, and after a time-out the saved copies are used right away for 30 seconds. A library search
and a drink page have no saved copy, so they get 14 seconds in all, a little less than the 15 the site waits (`BA_TIMING` in `src/ba.ts`).

Every answer except the WebSocket upgrade carries `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and a
Content Security Policy (`src/security.ts`), so an answer opened as a page can't load anything or be shown in a frame. Photos
and song covers have their own policy, set in `src/photos.ts`.

### The library without a sign-in

Without a login `GET /cocktails` answers with four drinks and `meta: { page: 1, last_page: 1, total, preview: true }`, where `total`
counts the whole library (`src/library-preview.ts`). Search, filters, `sort` and `page` are ignored, so nothing else can be asked for.

- The four are drawn at random once a day, by the bar's own calendar, and are the same for everybody. A new draw for every visit
  would hand out the whole library to anyone who keeps reloading. Drinks we can make come first, then those with a photo.
- Two drinks are not left to chance, in `src/library-preview.ts`. `ALWAYS`, the bar's own pick, is one of the four every day.
  `KEPT_OFF`, a drink named after a person, never is, and without a login its own address is a 404 like that of a drink we don't
  have, so a shared link has no preview either. Signed in, both are in the library like any other. On a menu, or as the drink of the
  week, it shows like any other too: the owner put it there.
- A login that has ended gets 401 `login_required`, not the four, because they would look like the answer to a search. The site
  then drops that login and asks to sign in again.
- `GET /cocktails/:slug` stays open for every other drink, so a link that somebody shares works. So do `/menu` and `/featured`. Bar Assistant
  also finds a drink by its number. Without a login that is a 404, or counting up would list the library.

### The library at random

`GET /cocktails?sort=random&seed=<any text>` shuffles every drink that fits the search and the filters (`src/shuffle.ts`). The site
makes up a new `seed` for each shuffle and sends it with every page of it.

- The same seed is the same order, so each drink comes up once from the first page to the last. Bar Assistant has a `random` sort of
  its own, but that one shuffles again for every page.
- Each drink's place comes from the seed and its own number. A drink that comes or goes in between, or a filter that is switched
  on, doesn't mix up the others. It does move them up or down a place, so one at the edge of a page can be missed or come twice,
  as with every other sort.
- It reads every drink that fits, 100 at a time. Each of those reads is up to 5 of the 50 outside calls, or 3 with a search or a
  filter. Without either there is a saved copy for when Bar Assistant is down.
- Without a `seed` every answer is a new shuffle, and it goes out as `no-store`.

### Off-menu drinks

A guest can order any drink the bar can make, not only what is on tonight's menu (`src/can-make.ts`, migration 0018).

- **The switch:** `GET /bar` has `off_menu: boolean`, and `POST /bar/off-menu { on }` changes it (staff and owner, also while the
  bar is closed). It starts on and stays as it is from night to night. Everyone gets `bar.updated`. It lives in the `settings`
  table; when that can't be read it counts as off, so trouble there costs the extra drinks and nothing else.
- **What we can make:** Bar Assistant says its shelf covers the drink, and no ingredient depends on a bottle that is finished
  going by our own count (level 0, no spares; `/bottles`). Another bottle of the same ingredient, or of a more specific one, keeps
  the drink on. A bottle counted
  under one spelling is finished under the other one too, as with the swaps in "Drink options". A category that is in stock as
  well ("Gin" next to "Tanqueray") doesn't keep a drink on once its last bottle is finished, unless we count a bottle under that
  name. The substitutes a recipe lists are not in Bar Assistant's list of cocktails, so we can't see them: a drink that is only
  covered by one goes by Bar Assistant's word alone, and a finished bottle takes its drink off even if a substitute is there.
- **`in_stock`** in `GET /cocktails` and `GET /cocktails/:slug` is that same answer, and so is the `in_stock=true` filter. A page
  can go by `off_menu`, `in_stock` and `eighty_six`, and `POST /rounds` checks all three again. Only if it can't be worked out is
  `in_stock` Bar Assistant's own, and then off-menu orders are refused.
- **Ordering** is a normal menu item in `POST /rounds`. Pause and 86 work as for any other drink. There are no options ("less
  sweet"), only the note. Drinks on tonight's menu are not checked against the shelf, that is still the bartender's call.
- **Kiosk:** `POST /kiosk/rounds` keeps to tonight's menu.
- The list is kept in KV (`can-make`). Whoever asks when it is older than 5 minutes still gets it, and a new one is read after
  the answer. After 15 quiet minutes the first one to ask waits for it, 2.5 seconds at most. So a change in Bar Assistant takes
  about 5 minutes to show, sometimes with one more look, while a bottle that is finished, or anything marked on the [stock screen](#stock), counts at once. When Bar Assistant is down or sends an empty library, the last
  list is used for up to 7 days. The pages are read without `baGet`'s own copies, so an older page can't end up in a newer list.
  Reading costs one outside call for every 100 cocktails and every 100 ingredients.

Deploy order: migration 0018, then the Worker, then the site. Going back is the site first, then the Worker; the migration can stay,
an earlier Worker doesn't look at it. To only stop it, the switch is enough.

### Drink options

A guest can ask for a menu drink less sweet, stronger or lighter, or with another base spirit (`src/options.ts`, migration 0009).

- **Offered:** every drink in `GET /menu` and `GET /parties/:slug/menu` has `options: { less_sweet, lighter, stronger, base, swaps: string[] }`, or null when
  nothing can be changed. Names only. `base` is the recipe's largest pour of a base spirit. `swaps` are the other kinds of
  spirit in stock in Bar Assistant, without the ones whose bottles are all counted as finished: at most 2 of a kind,
  10 in total, nothing flavored, and only bottles the owner lets guests pick.
- **Alcohol-free drinks** (no spirit, liqueur or wine, or tagged as a mocktail) never offer strength or a base. Less sweet
  needs something sweet in the recipe.
- **Ordering:** a menu item in `POST /rounds` takes `options: { sweet?: 'less', strength?: 'lighter'|'stronger', base?: <name from swaps> }`.
  It is checked against what is offered at that moment. Not offered: 409 `option_unavailable` with `items` and `names`, and the
  whole round is refused. Leaving `options` out works as before.
- **Items** carry `options: { sweet, strength, base: { name, from } | null } | null`, and ntfy says
  `Final Ward (less sweet, Vida Mezcal instead of Rye)`.
- **Stock:** a swapped base comes out of the bottle linked to that ingredient, never out of the one it replaced. Stronger, lighter
  and less sweet count as the recipe is written, because nobody measures those.
- **Owner:** `GET /options` lists tonight's menu with its switches. `POST /options { cocktail_id, on }` switches one drink;
  `cocktail_id: "*"` switches the whole menu, which is the quickest way out if options get in the way on a busy night.
- **Bottles:** `GET /options` also has `bottles: [{ id, name, kind, on }]`, every base spirit in stock. `POST /options { bottle_id, on }`
  switches one on or off as a swap for every drink (migration 0015). Until the owner touches a switch, a bottle is on, except the ones in
  `STARTS_OFF`: overproof ones and a few for sipping. A bottle that is in Bar Assistant twice, with the same words in another order,
  follows its twin: switched off under one name it is off under both, and switching on either one brings it back. A finished one
  leaves the swaps under both names too, unless there is a bottle under the other name that isn't finished.
- The shelf is read from Bar Assistant at most every 5 minutes and kept in KV. Trouble there only hides swaps, never the menu.

Deploy order: migrations 0009 and 0015, then the Worker, then the site. Going back to an earlier Worker is safe: it ignores the column and
tables it doesn't know.

### Kiosk

A shared tablet that guests order on without a phone (`src/kiosk.ts`, migrations 0010 and 0020). Staff trade their login for a
kiosk key. The key is not a role: it is only read from the `X-Kiosk-Key` header by the routes below, so every other route
treats the tablet as a signed-out visitor. Only its SHA-256 is stored.

| Method | Path | Who | Notes |
| --- | --- | --- | --- |
| POST | `/kiosks` | staff | `{ pin? }`, 4 digits. 201 `{ kiosk: { id, created_at, expires_at, pin }, kiosk_key }`; the only time the key is shown, and `pin` only says whether there is one. 400 `bad_request`, 400 `easy_pin` (1111, 1234, 9876), 409 `too_many_kiosks` when 5 are on |
| GET | `/kiosks` | staff | `{ kiosks }`: the ones that are on |
| DELETE | `/kiosks/:id` | staff | switches one off; works at once |
| GET | `/kiosk` | kiosk | `{ kiosk, bar }`: what the page polls |
| POST | `/kiosk/rounds` | kiosk | `{ name, items }` + `Idempotency-Key`; items and refusals as in `POST /rounds`, but only drinks from tonight's menu and no custom drinks |
| POST | `/kiosk/unlock` | kiosk | `{ pin }` gives `{ role: "staff", token }`. 403 `bad_pin`, 429 `pin_wait`, 403 `pin_off`: see "The PIN" |
| POST | `/kiosk/pin` | kiosk | `{ password, pin }`: with the staff or owner password this kiosk gets a (new) PIN, and the answer is that of `/kiosk/unlock`. 403 `bad_password`, 400 `easy_pin` |
| POST | `/kiosk/leave` | kiosk | `{ password }`: staff or owner, else 403 `bad_password`; switches this kiosk off |

- A kiosk that is off, expired or unknown gets 401 `kiosk_off`. One lasts 18 hours (`KIOSK_TTL_MS`): a party plus the time to set up.
  One with a PIN lasts until nobody has used it for 90 days (`KIOSK_PIN_TTL_MS`).
- Every round opens a new tab under the name the guest typed. Its id is made from the kiosk and the `Idempotency-Key`, so a
  retry finds the same round. A refused round leaves no tab behind.
- `ORDER_LIMITER` counts per kiosk: 6 rounds a minute on one tablet. The per-IP order limit does not hold a kiosk, so a script
  on the house Wi-Fi cannot stop it from ordering.
- Kiosk orders have their own allowance of phone alerts, because each one is a new tab: see "Abuse limits". A drink made for a
  kiosk order does not make the guest's own phone tab "served".
- The 8-drinks-on-the-way limit of a phone's tab cannot work here, since every round is a new tab. In its place, a round is
  refused (429 `too_many_open`) while more than 30 kiosk drinks would be waiting untouched (`KIOSK_MAX_WAITING`, status
  `received`, all kiosks together). Drinks the bar has started on do not count.
- A kiosk has no guest behind it: banning a tab does not stop that person at the kiosk, and "drinks tonight" starts again
  with every order. Pause the bar or switch the kiosk off instead.
- A kiosk key does not follow the staff password. After changing `STAFF_PASSWORD` or `STAFF_TOKEN_VERSION`, switch the
  kiosks off too (queue, Bar, Kiosk tablets), or guests can keep ordering on them. Their PINs do end with it.
- Tabs carry `kiosk: true`, on the queue too, and ntfy says `Mike #K7QD (kiosk): ...`. No phone gets a "ready" alert for them, so
  the bar calls the name.

**The PIN** opens the bar queue on the tablet, so nobody types the staff password there more than once.

- It is short because it is worth nothing by itself: it only counts together with the key of that one tablet, and every kiosk
  has its own. It is no password for `POST /login`.
- Guests hold the tablet, so guessing is slow. After every fifth wrong PIN the tablet waits a minute (`pin_wait`), and after 20 in
  a row the PIN is off (`pin_off`) until somebody types the staff password. Guests can order all the while. Tries are counted
  per kiosk and before the check, so many at once don't get around it.
- `pin_off` is also the answer when there is no PIN, and after a change of `STAFF_PASSWORD` or `STAFF_TOKEN_VERSION`.
- The session is `staff`, also when the owner set the tablet up. It carries the kiosk's id and is checked against the `kiosks`
  table with every request, so switching the kiosk off ends it at once. It costs one more D1 row read per request.
- `kiosks` holds an HMAC of the PIN and one of the staff password, made with `JWT_SECRET` and the kiosk's id. A copy of the
  database gives away neither.

Deploy order: migration 0010, then the Worker, then the site. The same for the PIN, with migration 0020, and the kitchen panel
(0.9.1) after the site. Going back is the other way round: the panel, the site, then the Worker. 0020 can stay. The Worker before it
knows no PINs. Tablets that have one can still order, for up to 90 days: switch the kiosks off to end that. A queue that is open on one
stays open until somebody taps Lock or reloads that tablet, or nobody touches it for 15 minutes.

## Cocktail photos

Cocktail JSON carries `image` and `thumb` as same-origin paths (`/api/v2/photos/<slug>/<imageId>-<version>[/thumb]`)
plus `placeholder` (Bar Assistant's ThumbHash). The Bar Assistant URL never reaches the browser.

- **Allowlist:** a photo is fetched from Bar Assistant only if the image belongs to a cocktail in `BA_BAR`.
  BA's cocktail detail route returns cocktails from every bar the token's user is in, so bar membership is
  confirmed with the bar-scoped list endpoint (`filter[id]`). The same check now guards `/cocktails/:slug`.
- **Caching:** edge cache (1 day) -> R2 bucket `streeter-photos` -> Bar Assistant. Browsers get
  `max-age=1y, immutable` because a new photo gets a new URL: `<version>` is a hash of its file path and ThumbHash (Bar
  Assistant keeps the image id when a photo is replaced). Without the right version the answer is 404.
- **Homelab down:** photos already in R2 keep working. A cron (every 6 h) copies every public photo into R2
  (within a 40-subrequest budget per run; a photo that fails is skipped for 24 h so it can't starve the rest) and deletes copies of cocktails or images that left the bar. It never deletes
  when the cocktail list could not be read in full, when it came back without photos, or when it would delete more than
  half of the copies (with 8 or more).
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
| `bar.opened` | `at` | `POST /bar/open` |
| `bar.closed` | `at` | `POST /bar/close` |
| `pong` | | reply to a ping |

Round and item events are listed under "POS v2" above. `at` is an ISO timestamp.
Ignore unknown types so new ones can be added later.

Client to server: only `{"type":"ping"}`, answered with `{"type":"pong"}`. Send it every 25 s, like the site; if no pong
arrives within 10 s, close and reconnect. Everything else is ignored: all changes go through the HTTP API.

Close codes: `4001` means the staff session behind the ticket expired: sign in again. Any other close:
reconnect with backoff (2 s, 4 s, 8 s ... up to 60 s) and a new ticket.

**Always keep polling as a fallback.** While the socket is not open, poll `/queue` every 5 s as before;
stop polling once it is open again (the site slows down to every 30 s instead, as a safety net).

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
      }, 25000);
    };
    ws.onmessage = e => {
      const msg = JSON.parse(e.data);
      if (msg.type === 'pong') return clearTimeout(pongTimer);
      onEvent(msg); // round.created / item.updated / bar.updated / hello ...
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
    setTimeout(open, Math.min(60000, 2000 * 2 ** retry++));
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

**ntfy (new order alert to the owner).** When `NTFY_URL` is set, every new round is POSTed there (in a rush several can
share one message, see "Abuse limits"):
title `New round`, body like `Al #K7QD: 2x Final Ward (less sweet)`, priority `default`, tag `cocktail`.
A round with a custom request has the title `New round - custom request`, priority `high` and the extra tag `sparkles`.
Unset `NTFY_URL` turns it off. ntfy.sh limits senders by IP address and Workers share theirs with other Cloudflare
customers, so `src/alerts.ts` first sends the alert through the homelab (`POST /v1/alerts` on the creator service,
which posts to ntfy from the home connection), then straight to ntfy if that fails, then both once more. If that fails
too, the 5-minute cron names the round in a "More rounds waiting" message as soon as one gets through, for up to 6 hours
(see "Abuse limits"). With `ALERT_LIMITS = "off"`, or if D1 has trouble, the alert waits in KV for 30 minutes instead.
The cron sends at most 12 of those per run, to stay under Cloudflare's 50 outside calls, and each says how old it is.
Failures are logged (Workers Logs) and never affect the order. The home route needs `CREATOR_URL`, `CREATOR_TOKEN`, the two
`CREATOR_ACCESS_CLIENT_*` secrets (the creator is behind Cloudflare Access) and `NTFY_URL` in the creator's `.env`; without
them every alert goes straight to ntfy.

**Web Push (guest's phone).** The site's service worker subscribes with the VAPID key from `/push/key` and
sends the subscription to `POST /push/subscribe` with its `X-Tab-Key`. What is sent, and when, is under POS v2.
Subscriptions the push service reports gone (404/410) are deleted. Only endpoints on the major push services
(Google FCM, Mozilla, Apple, Windows WNS) are accepted.

Encryption (RFC 8291, aes128gcm) and VAPID (RFC 8292, ES256) are implemented with Web Crypto in `src/webpush.ts`
and tested against the RFC 8291 test vector. On iPhone, Web Push only works after the site is added to the Home Screen.

## Cocktail creator

Guests and up describe a drink ("elevated, uses yuzu, New Year's Eve") and the creator service on the homelab
(`CREATOR_URL`, behind a Cloudflare Access service token) designs one riff on a book recipe and cites the parent. This
Worker is its only client.

| Route | Who | What |
|---|---|---|
| `POST /creator/creations` `{brief, mode: shelf\|dream, kind?: create\|find, provider?}` | guest with a tab, friend+ | 202 `{id, kind, status, queue_position, mode, note}`. Shelf mode sends Bar Assistant's in-stock ingredients (cached 10 min); if that list is empty it falls back to dream mode and says so in `note`. Only the owner may set `provider`. |
| `GET /creator/creations` | same | your own creations (by tab, else by login) |
| `GET /creator/creations/:id` | requester or owner | poll: `status` queued/working/done/failed, `progress` steps, `drink` when done. Owner gets the full record (cost, model, warnings). |
| `GET /creator/gallery` | anyone | owner-approved creations. Public: name, description, ingredient names, glass, parent + citation. Friends+: full spec. Never the guest's brief or name. |
| `GET /creator/review?status=pending` | owner | approval board |
| `POST /creator/creations/:id/review` `{action: approve\|reject\|pending, note?, edits?}` | owner | edits may override name, description, why_it_works, method, glass, garnish, ingredients |
| `GET /creator/spend` | owner | paid-model spend vs caps |

`kind: "find"` on `POST /creator/creations` finds 1-3 existing book cocktails instead: the poll then returns
`found: [{name, citation, book, page, ingredients, method, glass, garnish, why}]` (the book's spec, never changed
by the model) and `note`. Finds never reach the review board or gallery and have their own daily limit (3x).

Daily limits per requester (guest 3, friend 10, staff 20, owner unlimited) and the queue cap live in the
creator service. Here `CREATOR_LIMITER` adds 4 starts per minute per requester (tab, else login). Guests the bar has not
served yet are also held to `CREATOR_IP_LIMITER`, 20 per minute per IP, and share one pool of tries (429 `new_guest_limit`,
see "Abuse limits"). The owner skips all of these, and a brief that is too short or too long doesn't count. All routes
return 503 when the creator isn't configured.

Setup:
```
npx wrangler secret put CREATOR_TOKEN                  # X-Creator-Token from the creator's .env
npx wrangler secret put CREATOR_ACCESS_CLIENT_ID       # Access service token "streeter-api-creator"
npx wrangler secret put CREATOR_ACCESS_CLIENT_SECRET
```

## Abuse limits

A guest at the party and a troublemaker look the same to this API: tabs and logins are free, and everyone in the house
shares one IP address. So nothing in this section can stop an order: every round that passes the round checks is in the
queue the moment it is sent, whatever happens to its phone alert.

What a guest cannot fake is being **served**: a bartender (owner or staff) marked one of the tab's drinks Ready
(`src/served.ts`). It survives an undo, a merge and the night closing, but not deleting the night. Drinks the system completes by itself do not count.
Guests the bar has served, friends and staff are not held to the per-IP order limit (`ORDER_IP_LIMITER`) or the per-IP
creator limit, so nobody else in the house can use those up for them. Their own per-tab limits still apply.

**Phone alerts** (`src/alert-limits.ts`, numbers in `ALERT_LIMITS`). A round's alert goes out at once, unless

| Limit | Number |
| --- | --- |
| one tab | 3 alerts in 10 minutes, 8 in an hour |
| all tabs the bar has not served yet, together | 36 an hour, 90 in 24 hours |
| all kiosks, together | 36 an hour, 90 in 24 hours, apart from the line above |
| everyone | 12 in 5 minutes |
| the day | after 165 in 24 hours one per 4.5 minutes, after 215 one an hour |

A round that is held back is named in the next alert that goes out ("Also waiting: Ann #2B4X") or in a "More rounds
waiting" message from the 5-minute cron, unless the bar has touched it or the guest cancelled it by then. One message
names as many tabs as fit (usually over 75), guests the bar has served and kiosk orders first. The rest stay on the list for the next one, for
up to 6 hours. Every round is on that list until a message that names it was handed over, so it is not forgotten when ntfy
is down or the Worker is cut off. A message ntfy refused does not count toward these numbers. One that got no answer does,
because the phone may have rung, and its rounds are named again after 10 minutes (an hour once the day is past 215) if
nobody has touched them. If the database is slow, a round can be named twice, never zero times. Once the day's limit slows
things down, every alert says so. The day's numbers keep a flood under ntfy.sh's 250 messages a day, which the homelab's
own alerts share.

**Cocktail creator** (`src/creator-pool.ts`, numbers in `GUEST_POOL`). The creator service counts a guest's daily tries by
tab, so a fresh tab used to be a fresh allowance. Guests the bar has not served yet now share a pool: 8 creations in any
10 minutes (a find counts as half of one), and 40 creations and 120 finds in 24 hours, counting only tabs that are still
not served and not banned. When it is empty they get 429 `new_guest_limit`. A guest the bar has served has their own
allowance, so nobody else can use it up. Friends, staff and the owner are never pooled. A try the creator refuses is given
back. One it does not answer in time holds its place for the 10 minutes and does not count toward the day.

**Tab PINs** (`recoverTab()` in `src/tabs.ts`). 5 wrong PINs for a code in an hour lock out only the login that typed them.
10 wrong PINs for a code in an hour, from everyone together, lock that tab's PIN for everyone until the hour has passed.
100 wrong PINs in 24 hours from one address, across all codes, lock PIN recovery for that address. A try that is refused
does not count toward any of these. One login gets 6 tries a minute, so it cannot use up the 20 a minute per IP.

**Turning one off.** Set the var in `wrangler.toml` and run `npm run deploy`. For right now, change it in the Cloudflare
dashboard (Workers & Pages, `streeter-api`, Settings, Variables and Secrets), but the next deploy puts back what `wrangler.toml` says.

| Var | "off" means |
| --- | --- |
| `ALERT_LIMITS` | one phone alert for every round, no limits |
| `CREATOR_GUEST_POOL` | every tab has its own allowance again |
| `PIN_CODE_LOCK_FAILURES` | 5 wrong PINs from anyone lock a tab's PIN for everyone. A number from 5 to 1000 moves the limit |

**What is left.**

- Two logins typing wrong PINs on purpose can still lock one tab's PIN for an hour, and 100 wrong tries can lock PIN
  recovery for the whole house for a day. The guest starts a new tab and the owner merges the old one into it
  (`POST /tabs/:id/merge`, on the tabs page). To clear a lock by hand:
  `npx wrangler d1 execute streeter-api --remote --command "DELETE FROM pin_failures WHERE code = 'K7QD'"`, or
  `"DELETE FROM pin_ip_failures"` for the address lock.
- Once someone has used up the creator's pool, a guest who has not had a drink yet has to wait for their first one to be
  marked Ready, for up to a day. Banning the tabs that did it frees the day's places. So does
  `npx wrangler d1 execute streeter-api --remote --command "DELETE FROM creator_uses"`. Ordering is not affected.
- Someone with a script can still block signing in (60 a minute per IP, for typed passwords and for scanned codes), starting a tab (30) and PIN recovery (20) for
  everyone on the house Wi-Fi while it runs, the bartender included, and sending rounds (60) for guests the bar has not
  served yet. Sign in before the party and stay signed in, or use mobile data: whoever is signed in keeps working.
- In a flood of orders the queue itself fills up. Pause ordering or ban the tabs. The last resort: switch off the code that is
  kept (**Switch off the wooden menu** on the print page), then a new `CUSTOMER_PASSWORD` plus a bumped
  `CUSTOMER_TOKEN_VERSION`, which signs every guest out. The new password ends all the other codes on QR cards, so then no card
  lets anybody back in. A phone that still says "Guest" afterwards doesn't know yet:
  tap Sign out on it, then scan a new card.
- A busy night slows the phone down too, with nobody misbehaving: after 165 alerts in 24 hours it gets one per 4.5
  minutes, after 215 one an hour, each naming everyone who is waiting. At 36 rounds an hour that starts after about 4
  and a half hours, and it carries over to the next evening until 24 hours have passed. Work from the queue page then.
  `ALERT_LIMITS = "off"` rings for every round again, but ntfy.sh stops at 250 a day and drops the rest.
- The friend password is trusted: friends are not pooled.

## Seasonal and party menus

Themed menus built ahead of time on the site's Menus page (`/parties/`) and stored in D1 (`parties`, migrations 0005 and
0017). Each is for a season or for a party (`kind`), and one of each can be on. Tonight's menu is the party that is on,
else the season that is on, else Bar Assistant's own: `menu()` in `src/menu.ts` picks it, so ordering, the 86 list and
receipts follow.

- **A season** stays on until another one is switched on. While a party is on it waits, and it is back when the party ends.
- **A party** ends when it is switched off. With a date it also ends by itself: the 5-minute cron switches it off from 6 am
  (Detroit) the morning after its last day, as soon as the bar is closed. One that was switched on after its date had
  passed stays on until someone switches it off.

| Method | Path | Who | Notes |
| --- | --- | --- | --- |
| GET | `/parties/:slug/menu` | public | same shape as `/menu`, `party` always set. 404 unless the menu is on or listed (staff and owner always see it) |
| GET | `/parties` | owner | `{ parties }`, both kinds, the ones that are on first. `on`: it is switched on. `live`: it is tonight's menu, so false for a season under a party. `ends_itself`: it is on and goes off by itself after its last day |
| POST | `/parties` | owner | `{ name, kind?, slug?, tagline?, theme?, starts_on?, ends_on?, listed?, sections? }` -> 201 `{ party }`. `kind` is `party` (default) or `season`. `sections` is `[{ name, items: [{ slug, blurb? }] }]` |
| GET | `/parties/:id` | owner | `{ party }` with every drink's `in_stock` (null = could not check) and `missing` (left the bar) |
| PATCH | `/parties/:id` | owner | `{ version, ...fields }`; 409 `stale` when `version` is not the current one, 409 `kind_live` for another `kind` while it is on |
| POST | `/parties/:id/live` | owner | `{ live }`; switching one on switches the other of its kind off. 409 `empty` without drinks |
| DELETE | `/parties/:id` | owner | 409 `live` while it is on |

Other errors: 409 `slug_taken`, 400 `bad_dates`, 400 `unknown_drinks` with `slugs`, 503 `library_unavailable` (Bar
Assistant is down and the save adds a new drink; edits to existing drinks still work).

- **One of each kind on** and **no empty menu on** are database constraints, not just checks in the code.
- **Homelab down:** recipes come from Bar Assistant, then the KV copy, then the copy saved with the menu.
- **Out of stock** drinks stay on the menu (the owner sees a warning); use the 86 list to take one off for the night.
- Limits: 10 sections, 40 drinks. Themes are `THEMES` in `src/parties.ts`; the looks are CSS classes on the site.

Deploy: `npx wrangler d1 migrations apply streeter-api --remote` **before** `npm run deploy`, because `/bar` and `/menu`
read the table and its columns. Then deploy the site.

Going back: **the site first, then this Worker**, and leave migration 0017 in place. An older Worker runs fine on the newer
table. It treats every menu as a party and does not end parties by itself. What to know:

- Only one menu can be on with it. Switching a party on switches the season off, and the season does not come back by itself.
- With a season and a party both on, it finds the party only through the index `one_live_per_kind`. Don't run
  `PRAGMA optimize` or `ANALYZE` on the database while it is live, or switch the season off first.
- It does not know the looks `spring`, `summer` and `fall`, and refuses to save a menu that has one. Pick another look.
- Before this Worker goes live again, run the `UPDATE` from migration 0017 by hand. The older one does not touch `live_since`,
  so a party could end too early.

## Drink of the week

The featured spot on the site's home page, queued ahead of time on `/featured/` and stored in D1 (`featured`, migration
0011). A drink runs for 7 days from its start date, or until the next one starts. Days change at midnight Detroit time
(`BAR_TIME_ZONE` in `src/dates.ts`). When nothing is running the spot is empty and the site hides it.

| Method | Path | Who | Notes |
| --- | --- | --- | --- |
| GET | `/featured` | public | `{ featured: { blurb, cocktail } \| null }`; `cocktail` is filtered by role, `blurb` null means use its description |
| GET | `/featured/schedule` | owner | `{ today, next_open, stock_checked, entries }`: running, upcoming and the last 8 that ran, oldest first |
| POST | `/featured` | owner | `{ slug, starts_on, blurb? }` -> 201, the schedule |
| PATCH / DELETE | `/featured/:id` | owner | any of the same fields / removes it; both answer with the schedule |

Errors: 409 `date_taken`, 400 `past` (that week is over), 400 `unknown_drink`, 503 `library_unavailable` (Bar Assistant is
down and the drink is a new choice; dates and text can still be changed).

- **Homelab down:** the recipe comes from Bar Assistant, then the KV copy, then the copy saved with the entry.
- **Drink deleted from the bar:** the spot is empty and the owner's list says why. Out of stock only warns the owner.

Deploy: apply migration 0011 (it only adds a table) before `npm run deploy`, then deploy the site.

## Receipts

Nobody pays, but the prices are what a bar would ask: the cost of the pour times five, in whole dollars, and at least $6.
`POUR_SHARE` and `LOWEST_PRICE` in `src/pour-cost.ts` set that. A price on Bar Assistant's own menu wins. A custom request
is always $18, and a drink nobody knows the recipe of has a made-up price between $11 and $16 that stays the same.

The cost of a pour is the recipe's amounts at the price per milliliter of each bottle, from the first of these that there is:

1. **What was paid** (`price_cents` of a [bottle](#bottles) linked to that ingredient).
2. **The price saved in Bar Assistant** on the ingredient, in US dollars. It is read along with the stock.
3. **A guess** from what such a bottle usually costs (the tables in `src/pour-cost.ts`).

A recipe that calls for "bourbon" counts the cheapest bourbon that has a price. Juice and syrup without a price are a guess too,
and so is everything counted by the piece, such as an egg. Ice is free.

`GET /tabs/me/receipt` is one guest's drinks. `GET /stats/nights/:id/receipt` is everybody's: `{ night, lines: [{ name, qty,
price, cost }], tabs: [{ name, qty, total }], subtotal, ..., cost: { total, unknown, paid, listed, guessed } }`. Both use the same prices, so
the tabs add up to the party. `cost` is what it took to pour: only the owner ever gets one. The last three name the bottles by
where their price came from, and `unknown` counts the drinks without a recipe. In `tabs`, all tabs of one name that were opened on a
kiosk are one guest, and guests with the same name on their own phones get their tab's code behind it.

Prices are worked out when somebody looks, so a new bottle price also changes the receipts of past nights.

## Bottles

The bottles behind the bar, in D1 (`bottles`, migration 0006): one row per product, with its size, how full the open one
is, unopened spares and a photo. A bottle links to one ingredient in Bar Assistant, and [the stock there](#stock) follows it.

| Method | Path | Who | Notes |
| --- | --- | --- | --- |
| GET | `/shelf` | any sign-in | `{ bottles: [{ brand, name, kind, style, abv, photo }] }` in shelf order: these bottles and whatever else [is in stock and comes in a bottle](#what-the-shelf-page-shows). Never price, level, spares, notes or links |
| GET | `/bottle-photos/<id>-<version>/<pass>` | whoever has the pass (signed-in people get it) | from R2 (`bottles/` in `streeter-photos`); a new photo gets a new URL. `ba-<image>-<version>` is a picture from Bar Assistant, copied to `ingredients/` the first time somebody looks at it, and only when it belongs to an ingredient in the saved list. The pass is part of every `photo` address, opens all bottle photos and lasts one to two days |
| GET | `/bottles` | owner | `{ bottles, stock_checked, can_mark, ba_url }` |
| GET | `/bottles/ingredients` | owner | what a bottle can link to: `{ ingredients: [{ id, name }] }` |
| POST | `/bottles` | owner | `{ brand, name, kind, size_ml, level?, style?, abv?, spares?, listed?, ingredient_id?, price_cents?, bought_on?, upc?, notes?, target? }` -> 201 `{ bottle }` |
| PATCH | `/bottles/:id` | owner | `{ version, ...fields }`; 409 `stale`. Correcting the size keeps the fill and rescales the pours already counted for that bottle. It is not a recount |
| DELETE | `/bottles/:id` | owner | takes its photo along |
| POST | `/bottles/:id/level` | owner | `{ level }` in quarters 0-4, `{ confirm: true }` when the countdown's level looks right (409 `not_counted`), or `{ open_spare: true }` on an empty bottle (409 `no_spare`) |
| POST | `/bottles/:id/stock` | owner | `{ in_stock }`: the owner's yes to `offer`, the same as `POST /stock/:id` for the linked ingredient |
| POST, DELETE | `/bottles/:id/photo` | owner | the body is the image (JPEG, PNG, WebP, GIF or AVIF by its bytes, up to 5 MB) |

- `level_ml` is what's left in the bottle being poured from. **Null means nobody has counted it**, not empty.
- Counting, opening, linking or adding a bottle takes Bar Assistant along: out with the last bottle of an ingredient, in when there is
  one again. A bottle nobody has counted says nothing, and neither does a change to its name, notes or photo.
- `offer` on an owner's bottle is a difference that is left over: `out` when every bottle of an in-stock ingredient is finished, `in`
  when there is a bottle of one Bar Assistant has as out. That happens when the countdown emptied the bottle, which is a guess and
  so never changes Bar Assistant by itself, or when Bar Assistant couldn't be reached.
- `suggestion` is the ingredient an unlinked bottle probably pours as, going by its label (`src/bottle-match.ts`).

Deploy: `npx wrangler d1 migrations apply streeter-api --remote` (0006 only adds a table) before `npm run deploy`. The old
catalog was brought over on 2026-12-23 with `scripts/import-bottles.mjs`. Don't run that with `--write` again: it would add back
imported bottles that were deleted since. It stops working when the old bottle database is deleted, planned for 2027-01-02.

The version that locks the shelf goes live the other way around from most: the site first, then this Worker, then the smoke
test. A site from before it shows no shelf and no bottle photos with this Worker, also when only the site is rolled back.

### Stock

What the bar has, linked both ways: the site changes Bar Assistant, and what is changed there shows up here. Bar Assistant keeps the
list. Code: `src/inventory.ts` (what happens), `src/ba-shelf.ts` (the only place that reads and writes Bar Assistant's stock),
`src/inventory-routes.ts`. Migration 0019.

| Method | Path | Who | Notes |
| --- | --- | --- | --- |
| GET | `/stock` | staff, owner | `{ items: [{ id, name, in_stock, abv, up, kind, group, photo, on_shelf, bottles }], checked, can_mark, can_add, ba_url }`: every ingredient. `kind` null is not a bottle, `up` are the broader ingredients it is under, broadest first. `bottles` (ours, with levels) and `ba_url` are for the owner, staff get null. `checked` false: Bar Assistant is down and this is the last copy |
| POST | `/stock/:id` | staff, owner | `{ in_stock }` -> `{ items, bottles }`: everything that changed, and what it did to our bottles (`emptied`, `restored`, `full` or null) |
| POST | `/stock` | owner | `{ name, kind, abv?, parent_id?, in_stock?, photo? }` -> 201 `{ item, id, in_stock, photo_saved }`. Creates the ingredient in Bar Assistant, in stock unless told otherwise. `kind` null: not a bottle. `photo` is a `data:` address |
| POST | `/stock/:id/shelf` | owner | `{ shown?, kind? }` -> `{ item }`: whether the shelf page shows it while it is in stock, and as what |

Errors: 409 `exists` with the `item` that has the same words in its name, 400 `unknown_parent`, 400 `bad_photo`, 404
`unknown_ingredient`, 502 `ba_forbidden`, 503 `ba_unavailable`, 503 `not_configured`, 503 `library_unavailable`.

- **Bar Assistant first.** Nothing changes here when it refuses or can't be reached. The answer says so and the owner tries again.
  When there was no answer in time it looks what Bar Assistant has now, and goes on if the change is there.
- **Marking out empties our bottles of it,** spares too. In again within 30 minutes, or within a day when there were spares, was a wrong
  tap: they are as they were. Otherwise, or when there was next to nothing left, the one counted last is a full one. The same happens
  when Bar Assistant itself says it is back in.
- **What the countdown emptied** is out on the stock screen, although Bar Assistant still has it in until the owner answers `offer`.
  Its drinks are off already, and marking it in makes the bottle a full one.
- **General entries** like "Gin" go out with the last bottle under them, or every gin drink could still be ordered, and are back with
  the first one that comes in. Which names are general is a list of words in `src/bottle-kind.ts`.
- **Shopping:** what was bought goes in, an undone purchase takes it out again.
- **One at a time.** Bar Assistant reads its whole stock, changes it and writes all of it back, so of two changes at once it would lose
  one. `stock_turn` lets one through at a time. A turn that was never given back ends after 15 seconds. A change goes on when the phone
  that sent it is gone.
- **Saved copies:** the ingredients are kept in KV (`stock:ingredients`): 15 seconds for the stock screen, 5 minutes for guests, who
  don't wait for a new one. `stock_changes` holds what was marked here, newer than any copy, so `/shelf`, `/cocktails`, the off-menu
  check and the swaps go by it at once. Something changed in Bar Assistant itself takes up to about 5 minutes to get there.
- Editing, renaming and deleting an ingredient is done in Bar Assistant. The site links to it.

#### What the shelf page shows

In stock in Bar Assistant, and a bottle: a spirit, liqueur, amaro, wine, bitters, or something without alcohol that is sold in their
place. No juices, syrups or groceries. `kindOf` in `src/bottle-kind.ts` decides from the name, the broader ingredients and the
strength. A general entry only counts when nothing more specific is in stock and it has a picture (a wine doesn't need one). What the owner said on the stock
screen wins (`shelf_picks`). Something we keep a bottle of goes by that bottle: its photo, its kind, its "show it" switch, and it is
gone when it is finished. A bottle that isn't linked shows next to its ingredient, so link it. When Bar Assistant is down the last copy is used, up to a week old.

#### The key that may change Bar Assistant

`BA_SHELF_TOKEN` is a secret on the Worker. No answer and no log line has it, and the browser only talks to the routes above, which
check who is signed in. Without it everything here is read-only: `can_mark` and `can_add` are false and changes answer 503
`not_configured`.

Bar Assistant 6 only opens its inventory routes to a token with ability `*`, for the bar's creator or a member with the role **Admin**,
and its own pages can't make one. So give it a user of its own that is Admin of this bar and a member of no other, and create the
token in its database console: `$user->createToken('streeter.cc stock', ['*'])->plainTextToken`. Then
`npx wrangler secret put BA_SHELF_TOKEN`. To shut the site out, delete that user's token in Bar Assistant, or
`npx wrangler secret delete BA_SHELF_TOKEN`.

Deploy: apply migration 0019 (three new tables) before the Worker, then the site. The Worker before it runs fine with 0019 and with
the secret set. Undo the site first, then this Worker: the stock page has nothing to talk to without it. After undoing both, bottles that were saved as
"Non-alcoholic" need a kind the older version knows: `UPDATE bottles SET kind = 'other' WHERE kind = 'zero'`.

### Stock countdown

A drink marked Ready takes its recipe's amounts from the bottles it pours from (`src/stock.ts`, migration 0008). Going back
to Making or New returns them. Picked up, reopened, declined or cancelled after Ready change nothing: the drink was made.

- **Which bottle:** one linked to the recipe's ingredient, else to a listed substitute, else to something more specific that
  is in stock (unless the line is exact). With several, the emptiest that still covers the pour. A dry bottle opens its spare.
- **Skipped:** dashes, drops, garnishes, optional lines, ingredients without a counted bottle, and custom drinks until "What I
  made" names a recipe.
- **Once per drink:** `stock_moves` holds what each drink took and `items.poured` the recipe it was counted for. Every write is
  one transaction guarded by the drink's version, so double taps and retries can't pour twice.
- **Never in the way:** it runs after the status change was answered. If Bar Assistant is down and there is no copy of the
  recipe, or the bar was closed with "complete", the 5-minute cron counts the drink later (up to a day, 3 per run). That
  includes a drink that was made and then declined before it was counted, and one that was counted for the wrong recipe.
- **A person wins:** setting or confirming a level starts over from there. Drinks poured before that no longer touch the bottle.
- `pours` on an owner's bottle is how many drinks came out since it was last counted. `low` on the staff queue lists what was
  poured tonight and is down to 60 ml or less over all its bottles: `[{ name, empty }]`. Guests never get either.

Deploy: apply migration 0008 (a new table and one nullable column on `items`) before the Worker. Rolling back only the Worker
is safe, the old code ignores both.

## Best next bottle

Which bottle adds the most cocktails, for the site's `/next-bottle/`. Two lists that are never added together: `ours`
(our own recipes, worked out here in `src/unlock-engine.ts`) and `books` (the bar books, from the creator service's
`POST /v1/unlocks`). Names, photos and book pages only, never amounts.

| Method | Path | Who | Notes |
| --- | --- | --- | --- |
| GET | `/unlocks` | owner | `source=ours\|books`, `types=spirit,liqueur,wine,bitters,other`, `groceries=1`. `{ makeable_now, drinks_total, singles, pairs, next_three, hidden, bottles, stale, as_of, ... }`, and with `ours` also `recipes_unread` |
| GET | `/unlocks/what-if` | owner | `bottle`, `groceries=1`. `{ ours, books, books_offline, recipes_unread }`; a side is null when it doesn't know the bottle |
| POST | `/unlocks/hidden` | owner | `{ source, key, label, hidden }`: stop or resume suggesting a bottle, per list |
| GET | `/unlocks/bring` | friend, staff, owner | up to five bottles, our recipes first, topped up from the books. Guests get 403 |

- **Why not Bar Assistant's `/recommend`:** it counts every cocktail that uses an ingredient, even with three others
  missing, and our read-only token can't call it. The engine follows Bar Assistant's own "can we make it" rules
  (substitutes, more specific bottles, things made from parts), so buying a bottle unlocks exactly what was promised.
- **Substitutes** are only on a cocktail's own page, so drinks we can't make are read once and kept in KV until edited. One
  visit reads as many as fit under Cloudflare's 50 outside calls and the next visit goes on from there. `recipes_unread` says how
  many are left; until they are read, those drinks count without their substitutes.
- **Books** answers are kept 6 hours per shelf and filter, so a changed shelf asks again. When the homelab is down the
  last answer for that filter comes back with `stale: true`, or 503 `books_offline`. `ours` works either way.
- `groceries=1` counts a drink that also needs juice, dairy or herbs, and lists those in `pick_up`.

Deploy: migration 0013 first (it only adds a table; `/unlocks` reads it), then `npm run deploy`, then the site.

## Shopping list

What to buy for the bar, for the site's `/shopping/`. Owner only, and it works without Bar Assistant. Data: `bottles.target`,
`shopping_items` and `shopping_bought` (migration 0007).

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/shopping` | `{ lines, bought, bottles }`: the list in store order, the last day's purchases, and every bottle's `have` and `target` |
| POST | `/shopping` | `{ label, qty?, section?, note?, ingredient_id? }` -> the list plus `{ line, already }`. The same thing is only added once |
| PATCH | `/shopping/:line` | `{ qty?, note?, label?, section? }`; a bottle keeps its own name and section |
| DELETE | `/shopping/:line` | takes it off. A bottle below its target stays off for a week |
| POST | `/shopping/targets` | `{ ids, target }`: how many of these bottles to keep on hand (0-24, null = don't watch) |
| POST | `/shopping/bought` | `{ op, line, qty? }`. `op` is a random id from the phone, resent with every retry, so one tap counts once |
| DELETE | `/shopping/bought/:op` | undo. 409 `edited` when the new bottle was filled in since |

- **Low bottles are never stored**, they are worked out on every read (`shortBy` in `src/bottles.ts`): below target means on
  the list, once, until the shelf is back up. The open bottle counts until it is down to a quarter; an uncounted one counts.
- **Bought** adds unopened spares, or a full open bottle when nothing was left, and marks the ingredient in stock in Bar Assistant.
  That gets 2.5 seconds before the answer and goes on after it, so the list keeps working when the homelab is out of reach. A spirit, liqueur, wine or bitters without a
  record becomes a new 750 ml bottle, off the shelf page until the owner switches it on there (`listed`). Groceries
  just leave the list.
- Every write answers with the whole list.

Deploy: `npx wrangler d1 migrations apply streeter-api --remote` (0007 adds a column and two tables) before `npm run deploy`,
then the site.

## Guest ratings

Once a night (10:43 UTC, `src/ratings.ts`) guests' thumbs go to Bar Assistant as the rating of one member, "Guests". Bar
Assistant keeps one rating per member per drink, so the owner's own ratings are never touched. The site's "Top rated" sort
uses Bar Assistant's average, so guests count there as one member. No endpoint shows the vote counts or the rating;
single thumbs are only on the guest's own tab, the staff queue and the owner's CSV.

- **Votes:** one per guest per drink: of the ones they rated, the one they finished last. A drink ordered "for" someone
  counts as that person's vote. The drink that was really made gets the vote. Banned tabs don't count.
- **Rating:** from 3 votes on, the share of thumbs up maps to 1 to 5 in half steps. All up is 5, half is 3, none is 1. If
  thumbs are taken back and fewer than 3 are left, the rating is removed, also when none are left because the tabs behind it
  were banned or deleted. So don't rate anything by hand as "Guests": a rating without votes is gone the next night.
- **No sync log:** each run compares with what the member has in Bar Assistant now and writes only the differences (at most
  30 a night). A failed night, or a restored Bar Assistant, fixes itself on the next run.
- A drink renamed in Bar Assistant gets a new slug and starts over: its old votes no longer count, and it has no guest rating
  until three guests have rated it again.

Setup: in Bar Assistant, make a user "Guests" a member of bar 1 with the role **Guest**, which can rate but not add or change
recipes. Create a token for it with `cocktails.read` and `cocktails.write` (the ability Bar Assistant asks for to rate), then
`npx wrangler secret put BA_RATINGS_TOKEN`. Until then the job does nothing. To stop, delete the secret.

## Now playing

`GET /bar` carries `now_playing`: `{ title, artists, album, art, url }`, the song on the owner's Spotify while the bar is
open, or null (bar closed, music paused, an ad, a podcast, a local file, not connected). Only signed-in
people get it, any role; for everyone else the field isn't there. The site shows it on `/menu/` and `/queue/`;
the owner connects Spotify on `/now-playing/`. Code: `src/spotify.ts`; state: the one row in D1 `spotify` (migration 0014).

- `/bar` never waits for Spotify. It sends the last answer and refreshes it afterwards. All requests together ask Spotify
  at most every 15 seconds, and only while the bar is open or the owner has `/now-playing/` open. If Spotify is
  down the song stays up until it should be over.
- Guests' phones never talk to Spotify: the cover comes through `/song-art/`, which only serves the song playing now
  (one it served before can stay in the edge cache for a day). An `<img>` can't send a login, so the address holds a
  code made with `JWT_SECRET` instead of Spotify's public image id, so nobody can work it out from a song. The code of a cover
  stays the same, though: somebody who was signed in once and kept an address can still tell whether that album is playing now.
- The only permission is `user-read-currently-playing`. Playlists, devices and account details are never read or stored.
- Spotify ends every approval after 180 days. The owner page shows the date; pressing Renew there starts a new 180 days.
- Spotify's terms: show their logo and link the song to Spotify. Keep both if you change how it looks.

| Method | Path | Who | Notes |
| --- | --- | --- | --- |
| GET | `/spotify` | owner | `{ configured, connected, ends_at, problem, song, redirect_uri }`; works while the bar is closed. `problem`: `expired`, `bad_client`, `refused` |
| POST | `/spotify/start` | owner | `{ url }`: Spotify's approval page |
| POST | `/spotify/connect` | owner | `{ code, state }` from Spotify's redirect; 400 `stale` when the state was used or is over 10 minutes old |
| DELETE | `/spotify` | owner | disconnects and deletes everything stored |

Set up once:

1. In the [Spotify dashboard](https://developer.spotify.com/dashboard) (needs Premium), create an app with the redirect URI
   `https://streeter.cc/now-playing/` (the first entry of `ALLOWED_ORIGINS` plus `/now-playing/`, exactly).
2. `npx wrangler secret put SPOTIFY_CLIENT_ID` and `npx wrangler secret put SPOTIFY_CLIENT_SECRET`. The Client ID may also be
   a plain variable from the Cloudflare dashboard: `keep_vars` in `wrangler.toml` makes a deploy leave it there.
3. Open `/now-playing/` as the owner and press Connect Spotify.

Deploy: apply migration 0014 (it only adds a table) before `npm run deploy`, then the site.

## Setup (first time)

1. Install Node.js 22, then `npm install`.
2. `npx wrangler login`
3. `npx wrangler d1 create streeter-api` and `npx wrangler kv namespace create CACHE`; paste both ids into `wrangler.toml`.
4. `npm run db:migrate`
5. In Bar Assistant (Settings > Personal access tokens), create a token with only `cocktails.read`,
   `ingredients.read`, `bars.read` and `menu.read`. Then set secrets:
   ```bash
   npx wrangler secret put JWT_SECRET               # long random value; changing it signs everyone out and ends the printed QR codes, except the one that is kept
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

1. Install the ntfy app on your phone and subscribe to a topic with a long random name
   nobody could guess on your ntfy server, or on `https://ntfy.sh` if you do not run your own.
2. Store the full topic URL as a secret (not in `wrangler.toml`: this repo is public and anyone who knows a
   ntfy.sh topic name can read it): `npx wrangler secret put NTFY_URL`, then paste e.g. `https://ntfy.sh/<topic>`.
3. If your ntfy server requires login, create an access token there (`ntfy token add <user>` or the web UI,
   Account > Access tokens) and run `npx wrangler secret put NTFY_TOKEN`.
4. `npm run deploy`, open the bar, place a test order, and check the alert arrives.

### Enable "save custom drink to Bar Assistant" (optional)

1. In Bar Assistant, sign in as a user who is an **admin or general member of the draft bar** (bar 2, "Bar Back"),
   and create a personal access token with `cocktails.write` and `cocktails.read`.
2. `npx wrangler secret put BA_WRITE_TOKEN`. `BA_DRAFT_BAR` (default `"2"`) is a var in `wrangler.toml`.
3. The Worker calls `POST /api/cocktails` with `Bar-Assistant-Bar-Id: 2`, `name` (what was saved under "What I made", else
   `Custom for <tab name> <date> #<item id>`, where the item id keeps the name unique), `instructions` (a placeholder,
   BA requires it), `description` (the request and the chat) and no ingredients (BA allows none), then reads the new
   cocktail's id from the `Location` slug. Without the secret the endpoint answers 503 `not_configured`.
4. If the create call fails in a way that may still have created the cocktail (network error, 5xx, redirect,
   unreadable `Location`), the Worker searches the draft bar for a cocktail with exactly that name and adopts it.
   If it isn't found, the item's save claim is kept and expires after 2 minutes, so a retry then cannot create a
   duplicate of a slow save (a retry after the claim expired searches again first).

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

## Deploying POS v2

1. `npx wrangler d1 migrations apply streeter-api --remote` (applies `0003_pos_v2.sql`; additive, the legacy
   `orders` table is untouched).
2. `npm run deploy`. This also adds the `*/5 * * * *` cron and the `TAB_LIMITER` (2005) / `PIN_LIMITER` (2006) rate limits.
3. Optional: `npx wrangler secret put BA_WRITE_TOKEN` (see above).
4. `STAFF_PASSWORD=... CUSTOMER_PASSWORD=... node scripts/smoke.mjs` (non-destructive POS checks), and with the
   bar open `CUSTOMER_PASSWORD=... OWNER_PASSWORD=... node scripts/smoke.mjs --pos` for one round trip. Windows PowerShell
   needs these written differently, see "Smoke test after a deploy".

### Migration 0004 (one open night, PIN cap per IP)

Apply `0004_one_open_night.sql` **before** deploying the Worker that uses it
(`npx wrangler d1 migrations apply streeter-api --remote`, then `npm run deploy`): PIN recovery writes to the new
`pin_ip_failures` table and fails without it. The migration folds any extra open nights into the newest one (closed
with `closed_reason = 'duplicate'`) before adding the unique index, so it is safe on existing data. The current
Worker keeps working on the migrated database.

### Migration 0016 (abuse limits)

Apply `0016_abuse_limits.sql` **before** deploying the Worker that uses it: PIN recovery writes to the new
`pin_failures.who` column and answers 500 without it. (Phone alerts and the creator pool fall back to how they were.)
It only adds things, so the Worker from before keeps working on the migrated database. To roll back, leave the migration
in place, find the version from before with `npx wrangler deployments list` and run `npx wrangler rollback <version id>`
(without an id it goes back one deployment, which may only be a changed var). For up to an hour after a rollback, a tab
code with 5 or more recent wrong PINs is locked for everyone (the old rule), and rounds that were waiting to be named in
a phone alert are not (they are in the queue). With `CUSTOMER_PASSWORD` set, `scripts/smoke.mjs` checks that the column is there.

## Smoke test after a deploy

`scripts/smoke.mjs` checks the live API and prints each check as it runs (Node.js 22+, no install needed):

```bash
node scripts/smoke.mjs                                    # public: bar, menu, the four library drinks, detail, photos, no spec leaks, shelf and owner-only routes closed, bad password, made-up QR code, CORS
STAFF_PASSWORD=... FRIEND_PASSWORD=... node scripts/smoke.mjs   # + friend sees specs, staff queue, live WebSocket, the shelf and the lock on its photos
CUSTOMER_PASSWORD=... node scripts/smoke.mjs              # + guest login, the whole library, the shelf and the lock on its photos, and that migration 0016 is there
```

Lines that start with `NAME=...` are for bash. In Windows PowerShell set the values first, then run the script, and close the
window afterwards so the passwords don't stay set:

```powershell
$env:STAFF_PASSWORD='...'; $env:FRIEND_PASSWORD='...'; $env:CUSTOMER_PASSWORD='...'; node scripts/smoke.mjs
```

Set `API_BASE` to test somewhere else (for example `API_BASE=http://127.0.0.1:8787/api/v2` against `npm run dev`).
Read-only unless `--pos` is passed (with `CUSTOMER_PASSWORD` it also tries one wrong PIN for a made-up tab code).
`--pos` opens a tab named "Smoke test", sends one custom round (you get an ntfy), cancels it, and deletes the tab when
`OWNER_PASSWORD` is set.

After a change to ordering, `scripts/live-order.mjs` does more: it opens the bar, orders a menu drink from a phone and one from
a kiosk, tries an off-menu drink from both, checks the queue, cancels the drinks, deletes its tabs and closes the bar. It stops right away when the bar is
already open. It takes the passwords from a file, so they don't have to be typed or shown:

```bash
node --env-file=<file with CUSTOMER_PASSWORD, STAFF_PASSWORD and OWNER_PASSWORD> scripts/live-order.mjs
```

## Develop

```bash
npm run typecheck
npm test          # Vitest; D1 is emulated with node:sqlite, Bar Assistant, ntfy, push services and the
                  # Durable Object are faked (`cloudflare:workers` is aliased to test/stubs in vitest.config.ts)
npm run dev       # wrangler dev (put secrets in .dev.vars)
```

Pull requests are also tested end to end: a real browser uses the site against this Worker, with stand-ins for Bar
Assistant, ntfy, Spotify and the creator. Those tests live in the site repository; its `e2e/README.md` says how to run
them here. A change to both repositories should use the same branch name in both, so the two pull requests are tested
together.
