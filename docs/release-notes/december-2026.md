# Streeters, December 2026: the API

`streeter-api` is the part of [streeter.cc](https://streeter.cc) you don't see. Streeters is one home cocktail bar, and this
Cloudflare Worker sits between the website and everything behind it: the bar's recipe book (Bar Assistant), the orders
database, the cocktail creator on the homelab and the photos. It decides who gets to see what, takes the orders, and keeps the
bartender's screen up to date. Everything is served under `https://streeter.cc/api/v2`.

It went live on 2026-12-19, and most of what is below was added in the five days after that. This page covers everything that
was live on 2026-12-24 at 6:35 AM Detroit time (11:35 UTC). A second part, with later fixes, gets added when it goes live.
Tag: added when the release is complete.

**Hosting a party?** You want the [host guide](https://github.com/Sticctape/sticctape.github.io/blob/main/docs/host-guide/README.md), not this page.
**What does the site do with all this?** Read the
[site's release notes](https://github.com/Sticctape/sticctape.github.io/blob/main/docs/release-notes/december-2026.md).
**Want every change, day by day?** See the [changelog](../../CHANGELOG.md).
**Need the details of a route?** They are in the [README](../../README.md).

On this page:

- [What is new, by area](#what-is-new-by-area)
- [What changed for anyone calling the API](#what-changed-for-anyone-calling-the-api)
- [Database migrations](#database-migrations)
- [Settings and secrets](#settings-and-secrets)
- [Deploying and going back](#deploying-and-going-back)
- [Known gaps](#known-gaps)

## What is new, by area

"Who" is who may call it. Visitor means not signed in. Guest is the party password (the role is called `customer` in the code),
and "spec roles" are friend, staff and owner: the ones who may see full recipes.

### Drinks and photos

| Route | Who | What it does |
|---|---|---|
| `POST /login`, `GET /me` | anyone | Trade a password for a login, and ask which role you are |
| `GET /bar` | anyone | Name of the bar, open or closed, paused, what is out tonight, the live party |
| `GET /menu` | anyone | Tonight's menu |
| `GET /cocktails`, `GET /cocktails/:slug` | anyone | The library and one drink, with the recipe for spec roles only |
| `GET /photos/...` | anyone | Drink photos. Their address never points at Bar Assistant, and copies at Cloudflare keep showing when the homelab is off |

A login lasts 24 hours for owner and staff, 7 days for friends and 8 hours for guests.

### Ordering

| Route | Who | What it does |
|---|---|---|
| `POST /tabs`, `GET` and `PATCH /tabs/me`, `POST /tabs/recover`, `POST /tabs/me/forget`, `GET /tabs/me/receipt` | signed in | A tab in your own name, with an optional 4-digit PIN to pick it up on another phone, and a joke receipt |
| `POST /rounds`, `GET /rounds/mine` | signed in, with a tab | Send up to 6 drinks at once, and see what became of them |
| `DELETE /items/:id`, `POST /items/:id/reply`, `POST /items/:id/rating` | signed in, with a tab | Cancel a drink nobody started, answer the bartender's question, thumbs up or down |
| `GET /push/key`, `POST` and `DELETE /push/subscribe` | key: anyone, the rest: signed in | Notifications on the guest's phone |

Menu drinks can carry [drink options](#drink-options). A custom request says what kind of drink somebody wants, and works even when
Bar Assistant is off.

### Running the bar

| Route | Who | What it does |
|---|---|---|
| `POST /bar/open`, `/bar/close`, `/bar/pause`, `POST /menu/86` | staff, owner | Open, close, pause, and mark a drink out for the night |
| `GET /queue`, `POST /queue/ticket`, `GET /queue/ws` | staff, owner | The queue, and the live connection that keeps it current |
| `POST /items/:id/status`, `/ask`, `/made`, `POST /rounds/:id/priority` | staff, owner | Move a drink along, ask the guest something, write down what a custom became, mark a round urgent |
| `POST /items/:id/save-to-ba` | owner | Save a custom drink to Bar Assistant as a draft |
| `GET /tabs`, `PATCH` and `DELETE /tabs/:id`, `POST /tabs/:id/merge` | owner | Rename, ban, merge or delete tabs. Deleting a tab also deletes its drinks, so they are gone from the numbers and the CSV file too, and there is no undo |
| `GET /stats/nights`, `/stats/nights/:id`, `/stats/export.csv` | owner | Numbers per night and a CSV file |

Two things happen by themselves, checked every 5 minutes: a drink that has been Ready for 30 minutes is marked as picked up, and a
night nobody touched for 4 hours is closed, which cancels the drinks that are still open.

A new round sends an alert to the owner's phone through ntfy. It goes out from home first, then directly, then both once more,
and after that the cron keeps trying until the alert is 30 minutes old. A late one says how late it is in the title. The order
never waits for its alert.

### Party menus

`GET /parties/:slug/menu` is open to anyone once the party is live or listed. Building and switching is for the owner:
`GET` and `POST /parties`, `GET`, `PATCH` and `DELETE /parties/:id`, `POST /parties/:id/live`. A party holds up to 10 sections and 40
drinks, in one of five looks (`house`, `nye`, `tiki`, `spooky`, `winter`). While one is live, it is what `GET /menu` answers with.

### Drink options

Each drink on the menu says what can be changed about it: less sweet, lighter, stronger, or another base spirit that is in stock
(up to 10 bottles, at most 2 of one kind). The API checks the choice again when the round comes in. `GET` and `POST /options` are the
owner's switches: the whole menu, one drink, or one bottle. Overproof bottles, Ardbeg, mead cask whiskey and Hibiki start
switched off.

### Bottles, stock and shopping

| Route | Who | What it does |
|---|---|---|
| `GET /shelf`, `GET /bottle-photos/...` | anyone | The bottles behind the bar: brand, name, kind, style, strength and photo. Never prices, levels or notes |
| `GET` and `POST /bottles`, `GET /bottles/ingredients`, `PATCH` and `DELETE /bottles/:id`, `POST /bottles/:id/level`, `/stock`, `POST` and `DELETE /bottles/:id/photo` | owner | Bottle records, how full they are, spares and photos (up to 5 MB) |
| `GET` and `POST /shopping`, `PATCH` and `DELETE /shopping/:line`, `POST /shopping/targets`, `POST /shopping/bought`, `DELETE /shopping/bought/:id` | owner | The shopping list, the number to keep on hand, "bought it" and its undo |

Marking a drink Ready takes its recipe off the open bottles, and undoing that puts back exactly what was taken, except on a bottle
somebody counted in between: there the count wins. Declining a drink after it was Ready puts nothing back, because it was made. A
bottle only counts once it has a level and is linked to its ingredient. If the homelab is off at that moment, the cron catches up for
drinks from the last 24 hours.

### Drink of the week and best next bottle

- `GET /featured` is open to anyone and answers with the drink that is running, or null. The owner plans ahead with
  `GET /featured/schedule`, `POST /featured`, `PATCH` and `DELETE /featured/:id`. A drink runs 7 days, or until the next one starts,
  and days change at midnight Detroit time.
- `GET /unlocks`, `GET /unlocks/what-if` and `POST /unlocks/hidden` are the owner's: which bottle would open up the most drinks.
  `GET /unlocks/bring` gives friends, staff and the owner up to five bottles worth bringing. Guests get a 403.

### Cocktail creator and Find

`POST /creator/creations` starts a new drink, or with `kind: "find"` looks up one to three from the bar's books. You have to be signed
in, and guests also need a tab (401 `tab_required`). It answers right away with an id. `GET /creator/creations/:id` says how far that
one is, but only to whoever started it and to the owner. `GET /creator/creations` lists your own.

`GET /creator/gallery` is open to anyone and only holds what the owner approved. The review board and the spend
(`GET /creator/review`, `POST /creator/creations/:id/review`, `GET /creator/spend`) are for the owner. The work itself happens in the
creator service on the homelab.

### Guest ratings and now playing

- **Guest ratings** have no route. Every night at 10:43 UTC (5:43 AM Detroit in winter) the guests' thumbs become the rating of one
  "Guests" member in Bar Assistant, for every drink that at least three guests voted on. Switched on 2026-12-24.
- **Now playing** adds the song on the owner's Spotify to `GET /bar`, for signed-in people and only while the bar is open. The
  owner connects it with `GET` and `DELETE /spotify`, `POST /spotify/start` and `POST /spotify/connect`. It shows nothing yet, because
  the Spotify app is not set up.

## What changed for anyone calling the API

This compares today with the first version, from 2026-12-19. The site already does all of it. You only need this if you call the API
from something of your own.

### Gone

| Was | Now |
|---|---|
| `POST /orders` | `POST /tabs` once per phone, then `POST /rounds` |
| `GET /orders/mine`, `GET /orders/:id` | `GET /rounds/mine` |
| `DELETE /orders/:id` | `DELETE /items/:id` |
| `POST /orders/:id/status` | `POST /items/:id/status` |

The old addresses answer 404 with `{ "error": "Not found" }` since 2026-12-24.

### Ordering works differently

- **You need a tab.** `POST /tabs` returns a `tab_key`. Send it as the `X-Tab-Key` header from then on. It is only shown that once. Without
  it you get 401 `tab_required`.
- **`POST /rounds` needs an `Idempotency-Key` header,** 8 to 100 letters, digits, `-` or `_`. Send the same key again and you get the same
  round back, not a second one. Without it you get 400 `idempotency_key_required`.
- **The limits moved.** It was 3 open orders per guest, each for 1 to 4 of the same drink. `qty` is gone and ignored if you still send
  it: every drink in a round is its own line. Now it is 6 drinks per round, 8 open drinks per tab (staff and the owner are exempt) and
  1 open custom request per tab.
- **A refused round has a `code`:** `closed`, `paused`, `unavailable`, `option_unavailable`, `custom_limit`, `conflict` (all 409), or
  `too_many_open` and `rate_limited` (both 429). Nothing from a refused round is saved.
- **Every status change from behind the bar needs the drink's `version`.** If somebody else was faster you get 409 `stale` and the current
  drink. A guest's own cancel doesn't need it: once the drink is being made, it answers 409 `in_progress`. The statuses are `received`,
  `needs_reply`, `making`, `ready`, `completed`, `declined` and `cancelled`.

### Answers that look different

| Route | What is different |
|---|---|
| `GET /queue` | Was `{ open, opened_at, orders }`. Now always `{ bar, open, done, low }`, with rounds in `open` and `done`. `low` lists what is down to a last pour, as `{ name, empty }`. When the bar is closed the lists are empty. `?v=2` and the `X-POS` header, which used to pick this shape, are ignored. |
| `GET /bar` | Also has `night_id`, `paused`, `pause_message`, `eighty_six` and `party`. |
| `GET /bar`, signed in | Also has `now_playing`: the song, or null. **Not signed in, the field is not there at all.** |
| `GET /menu` | Has `party` at the top (null on a normal night), and `eighty_six` and `options` on each drink. While a party is live, this is the party's menu. Public copies are cached for 15 seconds, not 60. |
| Any drink | `image` is a path on streeter.cc that starts with `/api/v2/photos/`, not an address at Bar Assistant, and there is a small `thumb` and a blurry `placeholder`. Photo addresses carry a version (`<id>-<version>`, with `/thumb` after it for the small one), and the address without it is a 404. |
| Any drink, spec roles only | Also has `dilution_percentage`, a number from 0 to 100 or null. Guests and visitors never get it, just like amounts, method, glass and garnish. |
| `POST /bar/open` | Also returns `bar`. |
| `POST /bar/close` | Returns how many drinks were `affected`. With a JSON body it answers 409 `open_items` while drinks are open, until you send `open_items` as `"cancel"` or `"complete"`. With no body it closes right away and cancels what is left. |

### Who gets refused, and how

- **A signed-in guest or friend on a staff route gets 403, not 401.** That goes for `/bar/open`, `/bar/close`, `/queue` and `/queue/ticket`. A 401
  on those routes now only means that you are not signed in.
- **A drink outside the public bar is a 404.** At launch, a drink from another bar in Bar Assistant could be opened by its address.
- **Creator limits are per person:** 4 new drinks or finds a minute per tab or login, plus 20 a minute per address (429 `rate_limited`).
  Checking on one that is running doesn't count. The creator service adds a daily limit: 3 new drinks for guests, 10 for friends and 20 for staff,
  and three times that for Find (429 `daily_limit`). Those are the numbers in its code, and the settings on the server were not read.
  The owner is exempt from all of it.
- **PIN recovery locks** after 5 wrong tries on one tab in an hour, or 100 from one address in 24 hours. Both answer 429 `locked`.

### Live updates and notifications

- **The live queue has new events.** `order.created` and `order.updated` are gone. Now there are `round.created`, `round.updated`,
  `item.updated`, `bar.updated`, `tab.updated`, `stock.updated` and `queue.refresh`, next to `bar.opened` and `bar.closed`. If you get one you
  don't know, fetch the queue again.
- **Notifications to guests are per drink.** The payload type is `item.status` with an `item` in it, where it used to be
  `order.status` with an `order`. One goes out for `ready`, `declined`, `needs_reply` and `cancelled`. Send `X-Tab-Key`
  with `POST /push/subscribe`, or the phone never hears about its tab.

### Headers

- **Every answer has security headers** (`X-Content-Type-Options`, `Content-Security-Policy`, `Referrer-Policy`). The one exception is the
  switch to a live connection.
- **Browsers may now send** `X-Tab-Key` and `Idempotency-Key`, and use `PATCH`. Only the origins in `ALLOWED_ORIGINS` get in.

## Database migrations

The database is Cloudflare D1, named `streeter-api`. The files are in [`migrations/`](../../migrations). "Applied" is what the deploy notes
from those days say. On 2026-12-24 the live database had no migrations left to apply.

| No. | File | What it adds | Applied | Came with |
|---|---|---|---|---|
| 0001 | `0001_orders.sql` | `bar_sessions` (one row per night), `orders`, `order_events`. The last two are no longer used, and were kept | 2026-12-19 | [1](https://github.com/Sticctape/InventoryAPI/pull/1) |
| 0002 | `0002_realtime.sql` | `ws_tickets`, `push_subscriptions` | 2026-12-19 | [1](https://github.com/Sticctape/InventoryAPI/pull/1) |
| 0003 | `0003_pos_v2.sql` | `tabs`, `tab_keys`, `pin_failures`, `rounds`, `items`, `item_events`, `item_messages`, `eighty_six`, four columns on `bar_sessions` and one on `push_subscriptions` | 2026-12-20 | [4](https://github.com/Sticctape/InventoryAPI/pull/4) |
| 0004 | `0004_one_open_night.sql` | Folds extra open nights into the newest one, then a rule that only one can be open. Also `pin_ip_failures` | 2026-12-20 | [5](https://github.com/Sticctape/InventoryAPI/pull/5) |
| 0005 | `0005_parties.sql` | `parties`, with a rule that only one can be live | 2026-12-23 | [11](https://github.com/Sticctape/InventoryAPI/pull/11) |
| 0006 | `0006_bottles.sql` | `bottles` | 2026-12-23 | [14](https://github.com/Sticctape/InventoryAPI/pull/14) |
| 0007 | `0007_shopping.sql` | `shopping_items`, `shopping_bought`, and the column `target` on `bottles` | 2026-12-23 | [17](https://github.com/Sticctape/InventoryAPI/pull/17) |
| 0008 | `0008_stock_moves.sql` | `stock_moves`, and the column `poured` on `items`. Drinks that were already Ready or done are marked as counted, so nothing gets taken off for them | 2026-12-23 | [18](https://github.com/Sticctape/InventoryAPI/pull/18) |
| 0009 | `0009_drink_options.sql` | `options_off`, and the column `options` on `items` | 2026-12-23 | [21](https://github.com/Sticctape/InventoryAPI/pull/21) |
| 0010 | not in this repo | Reserved for the kiosk tablet, [pull request 25](https://github.com/Sticctape/InventoryAPI/pull/25), which is still open | **not applied** | - |
| 0011 | `0011_featured.sql` | `featured` | 2026-12-23 | [15](https://github.com/Sticctape/InventoryAPI/pull/15) |
| 0012 | not in this repo | Reserved for guest ratings, which turned out not to need one | **not applied** | - |
| 0013 | `0013_unlock_hidden.sql` | `unlock_hidden` | 2026-12-23 | [13](https://github.com/Sticctape/InventoryAPI/pull/13) |
| 0014 | `0014_spotify.sql` | `spotify`, with its one row. It holds the Spotify connection once there is one | 2026-12-23 | [20](https://github.com/Sticctape/InventoryAPI/pull/20) |
| 0015 | `0015_swap_bottles.sql` | `swap_bottles` | 2026-12-24 | [26](https://github.com/Sticctape/InventoryAPI/pull/26) |

The numbers were handed out ahead of time, so they did not go live in order. The two gaps are fine: nothing depends on them.

## Settings and secrets

### Secrets

These are the names only. The values live in Cloudflare and nowhere in this repo. Set one from the top folder of this repo with
`npx wrangler secret put <NAME>`, and it asks you for the value.

**The API needs these:**

| Name | What stops working without it |
|---|---|
| `JWT_SECRET` | Signing in, for everybody. Changing it signs everyone out |
| `OWNER_PASSWORD`, `STAFF_PASSWORD`, `FRIEND_PASSWORD`, `CUSTOMER_PASSWORD` | Signing in as that role |
| `BA_TOKEN` | Everything read live from Bar Assistant. `GET /bar` answers 502, and the menu and the first page of the library only last as long as their saved copies (up to 7 days) |

**These switch on one thing each:**

| Name | What stops working without it |
|---|---|
| `NTFY_URL` | New-order alerts to the owner. All of them |
| `NTFY_TOKEN` | Nothing, unless the ntfy server wants a login |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | Notifications to guests. `GET /push/key` and `POST /push/subscribe` answer 503 |
| `CREATOR_TOKEN` | The creator, Find and the gallery (503 `creator_off`) and the book half of best next bottle. Order alerts skip the way through home and go straight to ntfy |
| `CREATOR_ACCESS_CLIENT_ID`, `CREATOR_ACCESS_CLIENT_SECRET` | The same things. Cloudflare Access turns the call away, so the creator routes answer 502 |
| `BA_WRITE_TOKEN` | Saving a custom drink to Bar Assistant (503 `not_configured`). Not set yet |
| `BA_RATINGS_TOKEN` | The nightly guest ratings. The job runs and does nothing |
| `BA_SHELF_TOKEN` | Marking a finished bottle out in Bar Assistant from the site. **Left unset on purpose:** Bar Assistant only takes a token with full access for this. The Bottles page links to Bar Assistant for it |
| `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET` | Now playing. Not set yet |
| `BA_ACCESS_CLIENT_ID`, `BA_ACCESS_CLIENT_SECRET` | Nothing today. Only needed if Bar Assistant's address is ever put behind Cloudflare Access |
| `OWNER_TOKEN_VERSION`, `STAFF_TOKEN_VERSION`, `FRIEND_TOKEN_VERSION`, `CUSTOMER_TOKEN_VERSION` | Nothing. They count as 1 when unset. Change one to sign out everybody with that role |

Checked in Cloudflare on 2026-12-24, by name only: everything in the first table is set, and so are `NTFY_URL`, the three `VAPID_` names,
the three `CREATOR_` names and `BA_RATINGS_TOKEN`. `BA_WRITE_TOKEN`, `BA_SHELF_TOKEN`, the two `SPOTIFY_` names, `NTFY_TOKEN`, the two
`BA_ACCESS_` names and the four `_TOKEN_VERSION` names are not.

### Settings in `wrangler.toml`

| Name | What it is, and what stops working without it |
|---|---|
| `BA_URL`, `BA_BAR` | Where Bar Assistant is, and which bar in it is the public one. Without them nothing can be read from Bar Assistant, and the saved copies don't help |
| `BA_UI_URL` | Bar Assistant's own pages. Without it the owner's Bottles and Shopping list pages lose their links there |
| `BA_DRAFT_BAR` | The private bar that saved custom drinks go to. Without it, bar 2 is used |
| `CREATOR_URL` | Where the creator service is. Without it the same things stop as without `CREATOR_TOKEN` |
| `ALLOWED_ORIGINS` | The sites that may call this API from a browser. A site that is not on the list gets 403. The first one is also the address Spotify sends the owner back to. Without the list, everything but the pictures fails |
| `DB`, `CACHE` | The D1 database and the KV store. Both are required |
| `PHOTOS` | The R2 bucket `streeter-photos`. Without it, bottle photos can't be uploaded or shown, and drink photos stop showing within a day once the homelab is off |
| `QUEUE_HUB` | The Durable Object behind the live queue. Without it the queue screen has to keep asking |

### Jobs that run by themselves

| Cron (UTC) | What it does |
|---|---|
| `*/5 * * * *` | Completes forgotten Ready drinks, closes an idle night and cancels what is still open in it, retries late alerts, catches up on missed pours, cleans up |
| `17 */6 * * *` | Copies new drink photos to Cloudflare and removes old ones |
| `43 10 * * *` | Sends guest ratings to Bar Assistant |

### Rate limits

They are sized for a house party, where everybody shares one internet address.

| Name | Per minute | Counted per |
|---|---|---|
| `LOGIN_LIMITER` | 60 sign-in tries | address |
| `TAB_LIMITER` | 30 new tabs | address |
| `PIN_LIMITER` | 20 PIN tries | address, or tab when changing a PIN |
| `ORDER_LIMITER` | 6 rounds | tab |
| `ORDER_IP_LIMITER` | 60 rounds | address |
| `PHOTO_LIMITER` | 120 photos that have to come from the homelab | address |
| `CREATOR_LIMITER` | 4 new drinks or finds | tab or login |
| `CREATOR_IP_LIMITER` | 20 new drinks or finds | address |

## Deploying and going back

Nothing deploys by itself. GitHub only runs the type check and the unit tests.

Run everything here in the top folder of this repo, the one with `package.json`. The first time, install Node.js 22, then run
`npm install` and `npx wrangler login` before you start. Always go in this order:

1. Get the newest code. What goes live is whatever is in this folder, not what is on GitHub:

   ```sh
   git switch main
   git pull --ff-only
   npm ci
   ```

2. If there is a new file in `migrations/`, apply it before anything else. If you are not sure, run this anyway. With nothing new it
   says `No migrations to apply!` and changes nothing:

   ```sh
   npm run db:migrate
   ```

3. Deploy the Worker. Write down the version id it prints, because that is what you go back to next time:

   ```sh
   npm run deploy
   ```

4. Check it. You should see a list of `PASS` lines and `All checks passed` at the end:

   ```sh
   npm run smoke
   ```

5. Only then deploy the site, if it changed too.

To go back, run `npx wrangler rollback <version id>` with the id of the version before. If you didn't write it down,
`npx wrangler deployments list` shows the 10 newest deployments. The rollback asks for a short message, then asks you to confirm, and
if a secret changed since that version, it names the secret and asks again. The bad change is still on GitHub after this, so undo it
there too, or the next deploy brings it back.

A rollback puts the code, the secrets and the plain settings from `wrangler.toml` (like `BA_URL`) back to how they were in that version.
The database, the saved copies and the photos stay as they are, and that is fine, because older code ignores tables it doesn't know. There
are no scripts that undo a migration. Whether the cron times go back too was not checked.

**One trap:** a version remembers its secrets. Going back to a version from before 2026-12-24 11:34 UTC also takes `BA_RATINGS_TOKEN`
away, and the nightly ratings stop without a word. Any password or other secret you changed since that version goes back to its old
value too. `npx wrangler secret put` then refuses with "Secret edit failed", because the newest version is not the one that is live.

There are three ways out. The safest is to fix forward: undo the bad change on GitHub, pull, run `npm run deploy`, and then set the
secret with `npx wrangler secret put <NAME>`. The second is to go forward again to a version that has the secret, with
`npx wrangler rollback <id of that version>`. The third is to set the secret in the Cloudflare dashboard while the old version is live.
It is not known if that keeps the old code live, so do not skip step 6 below.

If the old value is a password that got out, don't go back at all: say no when wrangler asks about the changed secrets, and fix forward
instead.

The steps for the dashboard:

1. Open the Cloudflare dashboard and go to **Workers & Pages**.
2. Pick `streeter-api`, then **Settings**.
3. Under **Variables and Secrets**, press **Add**, or **Edit** if the secret is there with its old value.
4. For a new one, choose the type **Secret**. Fill in the name and the value.
5. Press **Deploy**.
6. Run `npx wrangler deployments status` and check that the version you want is the one that is live.

This comes from wrangler's own code and Cloudflare's documentation. It was not tried on the live Worker.

## Known gaps

**Not tested:**

- **Most of the signed-in parts were not tried on the live site.** One order went all the way through the live API on 2026-12-21, from
  opening the bar to the receipt, and there were a few live Create and Find runs. Drink options, bottles, shopping, parties, drink of
  the week and best next bottle were only tested on local copies, nearly always with a made-up Bar Assistant. The smoke script checks
  the public side, and needs passwords to go further.
- **No real iPhone or iPad** was used for any of it.
- **The nightly ratings had not run yet** when this was written. The first run is due 2026-12-25 at 5:43 AM Detroit (10:43 UTC). If a night
  fails, the only sign is a line in the Worker's log. The next night tries again by itself.
- **Now playing has only met a pretend Spotify.**
- **Marking a bottle out in Bar Assistant** was never tried against the real one. It is switched off.

**Known to be a bit off:**

- **`GET /bar` has no saved copy.** When Bar Assistant can't be reached, the menu keeps working from its copy, but `/bar` answers 502 once
  its 2 minutes in the cache are up. A page that is opened then can't tell that the bar is open. This comes from reading the
  code. It was not tried.
- **Two PIN locks, one code.** The lock for one tab lasts an hour and the one for an address lasts a day, and both answer `locked`. Only
  the `error` text says which one it is. No route lifts a lock early.
- **Alerts can still get lost, or arrive twice.** After 30 minutes a held alert is dropped without telling anyone. If ntfy got it but the
  answer went missing, it is sent again.
- **The stock countdown has no off switch.** To leave a bottle out, unlink it from its ingredient.
- **Leftovers.** The `orders` and `order_events` tables are still in the database, and the `X-POS` header is still allowed although nothing
  reads it.
- **`scripts/import-bottles.mjs` has an end date.** It reads the old bottle database, which is planned to be deleted on 2027-01-02.

**Not on this page, because they were still open and not live on 2026-12-24:** ordering from a shared kiosk tablet
([pull request 25](https://github.com/Sticctape/InventoryAPI/pull/25)), tests that run the API together with the real site
([pull request 27](https://github.com/Sticctape/InventoryAPI/pull/27)) and closing the ordering abuse gaps
([pull request 28](https://github.com/Sticctape/InventoryAPI/pull/28)).
