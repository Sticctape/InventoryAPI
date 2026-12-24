# Changelog

Every change to `streeter-api`, the Cloudflare Worker behind [streeter.cc](https://streeter.cc). It answers everything under
`https://streeter.cc/api/v2`. The pages are their own repo, [sticctape.github.io](https://github.com/Sticctape/sticctape.github.io),
with [their own changelog](https://github.com/Sticctape/sticctape.github.io/blob/main/CHANGELOG.md). The layout follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

- **Dates are UTC and mean the day a change went live.** Michigan is five hours behind in winter, so something dated
  2026-12-24 may have landed here on the evening of the 23rd.
- **Changes are grouped by day, not by version number.** Everything from 2026-12-19 to 2026-12-24 is one release, "Streeters, December 2026". The
  readable version is in the [release notes](docs/release-notes/december-2026.md). Tag: added when the release is complete.
- **"Comes with" at the end of a line** lists what the change added besides code: a D1 migration (a database change), a secret
  (the name only, never the value), a cron or a rate limit. No such note means the Worker alone was enough.
- **"Site half"** is the pull request for the pages that use it.
- **Not in here, because they were still open on 2026-12-24:** pull request 25 (a kiosk tablet for guests, with D1 migration
  0010), pull request 27 (tests the API together with the real site) and pull request 28 (closes the ordering abuse gaps, with
  D1 migration 0016).

## [Unreleased]

Empty. Everything merged so far is live.

## 2026-12-24

### Added

- **A switch per bottle for base swaps.** The owner decides which bottles guests may swap into a drink. `GET /options` lists every base spirit in stock under `bottles`, and `POST /options` takes `{ bottle_id, on }`. Overproof bottles, Ardbeg, mead cask whiskey and Hibiki start switched off, and everything else starts on. ([#26](https://github.com/Sticctape/InventoryAPI/pull/26)) Comes with D1 migration 0015. Site half: [28](https://github.com/Sticctape/sticctape.github.io/pull/28).

### Changed

- **Nightly guest ratings are switched on.** The code went live the day before and did nothing until the secret `BA_RATINGS_TOKEN` was set, at 11:34 UTC. The first run that can write anything is 2026-12-25 at 10:43 UTC. (No pull request, only the secret.)
- **The mead cask whiskey stays out of base swaps,** the same way Ardbeg already did. Later that day this became a starting position the owner can change. ([#23](https://github.com/Sticctape/InventoryAPI/pull/23))

### Removed

- **The old `/orders` endpoints and the old `GET /queue` shape,** plus the alerts and pushes that went with them. Rounds replaced them on 2026-12-20, and nothing on the site used the old ones anymore. The `orders` and `order_events` tables stay in the database, untouched. The smoke script's `--order` option is gone, and `--pos` does that job now. ([#16](https://github.com/Sticctape/InventoryAPI/pull/16))

### Security

- **The song is for signed-in people only.** Without a valid login, `GET /bar` has no `now_playing` field at all, and the address of the cover picture is a code nobody can work out from the song. Spotify was never connected before this, so no song was ever public. ([#24](https://github.com/Sticctape/InventoryAPI/pull/24)) Site half: [26](https://github.com/Sticctape/sticctape.github.io/pull/26).

## 2026-12-23

### Added

- **Party menus.** The owner builds a themed menu ahead of time, and while it is live it answers `GET /menu` in place of the regular one. Only one party can be live, and an empty one can't be. ([#11](https://github.com/Sticctape/InventoryAPI/pull/11)) Comes with D1 migration 0005. Site half: [14](https://github.com/Sticctape/sticctape.github.io/pull/14).
- **How much water a drink picks up.** Friends, staff and the owner get `dilution_percentage` with each drink, so the batch calculator knows how much water to add. Guests and visitors don't see it, like the rest of the recipe. ([#10](https://github.com/Sticctape/InventoryAPI/pull/10)) Site half: [13](https://github.com/Sticctape/sticctape.github.io/pull/13).
- **Best next bottle.** `GET /unlocks` works out which bottle, pair or three would open up the most drinks, from the bar's own recipes and from the bar books. Friends and staff get a short list of up to five from `GET /unlocks/bring`. ([#13](https://github.com/Sticctape/InventoryAPI/pull/13)) Comes with D1 migration 0013. The book half needs the creator service. Site half: [15](https://github.com/Sticctape/sticctape.github.io/pull/15).
- **Bottles and the shelf.** One record per bottle, with level, spares, price, notes and a photo, for the owner. `GET /shelf` is the public side and only shows brand, name, kind, style, strength and photo. The 16 bottles from the old catalog were copied over with their photos. ([#14](https://github.com/Sticctape/InventoryAPI/pull/14)) Comes with D1 migration 0006 and the optional secret `BA_SHELF_TOKEN`, which is left unset on purpose. Site half: [16](https://github.com/Sticctape/sticctape.github.io/pull/16).
- **Drink of the week.** The owner lines drinks up by start date, and `GET /featured` answers with the one that is running. Each one runs seven days or until the next one starts, and days change at midnight Detroit time. ([#15](https://github.com/Sticctape/InventoryAPI/pull/15)) Comes with D1 migration 0011. Site half: [18](https://github.com/Sticctape/sticctape.github.io/pull/18).
- **Shopping list.** Bottles below the number the owner wants on hand are on the list by themselves, anything else is added by hand, and "bought it" puts full bottles back on the shelf. A retry after a lost answer doesn't add a second bottle. ([#17](https://github.com/Sticctape/InventoryAPI/pull/17)) Comes with D1 migration 0007. Site half: [21](https://github.com/Sticctape/sticctape.github.io/pull/21).
- **Bottles count themselves down.** Marking a drink Ready takes its amounts off the open bottles, and undoing that puts back what was taken, unless somebody counted the bottle in between. Staff get `low` with the queue: names of what is down to a last pour. The counting happens after the tap is answered, so it can't hold up or fail an order. ([#18](https://github.com/Sticctape/InventoryAPI/pull/18)) Comes with D1 migration 0008. Site half: [22](https://github.com/Sticctape/sticctape.github.io/pull/22).
- **Guests' thumbs go to Bar Assistant.** Once a night they become the rating of one "Guests" member there, for every drink with votes from at least three guests. The owner's own ratings are never touched. It did nothing on this day, because the secret was not set yet. ([#19](https://github.com/Sticctape/InventoryAPI/pull/19)) Comes with a cron, `43 10 * * *`, and the secret `BA_RATINGS_TOKEN`.
- **Now playing.** `GET /bar` can carry the song on the owner's Spotify while the bar is open, and owner routes under `/spotify` connect and disconnect it. It shows nothing yet, because the Spotify app is not set up. ([#20](https://github.com/Sticctape/InventoryAPI/pull/20)) Comes with D1 migration 0014 and the secrets `SPOTIFY_CLIENT_ID` and `SPOTIFY_CLIENT_SECRET`. Site half: [24](https://github.com/Sticctape/sticctape.github.io/pull/24).
- **Drink options.** A menu drink can be ordered less sweet, lighter or stronger, or with another base spirit that is in stock. The API checks the choice again when the round comes in, and the owner can switch options off for one drink or the whole menu. ([#21](https://github.com/Sticctape/InventoryAPI/pull/21)) Comes with D1 migration 0009. Site half: [25](https://github.com/Sticctape/sticctape.github.io/pull/25).

### Fixed

- **Flavored whiskey, vodka and tequila are no longer offered as base swaps,** and neither is Ardbeg. The first version only knew about flavored gin and rum, so apple whisky showed up as a swap. Apple brandy still counts as a brandy. ([#22](https://github.com/Sticctape/InventoryAPI/pull/22))

## 2026-12-22

### Fixed

- **New-order alerts don't get lost anymore.** ntfy limits senders by address, and a Worker shares its address with strangers, so some alerts were refused. An alert now goes out through the homelab first, then straight to ntfy, then through both once more. If all of that fails, it is kept for up to 30 minutes and the 5-minute cron keeps trying. The order itself never waits for any of it. Console output is now kept in Workers Logs, and logging of each request stays off. ([#12](https://github.com/Sticctape/InventoryAPI/pull/12)) Uses the creator service as the way out from home.

## 2026-12-21

### Added

- **Find a cocktail.** `POST /creator/creations` with `kind: "find"` answers with one to three drinks from the bar's books, unchanged. Finds never go to the review board or the gallery. ([#8](https://github.com/Sticctape/InventoryAPI/pull/8)) Needs the creator service. Site half: [11](https://github.com/Sticctape/sticctape.github.io/pull/11).

### Fixed

- **One guest can't use up the creator for the whole party.** The limit of 4 new drinks or finds a minute was counted per internet address, and at a party everybody shares one. It now counts per tab or login, and a request that is refused for being too short doesn't use up a try. ([#9](https://github.com/Sticctape/InventoryAPI/pull/9)) Comes with a rate limit, `CREATOR_IP_LIMITER`: 20 a minute per address on top.

## 2026-12-20

### Added

- **Tabs, rounds, custom requests, history and stats.** This is the ordering system the bar runs on now: a tab in the guest's name with an optional PIN, up to six drinks per round, one custom request at a time with questions back and forth, "86" and pause for the bar, a joke receipt, nightly stats and a CSV export. Forgotten Ready drinks complete themselves after 30 minutes, and a night nobody touches for 4 hours closes itself and cancels what is still open. ([#4](https://github.com/Sticctape/InventoryAPI/pull/4)) Comes with D1 migration 0003, a cron, `*/5 * * * *`, the optional secret `BA_WRITE_TOKEN`, and two rate limits: `TAB_LIMITER` (30 new tabs a minute per address) and `PIN_LIMITER` (20 a minute). It also raised three limits to fit a house party: `LOGIN_LIMITER` from 20 to 60, `ORDER_LIMITER` from 3 to 6 and `ORDER_IP_LIMITER` from 30 to 60 a minute. Site half: [6](https://github.com/Sticctape/sticctape.github.io/pull/6).
- **The cocktail creator.** Routes under `/creator` start a new drink, follow its progress and list the public gallery, and the owner gets a review board and the spend. The work itself happens in the creator service on the homelab. ([#6](https://github.com/Sticctape/InventoryAPI/pull/6)) Comes with the secrets `CREATOR_TOKEN`, `CREATOR_ACCESS_CLIENT_ID` and `CREATOR_ACCESS_CLIENT_SECRET`, and a rate limit, `CREATOR_LIMITER`: 4 new drinks a minute. Site half: [8](https://github.com/Sticctape/sticctape.github.io/pull/8).

### Fixed

- **The owner's view of a creation has the same shape as a guest's.** The owner got the raw record, so the Create page showed "[object Object]" for the steps and never showed the finished drink. The raw record now sits next to it, under `full`. ([#7](https://github.com/Sticctape/InventoryAPI/pull/7)) Site half: [9](https://github.com/Sticctape/sticctape.github.io/pull/9).

### Security

- **Hardening after a security review, plus fixes for a real night.** Every answer carries security headers, more invisible characters are stripped from guest text, and guessing PINs is capped at 100 wrong tries a day per address on top of the 5 an hour per tab. Only one night can be open at a time, even when two people press Open together. An undo can no longer bring a drink back into a closed night. ([#5](https://github.com/Sticctape/InventoryAPI/pull/5)) Comes with D1 migration 0004, which also folds duplicate open nights into the newest one. Site half: [7](https://github.com/Sticctape/sticctape.github.io/pull/7).

## 2026-12-19

### Added

- **The first version of this API.** It reads drinks and the menu live from Bar Assistant and decides what each role may see: visitor, guest, friend, staff or owner. It also had opening and closing the bar, a first order queue that updates live, alerts to the owner's phone and notifications to guests. The order part of it was replaced the next day. ([#1](https://github.com/Sticctape/InventoryAPI/pull/1)) Comes with D1 migrations 0001 and 0002; the secrets `JWT_SECRET`, `OWNER_PASSWORD`, `STAFF_PASSWORD`, `FRIEND_PASSWORD`, `CUSTOMER_PASSWORD` and `BA_TOKEN`; the optional secrets `NTFY_URL`, `NTFY_TOKEN`, `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`, `BA_ACCESS_CLIENT_ID`, `BA_ACCESS_CLIENT_SECRET` and the four `*_TOKEN_VERSION` names; and three rate limits, `LOGIN_LIMITER`, `ORDER_LIMITER` and `ORDER_IP_LIMITER`. Site half: [2](https://github.com/Sticctape/sticctape.github.io/pull/2).
- **Drink photos.** Photos come through this API from Bar Assistant, which stays private, and copies are kept at Cloudflare so they still show when the homelab is off. The same change fixed a mix-up: `/cocktails/:slug` could open a drink from another bar in Bar Assistant, and it now answers 404 for anything outside the public bar. ([#2](https://github.com/Sticctape/InventoryAPI/pull/2)) Comes with the R2 bucket `streeter-photos` and a cron, `17 */6 * * *`. Site half: [4](https://github.com/Sticctape/sticctape.github.io/pull/4).

### Fixed

- **A few broken photos can't stop the rest from being copied.** A photo that fails is left alone for 24 hours, and every run has a fixed budget. ([#3](https://github.com/Sticctape/InventoryAPI/pull/3)) Comes with a rate limit, `PHOTO_LIMITER`: 120 a minute per address, only for photo requests that would reach the homelab.
