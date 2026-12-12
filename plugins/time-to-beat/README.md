# Time to Beat

Shows how long a game takes to beat when a search names it. The card shows the game's cover, release year and three times: **Main Story** (straight to the credits), **Main + Sides** (with some extras) and **Completionist** (100%). It also shows how many players submitted times and a link to the game on [IGDB](https://www.igdb.com), where the data comes from. IGDB's data is served through Twitch, so the plugin needs a free Twitch application before it shows anything (see [Settings](#settings)).

<div align="center">
    <img width="800" alt="Time to Beat panel showing Main Story, Main + Sides and Completionist times for Hotline Miami in dark mode" src="./screenshots/1.webp" />
</div>

## Triggers

| Query | What you get |
| --- | --- |
| `hotline miami` | A game whose name is the whole search. Case, accents, apostrophes and punctuation don't matter. |
| `hotline miami 2` | The name before a subtitle counts, so this finds `Hotline Miami 2: Wrong Number`. |
| `arkham knight` | So does the subtitle, so this finds `Batman: Arkham Knight`. |
| `gta v` | IGDB's alternative names count too, and Roman numerals match digits (`final fantasy 7`). |
| `how long to beat hotline miami` | A phrase such as `how long to beat`, `how long to finish`, `time to beat` or `hltb` at the start works even with bare matching off. |
| `hotline miami hltb` | So does `hltb`, `how long to beat` or `time to beat` at the end. |
| `hotline miami playtime` | `playtime` or `game length` at the end works too, but the title before it must match as exactly as a search without a phrase. |

When several games match, the closest match wins, then the one with the most submitted times, so `doom` shows the game most players have timed. A game with no submitted times shows no card. A search without a phrase needs at least two submitted times, and a one-word search, such as `control` or `inside`, at least five, so a little-known game called `weather` doesn't take over a search for the weather, with or without `the`. With a phrase, one submitted time is enough. A phrase search of two words or more also finds a game whose name contains every word, if it has at least five submitted times.

Part of a name only counts when it says which game is meant, so `in the dark` or `chapter 2` show nothing. When a game has exactly the searched name, only that game can show, even if it has no times. Add-ons, expansions, episodes and seasons show for their own name (`blood and wine`), never for their base game's. Bundles, mods, packs and updates never match.

IGDB's times are averages of what players submit, and some games have only a few submissions. A time that can't be right next to the others is left out and shown as a dash: a rushed run that takes more than twice as long as a normal one, or a 100% run more than ten times as long.

Searches with search operators (`site:`), web addresses, `!bangs` or no letters, and titles longer than eight words are never looked up.

With bare matching on, everyday words and phrases that are also well-known games show a card too, for example `inside` or `it takes two`. The card sits beside the results and never replaces them. If it gets in the way, turn bare matching off and use a phrase.

## Settings

- **Twitch client ID** and **Twitch client secret**: IGDB's data is served through Twitch. Sign in at [dev.twitch.tv/console](https://dev.twitch.tv/console) (Twitch requires two-factor authentication), register an application with any name, the OAuth redirect URL `http://localhost` and the client type **Confidential**, then create a client secret and paste both here. Both are stored as secrets and never sent to the browser. Nothing is looked up until both are set.
- **Match game titles on their own**: show a card when the whole search is a game title. When it's off, a search needs a phrase such as `how long to beat`.
- **Show cover art**: show the game's cover.
- **Position**: the knowledge panel by default. The sidebar slots, at a glance and above results are also available.

## Privacy

Once credentials are set, every search that passes the checks above is sent to IGDB (`api.igdb.com`): the whole search with bare matching on, or the title without the phrase. Each lookup makes two requests, one to search IGDB's games and one for those games' times. The plugin also asks Twitch (`id.twitch.tv`) for an access token with your client ID and secret, about once every two months. At most 60 uncached lookups go out per minute, for all visitors together, and requests are spaced to stay under IGDB's limit of four per second. Past that, no card is shown until the minute is up. After three failed requests within a minute, lookups pause for five minutes, and rejected credentials are not tried again for ten minutes or until you change them.

The requests come from your degoog server through its outgoing connection, so proxy and transport settings apply and visitors' IP addresses are never shared. IGDB's answers are cached for a day, and searches with no games for six hours, in degoog's cache, under a hash of the title as it was sent. Covers come from IGDB's image server (`images.igdb.com`) and load through degoog's image proxy, so visitors never contact IGDB unless they open the link.

IGDB's API is free for non-commercial use under the [Twitch Developer Services Agreement](https://legal.twitch.com/legal/developer-agreement/). Check that your use fits it.

## No-JS mode

The panel renders the same on the `/nojs` page. The plugin has no client script.
