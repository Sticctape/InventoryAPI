# Streeters, December 2026: the API

`streeter-api` is the part of [streeter.cc](https://streeter.cc) you don't see. Streeters is one home cocktail bar, and this
Cloudflare Worker sits between the website and everything behind it: the bar's recipe book (Bar Assistant), the orders
database, the cocktail creator on the homelab and the photos. It decides who gets to see what, takes the orders, and keeps the
bartender's screen up to date. Everything is served under `https://streeter.cc/api/v2`.

It went live on 2026-12-19, and most of what is below was added in the days after that. This page describes the API as it is
since the last step of the release, on 2026-12-28 at 13:39 UTC. Tag: `v2026.12.28`.

**Hosting a party?** You want the [host guide](https://github.com/Sticctape/sticctape.github.io/blob/main/docs/host-guide/README.md), not this page.
**What does the site do with all this?** Read the
[site's release notes](https://github.com/Sticctape/sticctape.github.io/blob/main/docs/release-notes/december-2026.md).
**Want every change, day by day?** See the [changelog](../../CHANGELOG.md).
**Need the details of a route?** They are in the [README](../../README.md).

On this page:

- [The last step](#the-last-step): limits on abuse, and the fixes from a review
- [What is new, by area](#what-is-new-by-area)
- [What changed for anyone calling the API](#what-changed-for-anyone-calling-the-api)
- [Database migrations](#database-migrations)
- [Settings and secrets](#settings-and-secrets)
- [Deploying and going back](#deploying-and-going-back)
- [Known gaps](#known-gaps)

## The last step

Live since 2026-12-28, 13:39 UTC, as version `016ac8ce-137d-4c2b-8940-4fd9e15761e0`. Three pull requests changed the API:

- [28](https://github.com/Sticctape/InventoryAPI/pull/28) closes the gaps that a break test on 2026-12-21 had left open: flooding
  the phone, using up the cocktail creator and locking somebody else's tab.
- [30](https://github.com/Sticctape/InventoryAPI/pull/30) fixes what a review of everything built since then found.
- [31](https://github.com/Sticctape/InventoryAPI/pull/31) makes the busiest requests read far fewer database rows.

The pages that go with them are the site's pull requests [30](https://github.com/Sticctape/sticctape.github.io/pull/30),
[32](https://github.com/Sticctape/sticctape.github.io/pull/32) and [33](https://github.com/Sticctape/sticctape.github.io/pull/33). [Pull request 27](https://github.com/Sticctape/InventoryAPI/pull/27) only adds
tests.

### For guests

- **Ordering keeps working when Bar Assistant is off,** also on a page that was just opened or reloaded. The library page does not
  work then, and a drink page may not open. If Bar Assistant hangs instead of being off, the first page can take 6 seconds. After that the
  saved copies are used right away for 30 seconds at a time.
- **A round doesn't get lost in between.** If the database saved it and only the answer went missing, the guest gets the round and not an
  error. If the phone loses its connection while sending, the bar still hears about a round that was saved.
- **Too many drinks on the way?** The message says how many there are and how many more fit.
- **5 wrong PINs from somebody else don't lock you out of your tab.** Only whoever typed them is locked out, for an hour. It takes 10 in an
  hour, from everyone together, to lock the tab for all. The message says how long a lock lasts: "Try again in an hour or ask the bartender",
  or "PINs are off here for up to a day" when it is the whole network.
- **The cocktail creator can say it is busy with new guests,** or that new guests have used up today's tries. Once the bar has made you a
  drink, you have your own.
- **Apostrophes and ampersands** in a drink's text read normally.

### Behind the bar

- **In a rush the phone doesn't ring for every round.** A round that didn't ring is named in the next alert ("Also waiting: Ann #2B4X") or
  in one called "More rounds waiting", normally within 5 minutes. That line has the name and the tab code, not the drinks. The queue has
  every round right away, so work from the queue on a busy night.
- **A quiet phone says why.** After 165 alerts in 24 hours it rings at most every 4.5 minutes, and after 215 once an hour. Every alert says
  so while that lasts. A busy night gets there with nobody misbehaving, and it carries over to the next evening until the 24 hours have passed.
- **Alerts survive an outage of up to 6 hours.** It was half an hour. Rounds that nobody has touched by then are named as soon as an alert
  gets through.
- **Merging or deleting a tab while its round is on the way** gives a clear answer. After a merge, the round lands on the merged tab.
- **The last-pour warning stays** when the tab that ordered the drink is deleted.
- **The database keeps up with a long night.** Cloudflare's free plan allows 5 million rows read a day, and ordering stops when they are used
  up. After 200 rounds a phone's check now reads 191 rows and not 1,172, and the queue 1,276 and not 5,172. What that means for a whole
  evening is under [known gaps](#known-gaps).
- **Sign in before the party and stay signed in.** Somebody with a script on the house Wi-Fi can still block signing in for everyone while it
  runs, but whoever is signed in keeps working.

### For the owner

- **Correcting a bottle's size** corrects the pours already counted for it too, so undoing a drink later can't add a spare that never
  existed. It doesn't count as a recount.
- **Drinks made while the homelab was off** are counted even if they are declined later, and a wrong count after "What I made" repairs itself.
- **A bottle that is in Bar Assistant twice** leaves the swaps under both names when you switch it off or finish it.
- **Best next bottle** may need a second visit to read every recipe, and the page says how many are left.
- **Two phones tapping "Got it" at the same moment** count as one purchase.
- **The creator's review board and spend** ask you to sign in again when your login has run out.
- **A guest rating disappears from Bar Assistant** when no votes are left behind it, because the tabs were banned or deleted, or the drink
  was renamed.
- **Evening records have the bar's own date:** saved custom drinks, bought bottles and the name of the CSV file. From 7 PM on in winter they
  used to say tomorrow.

### The limits, and how to turn one off

None of these can refuse an order or keep one out of the queue. "Served" means that a bartender marked one of the tab's drinks Ready.
Everybody at a party shares one internet address, so being served is how the API tells a guest from somebody with a script.

| What | The limit | Setting | What `"off"` does |
|---|---|---|---|
| Phone alerts, one tab | 3 in 10 minutes, 8 in an hour | `ALERT_LIMITS` | The phone rings for every round again. ntfy.sh drops everything after 250 a day |
| Phone alerts, all tabs not served yet | 36 an hour, 90 in 24 hours | the same | the same |
| Phone alerts, everyone | 12 in 5 minutes. After 165 in 24 hours one per 4.5 minutes, after 215 one an hour | the same | the same |
| Cocktail creator, all guests not served yet | 8 new drinks in 10 minutes (a find counts as half), 40 new drinks and 120 finds in 24 hours | `CREATOR_GUEST_POOL` | Every tab has its own tries again, so a new tab is a new allowance |
| Wrong PINs, one sign-in | 5 an hour for one tab, and 6 tries a minute | none | |
| Wrong PINs for one tab, everyone | 10 an hour | `PIN_CODE_LOCK_FAILURES` | 5 wrong PINs from anyone lock the tab for everyone, like before. A number from 5 to 1000 moves the limit |
| Wrong PINs, one address | 100 in 24 hours, for all tabs together | none | |

Two older limits can still refuse a round: 6 a minute per tab, and 60 a minute per address. The second one no longer holds back friends,
staff and guests who were served, so in a flood only a guest who hasn't had a drink yet has to wait.

To turn one off:

1. Get the newest code first, with step 1 under [Deploying and going back](#deploying-and-going-back). A deploy from an old copy
   puts the old code live too.
2. Open `wrangler.toml` in the top folder of this repo and find the setting under `[vars]`.
3. Change its value to `"off"` and save the file. For example: `ALERT_LIMITS = "off"`.
4. Run `npm run deploy` in that folder. You should see a new version id at the end.
5. Put the change on GitHub too, or the next deploy from a fresh copy turns the limit back on.

In a hurry you can do it in the Cloudflare dashboard, with [the steps for the dashboard](#deploying-and-going-back) below: press **Edit** next to
the setting instead of adding a secret. The next `npm run deploy` puts back what `wrangler.toml` says. Neither way was tried on the live Worker.

To lift a lock or refill the creator by hand, run one of these in the same folder. `K7QD` stands for the tab's own code, in
capitals and without the `#`:

```sh
npx wrangler d1 execute streeter-api --remote --command "DELETE FROM pin_failures WHERE code = 'K7QD'"
npx wrangler d1 execute streeter-api --remote --command "DELETE FROM pin_ip_failures"
npx wrangler d1 execute streeter-api --remote --command "DELETE FROM creator_uses"
```

The first lifts the lock of one tab, the second every lock on an address, and the third gives new guests their creator tries back. What
somebody with a script can still do is listed in the [README](../../README.md#abuse-limits), under "What is left".

### Migration 0016

`0016_abuse_limits.sql` adds the column `who` to `pin_failures` and three tables: `owner_alerts`, `held_rounds` and `creator_uses`. They only
keep count, so emptying them never loses an order. It changes nothing that was there.

It has to be in the database before the Worker. Without it, getting back into a tab with its PIN answers 500, while ordering, alerts and the
creator go on the way they did before. `npm run smoke` with `CUSTOMER_PASSWORD` set checks for it. There are no new secrets, and the three
new settings come with the deploy.

### Going back to the version before

The version before this step is `0b77efd1`.

1. Open a terminal in the top folder of this repo and run `npx wrangler deployments list`. Find the version that starts with `0b77efd1` and copy
   its whole id. The list only has the 10 newest. If it isn't there, look in the Cloudflare dashboard: **Workers & Pages**, `streeter-api`,
   **Deployments**.
2. Run `npx wrangler rollback <the whole id>`. It asks for a message and for a confirmation. At the end it should say that the version "has been
   deployed to 100% of traffic".
3. **Leave migration 0016 in place.** The older version ignores it.
4. Run `npm run smoke`. The last line should be `All checks passed`.
5. The site can stay as it is. It works with both versions. With the older one, Best next bottle doesn't say when recipes are still unread, and
   a bottle entered twice has two separate switches again.
6. Take the bad change out on GitHub, or the next deploy brings it back.

Everything in this part goes away with it. What you notice most:

- With Bar Assistant off, a freshly opened page keeps its order buttons for up to 7 days, from the saved copy that the newer version
  left behind. After that they are gone again.
- All the limits above. A new tab is a new creator allowance, and every round rings the phone until ntfy.sh stops at 250 a day.
- Rounds that were waiting to be named in an alert are not named anymore. They are still in the queue.
- For up to an hour, a tab with 5 or more recent wrong PINs is locked for everyone.
- Guest ratings that were removed because nobody's vote was behind them don't come back by themselves. They are worked out again from new votes.

Orders, tabs, bottles and the shopping list stay as they are. A rollback was never tried on the live Worker.

### Tested and not tested

- All 453 unit tests pass on the merged code. All 90 browser tests passed on GitHub on 2026-12-25, with the merged API and the merged site
  together. They use Chromium and a made-up Bar Assistant.
- A pretend New Year's Eve with 40 guests on one address and a rush at midnight: all 181 rounds got into the queue, 88% rang the phone at
  once, and none waited more than 4 minutes. With somebody sending a round from a new tab every minute on top, 57% rang at once and none
  waited more than 6 minutes.
- The limits ran in the real Worker on a local machine, with a local database.
- After the deploy, all 16 checks of `npm run smoke` that work without a password passed on the live site.
- **Not tested:** the live site while signed in, real Safari, a real iPad or iPhone, a rollback, a real rush on ntfy, and the real homelab going
  down or hanging.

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

A new round sends an alert to the owner's phone through ntfy. It goes out from home first, then directly, then both once more. If none
of that works, or if the phone has rung too often already, the round is named in a later alert, for up to 6 hours
(see [the limits](#the-limits-and-how-to-turn-one-off)). The order never waits for its alert.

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
drinks from the last 24 hours, also for one that was made and then declined.

### Drink of the week and best next bottle

- `GET /featured` is open to anyone and answers with the drink that is running, or null. The owner plans ahead with
  `GET /featured/schedule`, `POST /featured`, `PATCH` and `DELETE /featured/:id`. A drink runs 7 days, or until the next one starts,
  and days change at midnight Detroit time.
- `GET /unlocks`, `GET /unlocks/what-if` and `POST /unlocks/hidden` are the owner's: which bottle would open up the most drinks.
  `GET /unlocks/bring` gives friends, staff and the owner up to five bottles worth bringing. Guests get a 403. A first visit may not get
  through every recipe, and `recipes_unread` says how many are left for the next one.

### Cocktail creator and Find

`POST /creator/creations` starts a new drink, or with `kind: "find"` looks up one to three from the bar's books. You have to be signed
in, and guests also need a tab (401 `tab_required`). It answers right away with an id. `GET /creator/creations/:id` says how far
that one is, but only to whoever started it and to the owner. `GET /creator/creations` lists your own. Guests the bar hasn't
served yet share one pool of tries (see [the limits](#the-limits-and-how-to-turn-one-off)).

`GET /creator/gallery` is open to anyone and only holds what the owner approved. The review board and the spend
(`GET /creator/review`, `POST /creator/creations/:id/review`, `GET /creator/spend`) are for the owner. The work itself happens in the
creator service on the homelab.

### Guest ratings and now playing

- **Guest ratings** have no route. Every night at 10:43 UTC (5:43 AM Detroit in winter) the guests' thumbs become the rating of one
  "Guests" member in Bar Assistant, for every drink that at least three guests voted on. A rating with fewer than three votes left is
  removed again. Switched on 2026-12-24.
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
  `too_many_open` and `rate_limited` (both 429). Nothing from a refused round is saved. If the owner deletes the tab while its round is on
  the way, you get 401 `tab_required`. If the tab was merged into another one, the round lands there.
- **Every status change from behind the bar needs the drink's `version`.** If somebody else was faster you get 409 `stale` and the current
  drink. A guest's own cancel doesn't need it: once the drink is being made, it answers 409 `in_progress`. The statuses are `received`,
  `needs_reply`, `making`, `ready`, `completed`, `declined` and `cancelled`.

### Answers that look different

| Route | What is different |
|---|---|
| `GET /queue` | Was `{ open, opened_at, orders }`. Now always `{ bar, open, done, low }`, with rounds in `open` and `done`. `low` lists what is down to a last pour, as `{ name, empty }`. When the bar is closed the lists are empty. `?v=2` and the `X-POS` header, which used to pick this shape, are ignored. |
| `GET /bar` | Also has `night_id`, `paused`, `pause_message`, `eighty_six` and `party`. It answers when Bar Assistant is down too. `name`, `subtitle` and `description` then come from a saved copy, and are null without one. |
| `GET /bar`, signed in | Also has `now_playing`: the song, or null. **Not signed in, the field is not there at all.** |
| `GET /menu` | Has `party` at the top (null on a normal night), and `eighty_six` and `options` on each drink. While a party is live, this is the party's menu. Public copies are cached for 15 seconds, not 60. |
| Any drink | `image` is a path on streeter.cc that starts with `/api/v2/photos/`, not an address at Bar Assistant, and there is a small `thumb` and a blurry `placeholder`. Photo addresses carry a version (`<id>-<version>`, with `/thumb` after it for the small one), and the address without it is a 404. |
| Any drink | `description`, `instructions` and `garnish` are plain text. Codes such as `&#039;` from Bar Assistant are turned back into the character, so escape the text yourself before you put it in a page. |
| Any drink, spec roles only | Also has `dilution_percentage`, a number from 0 to 100 or null. Guests and visitors never get it, just like amounts, method, glass and garnish. |
| `POST /bar/open` | Also returns `bar`. |
| `POST /bar/close` | Returns how many drinks were `affected`. With a JSON body it answers 409 `open_items` while drinks are open, until you send `open_items` as `"cancel"` or `"complete"`. With no body it closes right away and cancels what is left. |

### Who gets refused, and how

- **A signed-in guest or friend on a staff route gets 403, not 401.** That goes for `/bar/open`, `/bar/close`, `/queue` and `/queue/ticket`. A 401
  on those routes now only means that you are not signed in. The creator's owner routes work the same way: without a login they answer 401.
- **A drink outside the public bar is a 404.** At launch, a drink from another bar in Bar Assistant could be opened by its address.
- **Creator limits are per person:** 4 new drinks or finds a minute per tab or login (429 `rate_limited`). Guests the bar hasn't served yet are
  also held to 20 a minute per address, and share a pool of tries (429 `new_guest_limit`, numbers under
  [the limits](#the-limits-and-how-to-turn-one-off)). Checking on one that is running doesn't count. The creator service adds a
  daily limit: 3 new drinks for guests, 10 for friends and 20 for staff, and three times that for Find (429
  `daily_limit`). Those are the numbers in its code, and the settings on the server were not read. The owner is exempt from all of it.
- **PIN recovery locks** in three ways: for one login after 5 wrong tries on a tab in an hour, for that tab after 10 in an hour from everyone
  together, and for one address after 100 in 24 hours. All three answer 429 `locked`, and `error` says for how long, so show that text. More than
  6 tries a minute from one login, or 20 from one address, is 429 `rate_limited`.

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
- **Nothing is stored unless the route allows it.** An answer without a cache rule of its own, such as the login, says `Cache-Control: no-store`.
- **Browsers may now send** `X-Tab-Key` and `Idempotency-Key`, and use `PATCH`. Only the origins in `ALLOWED_ORIGINS` get in.

## Database migrations

The database is Cloudflare D1, named `streeter-api`. The files are in [`migrations/`](../../migrations). "Applied" is what the deploy notes
from those days say. 0016 is the newest one, and the next free number is 0017.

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
| 0010 | not in this repo | Reserved for the kiosk tablet, [pull request 25](https://github.com/Sticctape/InventoryAPI/pull/25), which is still open and not part of this release | **not applied** | - |
| 0011 | `0011_featured.sql` | `featured` | 2026-12-23 | [15](https://github.com/Sticctape/InventoryAPI/pull/15) |
| 0012 | not in this repo | Reserved for guest ratings, which turned out not to need one | **not applied** | - |
| 0013 | `0013_unlock_hidden.sql` | `unlock_hidden` | 2026-12-23 | [13](https://github.com/Sticctape/InventoryAPI/pull/13) |
| 0014 | `0014_spotify.sql` | `spotify`, with its one row. It holds the Spotify connection once there is one | 2026-12-23 | [20](https://github.com/Sticctape/InventoryAPI/pull/20) |
| 0015 | `0015_swap_bottles.sql` | `swap_bottles` | 2026-12-24 | [26](https://github.com/Sticctape/InventoryAPI/pull/26) |
| 0016 | `0016_abuse_limits.sql` | `owner_alerts`, `held_rounds`, `creator_uses`, and the column `who` on `pin_failures` | 2026-12-28 | [28](https://github.com/Sticctape/InventoryAPI/pull/28) |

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
| `BA_TOKEN` | Everything read live from Bar Assistant. The library and drink pages stop at once. The bar's name and the menu last as long as their saved copies (up to 7 days). After that `GET /bar` still answers, without a name, and the regular menu answers 502 |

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
`BA_ACCESS_` names and the four `_TOKEN_VERSION` names are not. The last step added no secrets.

### Settings in `wrangler.toml`

| Name | What it is, and what stops working without it |
|---|---|
| `BA_URL`, `BA_BAR` | Where Bar Assistant is, and which bar in it is the public one. Without them nothing can be read from Bar Assistant, and the saved copies don't help |
| `BA_UI_URL` | Bar Assistant's own pages. Without it the owner's Bottles and Shopping list pages lose their links there |
| `BA_DRAFT_BAR` | The private bar that saved custom drinks go to. Without it, bar 2 is used |
| `CREATOR_URL` | Where the creator service is. Without it the same things stop as without `CREATOR_TOKEN` |
| `ALERT_LIMITS`, `CREATOR_GUEST_POOL`, `PIN_CODE_LOCK_FAILURES` | [The limits](#the-limits-and-how-to-turn-one-off), set to `"on"`, `"on"` and `"10"`. Without them the limits are on, with the same numbers. Only `"off"` turns one off |
| `ALLOWED_ORIGINS` | The sites that may call this API from a browser. A site that is not on the list gets 403. The first one is also the address Spotify sends the owner back to. Without the list, everything but the pictures fails |
| `DB`, `CACHE` | The D1 database and the KV store. Both are required |
| `PHOTOS` | The R2 bucket `streeter-photos`. Without it, bottle photos can't be uploaded or shown, and drink photos stop showing within a day once the homelab is off |
| `QUEUE_HUB` | The Durable Object behind the live queue. Without it the queue screen has to keep asking |

### Jobs that run by themselves

| Cron (UTC) | What it does |
|---|---|
| `*/5 * * * *` | Completes forgotten Ready drinks, closes an idle night and cancels what is still open in it, names rounds the phone hasn't heard about, sends alerts that are still waiting (at most 12 per run), catches up on missed pours, cleans up |
| `17 */6 * * *` | Copies new drink photos to Cloudflare and removes old ones |
| `43 10 * * *` | Sends guest ratings to Bar Assistant, and removes the ones that have fewer than three votes left |

### Rate limits

They are sized for a house party, where everybody shares one internet address.

| Name | Per minute | Counted per |
|---|---|---|
| `LOGIN_LIMITER` | 60 sign-in tries | address |
| `TAB_LIMITER` | 30 new tabs | address |
| `PIN_LIMITER` | 20 PIN tries | address, or tab when changing a PIN |
| `ORDER_LIMITER` | 6 rounds, or 6 PIN tries | tab for rounds, login for PINs |
| `ORDER_IP_LIMITER` | 60 rounds | address. Doesn't hold back friends, staff and guests the bar has served |
| `PHOTO_LIMITER` | 120 photos that have to come from the homelab | address |
| `CREATOR_LIMITER` | 4 new drinks or finds | tab or login |
| `CREATOR_IP_LIMITER` | 20 new drinks or finds | address, only for guests the bar hasn't served yet |

The limits that count over hours or a day are under [the last step](#the-limits-and-how-to-turn-one-off).

## Deploying and going back

Nothing deploys by itself. GitHub only runs checks: the type check, the unit tests, and the site's ordering tests in a real browser against
this API.

Live now is version `016ac8ce-137d-4c2b-8940-4fd9e15761e0`, since 2026-12-28, 13:39 UTC. The one to go back to is `0b77efd1`, and
[going back to the version before](#going-back-to-the-version-before) has the steps for exactly that.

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

4. Check it. You should see a list of `PASS` lines and `All checks passed` at the end. With `CUSTOMER_PASSWORD` set it also checks that
   migration 0016 is there. How to set it is in the [README](../../README.md#smoke-test-after-a-deploy):

   ```sh
   npm run smoke
   ```

5. Only then deploy the site, if it changed too.

To go back, run `npx wrangler rollback <version id>` with the whole id of the version before. If you didn't write it down,
`npx wrangler deployments list` shows the 10 newest deployments. Always give the id: without one you go back one deployment, and that may only
have been a changed setting. The rollback asks for a short message, then asks you to confirm, and
if a secret changed since that version, it names the secret and asks again. The bad change is still on GitHub after this, so undo it
there too, or the next deploy brings it back.

A rollback puts the code, the secrets and the plain settings from `wrangler.toml` (like `BA_URL`) back to how they were in that version.
The database, the saved copies and the photos stay as they are, and that is fine, because older code ignores tables it doesn't know. There
are no scripts that undo a migration. Whether the cron times go back too was not checked.

**One trap:** a version remembers its secrets. Going back to a version from before 2026-12-24 11:34 UTC also takes `BA_RATINGS_TOKEN`
away, and the nightly ratings stop without a word. `0b77efd1` has it. Any password or other secret you changed since that version goes back to its old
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

- **The last step was not tried on the live site by anyone signed in.** The list is under
  [tested and not tested](#tested-and-not-tested).
- **Most of the other signed-in parts were not tried on the live site either.** One order went all the way through the live API on 2026-12-21, from
  opening the bar to the receipt, and there were a few live Create and Find runs. Drink options, bottles, shopping, parties, drink of
  the week and best next bottle were only tested on local copies, nearly always with a made-up Bar Assistant. The smoke script checks
  the public side, and needs passwords to go further.
- **No real iPhone or iPad, and no real Safari,** was used for any of it.
- **Going back with `wrangler rollback`** was never tried.
- **The nightly ratings have had nothing to write yet.** On 2026-12-28 no drink in the live database had a thumb. A drink needs three
  guests' votes before it counts. If a night fails, the only sign is a line in the Worker's log. The next night tries again by itself.
- **Now playing has only met a pretend Spotify.**
- **Marking a bottle out in Bar Assistant** was never tried against the real one. It is switched off.

**Could be noticed at a party, all unlikely:**

- **On Cloudflare's free plan the database stops after 5 million rows read in a day,** and ordering stops with it until midnight UTC.
  By estimate, an evening with 100 rounds and one queue screen reads about 1.7 million rows, so a normal party fits. One with 200 rounds and
  two queue screens reads about 5.9 million and can hit the limit. Before the last step it was about 6.1 and 22 million. The paid
  plan lifts the limit ([D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/)), but this bar stays on the free one on purpose.
- **The same alert can arrive twice.** If the homelab answers very slowly, the alert is also sent straight to ntfy. The fix belongs in
  the creator service, where it was left alone because it could lose alerts instead. If ntfy got an alert but the answer
  went missing, its rounds are named again after 10 minutes if nobody has touched them, or after an hour once the day is past 215 alerts.
- **A round that nobody touched for 6 hours is dropped from the alerts** without telling anyone. It stays in the queue.
- **A drink renamed in Bar Assistant while it is marked out for the night can be ordered again.** Don't rename drinks during a party.
- **Closing with `complete` counts drinks nobody started,** and takes their pours off the bottles. Closing with `cancel` doesn't.
- **Opening a tab twice makes two.** If the first try takes longer than the 15 seconds the site waits and the guest tries again, an empty second
  tab with the same name can stay behind.
- **One slow answer from Bar Assistant can bring up an older copy of the regular menu** for 30 seconds. A party menu is not affected.
- **PIN locks and the creator's pool can still be used up on purpose.** Two logins can lock one tab's PIN for an hour, and 100 wrong PINs lock
  the whole house for a day. The guest starts a new tab and the owner merges the old one into it. No route lifts a lock early, but
  [a command does](#the-limits-and-how-to-turn-one-off).

**Everyday things:**

- **A bottle typed on the shopping list by brand only** ("Cointreau", "Suze") lands under mixers, and buying it then makes no bottle record. Send
  the `section` along, or pick it on the page.
- **A drink renamed in Bar Assistant starts over with its guest rating.** It has none until three guests have rated it again.
- **Merging two tabs leaves created drinks and searches with the old tab.** The creator service keeps them under the old tab's id.
- **A new bottle or party can be saved twice** if the answer never arrives and you save again.
- **With a bottle in Bar Assistant twice,** link the bottle record to the one guests are offered. The other one is never counted down.
- **The stock countdown has no off switch.** To leave a bottle out, unlink it from its ingredient.
- **Leftovers.** The `orders` and `order_events` tables are still in the database, and the `X-POS` header is still allowed although nothing
  reads it.
- **`scripts/import-bottles.mjs` has an end date.** It reads the old bottle database, which is planned to be deleted on 2027-01-02.

What is a bit off on the pages is in the
[site's release notes](https://github.com/Sticctape/sticctape.github.io/blob/main/docs/release-notes/december-2026.md).

**Not part of this release:** ordering from a shared kiosk tablet ([pull request 25](https://github.com/Sticctape/InventoryAPI/pull/25)). It is still open.
