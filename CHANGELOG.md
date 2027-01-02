# Changelog

Every change to `streeter-api`, the Cloudflare Worker behind [streeter.cc](https://streeter.cc). It answers everything under
`https://streeter.cc/api/v2`. The pages are their own repo, [sticctape.github.io](https://github.com/Sticctape/sticctape.github.io),
with [their own changelog](https://github.com/Sticctape/sticctape.github.io/blob/main/CHANGELOG.md). The layout follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

- **Dates are UTC and mean the day a change went live.** Michigan is five hours behind in winter, so something dated
  2026-12-24 may have landed here on the evening of the 23rd.
- **Changes are grouped by day, not by version number.** Everything from 2026-12-19 to 2026-12-28 is one release, "Streeters, December 2026". The
  readable version is in the [release notes](docs/release-notes/december-2026.md). Tag: `v2026.12.28`.
- **"Comes with" at the end of a line** lists what the change added besides code: a D1 migration (a database change), a secret
  (the name only, never the value), a setting in `wrangler.toml`, a cron or a rate limit. No such note means the Worker alone was enough.
- **"Site half"** is the pull request for the pages that use it.

## [Unreleased]

Empty. Everything merged so far is live.

## 2027-01-02

### Added

- **One sign-in code can be kept for good.** The code on the handmade wooden menu from New Year's Eve keeps signing guests in after a new code or a new guest password, because that menu can't be printed again. The owner has a switch for just that code (`POST /guest-link { keepsake }`). Only a hash of it is stored. ([#57](https://github.com/Sticctape/InventoryAPI/pull/57)) Site half: [63](https://github.com/Sticctape/sticctape.github.io/pull/63). Comes with: a row in the table `settings`, written by hand. No migration, no secret.
- **A receipt for the whole party.** `GET /stats/nights/:id/receipt` (owner) has every drink of a night on one receipt, who had how many, and what it all cost to pour. ([#55](https://github.com/Sticctape/InventoryAPI/pull/55)) Site half: [61](https://github.com/Sticctape/sticctape.github.io/pull/61).

### Changed

- **Receipts have real prices.** A drink costs about five times what its pour costs, from what was paid for the bottles, else the price saved in Bar Assistant, else what such a bottle usually costs. Before, the prices were made up from the drink's name. Customs are still $18, and the total is still $0.00. See "Receipts" in the README. ([#55](https://github.com/Sticctape/InventoryAPI/pull/55)) Site half: [61](https://github.com/Sticctape/sticctape.github.io/pull/61). Nothing to set up: no migration, no secret.

## 2026-12-31

### Added

- **The owner can delete past nights from the stats,** one or many at a time, with everything ordered in them (`POST /stats/nights/delete`). A night that is still open can't be deleted. Tabs stay, and what was already taken off the bottles stays off. ([#52](https://github.com/Sticctape/InventoryAPI/pull/52)) Site half: [58](https://github.com/Sticctape/sticctape.github.io/pull/58). Nothing to set up: no migration, no secret.
- **`sort=random` in the library.** `GET /cocktails?sort=random&seed=...` shuffles every drink that fits the search and the filters. The same `seed` is the same order, so the pages of one shuffle fit together and each drink comes up once. Without a login it is still the four drinks of the day. ([#50](https://github.com/Sticctape/InventoryAPI/pull/50)) Site half: [56](https://github.com/Sticctape/sticctape.github.io/pull/56). Nothing to set up: no migration, no secret.

### Changed

- **The drink that is named after a person is only there for people who sign in.** Without a login its page and its link preview say there is no such drink, as with a drink we don't have. ([#48](https://github.com/Sticctape/InventoryAPI/pull/48)) Nothing to set up: no migration, no secret.

### Fixed

- **A deploy keeps the variables that were added in the Cloudflare dashboard** (`keep_vars`). The Spotify Client ID is one, and the next deploy would have deleted it and taken the song off the menu. Checked with this deploy: both Spotify values are still there. ([#51](https://github.com/Sticctape/InventoryAPI/pull/51))

## 2026-12-30

### Added

- **A kiosk tablet can have a PIN that opens the bar queue on it.** Four digits in place of the staff password, on that one tablet and nowhere else. Wrong tries make it wait, and 20 in a row switch the PIN off until somebody types the staff password. A tablet with a PIN stays set up until it is switched off or hasn't been used for 90 days, instead of 18 hours. Switching it off ends the queue it opened at once. ([#41](https://github.com/Sticctape/InventoryAPI/pull/41)) Site half: [48](https://github.com/Sticctape/sticctape.github.io/pull/48). Comes with D1 migration 0020, which has to be in place before the Worker.
- **Scanning a QR code signs a guest in.** The site's QR codes carry a code of their own, and `POST /login/link` turns it into the same 8-hour guest sign-in as the guest password. The code is not the password and can't be turned back into it. The owner can switch it off, or make a new one that ends all the old ones, and a new guest password ends them too. Scans and typed passwords are counted apart, so neither can block the other. ([#39](https://github.com/Sticctape/InventoryAPI/pull/39)) Site half: [45](https://github.com/Sticctape/sticctape.github.io/pull/45). Nothing to set up: no migration, no secret.
- **Stock, linked to Bar Assistant both ways.** Staff and the owner mark any ingredient in or out, and Bar Assistant has it at once. The owner adds new ones, with a photo, and they are created in Bar Assistant too. What is changed in Bar Assistant shows up here within about 5 minutes. ([#38](https://github.com/Sticctape/InventoryAPI/pull/38)) Site half: [44](https://github.com/Sticctape/sticctape.github.io/pull/44). Comes with D1 migration 0019, which has to be in place before the Worker, and the secret `BA_SHELF_TOKEN`. Without the secret everything stays read-only.

### Changed

- **The Squirming Coil is always one of the four drinks a visitor sees,** and the other three are still drawn once a day. One drink that is named after a person is never among them. Signed in, the library is the same as before. ([#46](https://github.com/Sticctape/InventoryAPI/pull/46)) Nothing to set up: no migration, no secret.
- **The library is for people who sign in.** Without a login `GET /cocktails` answers with four drinks, drawn at random once a day, and says how many there are in all. Search, filters and pages do nothing there. Any login has the whole library, the guest password is enough. Tonight's menu, the drink of the week and links to one drink stay open to everybody. A drink's number in Bar Assistant no longer opens it without a login, only its name in the address does. A login that has ended gets a 401 on this route now. ([#43](https://github.com/Sticctape/InventoryAPI/pull/43)) Site half: [51](https://github.com/Sticctape/sticctape.github.io/pull/51). Nothing to set up: no migration, no secret.
- **The shelf page has every bottle that is in stock in Bar Assistant,** not only the ones with a record of their own here. Bottles without alcohol count too, juices and syrups don't. ([#38](https://github.com/Sticctape/InventoryAPI/pull/38))
- **Bar Assistant follows the bottles.** Counting the last bottle of something as empty marks it out, a new one marks it in, and so does buying it on the shopping list. The countdown while drinks are made is a guess, so that still asks first. ([#38](https://github.com/Sticctape/InventoryAPI/pull/38))
- **A general entry like "Gin" goes out with the last gin.** Before, drinks that ask for any gin could still be ordered. ([#38](https://github.com/Sticctape/InventoryAPI/pull/38))
- Something marked out on the site is off the off-menu list and the swaps at once, not after 5 minutes. ([#38](https://github.com/Sticctape/InventoryAPI/pull/38))

## 2026-12-29

### Added

- **Seasonal menus.** A menu is now for a season or for a party, and one of each can be on. The season stays on until another one takes over. A party goes on top of it, and the season is back when the party goes off. Menus made before this are parties, with the same links and QR codes. ([#33](https://github.com/Sticctape/InventoryAPI/pull/33)) Site half: [37](https://github.com/Sticctape/sticctape.github.io/pull/37). Comes with D1 migration 0017, which has to be in place before the Worker.
- **A party with a date ends by itself.** From 6 AM in Detroit the morning after its last day it goes off as soon as the bar is closed. A party that was switched on after its date stays on until someone switches it off. ([#33](https://github.com/Sticctape/InventoryAPI/pull/33))
- Three looks for menus: `spring`, `summer` and `fall`. ([#33](https://github.com/Sticctape/InventoryAPI/pull/33))
- **Guests can order any drink the bar can make,** not only tonight's menu. Bar Assistant's shelf has to cover it, and a bottle that is finished in our own count takes its drinks off at once. Pause and 86 work on these too, and the kiosk keeps to the menu. Staff switch it on and off with `POST /bar/off-menu`; it starts on. ([#36](https://github.com/Sticctape/InventoryAPI/pull/36)) Site half: [40](https://github.com/Sticctape/sticctape.github.io/pull/40). Comes with D1 migration 0018, which has to be in place before the Worker.
- **Going back** past the seasonal menus: the site first, then this Worker. What to look out for is in the README under "Seasonal and party menus".

### Changed

- **`in_stock` in the library means we can make the drink right now.** It was Bar Assistant's shelf alone, which still counted a bottle that is finished. ([#36](https://github.com/Sticctape/InventoryAPI/pull/36))

### Fixed

- With Bar Assistant down, the library answers 502 to a very long search too. It was 500. ([#36](https://github.com/Sticctape/InventoryAPI/pull/36))

### Security

- **The shelf needs a sign-in, the guest password is enough.** `GET /shelf` was open to anyone and now answers 401 without a login. Bottle photos only open at the address a signed-in person gets, which stops working after a day or two. The old photo addresses are dead. ([#35](https://github.com/Sticctape/InventoryAPI/pull/35)) Site half: [39](https://github.com/Sticctape/sticctape.github.io/pull/39). Deploy the site first: the site from before this shows no shelf and no bottle photos with the new API.

## 2026-12-28, after the release

Went live later the same day. The tag `v2026.12.28` does not have it.

### Added

- **A kiosk: guests order on a shared tablet by the bar, without a phone.** Staff switch it on. The tablet gets a key of its own that can send orders and nothing else, for 18 hours or until it is switched off. Every order is a tab of its own, marked as a kiosk order on the queue and on the owner's phone. ([#25](https://github.com/Sticctape/InventoryAPI/pull/25)) Site half: [27](https://github.com/Sticctape/sticctape.github.io/pull/27). Comes with D1 migration 0010, which has to be in place before the Worker.
- **A real order can be tested after a deploy with one command.** `scripts/live-order.mjs` orders from a phone and from a kiosk on the live site and cleans up after itself. ([#25](https://github.com/Sticctape/InventoryAPI/pull/25))

## 2026-12-28

The last step of the release. It went live at 13:39 UTC as version `016ac8ce-137d-4c2b-8940-4fd9e15761e0`.

### Added

- **Every API change is tested together with the real site.** GitHub runs the site's ordering tests in a real browser against this API on every pull request, with stand-ins for the outside services. Tests only, nothing was deployed for it. ([#27](https://github.com/Sticctape/InventoryAPI/pull/27)) Site half: [29](https://github.com/Sticctape/sticctape.github.io/pull/29).

### Changed

- **The phone slows down in a rush, and says so.** One tab gets 3 alerts in 10 minutes and 8 in an hour. Tabs the bar has not made a drink for yet share 36 an hour and 90 a day. Everyone together gets 12 in 5 minutes. After 165 alerts in 24 hours it rings at most every 4.5 minutes, after 215 once an hour. A round that doesn't ring is named in the next alert or in one called "More rounds waiting", and it is in the queue right away like any other. This is also what keeps one guest from flooding the phone. ([#28](https://github.com/Sticctape/InventoryAPI/pull/28)) Comes with D1 migration 0016 and the setting `ALERT_LIMITS`.
- **An alert that can't be sent is remembered for 6 hours, not half an hour.** The rounds that came in meanwhile are named as soon as alerts work again, unless the bar has touched them by then. ([#28](https://github.com/Sticctape/InventoryAPI/pull/28)) Comes with D1 migration 0016.
- **Bar Assistant gets 6 seconds to answer.** After that a page goes on with the saved copy, and for the next 30 seconds it uses that right away. A library search and a drink page have no saved copy and get 14 seconds. ([#30](https://github.com/Sticctape/InventoryAPI/pull/30))
- **A guest rating goes away when no votes are left behind it,** because the tabs were banned or deleted or the drink was renamed. Before, it stayed in Bar Assistant for good. ([#30](https://github.com/Sticctape/InventoryAPI/pull/30))
- **Best next bottle may need a second visit to read every recipe.** The first visit made 89 outside calls where Cloudflare allows 50. `recipes_unread` in the answer says how many are left. ([#30](https://github.com/Sticctape/InventoryAPI/pull/30)) Site half: [32](https://github.com/Sticctape/sticctape.github.io/pull/32).
- **The creator's owner routes answer 401 without a login,** like the other owner routes, so the site asks you to sign in again. ([#30](https://github.com/Sticctape/InventoryAPI/pull/30))

### Fixed

- **A busy night no longer uses up the database's daily allowance.** On Cloudflare's free plan the database stops after 5 million rows read in a day, and ordering stops with it. A phone's check, every 5 seconds, now reads about a sixth of the rows it did, the queue about a quarter. ([#31](https://github.com/Sticctape/InventoryAPI/pull/31))
- **Guests can keep ordering when Bar Assistant is down.** `GET /bar` answered 502 then, so a freshly opened page had no "Add to round" buttons even though the menu and ordering still worked. It now has a saved copy of the bar's name, and answers without a name if there is no copy. ([#30](https://github.com/Sticctape/InventoryAPI/pull/30)) Site half: [32](https://github.com/Sticctape/sticctape.github.io/pull/32).
- **A round that was saved no longer looks like it failed.** If the database takes a round and only its answer gets lost, the guest gets the round, not an error. The bar also hears about it when the guest's phone loses its connection while sending. ([#30](https://github.com/Sticctape/InventoryAPI/pull/30))
- **Sending a round while the owner deletes or merges that tab** gives a clear answer instead of a server error. After a merge, the round lands on the merged tab. ([#30](https://github.com/Sticctape/InventoryAPI/pull/30))
- **"Drinks on the way" shows the real number** and how many still fit, when a round is too big. ([#30](https://github.com/Sticctape/InventoryAPI/pull/30))
- **Bottles and the countdown.** Correcting a bottle's size also corrects the pours already counted for it, so a later undo can't add a spare that never existed. Drinks made while the homelab was off count even if they are declined later. A wrong count after "What I made" repairs itself. The last-pour warning stays when a tab is deleted. ([#30](https://github.com/Sticctape/InventoryAPI/pull/30))
- **Drink options.** Swaps with odd spaces or accents in their name can be ordered. A bottle that is in Bar Assistant twice leaves the swaps under both names when it is switched off or finished. ([#30](https://github.com/Sticctape/InventoryAPI/pull/30)) Site half: [32](https://github.com/Sticctape/sticctape.github.io/pull/32).
- **Two phones tapping "Got it" at the same moment count once.** ([#30](https://github.com/Sticctape/InventoryAPI/pull/30))
- **Best next bottle** puts the bottle that helps by itself first in a pair, and no longer takes a stray web page at the creator's address for an empty book list. ([#30](https://github.com/Sticctape/InventoryAPI/pull/30))
- **Apostrophes, quotes and ampersands** in a drink's description, steps and garnish show as they are. Bar Assistant can send them as codes such as `&#039;`. ([#30](https://github.com/Sticctape/InventoryAPI/pull/30))
- **Evening records carry the bar's own date.** A custom drink saved to Bar Assistant, a bought bottle and the CSV file name used to say tomorrow from 7 PM on in winter. ([#30](https://github.com/Sticctape/InventoryAPI/pull/30))
- **The 5-minute job stays under Cloudflare's 50 outside calls after an outage.** It sends at most 12 waiting alerts per run. With the new alert limits on, alerts only wait there when the database has trouble too. ([#30](https://github.com/Sticctape/InventoryAPI/pull/30))

### Security

- **Wrong PINs lock out whoever typed them, not the guest who owns the tab.** 5 in an hour stop that one sign-in. 10 in an hour from everyone together still stop the tab's PIN for everybody, so nobody can work through all 10,000. The message says how long a lock lasts. ([#28](https://github.com/Sticctape/InventoryAPI/pull/28)) Comes with D1 migration 0016 and the setting `PIN_CODE_LOCK_FAILURES`. Site half: [30](https://github.com/Sticctape/sticctape.github.io/pull/30).
- **A new tab is no longer a new allowance for the cocktail creator.** Guests the bar has not made a drink for yet share 8 new drinks per 10 minutes, and 40 new drinks and 120 finds a day. Once a bartender marks a guest's drink Ready, that guest has their own tries, and nobody else can use them up. ([#28](https://github.com/Sticctape/InventoryAPI/pull/28)) Comes with D1 migration 0016 and the setting `CREATOR_GUEST_POOL`.
- **Someone flooding the bar can't hold up guests who already got a drink.** The limit of 60 rounds a minute per address no longer counts against them, or against friends and staff. ([#28](https://github.com/Sticctape/InventoryAPI/pull/28))
- **Answers that set no cache rule of their own,** such as the login, are marked not to be stored. ([#30](https://github.com/Sticctape/InventoryAPI/pull/30))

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
