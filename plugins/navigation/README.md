# Navigation

Shows driving, cycling, walking and estimated flight times and distances between two places, with an interactive map of the route, when a search names a trip such as “new york to philadelphia”. Cities of 100,000 people or more come from a list built into the plugin, other places from an OpenStreetMap geocoder (Photon by default, or Nominatim), routes from the OSRM servers that openstreetmap.org uses, and map tiles from OpenStreetMap. Every request goes through your degoog server, so visitors never contact these services.

<div align="center"><img width="800" alt="Navigation panel for new york to philadelphia, with car, bike, walking and flight times above a map of the route" src="./screenshots/1.webp" /></div>

## Triggers

| Query | What you get |
| --- | --- |
| `new york to philadelphia`, `manhattan to boston`, `san francisco to los angeles` | Two towns or cities on their own. Both must be found as a town, city or district, otherwise no panel shows. |
| `portland, oregon to seattle`, `london, ontario to toronto` | A state, province or country after the name picks the right place. |
| `köln to düsseldorf`, `zürich to bern`, `munich to berlin` | English and local names both work. With Photon, names show in the visitor's language when it is English, German, French or Italian, and in English otherwise. |
| `233 south wacker drive chicago il to 875 north michigan avenue chicago il`, `hauptstraße 5 berlin to alexanderplatz 1 berlin` | Addresses: a house number next to a street word is enough, no keyword needed. Each address is sent to the geocoder as typed, and the panel shows the street and number it found. |
| `chicago to LAX`, `SFO to JFK`, `lax airport to jfk airport`, `flights chicago to IST` | Airports by their three-letter code, typed in capitals or with the word airport. Only codes of the about 3,200 airports with scheduled flights in the built-in list count, and no geocoder is asked. Codes that are also time zones, such as IST or MST, need the word airport or a flight word, and two currency codes together, such as MAD to HNL, are read as a conversion. The panel opens on the flight. |
| `distance 10001 to 19103`, `10001 to philadelphia`, `sw1a 1aa to ec1a 1bb`, `m5v 3l9 to h2x 1y4` | Postcodes: US ZIP codes, UK postcodes and Canadian postal codes. Five-digit codes are looked up in the visitor's country, so a German visitor gets German postcodes. Two five-digit numbers on their own need a word such as distance, since a search like 12345 to 54321 is more often about the numbers. |
| `233 south wacker drive chicago il to 875 n michigan` | When only one address names its town, the other is looked up in the same town. |
| `distance to chicago`, `how far to boston`, `how long to drive to chicago`, `take me to boston`, `drive to chicago`, `distance from here to chicago`, `directions to 350 5th avenue new york` | From where you are. The destination must be a town, city or address; once it is found, the panel asks your browser for your location. If you haven't allowed it, or location services are off, it says how to fix that and offers to try again. Browsers only share location with sites on https. |
| `directions from brooklyn to newark`, `directions to philadelphia from new york` | Explicit searches also take addresses and landmarks, such as `directions from heathrow airport to london`. |
| `how far is boston from new york`, `distance between london and paris` | Distance questions. |
| `how long does it take to drive from new york to boston`, `how many miles from new york to boston` | Time and mileage questions. |
| `bike chicago to denver`, `boston to new york walking`, `cycling directions from new york to boston`, `london to new york by plane` | A travel mode in the search selects it in the panel. Otherwise the panel opens on the car, or on the flight when there is no road. |
| `new york to philadelphia in km` | A unit overrides the Units setting. |

Searches for conversions and similar “x to y” phrases, such as `celsius to fahrenheit`, `convert pdf to word`, `back to the future`, `london to paris train`, time zones and currencies such as `PST to EST` or `MXN to BRL`, or a number range such as `10000 to 20000`, are left alone. Every trip of 80 km or more also gets a **Flight** option: an estimated direct flight over the great-circle distance, at an airliner's 800 km/h plus 30 minutes for taxi, climb and descent, drawn as a dashed arc. It is an estimate, not a timetable. Routes that take a ferry, such as `helsinki to tallinn`, are marked with a ship. There is no bus or train option: the routing servers only have car, bike and foot routes. When there is no road between the places, such as `honolulu to los angeles` or `london to new york`, the flight is the only option; shorter trips without a road route get the straight-line distance.

## Settings

- **Geocoder**: Photon (photon.komoot.io, the default) or Nominatim (nominatim.openstreetmap.org). Both use OpenStreetMap data. If the public Photon server doesn't answer, places come from the public Nominatim server instead, and after three failures within a minute, for the next five minutes. A geocoder address of your own never falls back.
- **Geocoder address**: empty for the public server of the chosen geocoder, or the address of your own Photon or Nominatim server.
- **Routing address**: the OSRM route service. `{profile}` becomes `car`, `bike` or `foot`. Without `{profile}`, only driving times are shown, which suits a single self-hosted OSRM server.
- **Map tiles address**: the tile server, with `{z}`, `{x}` and `{y}` (and optionally `{s}`).
- **Map credit**: the credit shown under the panel. Keep “© OpenStreetMap contributors” when you use OpenStreetMap data or tiles.
- **Units**: automatic (miles for the United States, the United Kingdom, Liberia and Myanmar, kilometres elsewhere), kilometres or miles.
- **Match place pairs on their own**: turn off to show the panel only for searches with a word such as directions, distance or how far.
- **Show map**: turn off to show only the times and distances.
- **Position**: where the panel appears.

## Privacy

- Cities of 100,000 people or more, from a list of about 6,000 built into the plugin, and airports by their code are found without sending anything anywhere. Only other place names are sent to the geocoder, never the whole search. For a search like `distance to chicago`, your browser asks before it shares your location. The position is rounded to about 100 m in the browser, sent to your degoog server, and passed on to the routing server only, never to the geocoder. Once the places are found, their coordinates are sent to the routing server, and the map asks the tile server for the tiles it shows. All of this goes through your degoog server's outgoing connection, so visitors' browsers only talk to your instance.
- Answers are kept in degoog's cache for a day (places) or six hours (routes), under hashed keys, so cached place names aren't readable there. Tiles are kept in memory for at least seven days, up to 48 MB.
- Requests carry the User-Agent `degoog-navigation/<version> (+https://github.com/EthanC/degoog-extensions)`, which the services' usage policies ask for. The tile server also gets your instance's address as the Referer, but only when `DEGOOG_BASE_URL` is a public https address.

## Usage policies

The default servers are free public services with usage policies: [Photon](https://photon.komoot.io/) asks for fair use, while [Nominatim](https://operations.osmfoundation.org/policies/nominatim/), [FOSSGIS routing](https://routing.openstreetmap.de/about.html) and [OpenStreetMap tiles](https://operations.osmfoundation.org/policies/tiles/) forbid heavy use. To stay within them, the plugin:

- sends at most one request per second to Nominatim and the routing servers,
- makes at most 60 uncached place lookups, 60 route requests and 600 tile downloads a minute, across all visitors,
- downloads at most six tiles at a time, and only tiles near a route a panel showed. Each panel carries a token for its own area, valid for about six hours.

For a busy instance, run your own servers and set their addresses. Tile tokens are signed with a key made when degoog starts, so a restart stops maps in pages that are already open from loading more tiles. Those maps then hide themselves, and the OpenStreetMap link still works.

## Attribution

Map data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), available under the Open Database Licence. The map uses [Leaflet](https://leafletjs.com/) 1.9.4 (BSD 2-Clause licence, `vendor/leaflet/LICENSE`). Built-in cities from [GeoNames](https://www.geonames.org/) (Creative Commons Attribution 4.0), in `data/cities.tsv`; rebuild it with `scripts/navigation-cities.mjs` in the repository. Airports from [OurAirports](https://ourairports.com/data/) (public domain), in `data/airports.tsv`; rebuild it with `scripts/navigation-airports.mjs`. Other places by [Photon](https://photon.komoot.io/) or [Nominatim](https://nominatim.org/), routes by [OSRM](https://project-osrm.org/) on the [FOSSGIS](https://www.fossgis.de/) servers.

## No-JS mode

The no-JS page shows the places, the times and distances for each mode, and the link to OpenStreetMap, without the map. Searches from your current location need JavaScript, so they show no panel there. With JavaScript, the panel paints a skeleton straight away and fills in once the places and routes are found; searches that turn out not to name two places leave no panel.
